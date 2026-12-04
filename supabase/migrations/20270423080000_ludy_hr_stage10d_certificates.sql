-- SPDX-License-Identifier: AGPL-3.0-only
-- Stage 10D (#6408, S10-4): Employee training courses and mandatory certificate/license expiry tracking.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_hr.employee_certificate (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  category text NOT NULL DEFAULT 'other' CHECK (
    category IN (
      'safety_atld',
      'fire_pccc',
      'driver_forklift',
      'practicing_cpa',
      'food_hygiene',
      'training_course',
      'other'
    )
  ),
  title text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(title)) BETWEEN 1 AND 200),
  issuer text NULL CHECK (issuer IS NULL OR pg_catalog.length(pg_catalog.btrim(issuer)) BETWEEN 1 AND 200),
  certificate_no text NULL CHECK (certificate_no IS NULL OR pg_catalog.length(pg_catalog.btrim(certificate_no)) BETWEEN 1 AND 100),
  issued_on date NOT NULL,
  expires_on date NULL CHECK (expires_on IS NULL OR expires_on >= issued_on),
  renewal_reminder_days integer NOT NULL DEFAULT 30 CHECK (renewal_reminder_days BETWEEN 1 AND 365),
  note text NULL CHECK (note IS NULL OR pg_catalog.length(pg_catalog.btrim(note)) BETWEEN 1 AND 1000),
  status text NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'renewed', 'revoked')),
  renewed_from_id uuid NULL,
  revoked_at timestamptz NULL,
  revoked_by uuid NULL,
  revoke_reason text NULL CHECK (revoke_reason IS NULL OR pg_catalog.length(pg_catalog.btrim(revoke_reason)) BETWEEN 1 AND 500),
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT employee_certificate_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT employee_certificate_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id),
  CONSTRAINT employee_certificate_renewed_from_fk FOREIGN KEY (org_id, renewed_from_id)
    REFERENCES ludy_hr.employee_certificate (org_id, id),
  CONSTRAINT employee_certificate_revoke_ck CHECK (
    (status = 'revoked' AND revoked_at IS NOT NULL AND revoked_by IS NOT NULL)
    OR (status IN ('valid', 'renewed') AND revoked_at IS NULL AND revoked_by IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS employee_certificate_emp_idx
  ON ludy_hr.employee_certificate (org_id, employee_id, status, expires_on ASC, issued_on DESC);

CREATE INDEX IF NOT EXISTS employee_certificate_expiry_idx
  ON ludy_hr.employee_certificate (org_id, legal_entity_id, status, expires_on ASC)
  WHERE status = 'valid' AND expires_on IS NOT NULL;

CREATE INDEX IF NOT EXISTS employee_certificate_employee_fk_idx
  ON ludy_hr.employee_certificate (org_id, legal_entity_id, employee_id);

CREATE INDEX IF NOT EXISTS employee_certificate_renewed_from_idx
  ON ludy_hr.employee_certificate (org_id, renewed_from_id)
  WHERE renewed_from_id IS NOT NULL;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.employee_certificate;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT OR UPDATE ON ludy_hr.employee_certificate
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.employee_certificate ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.employee_certificate_write_guard()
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
  IF v_actor IS NOT NULL THEN
    IF v_actor IS DISTINCT FROM 'user' OR v_org IS DISTINCT FROM OLD.org_id OR v_user IS NULL THEN
      RAISE EXCEPTION 'HR_CERTIFICATE_USER_ONLY' USING ERRCODE = '42501';
    END IF;

    SELECT EXISTS (
      SELECT 1
        FROM ludy_kernel.tenant_member m
       WHERE m.org_id = OLD.org_id
         AND m.user_id = v_user
         AND m.role IN ('owner', 'admin')
    ) INTO v_is_admin;
    IF NOT v_is_admin THEN
      RAISE EXCEPTION 'HR_CERTIFICATE_ADMIN_ONLY' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.renewed_from_id IS DISTINCT FROM OLD.renewed_from_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_CERTIFICATE_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  -- No-op metadata touch (e.g., RLS matrix probe updating updated_at = updated_at).
  IF NEW.category IS NOT DISTINCT FROM OLD.category
     AND NEW.title IS NOT DISTINCT FROM OLD.title
     AND NEW.issuer IS NOT DISTINCT FROM OLD.issuer
     AND NEW.certificate_no IS NOT DISTINCT FROM OLD.certificate_no
     AND NEW.issued_on IS NOT DISTINCT FROM OLD.issued_on
     AND NEW.expires_on IS NOT DISTINCT FROM OLD.expires_on
     AND NEW.renewal_reminder_days IS NOT DISTINCT FROM OLD.renewal_reminder_days
     AND NEW.note IS NOT DISTINCT FROM OLD.note
     AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.revoked_at IS NOT DISTINCT FROM OLD.revoked_at
     AND NEW.revoked_by IS NOT DISTINCT FROM OLD.revoked_by
     AND NEW.revoke_reason IS NOT DISTINCT FROM OLD.revoke_reason THEN
    RETURN NEW;
  END IF;

  SELECT e.erased_at
    INTO v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id
     AND e.id = OLD.employee_id;

  IF v_emp_erased IS NOT NULL THEN
    IF NEW.category IS NOT DISTINCT FROM OLD.category
       AND NEW.issued_on IS NOT DISTINCT FROM OLD.issued_on
       AND NEW.expires_on IS NOT DISTINCT FROM OLD.expires_on
       AND NEW.renewal_reminder_days IS NOT DISTINCT FROM OLD.renewal_reminder_days
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.revoked_at IS NOT DISTINCT FROM OLD.revoked_at
       AND NEW.revoked_by IS NOT DISTINCT FROM OLD.revoked_by
       AND NEW.title IN (OLD.title, '[erased]')
       AND NEW.issuer IS NULL
       AND NEW.certificate_no IS NULL
       AND NEW.note IS NULL
       AND NEW.revoke_reason IS NULL
       AND (
         OLD.title <> '[erased]'
         OR OLD.issuer IS NOT NULL
         OR OLD.certificate_no IS NOT NULL
         OR OLD.note IS NOT NULL
         OR OLD.revoke_reason IS NOT NULL
       ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_CERTIFICATE_ERASE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  IF OLD.status <> 'valid' THEN
    RAISE EXCEPTION 'HR_CERTIFICATE_ALREADY_CLOSED' USING ERRCODE = '23514';
  END IF;

  IF NEW.status NOT IN ('valid', 'renewed', 'revoked') THEN
    RAISE EXCEPTION 'HR_CERTIFICATE_INVALID_TRANSITION' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.employee_certificate_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_employee_certificate_write_guard ON ludy_hr.employee_certificate;
CREATE TRIGGER z_employee_certificate_write_guard
  BEFORE UPDATE ON ludy_hr.employee_certificate
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.employee_certificate_write_guard();
ALTER TABLE ludy_hr.employee_certificate ENABLE ALWAYS TRIGGER z_employee_certificate_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.employee_certificate_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_CERTIFICATE_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.employee_certificate_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_employee_certificate_delete_guard ON ludy_hr.employee_certificate;
CREATE TRIGGER z_employee_certificate_delete_guard
  BEFORE DELETE ON ludy_hr.employee_certificate
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.employee_certificate_delete_guard();
ALTER TABLE ludy_hr.employee_certificate ENABLE ALWAYS TRIGGER z_employee_certificate_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.employee_certificate');
REVOKE ALL ON TABLE ludy_hr.employee_certificate FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.employee_certificate TO ludy_tenant;
GRANT UPDATE (
  category,
  title,
  issuer,
  certificate_no,
  issued_on,
  expires_on,
  renewal_reminder_days,
  note,
  status,
  revoked_at,
  revoked_by,
  revoke_reason,
  updated_at
) ON TABLE ludy_hr.employee_certificate TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.employee_certificate';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.employee_certificate AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS hr_certificate_select ON ludy_hr.employee_certificate';
  EXECUTE
    'CREATE POLICY hr_certificate_select ON ludy_hr.employee_certificate AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_certificate.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_certificate.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') AND ludy_hr.is_self_employee(org_id, employee_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_certificate_write_insert ON ludy_hr.employee_certificate';
  EXECUTE
    'CREATE POLICY hr_certificate_write_insert ON ludy_hr.employee_certificate AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS ('
    '  SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_certificate.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_certificate_write_update ON ludy_hr.employee_certificate';
  EXECUTE
    'CREATE POLICY hr_certificate_write_update ON ludy_hr.employee_certificate AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS ('
    '  SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_certificate.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS ('
    '  SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_certificate.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_certificate_write_delete ON ludy_hr.employee_certificate';
  EXECUTE
    'CREATE POLICY hr_certificate_write_delete ON ludy_hr.employee_certificate AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;
