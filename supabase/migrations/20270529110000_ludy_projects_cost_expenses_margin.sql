-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 25 Slice 1 (#9539, Refs #9538): Internal labor cost rates on project/time_entry,
-- non-labor project expenses (ludy_projects.project_expense), cost alert tiers, and margin tracking.
-- Idempotent; preserves existing NUMERIC(18,2) columns and uses NUMERIC(18,4) for new cost/expense columns.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Optional internal default hourly cost rate & cost alert fields on ludy_projects.project
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_projects.project
  ADD COLUMN IF NOT EXISTS default_hourly_cost_rate numeric(18, 4),
  ADD COLUMN IF NOT EXISTS cost_alert_tier text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS margin_negative_alerted boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND t.relname = 'project'
      AND c.conname = 'project_default_hourly_cost_rate_ck'
  ) THEN
    ALTER TABLE ludy_projects.project
      ADD CONSTRAINT project_default_hourly_cost_rate_ck
      CHECK (default_hourly_cost_rate IS NULL OR default_hourly_cost_rate >= 0) NOT VALID;
    ALTER TABLE ludy_projects.project
      VALIDATE CONSTRAINT project_default_hourly_cost_rate_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND t.relname = 'project'
      AND c.conname = 'project_cost_alert_tier_ck'
  ) THEN
    ALTER TABLE ludy_projects.project
      ADD CONSTRAINT project_cost_alert_tier_ck
      CHECK (cost_alert_tier IN ('none', 'warning_80', 'over_100')) NOT VALID;
    ALTER TABLE ludy_projects.project
      VALIDATE CONSTRAINT project_cost_alert_tier_ck;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Optional per-entry internal cost rate override on ludy_projects.time_entry
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_projects.time_entry
  ADD COLUMN IF NOT EXISTS cost_rate numeric(18, 4);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND t.relname = 'time_entry'
      AND c.conname = 'time_entry_cost_rate_ck'
  ) THEN
    ALTER TABLE ludy_projects.time_entry
      ADD CONSTRAINT time_entry_cost_rate_ck
      CHECK (cost_rate IS NULL OR cost_rate >= 0) NOT VALID;
    ALTER TABLE ludy_projects.time_entry
      VALIDATE CONSTRAINT time_entry_cost_rate_ck;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Non-labor project expenses (ludy_projects.project_expense)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_projects.project_expense (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  project_id uuid NOT NULL,
  category text NOT NULL,
  title text NOT NULL,
  vendor_name text,
  incurred_on date NOT NULL,
  amount numeric(18, 4) NOT NULL,
  currency text NOT NULL DEFAULT 'VND',
  billable boolean NOT NULL DEFAULT false,
  billed_at timestamptz,
  invoice_ref text,
  note text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT project_expense_category_ck CHECK (
    category IN ('contractor', 'software', 'travel', 'ads', 'equipment', 'other')
  ),
  CONSTRAINT project_expense_title_ck CHECK (
    pg_catalog.char_length(pg_catalog.btrim(title)) BETWEEN 1 AND 200
  ),
  CONSTRAINT project_expense_vendor_name_ck CHECK (
    vendor_name IS NULL OR pg_catalog.char_length(pg_catalog.btrim(vendor_name)) BETWEEN 1 AND 120
  ),
  CONSTRAINT project_expense_amount_pos_ck CHECK (amount > 0),
  CONSTRAINT project_expense_currency_ck CHECK (currency IN ('VND', 'USD', 'EUR')),
  CONSTRAINT project_expense_invoice_ref_ck CHECK (
    invoice_ref IS NULL OR pg_catalog.char_length(pg_catalog.btrim(invoice_ref)) BETWEEN 1 AND 120
  ),
  CONSTRAINT project_expense_note_ck CHECK (
    note IS NULL OR pg_catalog.char_length(note) <= 1000
  ),
  CONSTRAINT project_expense_project_fk
    FOREIGN KEY (org_id, project_id)
    REFERENCES ludy_projects.project (org_id, id)
    ON DELETE CASCADE,
  CONSTRAINT project_expense_creator_fk
    FOREIGN KEY (org_id, created_by)
    REFERENCES ludy_kernel.tenant_member (org_id, user_id)
    ON DELETE SET NULL (created_by)
);

-- Non-partial FK covering indexes for project expense queries and FK validation.
CREATE INDEX IF NOT EXISTS project_expense_project_idx
  ON ludy_projects.project_expense (org_id, project_id, incurred_on DESC, id DESC);

CREATE INDEX IF NOT EXISTS project_expense_creator_idx
  ON ludy_projects.project_expense (org_id, created_by);

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.project_expense');

REVOKE ALL ON TABLE ludy_projects.project_expense FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_expense FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_expense FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_projects.project_expense TO ludy_tenant;

-- Prevent mutating structural identity/ownership columns on project_expense; allow creator nullification on member delete.
CREATE OR REPLACE FUNCTION ludy_projects.project_expense_immutable_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF ludy_kernel.ctx_org_id() IS NOT NULL AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (NEW.created_by IS DISTINCT FROM OLD.created_by AND NEW.created_by IS NOT NULL) THEN
    RAISE EXCEPTION 'PROJECT_EXPENSE_IMMUTABLE_COLUMNS' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_expense_immutable_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS project_expense_immutable_guard ON ludy_projects.project_expense;
CREATE TRIGGER project_expense_immutable_guard
  BEFORE UPDATE ON ludy_projects.project_expense
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_expense_immutable_guard();

-- Prevent attaching project expenses to template projects or converting an expense-bearing project into a template.
CREATE OR REPLACE FUNCTION ludy_projects.project_expense_not_on_template() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_is_template boolean;
BEGIN
  SELECT p.is_template INTO v_is_template
    FROM ludy_projects.project p
   WHERE p.org_id = NEW.org_id
     AND p.id = NEW.project_id
     FOR SHARE;
  IF v_is_template IS TRUE THEN
    RAISE EXCEPTION 'PROJECT_TEMPLATE_FORBIDDEN' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_expense_not_on_template()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS project_expense_not_on_template ON ludy_projects.project_expense;
CREATE TRIGGER project_expense_not_on_template
  AFTER INSERT OR UPDATE OF org_id, project_id ON ludy_projects.project_expense
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_expense_not_on_template();

CREATE OR REPLACE FUNCTION ludy_projects.project_template_no_expenses() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.is_template THEN
    PERFORM 1
      FROM ludy_projects.project_expense pe
     WHERE pe.org_id = NEW.org_id
       AND pe.project_id = NEW.id
     LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'PROJECT_TEMPLATE_FORBIDDEN' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_template_no_expenses()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS project_template_no_expenses ON ludy_projects.project;
CREATE TRIGGER project_template_no_expenses
  BEFORE INSERT OR UPDATE OF is_template ON ludy_projects.project
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_template_no_expenses();

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_projects.project_expense;
CREATE POLICY briefing_sealed_closed ON ludy_projects.project_expense
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS project_visibility ON ludy_projects.project_expense;
CREATE POLICY project_visibility ON ludy_projects.project_expense
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_projects.actor_bypasses_private_projects())
    OR ludy_projects.project_visible(org_id, project_id)
  )
  WITH CHECK (ludy_projects.project_visible(org_id, project_id));

DROP POLICY IF EXISTS project_expense_user_or_system_read ON ludy_projects.project_expense;
CREATE POLICY project_expense_user_or_system_read ON ludy_projects.project_expense
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS project_expense_owner_insert ON ludy_projects.project_expense;
CREATE POLICY project_expense_owner_insert ON ludy_projects.project_expense
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (ludy_projects.project_owner_write_allowed(org_id, project_id));

DROP POLICY IF EXISTS project_expense_owner_update ON ludy_projects.project_expense;
CREATE POLICY project_expense_owner_update ON ludy_projects.project_expense
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (ludy_projects.project_owner_write_allowed(org_id, project_id))
  WITH CHECK (ludy_projects.project_owner_write_allowed(org_id, project_id));

DROP POLICY IF EXISTS project_expense_owner_delete ON ludy_projects.project_expense;
CREATE POLICY project_expense_owner_delete ON ludy_projects.project_expense
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (ludy_projects.project_owner_write_allowed(org_id, project_id));
