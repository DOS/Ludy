-- SPDX-License-Identifier: AGPL-3.0-only
-- Stage 47 S47-1 (#13210): Extend employee_certificate with training, skills, mandatory flags,
-- org-scoped evidence file_id FK, Global non-VN categories, PDPL erasure updates, and content-free
-- renewal reminder snapshot helper. Zero new tenant tables; zero shared-core changes.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_hr.employee_certificate
  ADD COLUMN IF NOT EXISTS record_kind text NOT NULL DEFAULT 'certificate',
  ADD COLUMN IF NOT EXISTS skill_area text NULL,
  ADD COLUMN IF NOT EXISTS proficiency_level text NULL,
  ADD COLUMN IF NOT EXISTS training_hours numeric(7,2) NULL,
  ADD COLUMN IF NOT EXISTS completion_status text NOT NULL DEFAULT 'completed',
  ADD COLUMN IF NOT EXISTS is_mandatory boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS file_id uuid NULL;

-- Expand category check constraint to add Global non-VN categories alongside VN categories.
DO $$
DECLARE
  v_conname text;
BEGIN
  FOR v_conname IN
    SELECT c.conname
      FROM pg_catalog.pg_constraint c
     WHERE c.conrelid = 'ludy_hr.employee_certificate'::regclass
       AND c.contype = 'c'
       AND c.conname <> 'employee_certificate_category_ck'
       AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%safety_atld%'
  LOOP
    EXECUTE pg_catalog.format(
      'ALTER TABLE ludy_hr.employee_certificate DROP CONSTRAINT IF EXISTS %I',
      v_conname
    );
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.employee_certificate'::regclass
       AND conname = 'employee_certificate_category_ck'
  ) THEN
    ALTER TABLE ludy_hr.employee_certificate
      ADD CONSTRAINT employee_certificate_category_ck CHECK (
        category IN (
          'safety_atld',
          'fire_pccc',
          'driver_forklift',
          'practicing_cpa',
          'food_hygiene',
          'training_course',
          'ehs_safety',
          'data_privacy',
          'anti_harassment',
          'professional_license',
          'other'
        )
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.employee_certificate'::regclass
       AND conname = 'employee_certificate_record_kind_ck'
  ) THEN
    ALTER TABLE ludy_hr.employee_certificate
      ADD CONSTRAINT employee_certificate_record_kind_ck CHECK (
        record_kind IN ('certificate', 'training', 'skill')
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.employee_certificate'::regclass
       AND conname = 'employee_certificate_skill_area_ck'
  ) THEN
    ALTER TABLE ludy_hr.employee_certificate
      ADD CONSTRAINT employee_certificate_skill_area_ck CHECK (
        skill_area IS NULL OR pg_catalog.length(pg_catalog.btrim(skill_area)) BETWEEN 1 AND 120
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.employee_certificate'::regclass
       AND conname = 'employee_certificate_proficiency_level_ck'
  ) THEN
    ALTER TABLE ludy_hr.employee_certificate
      ADD CONSTRAINT employee_certificate_proficiency_level_ck CHECK (
        proficiency_level IS NULL OR proficiency_level IN ('beginner', 'intermediate', 'proficient', 'expert')
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.employee_certificate'::regclass
       AND conname = 'employee_certificate_training_hours_ck'
  ) THEN
    ALTER TABLE ludy_hr.employee_certificate
      ADD CONSTRAINT employee_certificate_training_hours_ck CHECK (
        training_hours IS NULL OR (training_hours >= 0 AND training_hours <= 10000)
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.employee_certificate'::regclass
       AND conname = 'employee_certificate_completion_status_ck'
  ) THEN
    ALTER TABLE ludy_hr.employee_certificate
      ADD CONSTRAINT employee_certificate_completion_status_ck CHECK (
        completion_status IN ('enrolled', 'in_progress', 'completed')
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.employee_certificate'::regclass
       AND conname = 'employee_certificate_file_fk'
  ) THEN
    ALTER TABLE ludy_hr.employee_certificate
      ADD CONSTRAINT employee_certificate_file_fk FOREIGN KEY (org_id, file_id)
      REFERENCES ludy_kernel.file (org_id, id) NOT VALID;
  END IF;
END $$;

ALTER TABLE ludy_hr.employee_certificate
  VALIDATE CONSTRAINT employee_certificate_category_ck;
ALTER TABLE ludy_hr.employee_certificate
  VALIDATE CONSTRAINT employee_certificate_record_kind_ck;
ALTER TABLE ludy_hr.employee_certificate
  VALIDATE CONSTRAINT employee_certificate_skill_area_ck;
ALTER TABLE ludy_hr.employee_certificate
  VALIDATE CONSTRAINT employee_certificate_proficiency_level_ck;
ALTER TABLE ludy_hr.employee_certificate
  VALIDATE CONSTRAINT employee_certificate_training_hours_ck;
ALTER TABLE ludy_hr.employee_certificate
  VALIDATE CONSTRAINT employee_certificate_completion_status_ck;
ALTER TABLE ludy_hr.employee_certificate
  VALIDATE CONSTRAINT employee_certificate_file_fk;

CREATE INDEX IF NOT EXISTS employee_certificate_file_fk_idx
  ON ludy_hr.employee_certificate (org_id, file_id)
  WHERE file_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS employee_certificate_matrix_idx
  ON ludy_hr.employee_certificate (org_id, legal_entity_id, record_kind, is_mandatory, status);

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
     AND NEW.revoke_reason IS NOT DISTINCT FROM OLD.revoke_reason
     AND NEW.record_kind IS NOT DISTINCT FROM OLD.record_kind
     AND NEW.skill_area IS NOT DISTINCT FROM OLD.skill_area
     AND NEW.proficiency_level IS NOT DISTINCT FROM OLD.proficiency_level
     AND NEW.training_hours IS NOT DISTINCT FROM OLD.training_hours
     AND NEW.completion_status IS NOT DISTINCT FROM OLD.completion_status
     AND NEW.is_mandatory IS NOT DISTINCT FROM OLD.is_mandatory
     AND NEW.file_id IS NOT DISTINCT FROM OLD.file_id THEN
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
       AND NEW.record_kind IS NOT DISTINCT FROM OLD.record_kind
       AND NEW.proficiency_level IS NOT DISTINCT FROM OLD.proficiency_level
       AND NEW.training_hours IS NOT DISTINCT FROM OLD.training_hours
       AND NEW.completion_status IS NOT DISTINCT FROM OLD.completion_status
       AND NEW.is_mandatory IS NOT DISTINCT FROM OLD.is_mandatory
       AND NEW.title IN (OLD.title, '[erased]')
       AND NEW.issuer IS NULL
       AND NEW.certificate_no IS NULL
       AND NEW.note IS NULL
       AND NEW.revoke_reason IS NULL
       AND NEW.skill_area IS NULL
       AND NEW.file_id IS NULL
       AND (
         OLD.title <> '[erased]'
         OR OLD.issuer IS NOT NULL
         OR OLD.certificate_no IS NOT NULL
         OR OLD.note IS NOT NULL
         OR OLD.revoke_reason IS NOT NULL
         OR OLD.skill_area IS NOT NULL
         OR OLD.file_id IS NOT NULL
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
  record_kind,
  skill_area,
  proficiency_level,
  training_hours,
  completion_status,
  is_mandatory,
  file_id,
  updated_at
) ON TABLE ludy_hr.employee_certificate TO ludy_tenant;

-- Keyset-paginated due-org discovery for certificate/training renewal reminder sweep.
-- Includes orgs with no linked employee logins so owners/admins still receive renewal notices.
CREATE OR REPLACE FUNCTION ludy_hr.certificate_renewal_due_orgs(
  p_limit integer DEFAULT 200,
  p_after_org_id uuid DEFAULT NULL
)
RETURNS TABLE (org_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_org_id() IS NOT NULL
     OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'HR_CERTIFICATE_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT t.org_id
    FROM ludy_kernel.tenant t
   WHERE t.status = 'active'
     AND NOT ('hr' = ANY (COALESCE(t.apps_off, ARRAY[]::text[])))
     AND (p_after_org_id IS NULL OR t.org_id > p_after_org_id)
     AND EXISTS (
       SELECT 1
         FROM ludy_hr.employee_certificate c
         JOIN ludy_hr.payroll_employee e
           ON e.org_id = c.org_id
          AND e.id = c.employee_id
        WHERE c.org_id = t.org_id
          AND c.status = 'valid'
          AND c.completion_status = 'completed'
          AND c.expires_on IS NOT NULL
          AND c.expires_on <= (CURRENT_DATE + c.renewal_reminder_days + 1)
          AND e.erased_at IS NULL
          AND e.status = 'active'
     )
   ORDER BY t.org_id ASC
   LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 500));
END $$;

REVOKE ALL ON FUNCTION ludy_hr.certificate_renewal_due_orgs(integer, uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
      FROM pg_catalog.pg_roles
     WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
        OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_hr.certificate_renewal_due_orgs(integer, uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION ludy_hr.certificate_renewal_due_orgs(integer, uuid) TO ludy_worker;

-- Strictly non-sensitive, PII-free single-org snapshot for certificate renewal reminders.
-- Omits display_name, title, issuer, certificate_no, note, skill_area, file_id, and revoke_reason.
CREATE OR REPLACE FUNCTION ludy_hr.certificate_renewal_snapshot(p_as_of_date date)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_hr.chat_system();
  v_status text;
  v_apps_off text[];
  v_pack text;
  v_country text;
BEGIN
  IF p_as_of_date IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT t.status, t.apps_off, t.localization_pack, t.country_code
    INTO v_status, v_apps_off, v_pack, v_country
    FROM ludy_kernel.tenant t
   WHERE t.org_id = v_org;

  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR ('hr' = ANY (COALESCE(v_apps_off, ARRAY[]::text[]))) THEN
    RETURN NULL;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'org', pg_catalog.jsonb_build_object(
      'localization_pack', COALESCE(v_pack, 'vn'),
      'country_code', v_country
    ),
    'members', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'user_id', tm.user_id,
            'role', tm.role,
            'le_scope', CASE
              WHEN tm.role IN ('owner', 'admin')
                OR EXISTS (
                  SELECT 1
                    FROM ludy_kernel.role_assignment ra
                   WHERE ra.org_id = tm.org_id
                     AND ra.user_id = tm.user_id
                     AND ra.legal_entity_id IS NULL
                )
                OR NOT EXISTS (
                  SELECT 1
                    FROM ludy_kernel.role_assignment ra
                   WHERE ra.org_id = tm.org_id
                     AND ra.user_id = tm.user_id
                )
                THEN '["*"]'::jsonb
              ELSE COALESCE(
                (
                  SELECT pg_catalog.jsonb_agg(DISTINCT ra.legal_entity_id::text ORDER BY ra.legal_entity_id::text)
                    FROM ludy_kernel.role_assignment ra
                   WHERE ra.org_id = tm.org_id
                     AND ra.user_id = tm.user_id
                     AND ra.legal_entity_id IS NOT NULL
                ),
                '[]'::jsonb
              )
            END
          )
          ORDER BY tm.user_id ASC
        ),
        '[]'::jsonb
      )
      FROM ludy_kernel.tenant_member tm
      JOIN ludy_kernel.user_account u
        ON u.id = tm.user_id
       AND u.disabled_at IS NULL
     WHERE tm.org_id = v_org
       AND tm.role IN ('owner', 'admin', 'member')
    ),
    'dueCertificates', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'legal_entity_id', c.legal_entity_id,
            'employee_user_id', c.user_id,
            'expires_on', c.expires_on,
            'renewal_reminder_days', c.renewal_reminder_days,
            'is_mandatory', c.is_mandatory
          )
          ORDER BY c.expires_on ASC, c.id ASC
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT c1.id, c1.legal_entity_id, e1.user_id, c1.expires_on, c1.renewal_reminder_days, c1.is_mandatory
          FROM ludy_hr.employee_certificate c1
          JOIN ludy_hr.payroll_employee e1
            ON e1.org_id = c1.org_id
           AND e1.id = c1.employee_id
         WHERE c1.org_id = v_org
           AND c1.status = 'valid'
           AND c1.completion_status = 'completed'
           AND c1.expires_on IS NOT NULL
           AND c1.expires_on <= (p_as_of_date + c1.renewal_reminder_days + 1)
           AND e1.erased_at IS NULL
           AND e1.status = 'active'
         ORDER BY c1.expires_on ASC, c1.id ASC
         LIMIT 2000
      ) c
    )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_hr.certificate_renewal_snapshot(date)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
      FROM pg_catalog.pg_roles
     WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
        OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_hr.certificate_renewal_snapshot(date) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION ludy_hr.certificate_renewal_snapshot(date) TO ludy_worker;
