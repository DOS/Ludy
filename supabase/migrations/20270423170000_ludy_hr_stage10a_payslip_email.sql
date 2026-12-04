-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#2539, Stage 10A S10-1): link-only PDPL-safe payslip and 03/TNCN notification email delivery log.
-- Zero salary/money/PIT/BHXH/bank columns; tracks queued/sent/failed/skipped_no_email per (org_id, run_id, employee_id).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_hr.payslip_email_delivery (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  run_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  notice_kind text NOT NULL DEFAULT 'payslip' CHECK (notice_kind IN ('payslip', 'tax_03_tncn')),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed', 'skipped_no_email')),
  mail_message_id uuid NULL,
  recipient_hint text NULL CHECK (
    recipient_hint IS NULL
    OR pg_catalog.length(pg_catalog.btrim(recipient_hint)) BETWEEN 1 AND 255
  ),
  provider_message_id text NULL CHECK (
    provider_message_id IS NULL
    OR pg_catalog.length(pg_catalog.btrim(provider_message_id)) BETWEEN 1 AND 255
  ),
  error_code text NULL CHECK (
    error_code IS NULL
    OR pg_catalog.length(pg_catalog.btrim(error_code)) BETWEEN 1 AND 128
  ),
  queued_at timestamptz NULL DEFAULT pg_catalog.now(),
  sent_at timestamptz NULL,
  failed_at timestamptz NULL,
  sent_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT payslip_email_delivery_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT payslip_email_delivery_run_fk FOREIGN KEY (org_id, legal_entity_id, run_id)
    REFERENCES ludy_hr.payroll_run (org_id, legal_entity_id, id),
  CONSTRAINT payslip_email_delivery_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id),
  CONSTRAINT payslip_email_delivery_run_emp_uq UNIQUE (org_id, run_id, employee_id)
);

CREATE INDEX IF NOT EXISTS payslip_email_delivery_run_idx
  ON ludy_hr.payslip_email_delivery (org_id, run_id, status);

CREATE INDEX IF NOT EXISTS payslip_email_delivery_emp_idx
  ON ludy_hr.payslip_email_delivery (org_id, employee_id, created_at DESC);

CREATE INDEX IF NOT EXISTS payslip_email_delivery_run_fk_idx
  ON ludy_hr.payslip_email_delivery (org_id, legal_entity_id, run_id);

CREATE INDEX IF NOT EXISTS payslip_email_delivery_emp_fk_idx
  ON ludy_hr.payslip_email_delivery (org_id, legal_entity_id, employee_id);

CREATE INDEX IF NOT EXISTS payslip_email_delivery_mail_idx
  ON ludy_hr.payslip_email_delivery (org_id, mail_message_id)
  WHERE mail_message_id IS NOT NULL;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.payslip_email_delivery;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT OR UPDATE ON ludy_hr.payslip_email_delivery
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.payslip_email_delivery ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.payslip_email_delivery_write_guard()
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
  v_emp_erased timestamptz;
BEGIN
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;

  IF v_actor = 'system'
     AND NULLIF(pg_catalog.current_setting('ludy.hr_payslip_email_settle', true), '') = OLD.org_id::text THEN
    IF NEW.org_id IS DISTINCT FROM OLD.org_id
       OR NEW.id IS DISTINCT FROM OLD.id
       OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
       OR NEW.run_id IS DISTINCT FROM OLD.run_id
       OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
       OR NEW.notice_kind IS DISTINCT FROM OLD.notice_kind
       OR NEW.recipient_hint IS DISTINCT FROM OLD.recipient_hint
       OR NEW.sent_by IS DISTINCT FROM OLD.sent_by
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'HR_PAYSLIP_EMAIL_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF v_actor IS DISTINCT FROM 'user' OR v_org IS NULL OR v_user IS NULL THEN
    RAISE EXCEPTION 'HR_PAYSLIP_EMAIL_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.run_id IS DISTINCT FROM OLD.run_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_PAYSLIP_EMAIL_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = OLD.org_id
       AND m.user_id = v_user
       AND m.role IN ('owner', 'admin')
  ) INTO v_is_admin;

  IF NOT v_is_admin THEN
    RAISE EXCEPTION 'HR_PAYSLIP_EMAIL_ADMIN_ONLY' USING ERRCODE = '42501';
  END IF;

  -- Allow no-op updated_at sweeps (e.g. RLS matrix probes).
  IF NEW.notice_kind IS NOT DISTINCT FROM OLD.notice_kind
     AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.mail_message_id IS NOT DISTINCT FROM OLD.mail_message_id
     AND NEW.recipient_hint IS NOT DISTINCT FROM OLD.recipient_hint
     AND NEW.provider_message_id IS NOT DISTINCT FROM OLD.provider_message_id
     AND NEW.error_code IS NOT DISTINCT FROM OLD.error_code
     AND NEW.queued_at IS NOT DISTINCT FROM OLD.queued_at
     AND NEW.sent_at IS NOT DISTINCT FROM OLD.sent_at
     AND NEW.failed_at IS NOT DISTINCT FROM OLD.failed_at
     AND NEW.sent_by IS NOT DISTINCT FROM OLD.sent_by THEN
    RETURN NEW;
  END IF;

  SELECT e.erased_at
    INTO v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id
     AND e.id = OLD.employee_id;

  -- PDPL erasure scrub: only clearing masked/provider/error metadata is permitted once employee is erased.
  IF v_emp_erased IS NOT NULL THEN
    IF NEW.notice_kind IS NOT DISTINCT FROM OLD.notice_kind
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.mail_message_id IS NOT DISTINCT FROM OLD.mail_message_id
       AND NEW.queued_at IS NOT DISTINCT FROM OLD.queued_at
       AND NEW.sent_at IS NOT DISTINCT FROM OLD.sent_at
       AND NEW.failed_at IS NOT DISTINCT FROM OLD.failed_at
       AND NEW.sent_by IS NOT DISTINCT FROM OLD.sent_by
       AND NEW.recipient_hint IS NULL
       AND NEW.provider_message_id IS NULL
       AND NEW.error_code IS NULL
       AND (OLD.recipient_hint IS NOT NULL OR OLD.provider_message_id IS NOT NULL OR OLD.error_code IS NOT NULL) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_PAYSLIP_EMAIL_ERASE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  IF OLD.status = 'sent' THEN
    RAISE EXCEPTION 'HR_PAYSLIP_EMAIL_SENT_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.payslip_email_delivery_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_payslip_email_delivery_write_guard ON ludy_hr.payslip_email_delivery;
CREATE TRIGGER z_payslip_email_delivery_write_guard
  BEFORE UPDATE ON ludy_hr.payslip_email_delivery
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.payslip_email_delivery_write_guard();
ALTER TABLE ludy_hr.payslip_email_delivery ENABLE ALWAYS TRIGGER z_payslip_email_delivery_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.payslip_email_delivery_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_PAYSLIP_EMAIL_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.payslip_email_delivery_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_payslip_email_delivery_delete_guard ON ludy_hr.payslip_email_delivery;
CREATE TRIGGER z_payslip_email_delivery_delete_guard
  BEFORE DELETE ON ludy_hr.payslip_email_delivery
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.payslip_email_delivery_delete_guard();
ALTER TABLE ludy_hr.payslip_email_delivery ENABLE ALWAYS TRIGGER z_payslip_email_delivery_delete_guard;

CREATE OR REPLACE FUNCTION ludy_hr.payslip_email_delivery_settle(
  p_org_id uuid,
  p_mail_message_id uuid,
  p_status text,
  p_error_code text DEFAULT NULL,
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
    RAISE EXCEPTION 'HR_PAYSLIP_EMAIL_SYSTEM_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_status NOT IN ('sent', 'failed') THEN
    RAISE EXCEPTION 'HR_PAYSLIP_EMAIL_INVALID_SETTLE_STATUS' USING ERRCODE = '23514';
  END IF;

  PERFORM pg_catalog.set_config('ludy.hr_payslip_email_settle', p_org_id::text, true);
  UPDATE ludy_hr.payslip_email_delivery
     SET status = p_status,
         error_code = CASE WHEN p_status = 'sent' THEN NULL ELSE NULLIF(pg_catalog.btrim(p_error_code), '') END,
         provider_message_id = CASE WHEN p_status = 'sent' THEN COALESCE(NULLIF(pg_catalog.btrim(p_provider_message_id), ''), provider_message_id) ELSE provider_message_id END,
         sent_at = CASE WHEN p_status = 'sent' THEN COALESCE(sent_at, p_now) ELSE sent_at END,
         failed_at = CASE WHEN p_status = 'failed' THEN p_now ELSE NULL END,
         updated_at = p_now
   WHERE org_id = p_org_id
     AND mail_message_id = p_mail_message_id
     AND status IN ('queued', 'sent');
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  PERFORM pg_catalog.set_config('ludy.hr_payslip_email_settle', '', true);
  RETURN v_updated > 0;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.payslip_email_delivery_settle(uuid, uuid, text, text, text, timestamptz) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.payslip_email_delivery_settle(uuid, uuid, text, text, text, timestamptz) TO ludy_worker;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.payslip_email_delivery');
REVOKE ALL ON TABLE ludy_hr.payslip_email_delivery FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.payslip_email_delivery TO ludy_tenant;
GRANT UPDATE (
  notice_kind,
  status,
  mail_message_id,
  recipient_hint,
  provider_message_id,
  error_code,
  queued_at,
  sent_at,
  failed_at,
  sent_by,
  updated_at
) ON TABLE ludy_hr.payslip_email_delivery TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.payslip_email_delivery';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.payslip_email_delivery AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS hr_payslip_email_select ON ludy_hr.payslip_email_delivery';
  EXECUTE
    'CREATE POLICY hr_payslip_email_select ON ludy_hr.payslip_email_delivery AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = payslip_email_delivery.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = payslip_email_delivery.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') AND ludy_hr.is_self_employee(org_id, employee_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_payslip_email_insert ON ludy_hr.payslip_email_delivery';
  EXECUTE
    'CREATE POLICY hr_payslip_email_insert ON ludy_hr.payslip_email_delivery AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = payslip_email_delivery.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '  AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id())) '
    '  AND (sent_by IS NULL OR sent_by = (SELECT ludy_kernel.ctx_user_id())))';

  EXECUTE 'DROP POLICY IF EXISTS hr_payslip_email_update ON ludy_hr.payslip_email_delivery';
  EXECUTE
    'CREATE POLICY hr_payslip_email_update ON ludy_hr.payslip_email_delivery AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = payslip_email_delivery.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = payslip_email_delivery.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS hr_payslip_email_delete ON ludy_hr.payslip_email_delivery';
  EXECUTE
    'CREATE POLICY hr_payslip_email_delete ON ludy_hr.payslip_email_delivery AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.payslip_email_delivery';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.payslip_email_delivery AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.payslip_email_delivery';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.payslip_email_delivery AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';
END $$;
