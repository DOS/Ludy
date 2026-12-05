-- SPDX-License-Identifier: AGPL-3.0-only
-- HR Stage 11A (#6513, S11-1, Refs #6385): Org-level holiday and compensatory workday overrides
-- (`ludy_hr.org_holiday_override`) per legal entity.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_hr.org_holiday_override (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  override_date date NOT NULL,
  kind text NOT NULL CHECK (kind IN ('holiday', 'compensatory_workday')),
  label text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(label)) BETWEEN 1 AND 160),
  note text NULL CHECK (note IS NULL OR pg_catalog.length(pg_catalog.btrim(note)) BETWEEN 1 AND 500),
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT org_holiday_override_entity_id_uq UNIQUE (org_id, legal_entity_id, id),
  CONSTRAINT org_holiday_override_entity_date_uq UNIQUE (org_id, legal_entity_id, override_date),
  CONSTRAINT org_holiday_override_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id)
);

CREATE INDEX IF NOT EXISTS org_holiday_override_entity_date_idx
  ON ludy_hr.org_holiday_override (org_id, legal_entity_id, override_date ASC);

CREATE INDEX IF NOT EXISTS org_holiday_override_entity_org_idx
  ON ludy_hr.org_holiday_override (legal_entity_id, org_id);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.org_holiday_override;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.org_holiday_override
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill();
ALTER TABLE ludy_hr.org_holiday_override ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.org_holiday_override_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_org IS NULL OR v_user IS NULL OR NEW.org_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'HR_HOLIDAY_OVERRIDE_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.override_date IS DISTINCT FROM OLD.override_date
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_HOLIDAY_OVERRIDE_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = OLD.org_id
       AND m.user_id = v_user
       AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'HR_HOLIDAY_OVERRIDE_ADMIN_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.org_holiday_override_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_org_holiday_override_write_guard ON ludy_hr.org_holiday_override;
CREATE TRIGGER z_org_holiday_override_write_guard
  BEFORE UPDATE ON ludy_hr.org_holiday_override
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.org_holiday_override_write_guard();
ALTER TABLE ludy_hr.org_holiday_override ENABLE ALWAYS TRIGGER z_org_holiday_override_write_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.org_holiday_override');
REVOKE ALL ON TABLE ludy_hr.org_holiday_override FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT, DELETE ON TABLE ludy_hr.org_holiday_override TO ludy_tenant;
GRANT UPDATE (
  kind,
  label,
  note,
  updated_at
) ON TABLE ludy_hr.org_holiday_override TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.org_holiday_override';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.org_holiday_override AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS org_holiday_override_select ON ludy_hr.org_holiday_override';
  EXECUTE
    'CREATE POLICY org_holiday_override_select ON ludy_hr.org_holiday_override AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = org_holiday_override.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR ludy_hr.is_active_linked_employee(org_holiday_override.org_id, org_holiday_override.legal_entity_id)'
    '  OR ludy_hr.has_managed_department(org_holiday_override.org_id, org_holiday_override.legal_entity_id)'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS org_holiday_override_insert ON ludy_hr.org_holiday_override';
  EXECUTE
    'CREATE POLICY org_holiday_override_insert ON ludy_hr.org_holiday_override AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = org_holiday_override.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '  AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id())))';

  EXECUTE 'DROP POLICY IF EXISTS org_holiday_override_update ON ludy_hr.org_holiday_override';
  EXECUTE
    'CREATE POLICY org_holiday_override_update ON ludy_hr.org_holiday_override AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = org_holiday_override.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = org_holiday_override.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS org_holiday_override_delete ON ludy_hr.org_holiday_override';
  EXECUTE
    'CREATE POLICY org_holiday_override_delete ON ludy_hr.org_holiday_override AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = org_holiday_override.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';
END $$;
