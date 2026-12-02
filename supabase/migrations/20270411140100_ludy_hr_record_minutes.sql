-- SPDX-License-Identifier: AGPL-3.0-only
-- ADR-0063 (#5914, Slice B, H1-H5): frozen HR copy of published interview or 1:1 meeting minutes
-- attached to one candidate or employee record, carrying its own PDPL consent metadata so the copy
-- outlives meeting deletion while following the parent HR record's retention and erasure clock.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_hr.record_minutes_legal_entity_fill()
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
  IF NEW.candidate_id IS NOT NULL THEN
    SELECT c.legal_entity_id
      INTO v_entity
      FROM ludy_hr.candidate c
     WHERE c.org_id = NEW.org_id
       AND c.id = NEW.candidate_id;
  ELSIF NEW.employee_id IS NOT NULL THEN
    SELECT e.legal_entity_id
      INTO v_entity
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = NEW.org_id
       AND e.id = NEW.employee_id;
  END IF;
  NEW.legal_entity_id := v_entity;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.record_minutes_legal_entity_fill()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- Bind consent_confirmed_by to the attaching user in user context (ADR-0063 decision 3) so a row
-- preserved past meeting deletion can never attribute consent confirmation to another person.
CREATE OR REPLACE FUNCTION ludy_hr.record_minutes_stamp_consent()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF ludy_kernel.ctx_actor_type() = 'user' AND v_user IS NOT NULL THEN
    NEW.consent_confirmed_by := v_user;
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.record_minutes_stamp_consent()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- Enforce the exact JSON element shapes handled by personal-data search and redaction so nested
-- objects or arrays can never bypass find/erase while remaining present in org export.
CREATE OR REPLACE FUNCTION ludy_hr.record_minutes_json_shape_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF pg_catalog.jsonb_typeof(NEW.decisions) IS DISTINCT FROM 'array'
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.jsonb_array_elements(NEW.decisions) AS d(val)
       WHERE pg_catalog.jsonb_typeof(d.val) IS DISTINCT FROM 'string'
     ) THEN
    RAISE EXCEPTION 'RECORD_MINUTES_DECISIONS_SHAPE' USING ERRCODE = '23514',
      DETAIL = 'decisions must be a jsonb array of strings';
  END IF;
  IF pg_catalog.jsonb_typeof(NEW.action_items) IS DISTINCT FROM 'array'
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.jsonb_array_elements(NEW.action_items) AS a(val)
       WHERE pg_catalog.jsonb_typeof(a.val) NOT IN ('string', 'object')
          OR (
            pg_catalog.jsonb_typeof(a.val) = 'object'
            AND EXISTS (
              SELECT 1
              FROM pg_catalog.jsonb_each(a.val) AS kv(k, v)
              WHERE pg_catalog.jsonb_typeof(kv.v) IN ('object', 'array')
            )
          )
     ) THEN
    RAISE EXCEPTION 'RECORD_MINUTES_ACTION_ITEMS_SHAPE' USING ERRCODE = '23514',
      DETAIL = 'action_items must be a jsonb array of strings or flat objects with scalar values';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.record_minutes_json_shape_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE TABLE IF NOT EXISTS ludy_hr.record_minutes (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('interview', 'one_on_one')),
  candidate_id uuid NULL,
  employee_id uuid NULL,
  -- Source meeting id without a cross-module FK: modules name no other module's schema, and the HR copy outlives meeting erasure.
  meeting_id uuid NOT NULL,
  language text NOT NULL CHECK (language IN ('vi', 'en')),
  minutes_key text NOT NULL CHECK (minutes_key ~ '^[0-9a-f]{64}$'),
  summary text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(summary)) BETWEEN 1 AND 8000),
  decisions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (
    pg_catalog.jsonb_typeof(decisions) = 'array'
    AND pg_catalog.jsonb_array_length(decisions) <= 50
  ),
  action_items jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (
    pg_catalog.jsonb_typeof(action_items) = 'array'
  ),
  feature text NOT NULL CHECK (feature IN ('manual', 'meetings.summary', 'meetings.live_notes')),
  consent_method text NOT NULL CHECK (consent_method IN ('told_at_start', 'in_invite', 'in_writing', 'in_call_chat')),
  consent_confirmed_by uuid NOT NULL,
  consent_confirmed_at timestamptz NOT NULL,
  consent_notice_version text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(consent_notice_version)) BETWEEN 1 AND 20),
  consent_subject_name text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(consent_subject_name)) BETWEEN 1 AND 200),
  erased_at timestamptz NULL,
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT record_minutes_target_ck CHECK (
    (kind = 'interview' AND candidate_id IS NOT NULL AND employee_id IS NULL)
    OR (kind = 'one_on_one' AND employee_id IS NOT NULL AND candidate_id IS NULL)
  ),
  CONSTRAINT record_minutes_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT record_minutes_candidate_fk FOREIGN KEY (org_id, legal_entity_id, candidate_id)
    REFERENCES ludy_hr.candidate (org_id, legal_entity_id, id),
  CONSTRAINT record_minutes_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id)
);

CREATE INDEX IF NOT EXISTS record_minutes_candidate_idx
  ON ludy_hr.record_minutes (org_id, legal_entity_id, candidate_id, created_at DESC)
  WHERE candidate_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS record_minutes_employee_idx
  ON ludy_hr.record_minutes (org_id, legal_entity_id, employee_id, created_at DESC)
  WHERE employee_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS record_minutes_entity_org_idx
  ON ludy_hr.record_minutes (legal_entity_id, org_id);

CREATE INDEX IF NOT EXISTS record_minutes_meeting_idx
  ON ludy_hr.record_minutes (org_id, meeting_id);

CREATE UNIQUE INDEX IF NOT EXISTS record_minutes_meeting_candidate_uq
  ON ludy_hr.record_minutes (org_id, meeting_id, candidate_id)
  WHERE candidate_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS record_minutes_meeting_employee_uq
  ON ludy_hr.record_minutes (org_id, meeting_id, employee_id)
  WHERE employee_id IS NOT NULL;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.record_minutes;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.record_minutes
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.record_minutes_legal_entity_fill();
ALTER TABLE ludy_hr.record_minutes ENABLE ALWAYS TRIGGER b_legal_entity;

DROP TRIGGER IF EXISTS c_stamp_consent ON ludy_hr.record_minutes;
CREATE TRIGGER c_stamp_consent
  BEFORE INSERT ON ludy_hr.record_minutes
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.record_minutes_stamp_consent();
ALTER TABLE ludy_hr.record_minutes ENABLE ALWAYS TRIGGER c_stamp_consent;

DROP TRIGGER IF EXISTS d_json_shape ON ludy_hr.record_minutes;
CREATE TRIGGER d_json_shape
  BEFORE INSERT OR UPDATE OF decisions, action_items ON ludy_hr.record_minutes
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.record_minutes_json_shape_guard();
ALTER TABLE ludy_hr.record_minutes ENABLE ALWAYS TRIGGER d_json_shape;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.record_minutes');
SELECT ludy_kernel.agent_write_guard_install('ludy_hr.record_minutes');
REVOKE ALL ON TABLE ludy_hr.record_minutes FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT, DELETE ON TABLE ludy_hr.record_minutes TO ludy_tenant;
GRANT UPDATE (
  summary,
  decisions,
  action_items,
  consent_subject_name,
  erased_at,
  updated_at
) ON TABLE ludy_hr.record_minutes TO ludy_tenant;

DROP POLICY IF EXISTS le_scope ON ludy_hr.record_minutes;
CREATE POLICY le_scope ON ludy_hr.record_minutes
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

DROP POLICY IF EXISTS owner_admin ON ludy_hr.record_minutes;
CREATE POLICY owner_admin ON ludy_hr.record_minutes
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = record_minutes.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = record_minutes.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    )
  );
