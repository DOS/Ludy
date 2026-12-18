-- SPDX-License-Identifier: AGPL-3.0-only
-- Campaign reply attribution, Uy opt-out suppression approval policy, erasure sweep,
-- Dy auto-draft guard, and two-stage worker queues (#9834):
--   1. Add nullable `campaign_id` and `campaign_mail_message_id` to `ludy_kernel.conversation`
--      with partial indexes and column UPDATE grant to `ludy_tenant` (no cross-schema FK per ADR-0031).
--   2. Create pg-boss queues `email-campaign-reply-eval` (egress none) and `email-campaign-reply-ai` (egress provider:ai).
--   3. Restate `ludy_kernel.approval_command_policy`, `ludy_kernel.approval_command_live`, and
--      `ludy_kernel.engage_proposal_erase_gone` whole from 20270601190000 adding `email.reply.suppress_approved`.
--   4. Restate `ludy_kernel.conversation_draft_due` whole from 20270516080000 skipping threads
--      with a pending, approved, or executed `email.reply.suppress_approved` proposal.
-- Concurrent indexes on `mail_message` and `proposal` live in 20270601220001_ludy_kernel_campaign_replies_idx.sql.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Campaign attribution columns on ludy_kernel.conversation
-- ---------------------------------------------------------------------------

ALTER TABLE ludy_kernel.conversation
  ADD COLUMN IF NOT EXISTS campaign_id uuid,
  ADD COLUMN IF NOT EXISTS campaign_mail_message_id uuid;

CREATE INDEX IF NOT EXISTS conversation_campaign_idx
  ON ludy_kernel.conversation (org_id, campaign_id, last_message_at DESC)
  WHERE campaign_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS conversation_campaign_mail_msg_idx
  ON ludy_kernel.conversation (org_id, campaign_mail_message_id)
  WHERE campaign_mail_message_id IS NOT NULL;

GRANT UPDATE (campaign_id, campaign_mail_message_id) ON ludy_kernel.conversation TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 2. pg-boss queues for two-stage campaign reply opt-out triage
-- ---------------------------------------------------------------------------

SELECT ludy_jobs.create_queue('email-campaign-reply-eval', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
SELECT ludy_jobs.create_queue('email-campaign-reply-ai', '{"policy":"stately","deadLetter":"kernel-job.dlq"}'::jsonb);

-- ---------------------------------------------------------------------------
-- 4. Approval policy, liveness, and PDPL erasure sweep for email.reply.suppress_approved
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_kernel.approval_command_policy(p_command text, OUT roles text[], OUT permission text, OUT four_eyes boolean, OUT ledger boolean)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  WITH kind AS (
    SELECT p_command IN ('finance.purchase.record', 'finance.journal.reverse', 'finance.voucher.record',
                         'finance.journal_voucher.record', 'finance.closing.record', 'finance.depreciation.record', 'finance.stock.close_period',
                         'finance.stock.count_confirm', 'finance.payroll_posting.record', 'finance.payroll_payment.record',
                         'finance.marketplace_settlement.record', 'finance.marketplace_payout.record', 'finance.marketplace_fee_clearing.record',
                         'finance.supplier_payment.settle.record') AS is_ledger,
           p_command IN ('ads.write.enable', 'ads.account.enable_write', 'ads.cap.set', 'ads.autoboost.enable', 'ads.launches.unblock', 'ads.campaign.launch',
                         'ads.object.resume', 'ads.budget.raise', 'ads.schedule.extend') AS is_ads,
           p_command IN ('finance.einvoice.issue', 'finance.supplier_payment.record') AS is_einvoice,
           p_command IN ('kernel.conversation.reply_approved', 'kernel.conversation.reply_privately_approved', 'kernel.conversation.hide_approved',
                         'kernel.conversation.follow_up_approved', 'kernel.conversation.request_info_approved', 'kernel.party.fill_contact_approved', 'kernel.zalo.broadcast_send_approved',
                         'crm.quote.send_approved', 'crm.quote.accept_approved', 'crm.event_type.create_approved',
                         'crm.booking.create_approved', 'crm.booking.move_approved', 'crm.booking.cancel_approved',
                         'crm.booking.rebook_invite_approved', 'crm.booking.zns_remind_approved', 'crm.order.zns_notify_approved', 'crm.whatsapp.template_send_approved', 'crm.order.shipment_create_approved',
                         'crm.sales_order.deliver_approved', 'crm.sales_order.cancel_approved',
                         'social.post.submit_approved', 'social.variant.schedule_approved', 'social.occasion.pack_apply_approved',
                         'email.campaign.schedule_approved', 'email.contact.invite_approved', 'email.reply.suppress_approved',
                         'ads.launch.stop_approved', 'ads.pause_all_approved', 'ads.object.pause_approved', 'ads.object.archive_approved',
                         'ads.budget.lower_approved', 'ads.schedule.shorten_approved', 'ads.manage.cancel_approved') AS is_engage
  )
  SELECT CASE WHEN k.is_ledger OR k.is_ads OR k.is_einvoice OR k.is_engage THEN ARRAY['owner', 'admin']::text[] ELSE ARRAY[]::text[] END,
         CASE WHEN k.is_ledger THEN 'finance.proposal.approve' END,
         true,
         k.is_ledger
  FROM kind k
$$;
REVOKE ALL ON FUNCTION ludy_kernel.approval_command_policy(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_kernel.approval_command_live(p_command text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT p_command IN ('ads.write.enable', 'ads.account.enable_write', 'ads.cap.set', 'ads.autoboost.enable', 'ads.launches.unblock', 'ads.campaign.launch', 'ads.object.resume', 'ads.budget.raise',
                       'ads.schedule.extend', 'finance.einvoice.issue', 'finance.supplier_payment.record',
                       'kernel.conversation.reply_approved', 'kernel.conversation.reply_privately_approved', 'kernel.conversation.hide_approved',
                       'kernel.conversation.follow_up_approved', 'kernel.conversation.request_info_approved', 'kernel.party.fill_contact_approved', 'kernel.zalo.broadcast_send_approved',
                       'crm.quote.send_approved', 'crm.quote.accept_approved', 'crm.event_type.create_approved',
                       'crm.booking.create_approved', 'crm.booking.move_approved', 'crm.booking.cancel_approved',
                       'crm.booking.rebook_invite_approved', 'crm.booking.zns_remind_approved', 'crm.order.zns_notify_approved', 'crm.whatsapp.template_send_approved', 'crm.order.shipment_create_approved',
                       'crm.sales_order.deliver_approved', 'crm.sales_order.cancel_approved',
                       'social.post.submit_approved', 'social.variant.schedule_approved', 'social.occasion.pack_apply_approved',
                       'email.campaign.schedule_approved', 'email.contact.invite_approved', 'email.reply.suppress_approved',
                       'ads.launch.stop_approved', 'ads.pause_all_approved', 'ads.object.pause_approved', 'ads.object.archive_approved',
                       'ads.budget.lower_approved', 'ads.schedule.shorten_approved', 'ads.manage.cancel_approved')
$$;
REVOKE ALL ON FUNCTION ludy_kernel.approval_command_live(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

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
  IF NOT (v_actor = 'system'
          OR (v_actor = 'user' AND v_user IS NOT NULL
              AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin')))) THEN
    RAISE EXCEPTION 'ENGAGE_ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  WITH orphan AS (
    SELECT p.id, p.status AS was, p.command,
           (CASE WHEN p.command IN ('crm.booking.create_approved', 'email.contact.invite_approved', 'kernel.party.fill_contact_approved')
                      AND pg_catalog.lower(p.payload ->> 'partyId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                 THEN NOT EXISTS (SELECT 1 FROM ludy_kernel.party pt WHERE pt.org_id = v_org AND pt.id = (pg_catalog.lower(p.payload ->> 'partyId'))::uuid AND pt.erased_at IS NULL)
                 WHEN p.command = 'email.reply.suppress_approved'
                      AND pg_catalog.lower(p.payload ->> 'conversationId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                 THEN EXISTS (
                   SELECT 1
                   FROM ludy_kernel.conversation c
                   LEFT JOIN ludy_kernel.conversation_identity ci ON ci.org_id = c.org_id AND ci.id = c.identity_id
                   LEFT JOIN ludy_kernel.party pt0 ON pt0.org_id = c.org_id AND pt0.id = c.party_id
                   LEFT JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                   WHERE c.org_id = v_org
                     AND c.id = (pg_catalog.lower(p.payload ->> 'conversationId'))::uuid
                     AND (ci.erased_at IS NOT NULL OR pt.erased_at IS NOT NULL)
                 )
                 ELSE false END) AS party_gone
    FROM ludy_kernel.proposal p
    WHERE p.org_id = v_org
      AND p.command IN (
        'kernel.conversation.reply_approved',
        'kernel.conversation.reply_privately_approved',
        'kernel.conversation.hide_approved',
        'kernel.conversation.follow_up_approved',
        'kernel.conversation.request_info_approved',
        'kernel.party.fill_contact_approved',
        'crm.quote.accept_approved',
        'crm.booking.create_approved',
        'crm.booking.rebook_invite_approved',
        'crm.whatsapp.template_send_approved',
        'email.contact.invite_approved',
        'email.reply.suppress_approved'
      )
      AND p.payload IS DISTINCT FROM pg_catalog.jsonb_build_object('erased', true)
      AND (CASE WHEN pg_catalog.lower(p.payload ->> 'conversationId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation c WHERE c.org_id = v_org AND c.id = (pg_catalog.lower(p.payload ->> 'conversationId'))::uuid)
                ELSE false END
        OR CASE WHEN pg_catalog.lower(p.payload ->> 'messageId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation_message m WHERE m.org_id = v_org AND m.id = (pg_catalog.lower(p.payload ->> 'messageId'))::uuid)
                ELSE false END
        OR CASE WHEN p.command IN ('crm.booking.create_approved', 'email.contact.invite_approved', 'kernel.party.fill_contact_approved')
                     AND pg_catalog.lower(p.payload ->> 'partyId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (SELECT 1 FROM ludy_kernel.party pt WHERE pt.org_id = v_org AND pt.id = (pg_catalog.lower(p.payload ->> 'partyId'))::uuid AND pt.erased_at IS NULL)
                ELSE false END
        OR CASE WHEN p.command = 'crm.booking.rebook_invite_approved'
                     AND pg_catalog.lower(p.payload ->> 'bookingId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (
                  SELECT 1
                  FROM ludy_crm.booking b
                  LEFT JOIN ludy_kernel.party pt ON pt.org_id = b.org_id AND pt.id = b.party_id
                  WHERE b.org_id = v_org
                    AND b.id = (pg_catalog.lower(p.payload ->> 'bookingId'))::uuid
                    AND b.email IS NOT NULL
                    AND (b.party_id IS NULL OR pt.erased_at IS NULL)
                )
                ELSE false END
        OR CASE WHEN p.command = 'crm.whatsapp.template_send_approved'
                     AND pg_catalog.lower(p.payload ->> 'bookingId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (
                  SELECT 1
                  FROM ludy_crm.booking b
                  INNER JOIN ludy_kernel.party pt0 ON pt0.org_id = b.org_id AND pt0.id = b.party_id
                  INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                  WHERE b.org_id = v_org
                    AND b.id = (pg_catalog.lower(p.payload ->> 'bookingId'))::uuid
                    AND pt.erased_at IS NULL
                )
                ELSE false END
        OR CASE WHEN p.command = 'crm.whatsapp.template_send_approved'
                     AND pg_catalog.lower(p.payload ->> 'orderId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (
                  SELECT 1
                  FROM ludy_crm.sales_order o
                  INNER JOIN ludy_kernel.party pt0 ON pt0.org_id = o.org_id AND pt0.id = o.party_id
                  INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                  WHERE o.org_id = v_org
                    AND o.id = (pg_catalog.lower(p.payload ->> 'orderId'))::uuid
                    AND pt.erased_at IS NULL
                )
                ELSE false END
        OR CASE WHEN p.command = 'email.reply.suppress_approved'
                     AND pg_catalog.lower(p.payload ->> 'conversationId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN EXISTS (
                  SELECT 1
                  FROM ludy_kernel.conversation c
                  LEFT JOIN ludy_kernel.conversation_identity ci ON ci.org_id = c.org_id AND ci.id = c.identity_id
                  LEFT JOIN ludy_kernel.party pt0 ON pt0.org_id = c.org_id AND pt0.id = c.party_id
                  LEFT JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                  WHERE c.org_id = v_org
                    AND c.id = (pg_catalog.lower(p.payload ->> 'conversationId'))::uuid
                    AND (ci.erased_at IS NOT NULL OR pt.erased_at IS NOT NULL)
                )
                ELSE false END)
    FOR UPDATE OF p
  ), blanked AS (
    UPDATE ludy_kernel.proposal p
    SET payload = pg_catalog.jsonb_build_object('erased', true),
        status = CASE WHEN p.status = 'pending' THEN 'rejected' ELSE p.status END,
        decided_at = CASE WHEN p.status = 'pending' THEN pg_catalog.now() ELSE p.decided_at END,
        decided_by = CASE WHEN p.status = 'pending' THEN NULL ELSE p.decided_by END,
        decision_note = CASE
          WHEN p.status = 'pending' THEN CASE
            WHEN o.command IN ('crm.booking.create_approved', 'email.contact.invite_approved') THEN 'party erased'
            WHEN o.command = 'kernel.party.fill_contact_approved' THEN CASE WHEN o.party_gone THEN 'party erased' ELSE 'conversation erased' END
            WHEN o.command = 'crm.booking.rebook_invite_approved' THEN 'booking erased'
            WHEN o.command = 'crm.whatsapp.template_send_approved' THEN 'party erased'
            WHEN o.command = 'email.reply.suppress_approved' THEN CASE WHEN o.party_gone THEN 'party erased' ELSE 'conversation erased' END
            ELSE 'conversation erased'
          END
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

-- ---------------------------------------------------------------------------
-- 5. Skip opt-out campaign reply threads in Dy automatic reply drafting (#9834)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_draft_due(p_limit integer)
RETURNS TABLE (org_id uuid, conversation_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CONVERSATION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT c.org_id, c.id
  FROM ludy_kernel.conversation c
  JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
  JOIN ludy_kernel.channel_connection ch
    ON ch.org_id = c.org_id
   AND ch.id = c.channel_connection_id
   AND ch.status = 'active'
   AND ch.provider <> 'bio_inquiry'
  LEFT JOIN ludy_kernel.conversation_setting s ON s.org_id = c.org_id
  WHERE c.status = 'new' AND c.kind <> 'lead' AND c.last_seq >= 1 AND COALESCE(s.auto_draft, true)
    AND c.last_inbound_at > pg_catalog.now() - pg_catalog.make_interval(hours => 48)
    AND c.last_inbound_at < pg_catalog.now() - pg_catalog.make_interval(secs => 20)
    AND (c.reply_window_until IS NULL OR c.reply_window_until > pg_catalog.now())
    AND (SELECT pg_catalog.count(*) FROM ludy_kernel.conversation_draft a
         WHERE a.org_id = c.org_id AND a.conversation_id = c.id AND a.source = 'auto' AND a.created_at > pg_catalog.now() - pg_catalog.make_interval(hours => 1)) < 3
    AND COALESCE((
      SELECT m.direction = 'in' AND m.platform_removed_at IS NULL
      FROM ludy_kernel.conversation_message m
      WHERE m.org_id = c.org_id AND m.conversation_id = c.id AND NOT m.is_auto_reply
      ORDER BY m.seq DESC
      LIMIT 1
    ), false)
    AND NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation_draft d
                    WHERE d.org_id = c.org_id AND d.conversation_id = c.id AND (d.state IN ('requested', 'live') OR d.basis_seq >= c.last_seq))
    AND NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.proposal p
      WHERE p.org_id = c.org_id
        AND p.command = 'email.reply.suppress_approved'
        AND p.status IN ('pending', 'approved', 'executed')
        AND p.payload ->> 'conversationId' = c.id::text
    )
  ORDER BY c.last_inbound_at, c.id
  LIMIT LEAST(GREATEST(p_limit, 1), 100);
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.conversation_draft_due(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_draft_due(integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_draft_due(integer) TO ludy_worker;
