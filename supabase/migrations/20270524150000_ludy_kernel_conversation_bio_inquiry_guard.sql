-- SPDX-License-Identifier: AGPL-3.0-only
-- Defense-in-depth guard for bio_inquiry conversations (#8164, follow-up to #8160 / #8163).
-- A visitor types the phone number and name on a public bio page, so a thread on a bio_inquiry
-- channel must never be marked verified or inherit a customer link from a tenant/worker write:
--   1. Idempotent pre-trigger sweep ensures any straggler bio_inquiry row from the rolling-deploy
--      window has sender_unverified = true and no un-audited party_id.
--   2. BEFORE INSERT OR UPDATE trigger `bio_inquiry_guard` (named after `agent_write_guard` and
--      before `party_linked_by_stamp`):
--      - INSERT on a bio_inquiry channel always forces sender_unverified = true, party_id = NULL,
--        party_linked_by = NULL (rolling-deploy safe, never drops inquiries).
--      - UPDATE on a bio_inquiry channel refuses clearing sender_unverified to false
--        (BIO_INQUIRY_SENDER_UNVERIFIED).
--      - UPDATE setting a non-null party_id on a bio_inquiry channel (or moving a linked thread onto
--        a bio_inquiry channel) is allowed only for a real human user in the row's own org sealed
--        context (actor = 'user', kind IS NULL, party_linked_by = 'person', i.e.
--        kernel.conversation.link_contact) or an unsealed superuser/table-owner maintenance session;
--        system, agent, cross-org, briefing, legacy-GUC, advisory-locked, and raw tenant writes
--        are refused with BIO_INQUIRY_PARTY_LINK_FORBIDDEN. Clearing party_id stays open.
SET LOCAL lock_timeout = '2s';

UPDATE ludy_kernel.conversation c
SET sender_unverified = true
FROM ludy_kernel.channel_connection ch
WHERE ch.org_id = c.org_id
  AND ch.id = c.channel_connection_id
  AND ch.provider = 'bio_inquiry'
  AND c.sender_unverified = false;

UPDATE ludy_kernel.conversation c
SET party_id = NULL
FROM ludy_kernel.channel_connection ch
WHERE ch.org_id = c.org_id
  AND ch.id = c.channel_connection_id
  AND ch.provider = 'bio_inquiry'
  AND c.party_id IS NOT NULL
  AND (
    c.party_linked_by IS DISTINCT FROM 'person'
    OR NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.audit_event a
      WHERE a.org_id = c.org_id
        AND a.occurred_at >= '2026-12-06'
        AND a.command = 'kernel.conversation.link_contact'
        AND a.outcome = 'ok'
        AND a.target_id = c.id
    )
  );

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_bio_inquiry_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_is_bio boolean;
  v_ctx jsonb;
  v_pid int;
BEGIN
  -- Fast path: updates on already-unverified threads that do not change org, channel, party, or
  -- party_linked_by skip the channel_connection lookup. Verified threads perform a single PK lookup
  -- on channel_connection (org_id, id) so no bio_inquiry row can ever stay verified.
  IF TG_OP = 'UPDATE'
     AND NEW.sender_unverified = true
     AND NEW.org_id IS NOT DISTINCT FROM OLD.org_id
     AND NEW.channel_connection_id IS NOT DISTINCT FROM OLD.channel_connection_id
     AND NEW.party_id IS NOT DISTINCT FROM OLD.party_id
     AND NEW.party_linked_by IS NOT DISTINCT FROM OLD.party_linked_by THEN
    RETURN NEW;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM ludy_kernel.channel_connection ch
    WHERE ch.org_id = NEW.org_id
      AND ch.id = NEW.channel_connection_id
      AND ch.provider = 'bio_inquiry'
  ) INTO v_is_bio;

  IF NOT COALESCE(v_is_bio, false) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.sender_unverified := true;
    NEW.party_id := NULL;
    NEW.party_linked_by := NULL;
    RETURN NEW;
  END IF;

  IF NEW.sender_unverified IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'BIO_INQUIRY_SENDER_UNVERIFIED' USING ERRCODE = '42501';
  END IF;

  IF NEW.party_id IS NOT NULL
     AND (
       NEW.party_id IS DISTINCT FROM OLD.party_id
       OR NEW.party_linked_by IS DISTINCT FROM OLD.party_linked_by
       OR NEW.channel_connection_id IS DISTINCT FROM OLD.channel_connection_id
       OR NEW.org_id IS DISTINCT FROM OLD.org_id
     ) THEN
    v_ctx := ludy_kernel.ctx_verified();
    IF v_ctx IS NULL THEN
      v_pid := pg_catalog.pg_backend_pid();
      IF nullif(pg_catalog.current_setting('ludy.org_id', true), '') IS NOT NULL
         OR nullif(pg_catalog.current_setting('ludy.user_id', true), '') IS NOT NULL
         OR EXISTS (
           SELECT 1 FROM pg_catalog.pg_locks l
           WHERE l.locktype = 'advisory'
             AND l.classid = 1280656473::oid
             AND l.objid = v_pid::oid
             AND l.objsubid = 2
             AND l.pid = v_pid
             AND l.granted
         )
         OR NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_roles r
           WHERE r.rolname = SESSION_USER
             AND (
               r.rolsuper
               OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
             )
         ) THEN
        RAISE EXCEPTION 'BIO_INQUIRY_PARTY_LINK_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    ELSE
      IF v_ctx ->> 'actor' IS DISTINCT FROM 'user'
         OR (v_ctx ->> 'org')::uuid IS DISTINCT FROM OLD.org_id
         OR NEW.org_id IS DISTINCT FROM OLD.org_id
         OR (v_ctx ->> 'kind') IS NOT NULL
         OR NEW.party_linked_by IS DISTINCT FROM 'person' THEN
        RAISE EXCEPTION 'BIO_INQUIRY_PARTY_LINK_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.conversation_bio_inquiry_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_bio_inquiry_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS bio_inquiry_guard ON ludy_kernel.conversation;
CREATE TRIGGER bio_inquiry_guard
  BEFORE INSERT OR UPDATE ON ludy_kernel.conversation
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.conversation_bio_inquiry_guard();
ALTER TABLE ludy_kernel.conversation ENABLE ALWAYS TRIGGER bio_inquiry_guard;
