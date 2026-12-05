-- SPDX-License-Identifier: AGPL-3.0-only
-- Stage 11D (#6516, S11-4): Employee recognition, peer kudos, spot-bonus payroll links,
-- and Vietnam Labor Code 2019 Arts. 122-126 labor discipline & expungement records.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_hr.employee_recognition_discipline (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  entry_kind text NOT NULL CHECK (entry_kind IN ('recognition', 'kudos', 'discipline')),
  discipline_form text NULL CHECK (
    discipline_form IS NULL
    OR discipline_form IN ('khien_trach', 'keo_dai_nang_luong', 'cach_chuc', 'sa_thai')
  ),
  title text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(title)) BETWEEN 1 AND 200),
  summary text NULL CHECK (summary IS NULL OR pg_catalog.length(pg_catalog.btrim(summary)) BETWEEN 1 AND 2000),
  spot_bonus_amount numeric(14, 2) NULL CHECK (spot_bonus_amount IS NULL OR spot_bonus_amount > 0),
  payroll_adjustment_id uuid NULL,
  adjustment_month text NULL CHECK (adjustment_month IS NULL OR adjustment_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  issued_on date NOT NULL,
  hearing_held_on date NULL,
  hearing_reference text NULL CHECK (
    hearing_reference IS NULL OR pg_catalog.length(pg_catalog.btrim(hearing_reference)) BETWEEN 1 AND 200
  ),
  expunged_after_on date NULL,
  expunged_at timestamptz NULL,
  expunged_by uuid NULL,
  revoked_at timestamptz NULL,
  revoked_by uuid NULL,
  revoke_reason text NULL CHECK (
    revoke_reason IS NULL OR pg_catalog.length(pg_catalog.btrim(revoke_reason)) BETWEEN 1 AND 500
  ),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expunged', 'revoked')),
  recorded_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT employee_recognition_discipline_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT employee_recognition_discipline_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id),
  CONSTRAINT employee_recognition_discipline_payroll_adj_fk FOREIGN KEY (org_id, payroll_adjustment_id)
    REFERENCES ludy_hr.payroll_adjustment_item (org_id, id),
  CONSTRAINT employee_recognition_discipline_form_ck CHECK (
    (entry_kind = 'discipline' AND discipline_form IS NOT NULL)
    OR (entry_kind IN ('recognition', 'kudos') AND discipline_form IS NULL)
  ),
  CONSTRAINT employee_recognition_discipline_bonus_ck CHECK (
    (spot_bonus_amount IS NULL OR entry_kind IN ('recognition', 'kudos'))
    AND (adjustment_month IS NULL OR entry_kind IN ('recognition', 'kudos'))
    AND (
      payroll_adjustment_id IS NULL
      OR (entry_kind IN ('recognition', 'kudos') AND spot_bonus_amount IS NOT NULL AND adjustment_month IS NOT NULL)
    )
  ),
  CONSTRAINT employee_recognition_discipline_dates_ck CHECK (
    (hearing_held_on IS NULL OR (entry_kind = 'discipline' AND hearing_held_on <= issued_on))
    AND (hearing_reference IS NULL OR entry_kind = 'discipline')
    AND (expunged_after_on IS NULL OR (entry_kind = 'discipline' AND expunged_after_on >= issued_on))
  ),
  CONSTRAINT employee_recognition_discipline_status_ck CHECK (
    (
      status = 'expunged'
      AND entry_kind = 'discipline'
      AND (discipline_form IS NULL OR discipline_form <> 'sa_thai')
      AND expunged_at IS NOT NULL
      AND revoked_at IS NULL
    )
    OR (
      status = 'revoked'
      AND revoked_at IS NOT NULL
      AND expunged_at IS NULL
    )
    OR (
      status = 'active'
      AND expunged_at IS NULL
      AND revoked_at IS NULL
    )
  )
);

CREATE INDEX IF NOT EXISTS employee_recognition_discipline_emp_idx
  ON ludy_hr.employee_recognition_discipline (org_id, employee_id, entry_kind, issued_on DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS employee_recognition_discipline_employee_fk_idx
  ON ludy_hr.employee_recognition_discipline (org_id, legal_entity_id, employee_id);

CREATE INDEX IF NOT EXISTS employee_recognition_discipline_expunge_idx
  ON ludy_hr.employee_recognition_discipline (org_id, legal_entity_id, expunged_after_on ASC)
  WHERE entry_kind = 'discipline' AND status = 'active' AND expunged_after_on IS NOT NULL;

CREATE INDEX IF NOT EXISTS employee_recognition_discipline_kudos_idx
  ON ludy_hr.employee_recognition_discipline (org_id, issued_on DESC, created_at DESC)
  WHERE entry_kind = 'kudos' AND status = 'active';

CREATE INDEX IF NOT EXISTS employee_recognition_discipline_adj_fk_idx
  ON ludy_hr.employee_recognition_discipline (org_id, payroll_adjustment_id)
  WHERE payroll_adjustment_id IS NOT NULL;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.employee_recognition_discipline;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT OR UPDATE ON ludy_hr.employee_recognition_discipline
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.employee_recognition_discipline ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.employee_recognition_discipline_insert_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_emp_le uuid;
  v_erased_at timestamptz;
  v_adj_emp uuid;
  v_adj_le uuid;
  v_adj_month text;
  v_adj_kind text;
  v_adj_amount numeric(14,2);
BEGIN
  SELECT e.legal_entity_id, e.erased_at
    INTO v_emp_le, v_erased_at
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = NEW.org_id
     AND e.id = NEW.employee_id;
  IF NOT FOUND OR v_erased_at IS NOT NULL THEN
    RAISE EXCEPTION 'HR_RECOG_DISC_EMPLOYEE_MISSING_OR_ERASED' USING ERRCODE = '42501';
  END IF;
  IF v_emp_le IS DISTINCT FROM NEW.legal_entity_id THEN
    RAISE EXCEPTION 'HR_RECOG_DISC_ENTITY_MISMATCH' USING ERRCODE = '42501';
  END IF;

  IF NEW.payroll_adjustment_id IS NOT NULL THEN
    SELECT a.employee_id, a.legal_entity_id, a.month, a.kind, a.amount
      INTO v_adj_emp, v_adj_le, v_adj_month, v_adj_kind, v_adj_amount
      FROM ludy_hr.payroll_adjustment_item a
     WHERE a.org_id = NEW.org_id
       AND a.id = NEW.payroll_adjustment_id;
    IF NOT FOUND
       OR v_adj_emp IS DISTINCT FROM NEW.employee_id
       OR v_adj_le IS DISTINCT FROM NEW.legal_entity_id
       OR v_adj_month IS DISTINCT FROM NEW.adjustment_month
       OR v_adj_kind IS DISTINCT FROM 'retro_pay'
       OR v_adj_amount IS DISTINCT FROM NEW.spot_bonus_amount THEN
      RAISE EXCEPTION 'HR_RECOG_DISC_PAYROLL_ADJ_MISMATCH' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.employee_recognition_discipline_insert_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS c_employee_recognition_discipline_insert_guard ON ludy_hr.employee_recognition_discipline;
CREATE TRIGGER c_employee_recognition_discipline_insert_guard
  AFTER INSERT ON ludy_hr.employee_recognition_discipline
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.employee_recognition_discipline_insert_guard();
ALTER TABLE ludy_hr.employee_recognition_discipline ENABLE ALWAYS TRIGGER c_employee_recognition_discipline_insert_guard;

CREATE OR REPLACE FUNCTION ludy_hr.employee_recognition_discipline_write_guard()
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
  v_adj_emp uuid;
  v_adj_le uuid;
  v_adj_month text;
  v_adj_kind text;
  v_adj_amount numeric(14,2);
BEGIN
  IF v_actor IS NOT NULL THEN
    IF v_actor IS DISTINCT FROM 'user' OR v_org IS DISTINCT FROM OLD.org_id OR v_user IS NULL THEN
      RAISE EXCEPTION 'HR_RECOG_DISC_USER_ONLY' USING ERRCODE = '42501';
    END IF;

    SELECT EXISTS (
      SELECT 1
        FROM ludy_kernel.tenant_member m
       WHERE m.org_id = OLD.org_id
         AND m.user_id = v_user
         AND m.role IN ('owner', 'admin')
    ) INTO v_is_admin;
    IF NOT v_is_admin THEN
      RAISE EXCEPTION 'HR_RECOG_DISC_ADMIN_ONLY' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.entry_kind IS DISTINCT FROM OLD.entry_kind
     OR NEW.discipline_form IS DISTINCT FROM OLD.discipline_form
     OR NEW.issued_on IS DISTINCT FROM OLD.issued_on
     OR NEW.recorded_by IS DISTINCT FROM OLD.recorded_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_RECOG_DISC_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  -- No-op metadata touch (e.g., RLS matrix probe updating updated_at = updated_at).
  IF NEW.title IS NOT DISTINCT FROM OLD.title
     AND NEW.summary IS NOT DISTINCT FROM OLD.summary
     AND NEW.spot_bonus_amount IS NOT DISTINCT FROM OLD.spot_bonus_amount
     AND NEW.payroll_adjustment_id IS NOT DISTINCT FROM OLD.payroll_adjustment_id
     AND NEW.adjustment_month IS NOT DISTINCT FROM OLD.adjustment_month
     AND NEW.hearing_held_on IS NOT DISTINCT FROM OLD.hearing_held_on
     AND NEW.hearing_reference IS NOT DISTINCT FROM OLD.hearing_reference
     AND NEW.expunged_after_on IS NOT DISTINCT FROM OLD.expunged_after_on
     AND NEW.expunged_at IS NOT DISTINCT FROM OLD.expunged_at
     AND NEW.expunged_by IS NOT DISTINCT FROM OLD.expunged_by
     AND NEW.revoked_at IS NOT DISTINCT FROM OLD.revoked_at
     AND NEW.revoked_by IS NOT DISTINCT FROM OLD.revoked_by
     AND NEW.revoke_reason IS NOT DISTINCT FROM OLD.revoke_reason
     AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;

  SELECT e.erased_at
    INTO v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id
     AND e.id = OLD.employee_id;

  IF v_emp_erased IS NOT NULL THEN
    IF NEW.spot_bonus_amount IS NOT DISTINCT FROM OLD.spot_bonus_amount
       AND NEW.payroll_adjustment_id IS NOT DISTINCT FROM OLD.payroll_adjustment_id
       AND NEW.adjustment_month IS NOT DISTINCT FROM OLD.adjustment_month
       AND NEW.hearing_held_on IS NOT DISTINCT FROM OLD.hearing_held_on
       AND NEW.expunged_after_on IS NOT DISTINCT FROM OLD.expunged_after_on
       AND NEW.expunged_at IS NOT DISTINCT FROM OLD.expunged_at
       AND NEW.expunged_by IS NOT DISTINCT FROM OLD.expunged_by
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.revoked_at IS NOT DISTINCT FROM OLD.revoked_at
       AND NEW.revoked_by IS NOT DISTINCT FROM OLD.revoked_by
       AND NEW.title IN (OLD.title, '[erased]')
       AND NEW.summary IS NULL
       AND NEW.hearing_reference IS NULL
       AND NEW.revoke_reason IS NULL
       AND (
         OLD.title <> '[erased]'
         OR OLD.summary IS NOT NULL
         OR OLD.hearing_reference IS NOT NULL
         OR OLD.revoke_reason IS NOT NULL
       ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_RECOG_DISC_ERASE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  IF OLD.status <> 'active' THEN
    RAISE EXCEPTION 'HR_RECOG_DISC_ALREADY_CLOSED' USING ERRCODE = '23514';
  END IF;

  IF NEW.status NOT IN ('active', 'expunged', 'revoked') THEN
    RAISE EXCEPTION 'HR_RECOG_DISC_INVALID_TRANSITION' USING ERRCODE = '23514';
  END IF;

  IF NEW.status = 'expunged' THEN
    IF OLD.entry_kind <> 'discipline'
       OR OLD.discipline_form = 'sa_thai'
       OR NEW.expunged_at IS NULL
       OR NEW.expunged_by IS NULL THEN
      RAISE EXCEPTION 'HR_RECOG_DISC_INVALID_EXPUNGEMENT' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.status = 'revoked' THEN
    IF NEW.revoked_at IS NULL OR NEW.revoked_by IS NULL THEN
      RAISE EXCEPTION 'HR_RECOG_DISC_INVALID_REVOKE' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF OLD.payroll_adjustment_id IS NOT NULL
     AND (
       NEW.payroll_adjustment_id IS DISTINCT FROM OLD.payroll_adjustment_id
       OR NEW.spot_bonus_amount IS DISTINCT FROM OLD.spot_bonus_amount
       OR NEW.adjustment_month IS DISTINCT FROM OLD.adjustment_month
     ) THEN
    RAISE EXCEPTION 'HR_RECOG_DISC_BONUS_LOCKED' USING ERRCODE = '23514';
  END IF;

  IF NEW.payroll_adjustment_id IS NOT NULL AND OLD.payroll_adjustment_id IS NULL THEN
    SELECT a.employee_id, a.legal_entity_id, a.month, a.kind, a.amount
      INTO v_adj_emp, v_adj_le, v_adj_month, v_adj_kind, v_adj_amount
      FROM ludy_hr.payroll_adjustment_item a
     WHERE a.org_id = OLD.org_id
       AND a.id = NEW.payroll_adjustment_id;
    IF NOT FOUND
       OR v_adj_emp IS DISTINCT FROM OLD.employee_id
       OR v_adj_le IS DISTINCT FROM OLD.legal_entity_id
       OR v_adj_month IS DISTINCT FROM NEW.adjustment_month
       OR v_adj_kind IS DISTINCT FROM 'retro_pay'
       OR v_adj_amount IS DISTINCT FROM NEW.spot_bonus_amount THEN
      RAISE EXCEPTION 'HR_RECOG_DISC_PAYROLL_ADJ_MISMATCH' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.employee_recognition_discipline_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_employee_recognition_discipline_write_guard ON ludy_hr.employee_recognition_discipline;
CREATE TRIGGER z_employee_recognition_discipline_write_guard
  BEFORE UPDATE ON ludy_hr.employee_recognition_discipline
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.employee_recognition_discipline_write_guard();
ALTER TABLE ludy_hr.employee_recognition_discipline ENABLE ALWAYS TRIGGER z_employee_recognition_discipline_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.employee_recognition_discipline_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_RECOG_DISC_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.employee_recognition_discipline_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_employee_recognition_discipline_delete_guard ON ludy_hr.employee_recognition_discipline;
CREATE TRIGGER z_employee_recognition_discipline_delete_guard
  BEFORE DELETE ON ludy_hr.employee_recognition_discipline
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.employee_recognition_discipline_delete_guard();
ALTER TABLE ludy_hr.employee_recognition_discipline ENABLE ALWAYS TRIGGER z_employee_recognition_discipline_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.employee_recognition_discipline');
REVOKE ALL ON TABLE ludy_hr.employee_recognition_discipline FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.employee_recognition_discipline TO ludy_tenant;
GRANT UPDATE (
  title,
  summary,
  spot_bonus_amount,
  payroll_adjustment_id,
  adjustment_month,
  hearing_held_on,
  hearing_reference,
  expunged_after_on,
  expunged_at,
  expunged_by,
  revoked_at,
  revoked_by,
  revoke_reason,
  status,
  updated_at
) ON TABLE ludy_hr.employee_recognition_discipline TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.employee_recognition_discipline';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.employee_recognition_discipline AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS hr_recog_disc_select ON ludy_hr.employee_recognition_discipline';
  EXECUTE
    'CREATE POLICY hr_recog_disc_select ON ludy_hr.employee_recognition_discipline AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_recognition_discipline.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_recognition_discipline.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') AND ('
    '    ludy_hr.is_self_employee(org_id, employee_id)'
    '    OR (entry_kind = ''kudos'' AND status = ''active'')'
    '  ))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_recog_disc_insert ON ludy_hr.employee_recognition_discipline';
  EXECUTE
    'CREATE POLICY hr_recog_disc_insert ON ludy_hr.employee_recognition_discipline AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND (recorded_by IS NULL OR recorded_by = (SELECT ludy_kernel.ctx_user_id())) '
    '  AND status = ''active'' '
    '  AND expunged_at IS NULL AND expunged_by IS NULL '
    '  AND revoked_at IS NULL AND revoked_by IS NULL '
    '  AND ('
    '    EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_recognition_discipline.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '    OR ('
    '      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_recognition_discipline.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') '
    '      AND entry_kind = ''kudos'' '
    '      AND spot_bonus_amount IS NULL '
    '      AND payroll_adjustment_id IS NULL '
    '      AND adjustment_month IS NULL '
    '      AND NOT ludy_hr.is_self_employee(org_id, employee_id)'
    '    )'
    '  ))';

  EXECUTE 'DROP POLICY IF EXISTS hr_recog_disc_update ON ludy_hr.employee_recognition_discipline';
  EXECUTE
    'CREATE POLICY hr_recog_disc_update ON ludy_hr.employee_recognition_discipline AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS ('
    '  SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_recognition_discipline.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS ('
    '  SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_recognition_discipline.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_recog_disc_delete ON ludy_hr.employee_recognition_discipline';
  EXECUTE
    'CREATE POLICY hr_recog_disc_delete ON ludy_hr.employee_recognition_discipline AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.employee_recognition_discipline';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.employee_recognition_discipline AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.employee_recognition_discipline';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.employee_recognition_discipline AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';
END $$;
