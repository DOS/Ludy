-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#5383, Stage 7F): opt-in public careers portal columns & SECURITY DEFINER resolvers,
-- internal employee referrals & PDPL consent tracking on `ludy_hr.candidate`,
-- standardized 3-to-5-criterion interview scorecards (`ludy_hr.interview_scorecard`),
-- and Offer Letter PDF records (`ludy_hr.job_offer`).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- 1. Opt-in public careers columns on ludy_hr.job_opening (disabled by default).
ALTER TABLE ludy_hr.job_opening
  ADD COLUMN IF NOT EXISTS public_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS public_description text NULL,
  ADD COLUMN IF NOT EXISTS work_location text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class rel ON rel.oid = con.conrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'ludy_hr'
      AND rel.relname = 'job_opening'
      AND con.conname = 'job_opening_public_description_len_ck'
  ) THEN
    ALTER TABLE ludy_hr.job_opening
      ADD CONSTRAINT job_opening_public_description_len_ck CHECK (
        public_description IS NULL
        OR pg_catalog.length(pg_catalog.btrim(public_description)) BETWEEN 1 AND 8000
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class rel ON rel.oid = con.conrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'ludy_hr'
      AND rel.relname = 'job_opening'
      AND con.conname = 'job_opening_work_location_len_ck'
  ) THEN
    ALTER TABLE ludy_hr.job_opening
      ADD CONSTRAINT job_opening_work_location_len_ck CHECK (
        work_location IS NULL
        OR pg_catalog.length(pg_catalog.btrim(work_location)) BETWEEN 1 AND 200
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS job_opening_public_open_idx
  ON ludy_hr.job_opening (org_id, status, updated_at DESC, id DESC)
  WHERE public_enabled = true AND status = 'open';

GRANT UPDATE (
  department_id,
  title,
  department_name,
  contract_type,
  region,
  pay_function,
  budget_min_wage,
  budget_max_wage,
  required_skills,
  public_enabled,
  public_description,
  work_location,
  status,
  closed_at,
  updated_at
) ON TABLE ludy_hr.job_opening TO ludy_tenant;

-- 2. Internal employee referrals, Vietnam PDPL (91/2025/QH15) consent, and isolated CV blob metadata on ludy_hr.candidate.
ALTER TABLE ludy_hr.candidate
  ADD COLUMN IF NOT EXISTS referred_by_employee_id uuid NULL,
  ADD COLUMN IF NOT EXISTS applied_via_careers boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS pdpl_consented_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS pdpl_consent_version text NULL,
  ADD COLUMN IF NOT EXISTS cv_filename text NULL,
  ADD COLUMN IF NOT EXISTS cv_mime_type text NULL,
  ADD COLUMN IF NOT EXISTS cv_size_bytes integer NULL,
  ADD COLUMN IF NOT EXISTS cv_sha256 text NULL,
  ADD COLUMN IF NOT EXISTS cv_storage_key text NULL,
  ADD COLUMN IF NOT EXISTS cv_storage_generation text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class rel ON rel.oid = con.conrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'ludy_hr'
      AND rel.relname = 'candidate'
      AND con.conname = 'candidate_referred_by_employee_fk'
  ) THEN
    ALTER TABLE ludy_hr.candidate
      ADD CONSTRAINT candidate_referred_by_employee_fk FOREIGN KEY (org_id, legal_entity_id, referred_by_employee_id)
        REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class rel ON rel.oid = con.conrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'ludy_hr'
      AND rel.relname = 'candidate'
      AND con.conname = 'candidate_pdpl_consent_ck'
  ) THEN
    ALTER TABLE ludy_hr.candidate
      ADD CONSTRAINT candidate_pdpl_consent_ck CHECK (
        NOT applied_via_careers OR pdpl_consented_at IS NOT NULL
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class rel ON rel.oid = con.conrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'ludy_hr'
      AND rel.relname = 'candidate'
      AND con.conname = 'candidate_pdpl_version_len_ck'
  ) THEN
    ALTER TABLE ludy_hr.candidate
      ADD CONSTRAINT candidate_pdpl_version_len_ck CHECK (
        pdpl_consent_version IS NULL
        OR pg_catalog.length(pg_catalog.btrim(pdpl_consent_version)) BETWEEN 1 AND 64
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class rel ON rel.oid = con.conrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'ludy_hr'
      AND rel.relname = 'candidate'
      AND con.conname = 'candidate_cv_filename_len_ck'
  ) THEN
    ALTER TABLE ludy_hr.candidate
      ADD CONSTRAINT candidate_cv_filename_len_ck CHECK (
        cv_filename IS NULL
        OR pg_catalog.length(pg_catalog.btrim(cv_filename)) BETWEEN 1 AND 255
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class rel ON rel.oid = con.conrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'ludy_hr'
      AND rel.relname = 'candidate'
      AND con.conname = 'candidate_cv_mime_type_ck'
  ) THEN
    ALTER TABLE ludy_hr.candidate
      ADD CONSTRAINT candidate_cv_mime_type_ck CHECK (
        cv_mime_type IS NULL
        OR cv_mime_type IN (
          'application/pdf',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class rel ON rel.oid = con.conrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'ludy_hr'
      AND rel.relname = 'candidate'
      AND con.conname = 'candidate_cv_size_bytes_ck'
  ) THEN
    ALTER TABLE ludy_hr.candidate
      ADD CONSTRAINT candidate_cv_size_bytes_ck CHECK (
        cv_size_bytes IS NULL
        OR (cv_size_bytes > 0 AND cv_size_bytes <= 10485760)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class rel ON rel.oid = con.conrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'ludy_hr'
      AND rel.relname = 'candidate'
      AND con.conname = 'candidate_cv_sha256_ck'
  ) THEN
    ALTER TABLE ludy_hr.candidate
      ADD CONSTRAINT candidate_cv_sha256_ck CHECK (
        cv_sha256 IS NULL OR cv_sha256 ~ '^[0-9a-f]{64}$'
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class rel ON rel.oid = con.conrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'ludy_hr'
      AND rel.relname = 'candidate'
      AND con.conname = 'candidate_cv_storage_key_len_ck'
  ) THEN
    ALTER TABLE ludy_hr.candidate
      ADD CONSTRAINT candidate_cv_storage_key_len_ck CHECK (
        cv_storage_key IS NULL
        OR pg_catalog.length(cv_storage_key) BETWEEN 1 AND 512
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class rel ON rel.oid = con.conrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'ludy_hr'
      AND rel.relname = 'candidate'
      AND con.conname = 'candidate_cv_storage_gen_len_ck'
  ) THEN
    ALTER TABLE ludy_hr.candidate
      ADD CONSTRAINT candidate_cv_storage_gen_len_ck CHECK (
        cv_storage_generation IS NULL
        OR pg_catalog.length(cv_storage_generation) BETWEEN 1 AND 1040
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS candidate_referred_by_employee_idx
  ON ludy_hr.candidate (org_id, legal_entity_id, referred_by_employee_id)
  WHERE referred_by_employee_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS candidate_cv_storage_key_idx
  ON ludy_hr.candidate (org_id, cv_storage_key)
  WHERE cv_storage_key IS NOT NULL;

GRANT UPDATE (
  opening_id,
  source,
  referred_by_employee_id,
  display_name,
  email,
  phone,
  stage,
  years_experience,
  matched_skills,
  expected_wage,
  agreed_wage,
  planned_start_on,
  notes,
  cv_filename,
  cv_mime_type,
  cv_size_bytes,
  cv_sha256,
  cv_storage_key,
  cv_storage_generation,
  interview_event_id,
  interview_starts_at,
  interview_ends_at,
  hired_employee_id,
  hired_at,
  erased_at,
  updated_at
) ON TABLE ludy_hr.candidate TO ludy_tenant;

-- 3. Shared legal-entity fill trigger helper for candidate-bound Stage 7F tables.
CREATE OR REPLACE FUNCTION ludy_hr.candidate_child_legal_entity_fill()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_entity uuid;
BEGIN
  IF NEW.legal_entity_id IS NOT NULL THEN
    RETURN NEW;
  END IF;
  SELECT c.legal_entity_id
    INTO v_entity
    FROM ludy_hr.candidate c
   WHERE c.org_id = NEW.org_id
     AND c.id = NEW.candidate_id;
  NEW.legal_entity_id := v_entity;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.candidate_child_legal_entity_fill()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- 4. Standardized 3-to-5-criterion interview scorecards (`ludy_hr.interview_scorecard`).
CREATE TABLE IF NOT EXISTS ludy_hr.interview_scorecard (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  interviewer_user_id uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  criteria jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (
    pg_catalog.jsonb_typeof(criteria) = 'array'
    AND pg_catalog.jsonb_array_length(criteria) <= 5
  ),
  recommendation text NOT NULL CHECK (recommendation IN ('strong_yes', 'yes', 'neutral', 'no')),
  notes text NULL CHECK (notes IS NULL OR pg_catalog.length(notes) <= 2000),
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT interview_scorecard_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT interview_scorecard_candidate_fk FOREIGN KEY (org_id, legal_entity_id, candidate_id)
    REFERENCES ludy_hr.candidate (org_id, legal_entity_id, id)
);

CREATE INDEX IF NOT EXISTS interview_scorecard_candidate_idx
  ON ludy_hr.interview_scorecard (org_id, legal_entity_id, candidate_id, created_at DESC);

CREATE INDEX IF NOT EXISTS interview_scorecard_entity_org_idx
  ON ludy_hr.interview_scorecard (legal_entity_id, org_id);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.interview_scorecard;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.interview_scorecard
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.candidate_child_legal_entity_fill();
ALTER TABLE ludy_hr.interview_scorecard ENABLE ALWAYS TRIGGER b_legal_entity;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.interview_scorecard');
REVOKE ALL ON TABLE ludy_hr.interview_scorecard FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.interview_scorecard TO ludy_tenant;
GRANT UPDATE (
  criteria,
  recommendation,
  notes,
  updated_at
) ON TABLE ludy_hr.interview_scorecard TO ludy_tenant;

DROP POLICY IF EXISTS le_scope ON ludy_hr.interview_scorecard;
CREATE POLICY le_scope ON ludy_hr.interview_scorecard
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

DROP POLICY IF EXISTS owner_admin ON ludy_hr.interview_scorecard;
CREATE POLICY owner_admin ON ludy_hr.interview_scorecard
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = interview_scorecard.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = interview_scorecard.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    )
  );

-- 5. Offer Letter PDF records (`ludy_hr.job_offer`).
CREATE TABLE IF NOT EXISTS ludy_hr.job_offer (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  opening_id uuid NULL,
  offer_number text NOT NULL DEFAULT ('TM-' || pg_catalog.upper(pg_catalog.substr(pg_catalog.replace(ludy_kernel.uuid_v7()::text, '-', ''), 1, 8))) CHECK (
    pg_catalog.length(pg_catalog.btrim(offer_number)) BETWEEN 1 AND 64
  ),
  job_title text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(job_title)) BETWEEN 1 AND 160),
  department_name text NULL CHECK (
    department_name IS NULL
    OR pg_catalog.length(pg_catalog.btrim(department_name)) BETWEEN 1 AND 120
  ),
  contract_type text NOT NULL DEFAULT 'indefinite' CHECK (contract_type IN ('indefinite', 'fixed_term', 'none')),
  offered_base_wage numeric(20, 2) NOT NULL CHECK (offered_base_wage >= 0),
  probation_wage numeric(20, 2) NULL CHECK (probation_wage IS NULL OR probation_wage >= 0),
  allowances_wage numeric(20, 2) NOT NULL DEFAULT 0 CHECK (allowances_wage >= 0),
  probation_months smallint NULL CHECK (probation_months IS NULL OR (probation_months >= 0 AND probation_months <= 12)),
  start_on date NOT NULL,
  expires_on date NULL,
  notes text NULL CHECK (notes IS NULL OR pg_catalog.length(notes) <= 2000),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'sent', 'accepted', 'declined', 'voided')),
  approved_by uuid NULL,
  approved_at timestamptz NULL,
  sent_at timestamptz NULL,
  decided_at timestamptz NULL,
  sign_envelope_id uuid NULL,
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT job_offer_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT job_offer_candidate_fk FOREIGN KEY (org_id, legal_entity_id, candidate_id)
    REFERENCES ludy_hr.candidate (org_id, legal_entity_id, id),
  CONSTRAINT job_offer_opening_fk FOREIGN KEY (org_id, legal_entity_id, opening_id)
    REFERENCES ludy_hr.job_opening (org_id, legal_entity_id, id)
);

CREATE INDEX IF NOT EXISTS job_offer_candidate_idx
  ON ludy_hr.job_offer (org_id, legal_entity_id, candidate_id, created_at DESC);

CREATE INDEX IF NOT EXISTS job_offer_opening_idx
  ON ludy_hr.job_offer (org_id, legal_entity_id, opening_id)
  WHERE opening_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS job_offer_entity_org_idx
  ON ludy_hr.job_offer (legal_entity_id, org_id);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.job_offer;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.job_offer
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.candidate_child_legal_entity_fill();
ALTER TABLE ludy_hr.job_offer ENABLE ALWAYS TRIGGER b_legal_entity;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.job_offer');
REVOKE ALL ON TABLE ludy_hr.job_offer FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.job_offer TO ludy_tenant;
GRANT UPDATE (
  opening_id,
  offer_number,
  job_title,
  department_name,
  contract_type,
  offered_base_wage,
  probation_wage,
  allowances_wage,
  probation_months,
  start_on,
  expires_on,
  notes,
  status,
  approved_by,
  approved_at,
  sent_at,
  decided_at,
  sign_envelope_id,
  updated_at
) ON TABLE ludy_hr.job_offer TO ludy_tenant;

DROP POLICY IF EXISTS le_scope ON ludy_hr.job_offer;
CREATE POLICY le_scope ON ludy_hr.job_offer
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

DROP POLICY IF EXISTS owner_admin ON ludy_hr.job_offer;
CREATE POLICY owner_admin ON ludy_hr.job_offer
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = job_offer.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = job_offer.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    )
  );

-- 6. Narrow orgless SECURITY DEFINER functions for opt-in public careers portal (#5383, ADR-0053).
CREATE OR REPLACE FUNCTION ludy_hr.public_careers_resolve_opening(p_org_slug text, p_opening_id uuid)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_slug text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_org_slug, '')));
  v_org uuid;
BEGIN
  IF v_slug = '' OR pg_catalog.length(v_slug) > 63 OR v_slug !~ '^[a-z0-9]+(-[a-z0-9]+)*$' OR p_opening_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT t.org_id
    INTO v_org
    FROM ludy_kernel.tenant t
   WHERE t.slug = v_slug
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'hr')
     AND EXISTS (
       SELECT 1
         FROM ludy_hr.job_opening jo
        WHERE jo.org_id = t.org_id
          AND jo.id = p_opening_id
          AND jo.status = 'open'
          AND jo.public_enabled = true
     );

  RETURN v_org;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.public_careers_resolve_opening(text, uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.public_careers_resolve_opening(text, uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.public_careers_resolve_opening(text, uuid) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_hr.public_careers_list_openings(p_org_slug text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_slug text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_org_slug, '')));
  v_tenant record;
  v_openings jsonb;
BEGIN
  IF v_slug = '' OR pg_catalog.length(v_slug) > 63 OR v_slug !~ '^[a-z0-9]+(-[a-z0-9]+)*$' THEN
    RETURN NULL;
  END IF;

  SELECT t.org_id, t.name
    INTO v_tenant
    FROM ludy_kernel.tenant t
   WHERE t.slug = v_slug
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'hr');

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT pg_catalog.jsonb_agg(
    pg_catalog.jsonb_build_object(
      'id', jo.id,
      'title', jo.title,
      'departmentName', jo.department_name,
      'contractType', jo.contract_type,
      'region', jo.region,
      'workLocation', jo.work_location,
      'publicDescription', jo.public_description,
      'requiredSkills', jo.required_skills,
      'budgetMinWage', CASE WHEN jo.budget_min_wage IS NULL THEN NULL ELSE jo.budget_min_wage::text END,
      'budgetMaxWage', CASE WHEN jo.budget_max_wage IS NULL THEN NULL ELSE jo.budget_max_wage::text END,
      'updatedAt', pg_catalog.to_char(jo.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )
    ORDER BY jo.updated_at DESC, jo.id DESC
  )
  INTO v_openings
  FROM (
    SELECT
      o.id,
      o.title,
      o.department_name,
      o.contract_type,
      o.region,
      o.work_location,
      o.public_description,
      o.required_skills,
      o.budget_min_wage,
      o.budget_max_wage,
      o.updated_at
    FROM ludy_hr.job_opening o
    WHERE o.org_id = v_tenant.org_id
      AND o.status = 'open'
      AND o.public_enabled = true
    ORDER BY o.updated_at DESC, o.id DESC
    LIMIT 100
  ) jo;

  IF v_openings IS NULL OR pg_catalog.jsonb_array_length(v_openings) = 0 THEN
    RETURN NULL;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_tenant.org_id,
    'orgSlug', v_slug,
    'orgName', v_tenant.name,
    'openings', v_openings
  );
END $$;

REVOKE ALL ON FUNCTION ludy_hr.public_careers_list_openings(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.public_careers_list_openings(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.public_careers_list_openings(text) TO ludy_app;

-- Narrow orgless public careers application definer (#5383, ADR-0053): resolves active org by slug + org_app_on,
-- verifies opening is open & public_enabled, enforces Vietnam PDPL 91/2025/QH15 consent & hourly per-email cap,
-- resolves optional employee referrer strictly inside the opening's legal entity, and inserts candidate + transition.
CREATE OR REPLACE FUNCTION ludy_hr.public_careers_submit_application(
  p_org_slug text,
  p_opening_id uuid,
  p_display_name text,
  p_email text,
  p_phone text,
  p_years_experience integer,
  p_matched_skills text[],
  p_expected_wage numeric,
  p_notes text,
  p_referrer_employee_id uuid,
  p_pdpl_consented_at timestamptz,
  p_pdpl_consent_version text,
  p_cv_filename text,
  p_cv_mime_type text,
  p_cv_size_bytes integer,
  p_cv_sha256 text,
  p_cv_storage_key text,
  p_cv_storage_generation text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_slug text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_org_slug, '')));
  v_email text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_email, '')));
  v_name text := pg_catalog.btrim(COALESCE(p_display_name, ''));
  v_tenant record;
  v_opening record;
  v_recent_count integer := 0;
  v_referrer uuid := NULL;
  v_source text := 'direct';
  v_candidate_id uuid;
BEGIN
  IF v_slug = '' OR pg_catalog.length(v_slug) > 63 OR v_slug !~ '^[a-z0-9]+(-[a-z0-9]+)*$' OR p_opening_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF p_pdpl_consented_at IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'HR_PDPL_CONSENT_REQUIRED',
      'httpStatus', 422,
      'message', 'Cần xác nhận đồng ý xử lý dữ liệu cá nhân theo Luật Bảo vệ dữ liệu cá nhân 91/2025/QH15'
    );
  END IF;

  IF pg_catalog.length(v_name) < 1 OR pg_catalog.length(v_name) > 200 OR v_email = '' OR pg_catalog.length(v_email) > 320 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Họ tên và email ứng tuyển không hợp lệ'
    );
  END IF;

  SELECT t.org_id
    INTO v_tenant
    FROM ludy_kernel.tenant t
   WHERE t.slug = v_slug
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'hr');

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT o.id, o.legal_entity_id
    INTO v_opening
    FROM ludy_hr.job_opening o
   WHERE o.org_id = v_tenant.org_id
     AND o.id = p_opening_id
     AND o.status = 'open'
     AND o.public_enabled = true
   FOR SHARE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF p_cv_storage_key IS NOT NULL THEN
    IF p_cv_sha256 IS NULL OR p_cv_storage_key <> ('org/' || v_tenant.org_id::text || '/' || p_cv_sha256) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'HR_CV_INVALID',
        'httpStatus', 422,
        'message', 'Tệp CV đính kèm không hợp lệ'
      );
    END IF;
  END IF;

  SELECT pg_catalog.count(*)::int
    INTO v_recent_count
    FROM ludy_hr.candidate c
   WHERE c.org_id = v_tenant.org_id
     AND c.opening_id = v_opening.id
     AND pg_catalog.lower(COALESCE(c.email, '')) = v_email
     AND c.created_at > (v_now - interval '1 hour');

  IF v_recent_count >= 5 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'rate_limited',
      'retryAfterSeconds', 3600
    );
  END IF;

  -- Resolve optional employee referrer within the opening's legal entity without exposing existence oracles.
  IF p_referrer_employee_id IS NOT NULL THEN
    SELECT e.id
      INTO v_referrer
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = v_tenant.org_id
       AND e.legal_entity_id = v_opening.legal_entity_id
       AND e.id = p_referrer_employee_id
       AND e.status = 'active'
       AND e.erased_at IS NULL;
    IF v_referrer IS NOT NULL THEN
      v_source := 'referral';
    END IF;
  END IF;

  INSERT INTO ludy_hr.candidate (
    org_id,
    legal_entity_id,
    opening_id,
    source,
    referred_by_employee_id,
    applied_via_careers,
    pdpl_consented_at,
    pdpl_consent_version,
    display_name,
    email,
    phone,
    stage,
    years_experience,
    matched_skills,
    expected_wage,
    notes,
    cv_filename,
    cv_mime_type,
    cv_size_bytes,
    cv_sha256,
    cv_storage_key,
    cv_storage_generation,
    created_by,
    created_at,
    updated_at
  ) VALUES (
    v_tenant.org_id,
    v_opening.legal_entity_id,
    v_opening.id,
    v_source,
    v_referrer,
    true,
    p_pdpl_consented_at,
    COALESCE(NULLIF(pg_catalog.btrim(p_pdpl_consent_version), ''), '91/2025/QH15-v1'),
    v_name,
    v_email,
    NULLIF(pg_catalog.btrim(COALESCE(p_phone, '')), ''),
    'applied',
    p_years_experience::smallint,
    COALESCE(p_matched_skills, '{}'::text[]),
    p_expected_wage,
    NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), ''),
    NULLIF(pg_catalog.btrim(COALESCE(p_cv_filename, '')), ''),
    p_cv_mime_type,
    p_cv_size_bytes,
    p_cv_sha256,
    p_cv_storage_key,
    p_cv_storage_generation,
    NULL,
    v_now,
    v_now
  )
  RETURNING id INTO v_candidate_id;

  INSERT INTO ludy_hr.candidate_stage_transition (
    org_id,
    legal_entity_id,
    candidate_id,
    from_stage,
    to_stage,
    occurred_at,
    created_by,
    created_at
  ) VALUES (
    v_tenant.org_id,
    v_opening.legal_entity_id,
    v_candidate_id,
    NULL,
    'applied',
    v_now,
    NULL,
    v_now
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_tenant.org_id,
    'candidateId', v_candidate_id,
    'submittedAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END $$;

REVOKE ALL ON FUNCTION ludy_hr.public_careers_submit_application(
  text, uuid, text, text, text, integer, text[], numeric, text, uuid, timestamptz, text, text, text, integer, text, text, text
) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_hr.public_careers_submit_application(text, uuid, text, text, text, integer, text[], numeric, text, uuid, timestamptz, text, text, text, integer, text, text, text) FROM %I',
      r.rolname
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.public_careers_submit_application(
  text, uuid, text, text, text, integer, text[], numeric, text, uuid, timestamptz, text, text, text, integer, text, text, text
) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_hr.public_careers_cv_referenced(p_org_id uuid, p_storage_key text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_org_id IS NULL OR p_storage_key IS NULL OR p_storage_key NOT LIKE ('org/' || p_org_id::text || '/%') THEN
    RETURN true;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM ludy_hr.candidate c WHERE c.org_id = p_org_id AND c.cv_storage_key = p_storage_key
  ) OR EXISTS (
    SELECT 1 FROM ludy_kernel.file f WHERE f.org_id = p_org_id AND f.storage_key = p_storage_key
  );
END $$;

REVOKE ALL ON FUNCTION ludy_hr.public_careers_cv_referenced(uuid, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.public_careers_cv_referenced(uuid, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.public_careers_cv_referenced(uuid, text) TO ludy_app;
