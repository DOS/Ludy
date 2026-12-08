-- SPDX-License-Identifier: AGPL-3.0-only
-- Include crm.booking.create_approved in ludy_kernel.engage_proposal_erase_gone() (#6604, follow-up to #6576 / #6582).
-- The twin references a contact (`partyId`) and may carry a free-text `note` in its payload; when that party is erased (`erased_at IS NOT NULL`) or deleted, sweeping it blanks the payload (clearing `note`), rejects pending proposals unattributed, and replaces any decision_note.
-- Restates ludy_kernel.engage_proposal_erase_gone() from 20270509060000_ludy_kernel_engage_proposal_erase_quote_accept.sql with 'crm.booking.create_approved' added to the swept commands list.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.engage_proposal_erase_gone() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := CASE WHEN ludy_kernel.ctx_actor_type() = 'user' THEN ludy_kernel.ctx_user_id() END;
  v_n integer;
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'ENGAGE_ERASE_NO_ORG' USING ERRCODE = '42501';
  END IF;
  -- An owner or an admin (the erasure of a customer is theirs), or the system (the retention purge): nobody else. An MCP grant and an agent have the actor type 'agent', so they are refused here without reading the sealed member key (the set of its readers is pinned exactly).
  IF NOT (v_actor = 'system'
          OR (v_actor = 'user' AND v_user IS NOT NULL
              AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin')))) THEN
    RAISE EXCEPTION 'ENGAGE_ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  WITH orphan AS (
    SELECT p.id, p.status AS was, p.command
    FROM ludy_kernel.proposal p
    WHERE p.org_id = v_org
      AND p.command IN (
        'kernel.conversation.reply_approved',
        'kernel.conversation.reply_privately_approved',
        'kernel.conversation.hide_approved',
        'kernel.conversation.follow_up_approved',
        'crm.quote.accept_approved',
        'crm.booking.create_approved'
      )
      AND p.payload IS DISTINCT FROM pg_catalog.jsonb_build_object('erased', true)
      -- An id is compared as the uuid it is (a client's capitals are the same id, and the twins store ids lower-cased); text that is no uuid names nothing, so the CASE never casts it.
      AND (CASE WHEN pg_catalog.lower(p.payload ->> 'conversationId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation c WHERE c.org_id = v_org AND c.id = (pg_catalog.lower(p.payload ->> 'conversationId'))::uuid)
                ELSE false END
        OR CASE WHEN pg_catalog.lower(p.payload ->> 'messageId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation_message m WHERE m.org_id = v_org AND m.id = (pg_catalog.lower(p.payload ->> 'messageId'))::uuid)
                ELSE false END
        OR CASE WHEN p.command = 'crm.booking.create_approved'
                     AND pg_catalog.lower(p.payload ->> 'partyId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (SELECT 1 FROM ludy_kernel.party pt WHERE pt.org_id = v_org AND pt.id = (pg_catalog.lower(p.payload ->> 'partyId'))::uuid AND pt.erased_at IS NULL)
                ELSE false END)
    FOR UPDATE OF p
  ), blanked AS (
    UPDATE ludy_kernel.proposal p
    SET payload = pg_catalog.jsonb_build_object('erased', true),
        status = CASE WHEN p.status = 'pending' THEN 'rejected' ELSE p.status END,
        decided_at = CASE WHEN p.status = 'pending' THEN pg_catalog.now() ELSE p.decided_at END,
        decided_by = CASE WHEN p.status = 'pending' THEN NULL ELSE p.decided_by END,
        decision_note = CASE
          WHEN p.status = 'pending' THEN CASE WHEN o.command = 'crm.booking.create_approved' THEN 'party erased' ELSE 'conversation erased' END
          WHEN p.decision_note IS NOT NULL THEN 'erased'
          ELSE NULL
        END
    FROM orphan o
    WHERE p.org_id = v_org AND p.id = o.id
    RETURNING p.id, o.was
  ), logged AS (
    INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail)
    SELECT v_org, v_actor, v_user, 'kernel.engage.proposal_erased', ludy_kernel.uuid_v7(), 'ok', 'kernel.proposal', b.id,
           pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(b.id::text, 'UTF8')), 'hex'),
           pg_catalog.jsonb_build_object('proposalId', b.id, 'was', b.was)
    FROM blanked b
    RETURNING 1
  )
  SELECT pg_catalog.count(*)::integer INTO v_n FROM logged;
  RETURN v_n;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.engage_proposal_erase_gone() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.engage_proposal_erase_gone() TO ludy_tenant;
