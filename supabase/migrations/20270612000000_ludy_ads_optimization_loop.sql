-- SPDX-License-Identifier: AGPL-3.0-only
-- Uy AI Ads Autopilot Slice 2 (#13467, Epic #13363, docs/plan/ads-autopilot.md):
-- Adds org-configurable CPA/ROAS & creative-fatigue guardrails on `ludy_ads.ad_flag_setting`
-- and latest deterministic/AI optimization evaluation snapshot on `ludy_ads.ad_account`,
-- and updates `ludy_ads.account_history_delete` to clear `optimization_snapshot` atomically
-- when an owner/admin deletes an ad account's synced history.
-- Reuses existing RLS-protected `ludy_ads` tables (zero new tables; tenant RLS and owner/admin
-- write policies on `ad_flag_setting` remain strictly enforced).

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_ads.ad_flag_setting
  ADD COLUMN IF NOT EXISTS optimization_guardrails jsonb;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_ads.ad_flag_setting'::regclass
      AND conname = 'ad_flag_setting_optimization_guardrails_ck'
  ) THEN
    ALTER TABLE ludy_ads.ad_flag_setting
      ADD CONSTRAINT ad_flag_setting_optimization_guardrails_ck
      CHECK (optimization_guardrails IS NULL OR pg_catalog.jsonb_typeof(optimization_guardrails) = 'object');
  END IF;
END $$;

ALTER TABLE ludy_ads.ad_account
  ADD COLUMN IF NOT EXISTS optimization_snapshot jsonb;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_ads.ad_account'::regclass
      AND conname = 'ad_account_optimization_snapshot_ck'
  ) THEN
    ALTER TABLE ludy_ads.ad_account
      ADD CONSTRAINT ad_account_optimization_snapshot_ck
      CHECK (optimization_snapshot IS NULL OR pg_catalog.jsonb_typeof(optimization_snapshot) = 'object');
  END IF;
END $$;

-- Allow tenant role (subject to RLS + command access control) to update optimization_snapshot
-- and optimization_guardrails without widening write_enabled or other protected columns.
GRANT UPDATE (optimization_snapshot) ON ludy_ads.ad_account TO ludy_tenant;
GRANT UPDATE (optimization_guardrails) ON ludy_ads.ad_flag_setting TO ludy_tenant;

-- Clear optimization_snapshot atomically when deleting an ad account's synced history (#13467).
CREATE OR REPLACE FUNCTION ludy_ads.account_history_delete(p_account_id uuid, p_remove_account boolean, p_backfill_from date)
RETURNS TABLE (days bigint, runs bigint, removed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor_type text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_entity uuid;
  v_status text;
  v_days bigint;
  v_runs bigint;
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor_type IS DISTINCT FROM 'system' AND NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = v_user AND v_actor_type = 'user' AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'ADS_HISTORY_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  SELECT a.legal_entity_id, c.status INTO v_entity, v_status
  FROM ludy_ads.ad_account a
  JOIN ludy_kernel.channel_connection c ON c.org_id = a.org_id AND c.id = a.channel_connection_id
  WHERE a.org_id = v_org AND a.id = p_account_id
  FOR UPDATE OF a;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ADS_ACCOUNT_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_actor_type IS DISTINCT FROM 'system'
     AND NOT COALESCE('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR v_entity::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]), false) THEN
    RAISE EXCEPTION 'ADS_ACCOUNT_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF p_remove_account AND v_actor_type IS DISTINCT FROM 'system' AND v_status IS DISTINCT FROM 'revoked' THEN
    RAISE EXCEPTION 'ADS_CONNECTION_STILL_OPEN' USING ERRCODE = '55000';
  END IF;
  DELETE FROM ludy_ads.ad_spend_day d WHERE d.org_id = v_org AND d.ad_account_id = p_account_id;
  GET DIAGNOSTICS v_days = ROW_COUNT;
  DELETE FROM ludy_ads.ad_sync_run r WHERE r.org_id = v_org AND r.ad_account_id = p_account_id;
  GET DIAGNOSTICS v_runs = ROW_COUNT;
  DELETE FROM ludy_ads.ad_invoice i WHERE i.org_id = v_org AND i.ad_account_id = p_account_id;
  IF p_remove_account THEN
    DELETE FROM ludy_ads.ad_account a WHERE a.org_id = v_org AND a.id = p_account_id;
  ELSE
    UPDATE ludy_ads.ad_account a
       SET settled_through = NULL, synced_through = NULL, last_run_at = NULL, last_error_kind = NULL, next_run_at = NULL,
           optimization_snapshot = NULL,
           backfill_from = COALESCE(p_backfill_from, a.backfill_from), updated_at = pg_catalog.now()
     WHERE a.org_id = v_org AND a.id = p_account_id;
  END IF;
  RETURN QUERY SELECT v_days, v_runs, p_remove_account;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.account_history_delete(uuid, boolean, date) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.account_history_delete(uuid, boolean, date) TO ludy_app, ludy_worker;
