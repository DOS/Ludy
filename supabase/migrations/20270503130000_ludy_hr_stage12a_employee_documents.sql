-- SPDX-License-Identifier: AGPL-3.0-only
-- HR Stage 12A (#6670, S12-1): Employee document vault & onboarding mandatory file checklist.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_hr.employee_document (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  legal_entity_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  employee_id uuid NOT NULL,
  uploaded_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  document_kind text NOT NULL CHECK (
    document_kind IN (
      'cccd_id',
      'degree_certificate',
      'health_check',
      'tax_commitment_08',
      'prior_decision',
      'other'
    )
  ),
  title text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(title)) BETWEEN 1 AND 200),
  file_id uuid NULL,
  issuer text NULL CHECK (issuer IS NULL OR pg_catalog.length(pg_catalog.btrim(issuer)) BETWEEN 1 AND 200),
  issued_on date NULL,
  expires_on date NULL CHECK (expires_on IS NULL OR issued_on IS NULL OR expires_on >= issued_on),
  status text NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'pending_review', 'expired', 'revoked')),
  notes text NULL CHECK (notes IS NULL OR pg_catalog.length(pg_catalog.btrim(notes)) BETWEEN 1 AND 1000),
  reviewed_by uuid NULL,
  reviewed_at timestamptz NULL,
  erased_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT employee_document_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT employee_document_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id)
);

CREATE INDEX IF NOT EXISTS employee_document_emp_idx
  ON ludy_hr.employee_document (org_id, employee_id, document_kind, status, expires_on ASC);

CREATE INDEX IF NOT EXISTS employee_document_entity_idx
  ON ludy_hr.employee_document (org_id, legal_entity_id, status, expires_on ASC);

CREATE INDEX IF NOT EXISTS employee_document_employee_fk_idx
  ON ludy_hr.employee_document (org_id, legal_entity_id, employee_id);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.employee_document;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT OR UPDATE ON ludy_hr.employee_document
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.employee_document ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.employee_document_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_role text;
  v_emp_status text;
  v_emp_erased timestamptz;
BEGIN
  IF v_actor IS NOT NULL THEN
    IF v_actor IS DISTINCT FROM 'user' OR v_org IS DISTINCT FROM OLD.org_id OR v_user IS NULL THEN
      RAISE EXCEPTION 'HR_DOCUMENT_USER_ONLY' USING ERRCODE = '42501';
    END IF;

    SELECT m.role
      INTO v_role
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = OLD.org_id
       AND m.user_id = v_user;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.uploaded_by IS DISTINCT FROM OLD.uploaded_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_DOCUMENT_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  -- Allow no-op updated_at sweeps (e.g. RLS matrix probes).
  IF NEW.document_kind IS NOT DISTINCT FROM OLD.document_kind
     AND NEW.title IS NOT DISTINCT FROM OLD.title
     AND NEW.file_id IS NOT DISTINCT FROM OLD.file_id
     AND NEW.issuer IS NOT DISTINCT FROM OLD.issuer
     AND NEW.issued_on IS NOT DISTINCT FROM OLD.issued_on
     AND NEW.expires_on IS NOT DISTINCT FROM OLD.expires_on
     AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.notes IS NOT DISTINCT FROM OLD.notes
     AND NEW.reviewed_by IS NOT DISTINCT FROM OLD.reviewed_by
     AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at
     AND NEW.erased_at IS NOT DISTINCT FROM OLD.erased_at THEN
    RETURN NEW;
  END IF;

  IF OLD.erased_at IS NOT NULL THEN
    RAISE EXCEPTION 'HR_DOCUMENT_ERASE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  SELECT e.status, e.erased_at
    INTO v_emp_status, v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id
     AND e.id = OLD.employee_id;

  IF v_emp_erased IS NOT NULL THEN
    IF (v_actor IS NULL OR v_role IN ('owner', 'admin'))
       AND NEW.erased_at IS NOT NULL
       AND NEW.status = 'revoked'
       AND NEW.title = '[Đã xóa PDPL]'
       AND NEW.file_id IS NULL
       AND NEW.issuer IS NULL
       AND NEW.notes IS NULL
       AND NEW.document_kind IS NOT DISTINCT FROM OLD.document_kind
       AND NEW.issued_on IS NOT DISTINCT FROM OLD.issued_on
       AND NEW.expires_on IS NOT DISTINCT FROM OLD.expires_on
       AND NEW.reviewed_by IS NOT DISTINCT FROM OLD.reviewed_by
       AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_DOCUMENT_ERASE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  IF NEW.erased_at IS NOT NULL THEN
    RAISE EXCEPTION 'HR_DOCUMENT_ERASE_REQUIRES_EMPLOYEE_ERASE' USING ERRCODE = '23514';
  END IF;

  IF v_actor IS NULL OR v_role IN ('owner', 'admin') THEN
    RETURN NEW;
  END IF;

  IF v_role = 'member' AND ludy_hr.is_self_employee(OLD.org_id, OLD.employee_id) THEN
    IF v_emp_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'HR_DOCUMENT_EMPLOYEE_INACTIVE' USING ERRCODE = '42501';
    END IF;
    IF OLD.status <> 'pending_review'
       OR NEW.status NOT IN ('pending_review', 'revoked')
       OR NEW.reviewed_by IS NOT NULL
       OR NEW.reviewed_at IS NOT NULL THEN
      RAISE EXCEPTION 'HR_DOCUMENT_SELF_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'HR_DOCUMENT_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.employee_document_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_employee_document_write_guard ON ludy_hr.employee_document;
CREATE TRIGGER z_employee_document_write_guard
  BEFORE UPDATE ON ludy_hr.employee_document
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.employee_document_write_guard();
ALTER TABLE ludy_hr.employee_document ENABLE ALWAYS TRIGGER z_employee_document_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.employee_document_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_DOCUMENT_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.employee_document_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_employee_document_delete_guard ON ludy_hr.employee_document;
CREATE TRIGGER z_employee_document_delete_guard
  BEFORE DELETE ON ludy_hr.employee_document
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.employee_document_delete_guard();
ALTER TABLE ludy_hr.employee_document ENABLE ALWAYS TRIGGER z_employee_document_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.employee_document');
REVOKE ALL ON TABLE ludy_hr.employee_document FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.employee_document TO ludy_tenant;
GRANT UPDATE (
  document_kind,
  title,
  file_id,
  issuer,
  issued_on,
  expires_on,
  status,
  notes,
  reviewed_by,
  reviewed_at,
  erased_at,
  updated_at
) ON TABLE ludy_hr.employee_document TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.employee_document';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.employee_document AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS hr_employee_document_select ON ludy_hr.employee_document';
  EXECUTE
    'CREATE POLICY hr_employee_document_select ON ludy_hr.employee_document AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_document.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_document.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') AND ludy_hr.is_self_employee(org_id, employee_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_employee_document_insert ON ludy_hr.employee_document';
  EXECUTE
    'CREATE POLICY hr_employee_document_insert ON ludy_hr.employee_document AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND erased_at IS NULL '
    '  AND ('
    '    EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_document.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '    OR ('
    '      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_document.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') '
    '      AND ludy_hr.is_self_employee(org_id, employee_id) '
    '      AND status = ''pending_review'' '
    '      AND reviewed_by IS NULL '
    '      AND reviewed_at IS NULL '
    '      AND (uploaded_by IS NULL OR uploaded_by = (SELECT ludy_kernel.ctx_user_id())) '
    '      AND EXISTS (SELECT 1 FROM ludy_hr.payroll_employee e WHERE e.org_id = employee_document.org_id AND e.id = employee_document.employee_id AND e.status = ''active'' AND e.erased_at IS NULL)'
    '    )'
    '  ))';

  EXECUTE 'DROP POLICY IF EXISTS hr_employee_document_update ON ludy_hr.employee_document';
  EXECUTE
    'CREATE POLICY hr_employee_document_update ON ludy_hr.employee_document AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_document.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_document.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') AND ludy_hr.is_self_employee(org_id, employee_id) AND status = ''pending_review'' AND erased_at IS NULL)'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_document.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_document.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') AND ludy_hr.is_self_employee(org_id, employee_id) AND status IN (''pending_review'', ''revoked'') AND reviewed_by IS NULL AND reviewed_at IS NULL AND erased_at IS NULL)'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_employee_document_delete ON ludy_hr.employee_document';
  EXECUTE
    'CREATE POLICY hr_employee_document_delete ON ludy_hr.employee_document AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.employee_document';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.employee_document AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.employee_document';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.employee_document AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';
END $$;
