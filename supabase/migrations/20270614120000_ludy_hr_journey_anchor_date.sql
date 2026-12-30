-- SPDX-License-Identifier: AGPL-3.0-only
-- Persist custom anchor_date on ludy_hr.employee_journey_item (Refs #13749, #13685).
-- Nullable date column; NULL means re-reads fall back to the default anchor date
-- (earliest employment effective_from for onboarding, ended_on for exit).
-- Existing RLS policies (le_scope, mcp_sealed_closed, member_vy_sealed_closed,
-- employee_journey_item_select/insert/update/delete) and table-level SELECT/INSERT/DELETE
-- grants cover the new column. Column-level UPDATE (anchor_date) is granted to ludy_tenant
-- strictly for write-once backfill from NULL -> custom value on partial re-seed;
-- employee_journey_item_write_guard() rejects changing or clearing a non-null anchor_date.
-- Idempotent.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_hr.employee_journey_item
  ADD COLUMN IF NOT EXISTS anchor_date date NULL;

GRANT UPDATE (anchor_date) ON TABLE ludy_hr.employee_journey_item TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.employee_journey_item_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor_type text := ludy_kernel.ctx_actor_type();
  v_user_id uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF v_actor_type = 'user' THEN
      IF NEW.created_by IS NULL OR NEW.created_by IS DISTINCT FROM v_user_id THEN
        RAISE EXCEPTION 'HR_JOURNEY_CREATED_BY_MISMATCH' USING ERRCODE = '42501';
      END IF;
      IF NEW.status = 'completed' AND (NEW.completed_by IS NULL OR NEW.completed_by IS DISTINCT FROM v_user_id) THEN
        RAISE EXCEPTION 'HR_JOURNEY_COMPLETED_BY_MISMATCH' USING ERRCODE = '42501';
      END IF;
    END IF;
    IF NEW.assigned_user_id IS NOT NULL AND NOT EXISTS (
      SELECT 1
        FROM ludy_kernel.tenant_member tm
       WHERE tm.org_id = NEW.org_id
         AND tm.user_id = NEW.assigned_user_id
    ) THEN
      RAISE EXCEPTION 'HR_JOURNEY_ASSIGNEE_NOT_IN_ORG' USING ERRCODE = '23503';
    END IF;
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;

  -- UPDATE: identity, scope, template metadata, and any already-set anchor_date are immutable.
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.journey_kind IS DISTINCT FROM OLD.journey_kind
     OR NEW.milestone IS DISTINCT FROM OLD.milestone
     OR NEW.category IS DISTINCT FROM OLD.category
     OR NEW.template_key IS DISTINCT FROM OLD.template_key
     OR (OLD.anchor_date IS NOT NULL AND NEW.anchor_date IS DISTINCT FROM OLD.anchor_date)
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_JOURNEY_IMMUTABLE_FIELD' USING ERRCODE = '42501';
  END IF;

  IF NEW.assigned_user_id IS DISTINCT FROM OLD.assigned_user_id
     AND NEW.assigned_user_id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1
         FROM ludy_kernel.tenant_member tm
        WHERE tm.org_id = NEW.org_id
          AND tm.user_id = NEW.assigned_user_id
     ) THEN
    RAISE EXCEPTION 'HR_JOURNEY_ASSIGNEE_NOT_IN_ORG' USING ERRCODE = '23503';
  END IF;

  IF v_actor_type = 'user' THEN
    IF NEW.status = 'completed' AND OLD.status <> 'completed' THEN
      IF NEW.completed_by IS NULL OR NEW.completed_by IS DISTINCT FROM v_user_id THEN
        RAISE EXCEPTION 'HR_JOURNEY_COMPLETED_BY_MISMATCH' USING ERRCODE = '42501';
      END IF;
      IF NEW.completed_at IS NULL THEN
        NEW.completed_at := pg_catalog.now();
      END IF;
    ELSIF NEW.status = 'completed' AND OLD.status = 'completed' THEN
      IF NEW.completed_by IS DISTINCT FROM OLD.completed_by
         OR NEW.completed_at IS DISTINCT FROM OLD.completed_at THEN
        RAISE EXCEPTION 'HR_JOURNEY_COMPLETED_IMMUTABLE' USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.employee_journey_item_write_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.employee_journey_item_write_guard() FROM %I', v_role);
  END LOOP;
END $$;
