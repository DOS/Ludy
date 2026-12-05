-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#6672, Stage 12C S12-3): candidate recruiting email delivery log via Email E1-E4.
-- Tracks interview_invite, rejection_thankyou, and offer_letter emails with owner/admin RLS,
-- le_scope, mcp_sealed_closed, member_vy_sealed_closed, PDPL candidate.erase scrubbing, and no-delete guard.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_hr.candidate_email_delivery (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  legal_entity_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  candidate_id uuid NOT NULL,
  opening_id uuid NULL,
  template_kind text NOT NULL CHECK (template_kind IN ('interview_invite', 'rejection_thankyou', 'offer_letter')),
  recipient_email text NULL CHECK (
    recipient_email IS NULL
    OR pg_catalog.length(pg_catalog.btrim(recipient_email)) BETWEEN 1 AND 320
  ),
  subject text NULL CHECK (
    subject IS NULL
    OR pg_catalog.length(pg_catalog.btrim(subject)) BETWEEN 1 AND 200
  ),
  body_preview text NULL CHECK (
    body_preview IS NULL
    OR pg_catalog.length(pg_catalog.btrim(body_preview)) BETWEEN 1 AND 8000
  ),
  include_booking_link boolean NOT NULL DEFAULT false,
  outbox_id uuid NULL,
  provider_message_id text NULL CHECK (
    provider_message_id IS NULL
    OR pg_catalog.length(pg_catalog.btrim(provider_message_id)) BETWEEN 1 AND 255
  ),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'delivered', 'bounced', 'suppressed', 'failed')),
  failure_reason text NULL CHECK (
    failure_reason IS NULL
    OR pg_catalog.length(pg_catalog.btrim(failure_reason)) BETWEEN 1 AND 500
  ),
  sent_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  sent_at timestamptz NULL,
  erased_at timestamptz NULL,
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT candidate_email_delivery_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT candidate_email_delivery_candidate_fk FOREIGN KEY (org_id, legal_entity_id, candidate_id)
    REFERENCES ludy_hr.candidate (org_id, legal_entity_id, id) ON DELETE RESTRICT,
  CONSTRAINT candidate_email_delivery_opening_fk FOREIGN KEY (org_id, legal_entity_id, opening_id)
    REFERENCES ludy_hr.job_opening (org_id, legal_entity_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS candidate_email_delivery_candidate_idx
  ON ludy_hr.candidate_email_delivery (org_id, legal_entity_id, candidate_id, created_at DESC);

CREATE INDEX IF NOT EXISTS candidate_email_delivery_opening_idx
  ON ludy_hr.candidate_email_delivery (org_id, legal_entity_id, opening_id)
  WHERE opening_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS candidate_email_delivery_entity_org_idx
  ON ludy_hr.candidate_email_delivery (legal_entity_id, org_id);

CREATE INDEX IF NOT EXISTS candidate_email_delivery_status_idx
  ON ludy_hr.candidate_email_delivery (org_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS candidate_email_delivery_outbox_idx
  ON ludy_hr.candidate_email_delivery (org_id, outbox_id)
  WHERE outbox_id IS NOT NULL;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.candidate_email_delivery;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.candidate_email_delivery
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.candidate_child_legal_entity_fill();
ALTER TABLE ludy_hr.candidate_email_delivery ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.candidate_email_delivery_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_is_admin boolean := false;
  v_cand_erased timestamptz;
BEGIN
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;

  IF v_actor = 'system'
     AND NULLIF(pg_catalog.current_setting('ludy.hr_candidate_email_settle', true), '') = OLD.org_id::text THEN
    IF NEW.org_id IS DISTINCT FROM OLD.org_id
       OR NEW.id IS DISTINCT FROM OLD.id
       OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
       OR NEW.candidate_id IS DISTINCT FROM OLD.candidate_id
       OR NEW.opening_id IS DISTINCT FROM OLD.opening_id
       OR NEW.template_kind IS DISTINCT FROM OLD.template_kind
       OR NEW.recipient_email IS DISTINCT FROM OLD.recipient_email
       OR NEW.subject IS DISTINCT FROM OLD.subject
       OR NEW.body_preview IS DISTINCT FROM OLD.body_preview
       OR NEW.include_booking_link IS DISTINCT FROM OLD.include_booking_link
       OR NEW.outbox_id IS DISTINCT FROM OLD.outbox_id
       OR NEW.sent_by IS DISTINCT FROM OLD.sent_by
       OR NEW.erased_at IS DISTINCT FROM OLD.erased_at
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'HR_CANDIDATE_EMAIL_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF v_actor IS DISTINCT FROM 'user' OR v_org IS NULL OR v_user IS NULL OR NEW.org_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'HR_CANDIDATE_EMAIL_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.candidate_id IS DISTINCT FROM OLD.candidate_id
     OR NEW.opening_id IS DISTINCT FROM OLD.opening_id
     OR NEW.template_kind IS DISTINCT FROM OLD.template_kind
     OR NEW.include_booking_link IS DISTINCT FROM OLD.include_booking_link
     OR NEW.outbox_id IS DISTINCT FROM OLD.outbox_id
     OR NEW.provider_message_id IS DISTINCT FROM OLD.provider_message_id
     OR NEW.status IS DISTINCT FROM OLD.status
     OR NEW.sent_by IS DISTINCT FROM OLD.sent_by
     OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_CANDIDATE_EMAIL_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = OLD.org_id
       AND m.user_id = v_user
       AND m.role IN ('owner', 'admin')
  ) INTO v_is_admin;

  IF NOT v_is_admin THEN
    RAISE EXCEPTION 'HR_CANDIDATE_EMAIL_ADMIN_ONLY' USING ERRCODE = '42501';
  END IF;

  -- Allow no-op updated_at sweeps (e.g. RLS matrix probes).
  IF NEW.recipient_email IS NOT DISTINCT FROM OLD.recipient_email
     AND NEW.subject IS NOT DISTINCT FROM OLD.subject
     AND NEW.body_preview IS NOT DISTINCT FROM OLD.body_preview
     AND NEW.failure_reason IS NOT DISTINCT FROM OLD.failure_reason
     AND NEW.erased_at IS NOT DISTINCT FROM OLD.erased_at THEN
    RETURN NEW;
  END IF;

  SELECT c.erased_at
    INTO v_cand_erased
    FROM ludy_hr.candidate c
   WHERE c.org_id = OLD.org_id
     AND c.id = OLD.candidate_id;

  -- PDPL erasure scrub: only clearing PII/content fields and stamping erased_at is permitted once candidate.erased_at is set.
  IF v_cand_erased IS NOT NULL THEN
    IF NEW.recipient_email IS NULL
       AND NEW.subject IS NULL
       AND NEW.body_preview IS NULL
       AND NEW.failure_reason IS NULL
       AND NEW.erased_at IS NOT NULL
       AND (
         OLD.erased_at IS NULL
         OR OLD.recipient_email IS NOT NULL
         OR OLD.subject IS NOT NULL
         OR OLD.body_preview IS NOT NULL
         OR OLD.failure_reason IS NOT NULL
       ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_CANDIDATE_EMAIL_ERASE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  RAISE EXCEPTION 'HR_CANDIDATE_EMAIL_LOG_IMMUTABLE' USING ERRCODE = '23514';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.candidate_email_delivery_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_candidate_email_delivery_write_guard ON ludy_hr.candidate_email_delivery;
CREATE TRIGGER z_candidate_email_delivery_write_guard
  BEFORE UPDATE ON ludy_hr.candidate_email_delivery
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.candidate_email_delivery_write_guard();
ALTER TABLE ludy_hr.candidate_email_delivery ENABLE ALWAYS TRIGGER z_candidate_email_delivery_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.candidate_email_delivery_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_CANDIDATE_EMAIL_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.candidate_email_delivery_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_candidate_email_delivery_delete_guard ON ludy_hr.candidate_email_delivery;
CREATE TRIGGER z_candidate_email_delivery_delete_guard
  BEFORE DELETE ON ludy_hr.candidate_email_delivery
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.candidate_email_delivery_delete_guard();
ALTER TABLE ludy_hr.candidate_email_delivery ENABLE ALWAYS TRIGGER z_candidate_email_delivery_delete_guard;

CREATE OR REPLACE FUNCTION ludy_hr.candidate_email_delivery_settle(
  p_org_id uuid,
  p_outbox_id uuid,
  p_status text,
  p_failure_reason text DEFAULT NULL,
  p_provider_message_id text DEFAULT NULL,
  p_now timestamptz DEFAULT pg_catalog.now()
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_updated integer := 0;
BEGIN
  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'HR_CANDIDATE_EMAIL_SYSTEM_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_status NOT IN ('sent', 'delivered', 'bounced', 'suppressed', 'failed') THEN
    RAISE EXCEPTION 'HR_CANDIDATE_EMAIL_INVALID_SETTLE_STATUS' USING ERRCODE = '23514';
  END IF;

  PERFORM pg_catalog.set_config('ludy.hr_candidate_email_settle', p_org_id::text, true);
  UPDATE ludy_hr.candidate_email_delivery
     SET status = CASE
           WHEN status = 'delivered' AND p_status = 'sent' THEN status
           ELSE p_status
         END,
         failure_reason = CASE
           WHEN erased_at IS NOT NULL OR p_status IN ('sent', 'delivered') THEN NULL
           ELSE NULLIF(pg_catalog.btrim(p_failure_reason), '')
         END,
         provider_message_id = CASE
           WHEN erased_at IS NOT NULL THEN NULL
           WHEN p_status IN ('sent', 'delivered') THEN COALESCE(NULLIF(pg_catalog.btrim(p_provider_message_id), ''), provider_message_id)
           ELSE provider_message_id
         END,
         sent_at = CASE
           WHEN p_status IN ('sent', 'delivered') THEN COALESCE(sent_at, p_now)
           ELSE sent_at
         END,
         updated_at = p_now
   WHERE org_id = p_org_id
     AND outbox_id = p_outbox_id
     AND status IN ('queued', 'sent', 'delivered');
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  PERFORM pg_catalog.set_config('ludy.hr_candidate_email_settle', '', true);
  RETURN v_updated > 0;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.candidate_email_delivery_settle(uuid, uuid, text, text, text, timestamptz)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.candidate_email_delivery_settle(uuid, uuid, text, text, text, timestamptz)
  TO ludy_worker;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.candidate_email_delivery');
REVOKE ALL ON TABLE ludy_hr.candidate_email_delivery FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.candidate_email_delivery FROM %I', r.rolname);
  END LOOP;
END $$;

GRANT SELECT, INSERT ON TABLE ludy_hr.candidate_email_delivery TO ludy_tenant;
GRANT UPDATE (
  recipient_email,
  subject,
  body_preview,
  failure_reason,
  erased_at,
  updated_at
) ON TABLE ludy_hr.candidate_email_delivery TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.candidate_email_delivery';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.candidate_email_delivery AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS hr_candidate_email_delivery_select ON ludy_hr.candidate_email_delivery';
  EXECUTE
    'CREATE POLICY hr_candidate_email_delivery_select ON ludy_hr.candidate_email_delivery AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND '
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = candidate_email_delivery.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS hr_candidate_email_delivery_insert ON ludy_hr.candidate_email_delivery';
  EXECUTE
    'CREATE POLICY hr_candidate_email_delivery_insert ON ludy_hr.candidate_email_delivery AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = candidate_email_delivery.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '  AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id())) '
    '  AND (sent_by IS NULL OR sent_by = (SELECT ludy_kernel.ctx_user_id())))';

  EXECUTE 'DROP POLICY IF EXISTS hr_candidate_email_delivery_update ON ludy_hr.candidate_email_delivery';
  EXECUTE
    'CREATE POLICY hr_candidate_email_delivery_update ON ludy_hr.candidate_email_delivery AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = candidate_email_delivery.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = candidate_email_delivery.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS hr_candidate_email_delivery_delete ON ludy_hr.candidate_email_delivery';
  EXECUTE
    'CREATE POLICY hr_candidate_email_delivery_delete ON ludy_hr.candidate_email_delivery AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.candidate_email_delivery';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.candidate_email_delivery AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.candidate_email_delivery';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.candidate_email_delivery AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';
END $$;
