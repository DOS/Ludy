-- SPDX-License-Identifier: AGPL-3.0-only
-- Finance recurring expense template cumulative editor tracking for separation of duties (Refs #13776).
--
-- Adds:
-- 1. ludy_finance.recurring_expense_template.editor_user_ids (uuid[] NOT NULL DEFAULT '{}'), backfilled from
--    created_by, with a 1D non-null bounded CHECK constraint, column-level UPDATE grant for ludy_tenant, and
--    an invoker BEFORE INSERT OR UPDATE trigger keeping the list strictly cumulative (non-shrinking).
-- 2. ludy_finance.recurring_expense_generation.template_editor_ids (uuid[] NOT NULL DEFAULT '{}'), backfilled
--    from the parent template, with an invoker BEFORE INSERT trigger snapshotting the template's creator and
--    cumulative editors so deleting a template cannot erase separation-of-duties attribution on pending drafts.
--
-- Idempotent; zero changes to applied migrations or ludy_kernel functions.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_finance.recurring_expense_template.editor_user_ids
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.recurring_expense_template
  ADD COLUMN IF NOT EXISTS editor_user_ids uuid[] NOT NULL DEFAULT '{}';

UPDATE ludy_finance.recurring_expense_template
SET editor_user_ids = pg_catalog.array_append(editor_user_ids, created_by)
WHERE created_by IS NOT NULL
  AND NOT (created_by = ANY (editor_user_ids));

DO $$
DECLARE
  v_reg regclass := 'ludy_finance.recurring_expense_template'::pg_catalog.regclass;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = v_reg AND c.conname = 'recurring_expense_template_editor_user_ids_check'
  ) THEN
    ALTER TABLE ludy_finance.recurring_expense_template
      ADD CONSTRAINT recurring_expense_template_editor_user_ids_check
      CHECK (
        (pg_catalog.cardinality(editor_user_ids) = 0 OR pg_catalog.array_ndims(editor_user_ids) = 1)
        AND pg_catalog.cardinality(editor_user_ids) <= 256
        AND pg_catalog.array_position(editor_user_ids, NULL) IS NULL
      )
      NOT VALID;
    ALTER TABLE ludy_finance.recurring_expense_template
      VALIDATE CONSTRAINT recurring_expense_template_editor_user_ids_check;
  END IF;
END $$;

GRANT UPDATE (editor_user_ids)
  ON TABLE ludy_finance.recurring_expense_template TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_finance.recurring_expense_template_editors_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_staff boolean;
  v_merged uuid[] := ARRAY[]::uuid[];
  v_uid uuid;
  v_ctx_user uuid;
  v_content_changed boolean := false;
BEGIN
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
         OR pg_catalog.pg_has_role(CURRENT_USER, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NEW;
  END IF;

  IF NEW.editor_user_ids IS NOT NULL
     AND pg_catalog.cardinality(NEW.editor_user_ids) > 0
     AND pg_catalog.array_ndims(NEW.editor_user_ids) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'RECURRING_TEMPLATE_EDITORS_INVALID' USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.editor_user_ids IS NOT NULL THEN
      FOREACH v_uid IN ARRAY OLD.editor_user_ids LOOP
        IF v_uid IS NOT NULL AND NOT (v_uid = ANY (v_merged)) THEN
          v_merged := pg_catalog.array_append(v_merged, v_uid);
        END IF;
      END LOOP;
    END IF;
    IF OLD.created_by IS NOT NULL AND NOT (OLD.created_by = ANY (v_merged)) THEN
      v_merged := pg_catalog.array_append(v_merged, OLD.created_by);
    END IF;
    v_content_changed := (
      NEW.label IS DISTINCT FROM OLD.label
      OR NEW.category IS DISTINCT FROM OLD.category
      OR NEW.voucher_type IS DISTINCT FROM OLD.voucher_type
      OR NEW.amount IS DISTINCT FROM OLD.amount
      OR NEW.party_id IS DISTINCT FROM OLD.party_id
      OR NEW.expense_account IS DISTINCT FROM OLD.expense_account
      OR NEW.cash_account IS DISTINCT FROM OLD.cash_account
      OR NEW.day_of_month IS DISTINCT FROM OLD.day_of_month
      OR NEW.active IS DISTINCT FROM OLD.active
      OR NEW.cost_object_kind IS DISTINCT FROM OLD.cost_object_kind
      OR NEW.cost_object_code IS DISTINCT FROM OLD.cost_object_code
      OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
    );
  END IF;

  IF NEW.editor_user_ids IS NOT NULL THEN
    FOREACH v_uid IN ARRAY NEW.editor_user_ids LOOP
      IF v_uid IS NOT NULL AND NOT (v_uid = ANY (v_merged)) THEN
        v_merged := pg_catalog.array_append(v_merged, v_uid);
      END IF;
    END LOOP;
  END IF;

  IF NEW.created_by IS NOT NULL AND NOT (NEW.created_by = ANY (v_merged)) THEN
    v_merged := pg_catalog.array_append(v_merged, NEW.created_by);
  END IF;

  IF ludy_kernel.ctx_actor_type() IS NOT DISTINCT FROM 'user'
     AND (TG_OP = 'INSERT' OR v_content_changed) THEN
    v_ctx_user := ludy_kernel.ctx_user_id();
    IF v_ctx_user IS NOT NULL AND NOT (v_ctx_user = ANY (v_merged)) THEN
      v_merged := pg_catalog.array_append(v_merged, v_ctx_user);
    END IF;
  END IF;

  NEW.editor_user_ids := v_merged;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.recurring_expense_template_editors_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS b_recurring_template_editors_guard ON ludy_finance.recurring_expense_template;
CREATE TRIGGER b_recurring_template_editors_guard
  BEFORE INSERT OR UPDATE ON ludy_finance.recurring_expense_template
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.recurring_expense_template_editors_guard();
ALTER TABLE ludy_finance.recurring_expense_template ENABLE ALWAYS TRIGGER b_recurring_template_editors_guard;

-- ---------------------------------------------------------------------------
-- 2. ludy_finance.recurring_expense_generation.template_editor_ids
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.recurring_expense_generation
  ADD COLUMN IF NOT EXISTS template_editor_ids uuid[] NOT NULL DEFAULT '{}';

UPDATE ludy_finance.recurring_expense_generation g
SET template_editor_ids = ARRAY(
  SELECT DISTINCT u
  FROM pg_catalog.unnest(
    COALESCE(g.template_editor_ids, '{}'::uuid[])
    || COALESCE(t.editor_user_ids, '{}'::uuid[])
    || CASE WHEN t.created_by IS NOT NULL THEN ARRAY[t.created_by] ELSE '{}'::uuid[] END
  ) AS u
  WHERE u IS NOT NULL
)
FROM ludy_finance.recurring_expense_template t
WHERE t.org_id = g.org_id
  AND t.id = g.template_id
  AND pg_catalog.cardinality(g.template_editor_ids) = 0;

DO $$
DECLARE
  v_reg regclass := 'ludy_finance.recurring_expense_generation'::pg_catalog.regclass;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = v_reg AND c.conname = 'recurring_expense_generation_template_editor_ids_check'
  ) THEN
    ALTER TABLE ludy_finance.recurring_expense_generation
      ADD CONSTRAINT recurring_expense_generation_template_editor_ids_check
      CHECK (
        (pg_catalog.cardinality(template_editor_ids) = 0 OR pg_catalog.array_ndims(template_editor_ids) = 1)
        AND pg_catalog.cardinality(template_editor_ids) <= 256
        AND pg_catalog.array_position(template_editor_ids, NULL) IS NULL
      )
      NOT VALID;
    ALTER TABLE ludy_finance.recurring_expense_generation
      VALIDATE CONSTRAINT recurring_expense_generation_template_editor_ids_check;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION ludy_finance.recurring_expense_generation_snapshot_editors() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_merged uuid[] := ARRAY[]::uuid[];
  v_uid uuid;
  v_tpl_created_by uuid;
  v_tpl_editors uuid[];
BEGIN
  IF NEW.template_editor_ids IS NOT NULL
     AND pg_catalog.cardinality(NEW.template_editor_ids) > 0
     AND pg_catalog.array_ndims(NEW.template_editor_ids) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'RECURRING_GENERATION_EDITORS_INVALID' USING ERRCODE = '23514';
  END IF;

  IF NEW.template_editor_ids IS NOT NULL THEN
    FOREACH v_uid IN ARRAY NEW.template_editor_ids LOOP
      IF v_uid IS NOT NULL AND NOT (v_uid = ANY (v_merged)) THEN
        v_merged := pg_catalog.array_append(v_merged, v_uid);
      END IF;
    END LOOP;
  END IF;

  IF NEW.template_id IS NOT NULL THEN
    SELECT t.created_by, t.editor_user_ids
      INTO v_tpl_created_by, v_tpl_editors
      FROM ludy_finance.recurring_expense_template t
     WHERE t.org_id = NEW.org_id
       AND t.id = NEW.template_id;

    IF v_tpl_editors IS NOT NULL THEN
      FOREACH v_uid IN ARRAY v_tpl_editors LOOP
        IF v_uid IS NOT NULL AND NOT (v_uid = ANY (v_merged)) THEN
          v_merged := pg_catalog.array_append(v_merged, v_uid);
        END IF;
      END LOOP;
    END IF;

    IF v_tpl_created_by IS NOT NULL AND NOT (v_tpl_created_by = ANY (v_merged)) THEN
      v_merged := pg_catalog.array_append(v_merged, v_tpl_created_by);
    END IF;
  END IF;

  NEW.template_editor_ids := v_merged;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.recurring_expense_generation_snapshot_editors()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS b_recurring_generation_snapshot_editors ON ludy_finance.recurring_expense_generation;
CREATE TRIGGER b_recurring_generation_snapshot_editors
  BEFORE INSERT ON ludy_finance.recurring_expense_generation
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.recurring_expense_generation_snapshot_editors();
ALTER TABLE ludy_finance.recurring_expense_generation ENABLE ALWAYS TRIGGER b_recurring_generation_snapshot_editors;

ANALYZE ludy_finance.recurring_expense_template;
ANALYZE ludy_finance.recurring_expense_generation;
