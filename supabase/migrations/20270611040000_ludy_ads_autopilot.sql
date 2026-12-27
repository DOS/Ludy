-- SPDX-License-Identifier: AGPL-3.0-only
-- Autonomous Ad Budget Optimization and Stop-Loss Guardrails Engine (Uy Autopilot, Issue #13209, Wave K4).
-- Idempotent; applied files stay untouched. Nothing here calls an ad platform.
--
-- Architecture and safety invariants:
--   1. ludy_ads.ad_autopilot_policy: one standing guardrail policy per org + ad account.
--      Activating or mutating policy parameters requires an approved R3 proposal
--      (`ads.autopilot.policy_activate`, matching canonical SHA-256 policy_hash and monthly_cap).
--      Pausing or revoking is direct (no approval) for owners, admins, or the system kill switch.
--   2. ludy_ads.ad_autopilot_action: idempotent log of autonomous stop-loss pauses, lower-first
--      budget shifts, and R3 escalation candidates. Enforces CHECK (spend_delta <= 0) for all
--      autonomous action kinds (`auto_pause`, `auto_budget_lower`, `auto_rebalance`).
--   3. ludy_ads.ad_manage_change gains nullable `autopilot_action_id` (no tenant UPDATE grant)
--      and `ludy_ads.manage_change_guard` enforces lower-first rebalance in the database:
--      an autopilot `budget_raise` is refused unless a paired loser `budget_lower` with the same
--      `autopilot_action_id` is already `applied` AND `winner_raise <= loser_lowered`.
--   4. `ludy_ads.autopilot_queue_manage_change` queues autopilot changes into `ad_manage_change`
--      and emits `ads.manage.queued` into the outbox (system context only; `manage_change_guard`
--      stays ENABLE ALWAYS and validates every invariant).
--   5. Registers pg-boss queue `ads-autopilot` and updates `ludy_kernel.org_purge`.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. ludy_ads.ad_autopilot_policy
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_ads.ad_autopilot_policy (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  ad_account_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  weekly_cap numeric(18,2) NOT NULL CHECK (weekly_cap > 0),
  monthly_cap numeric(18,2) NOT NULL CHECK (monthly_cap > 0 AND monthly_cap >= weekly_cap),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  result_kind text NOT NULL CHECK (pg_catalog.char_length(result_kind) BETWEEN 1 AND 100),
  target_cpa numeric(18,2) CHECK (target_cpa IS NULL OR target_cpa > 0),
  target_roas numeric(10,4) CHECK (target_roas IS NULL OR target_roas > 0),
  max_zero_result_spend numeric(18,2) NOT NULL CHECK (max_zero_result_spend > 0),
  auto_pause_enabled boolean NOT NULL DEFAULT true,
  auto_rebalance_enabled boolean NOT NULL DEFAULT false,
  max_shift_pct numeric(5,2) NOT NULL DEFAULT 20 CHECK (max_shift_pct > 0 AND max_shift_pct <= 50),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused', 'revoked', 'expired')),
  paused_reason text CHECK (paused_reason IS NULL OR paused_reason IN ('manual_pause', 'kill_switch', 'write_disabled', 'account_disabled', 'policy_revoked', 'policy_expired')),
  policy_hash text NOT NULL CHECK (policy_hash ~ '^[0-9a-f]{64}$'),
  proposal_id uuid,
  approved_by uuid,
  approved_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT ad_autopilot_policy_account_uq UNIQUE (org_id, ad_account_id),
  CONSTRAINT ad_autopilot_policy_account_fk FOREIGN KEY (org_id, ad_account_id, legal_entity_id)
    REFERENCES ludy_ads.ad_account (org_id, id, legal_entity_id) ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT ad_autopilot_policy_proposal_fk FOREIGN KEY (org_id, proposal_id)
    REFERENCES ludy_kernel.proposal (org_id, id),
  CONSTRAINT ad_autopilot_policy_active_ck CHECK (
    status <> 'active' OR (proposal_id IS NOT NULL AND approved_by IS NOT NULL AND approved_at IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS ad_autopilot_policy_account_idx ON ludy_ads.ad_autopilot_policy (org_id, ad_account_id, legal_entity_id);
CREATE INDEX IF NOT EXISTS ad_autopilot_policy_proposal_idx ON ludy_ads.ad_autopilot_policy (org_id, proposal_id) WHERE proposal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ad_autopilot_policy_active_idx ON ludy_ads.ad_autopilot_policy (org_id, status) WHERE status = 'active';
SELECT ludy_kernel.apply_tenant_rls('ludy_ads.ad_autopilot_policy');
REVOKE UPDATE, DELETE ON ludy_ads.ad_autopilot_policy FROM ludy_tenant;
GRANT UPDATE (
  weekly_cap, monthly_cap, currency, result_kind, target_cpa, target_roas, max_zero_result_spend,
  auto_pause_enabled, auto_rebalance_enabled, max_shift_pct,
  status, paused_reason, policy_hash, proposal_id, approved_by, approved_at, expires_at, updated_at
) ON ludy_ads.ad_autopilot_policy TO ludy_tenant;
DROP POLICY IF EXISTS le_scope ON ludy_ads.ad_autopilot_policy;
CREATE POLICY le_scope ON ludy_ads.ad_autopilot_policy AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));
DROP TRIGGER IF EXISTS b_legal_entity ON ludy_ads.ad_autopilot_policy;
CREATE TRIGGER b_legal_entity BEFORE INSERT ON ludy_ads.ad_autopilot_policy FOR EACH ROW EXECUTE FUNCTION ludy_ads.legal_entity_fill('ad_account_id');
ALTER TABLE ludy_ads.ad_autopilot_policy ENABLE ALWAYS TRIGGER b_legal_entity;

-- ============================================================================
-- 2. ludy_ads.ad_autopilot_action
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_ads.ad_autopilot_action (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  policy_id uuid NOT NULL,
  ad_account_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  idempotency_key text NOT NULL CHECK (pg_catalog.char_length(idempotency_key) BETWEEN 1 AND 200),
  action_kind text NOT NULL CHECK (action_kind IN ('auto_pause', 'auto_budget_lower', 'auto_rebalance', 'escalate_cap_raise', 'escalate_fatigue')),
  target_object_ids text[] NOT NULL DEFAULT ARRAY[]::text[] CHECK (pg_catalog.cardinality(target_object_ids) <= 20),
  spend_delta numeric(18,2) NOT NULL DEFAULT 0,
  reason_code text NOT NULL CHECK (reason_code IN ('budget_cap_reached', 'zero_result_bleeder', 'cpa_stop_loss', 'roas_stop_loss', 'loser_to_winner_rebalance', 'cap_constrained_winner', 'creative_fatigue', 'kill_switch_halt')),
  policy_hash text NOT NULL CHECK (policy_hash ~ '^[0-9a-f]{64}$'),
  policy_proposal_id uuid,
  metrics_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  manage_change_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[] CHECK (pg_catalog.cardinality(manage_change_ids) <= 4),
  proposal_id uuid,
  ai_note text CHECK (ai_note IS NULL OR pg_catalog.char_length(ai_note) <= 1000),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'pending_lower', 'pending_raise', 'applied', 'partial_lower_only', 'escalated', 'failed', 'cancelled')),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT ad_autopilot_action_idempotency_uq UNIQUE (org_id, idempotency_key),
  CONSTRAINT ad_autopilot_action_policy_fk FOREIGN KEY (org_id, policy_id)
    REFERENCES ludy_ads.ad_autopilot_policy (org_id, id) ON DELETE CASCADE,
  CONSTRAINT ad_autopilot_action_account_fk FOREIGN KEY (org_id, ad_account_id, legal_entity_id)
    REFERENCES ludy_ads.ad_account (org_id, id, legal_entity_id) ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT ad_autopilot_action_proposal_fk FOREIGN KEY (org_id, proposal_id)
    REFERENCES ludy_kernel.proposal (org_id, id),
  -- Hard safety rail: autonomous actions can NEVER record a positive net spend delta.
  CONSTRAINT ad_autopilot_action_non_increasing_ck CHECK (
    action_kind NOT IN ('auto_pause', 'auto_budget_lower', 'auto_rebalance') OR spend_delta <= 0
  )
);
CREATE INDEX IF NOT EXISTS ad_autopilot_action_account_idx ON ludy_ads.ad_autopilot_action (org_id, ad_account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ad_autopilot_action_account_le_idx ON ludy_ads.ad_autopilot_action (org_id, ad_account_id, legal_entity_id);
CREATE INDEX IF NOT EXISTS ad_autopilot_action_policy_idx ON ludy_ads.ad_autopilot_action (org_id, policy_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ad_autopilot_action_proposal_idx ON ludy_ads.ad_autopilot_action (org_id, proposal_id) WHERE proposal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ad_autopilot_action_open_idx ON ludy_ads.ad_autopilot_action (org_id, state) WHERE state IN ('queued', 'pending_lower', 'pending_raise');
SELECT ludy_kernel.apply_tenant_rls('ludy_ads.ad_autopilot_action');
REVOKE UPDATE, DELETE ON ludy_ads.ad_autopilot_action FROM ludy_tenant;
GRANT UPDATE (spend_delta, metrics_snapshot, manage_change_ids, proposal_id, ai_note, state, updated_at)
  ON ludy_ads.ad_autopilot_action TO ludy_tenant;
DROP POLICY IF EXISTS le_scope ON ludy_ads.ad_autopilot_action;
CREATE POLICY le_scope ON ludy_ads.ad_autopilot_action AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));
DROP TRIGGER IF EXISTS b_legal_entity ON ludy_ads.ad_autopilot_action;
CREATE TRIGGER b_legal_entity BEFORE INSERT ON ludy_ads.ad_autopilot_action FOR EACH ROW EXECUTE FUNCTION ludy_ads.legal_entity_fill('ad_account_id');
ALTER TABLE ludy_ads.ad_autopilot_action ENABLE ALWAYS TRIGGER b_legal_entity;

-- ============================================================================
-- 3. Canonical policy hash, standing check, and policy/action guards
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_ads.autopilot_policy_hash(
  p_ad_account_id uuid,
  p_currency text,
  p_result_kind text,
  p_weekly_cap numeric,
  p_monthly_cap numeric,
  p_target_cpa numeric,
  p_target_roas numeric,
  p_max_zero_result_spend numeric,
  p_auto_pause_enabled boolean,
  p_auto_rebalance_enabled boolean,
  p_max_shift_pct numeric,
  p_expires_at timestamptz
) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to(
        pg_catalog.concat_ws(
          '|',
          'ads.autopilot.v1',
          p_ad_account_id::text,
          p_currency,
          p_result_kind,
          p_weekly_cap::numeric(18,2)::text,
          p_monthly_cap::numeric(18,2)::text,
          COALESCE(p_target_cpa::numeric(18,2)::text, 'none'),
          COALESCE(p_target_roas::numeric(10,4)::text, 'none'),
          p_max_zero_result_spend::numeric(18,2)::text,
          CASE WHEN p_auto_pause_enabled THEN '1' ELSE '0' END,
          CASE WHEN p_auto_rebalance_enabled THEN '1' ELSE '0' END,
          p_max_shift_pct::numeric(5,2)::text,
          COALESCE(pg_catalog.to_char(p_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'none')
        ),
        'UTF8'
      )
    ),
    'hex'
  )
$$;
REVOKE ALL ON FUNCTION ludy_ads.autopilot_policy_hash(uuid, text, text, numeric, numeric, numeric, numeric, numeric, boolean, boolean, numeric, timestamptz)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- Whether an autopilot policy's standing R3 approval holds right now (SECURITY INVOKER, RLS-scoped):
-- active, unexpired, approved proposal matching policy_hash, approver still owner/admin,
-- org/account switches on, no kill switch.
CREATE OR REPLACE FUNCTION ludy_ads.autopilot_standing(p_org uuid, p_policy uuid, p_proposal uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p_org IS NOT NULL
    AND p_org = ludy_kernel.ctx_org_id()
    AND EXISTS (
    SELECT 1
    FROM ludy_ads.ad_autopilot_policy ap
    JOIN ludy_kernel.proposal p ON p.org_id = ap.org_id AND p.id = ap.proposal_id
    JOIN ludy_ads.ad_org_setting s ON s.org_id = ap.org_id
    JOIN ludy_ads.ad_account a ON a.org_id = ap.org_id AND a.id = ap.ad_account_id
    WHERE ap.org_id = p_org
      AND ap.id = p_policy
      AND ap.status = 'active'
      AND (ap.expires_at IS NULL OR ap.expires_at > pg_catalog.now())
      AND ap.proposal_id IS NOT DISTINCT FROM p_proposal
      AND p.command = 'ads.autopilot.policy_activate'
      AND p.status IN ('approved', 'executed')
      AND p.legal_entity_id = ap.legal_entity_id
      AND p.payload ->> 'policyHash' = ap.policy_hash
      AND s.write_enabled IS TRUE
      AND s.launches_blocked IS FALSE
      AND a.write_enabled IS TRUE
      AND a.result_kind = ap.result_kind
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = ap.org_id AND m.user_id = ap.approved_by AND m.role IN ('owner', 'admin')
      )
  )
  AND NOT EXISTS (
    SELECT 1 FROM ludy_kernel.kill_switch k
    WHERE k.org_id = p_org AND k.released_at IS NULL AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'ads'))
  )
$$;
REVOKE ALL ON FUNCTION ludy_ads.autopilot_standing(uuid, uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.autopilot_standing(uuid, uuid, uuid) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_ads.autopilot_standing_now(p_policy uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT COALESCE(
    (SELECT ludy_ads.autopilot_standing(ap.org_id, ap.id, ap.proposal_id)
     FROM ludy_ads.ad_autopilot_policy ap
     WHERE ap.org_id = ludy_kernel.ctx_org_id() AND ap.id = p_policy),
    false
  )
$$;
REVOKE ALL ON FUNCTION ludy_ads.autopilot_standing_now(uuid) FROM PUBLIC, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.autopilot_standing_now(uuid) TO ludy_tenant;

-- Guard on ad_autopilot_policy: activating or mutating parameters requires an approved R3 proposal
-- (`ads.autopilot.policy_activate`) matching policy_hash and monthly_cap. Pausing/revoking/expiring
-- is immediate and never alters frozen parameters.
CREATE OR REPLACE FUNCTION ludy_ads.autopilot_policy_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := CASE WHEN ludy_kernel.ctx_actor_type() = 'user' THEN ludy_kernel.ctx_user_id() END;
  v_role text;
  v_hash text;
  v_frozen_changed boolean;
  v_proposal uuid;
BEGIN
  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  v_hash := ludy_ads.autopilot_policy_hash(
    NEW.ad_account_id,
    NEW.currency,
    NEW.result_kind,
    NEW.weekly_cap,
    NEW.monthly_cap,
    NEW.target_cpa,
    NEW.target_roas,
    NEW.max_zero_result_spend,
    NEW.auto_pause_enabled,
    NEW.auto_rebalance_enabled,
    NEW.max_shift_pct,
    NEW.expires_at
  );

  IF TG_OP = 'UPDATE' THEN
    IF NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
       AND (pg_catalog.to_jsonb(NEW) - 'legal_entity_id') = (pg_catalog.to_jsonb(OLD) - 'legal_entity_id') THEN
      -- Reassigning an ad account to another legal entity must invalidate any standing approval from the old entity.
      IF OLD.status = 'active' THEN
        NEW.status := 'paused';
        NEW.paused_reason := 'account_disabled';
        NEW.updated_at := pg_catalog.clock_timestamp();
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.id IS DISTINCT FROM OLD.id
       OR NEW.ad_account_id IS DISTINCT FROM OLD.ad_account_id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'ADS_AUTOPILOT_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    v_frozen_changed := ROW(
      NEW.currency, NEW.result_kind, NEW.weekly_cap, NEW.monthly_cap, NEW.target_cpa, NEW.target_roas,
      NEW.max_zero_result_spend, NEW.auto_pause_enabled, NEW.auto_rebalance_enabled,
      NEW.max_shift_pct, NEW.expires_at
    ) IS DISTINCT FROM ROW(
      OLD.currency, OLD.result_kind, OLD.weekly_cap, OLD.monthly_cap, OLD.target_cpa, OLD.target_roas,
      OLD.max_zero_result_spend, OLD.auto_pause_enabled, OLD.auto_rebalance_enabled,
      OLD.max_shift_pct, OLD.expires_at
    );

    -- Direct stop path (pause, revoke, or expire) when frozen parameters are untouched.
    IF NOT v_frozen_changed AND NEW.status IN ('paused', 'revoked', 'expired') AND OLD.status IS DISTINCT FROM NEW.status THEN
      IF v_actor IS DISTINCT FROM 'system' THEN
        SELECT m.role INTO v_role FROM ludy_kernel.tenant_member m WHERE m.org_id = OLD.org_id AND m.user_id = v_user;
        IF v_role IS DISTINCT FROM 'owner' AND v_role IS DISTINCT FROM 'admin' THEN
          RAISE EXCEPTION 'ADS_AUTOPILOT_FORBIDDEN' USING ERRCODE = '42501';
        END IF;
        IF NEW.status = 'expired' THEN
          RAISE EXCEPTION 'ADS_AUTOPILOT_FORBIDDEN' USING ERRCODE = '42501';
        END IF;
      ELSE
        IF NEW.status = 'expired' AND (OLD.expires_at IS NULL OR OLD.expires_at > pg_catalog.now()) THEN
          RAISE EXCEPTION 'ADS_AUTOPILOT_FORBIDDEN' USING ERRCODE = '42501';
        END IF;
      END IF;
      IF NEW.policy_hash IS DISTINCT FROM OLD.policy_hash
         OR NEW.proposal_id IS DISTINCT FROM OLD.proposal_id
         OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
         OR NEW.approved_at IS DISTINCT FROM OLD.approved_at THEN
        RAISE EXCEPTION 'ADS_AUTOPILOT_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      NEW.updated_at := pg_catalog.clock_timestamp();
      RETURN NEW;
    END IF;

    -- No-op update passes cleanly.
    IF NOT v_frozen_changed AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.paused_reason IS NOT DISTINCT FROM OLD.paused_reason
       AND NEW.policy_hash IS NOT DISTINCT FROM OLD.policy_hash
       AND NEW.proposal_id IS NOT DISTINCT FROM OLD.proposal_id
       AND NEW.approved_by IS NOT DISTINCT FROM OLD.approved_by
       AND NEW.approved_at IS NOT DISTINCT FROM OLD.approved_at THEN
      RETURN OLD;
    END IF;
  END IF;

  -- Draft creation or draft-to-draft edit by owner/admin (never carries approval stamps).
  IF NEW.status = 'draft' AND (TG_OP = 'INSERT' OR OLD.status = 'draft') THEN
    IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
      RAISE EXCEPTION 'ADS_AUTOPILOT_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    SELECT m.role INTO v_role FROM ludy_kernel.tenant_member m WHERE m.org_id = NEW.org_id AND m.user_id = v_user;
    IF v_role IS DISTINCT FROM 'owner' AND v_role IS DISTINCT FROM 'admin' THEN
      RAISE EXCEPTION 'ADS_AUTOPILOT_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    NEW.policy_hash := v_hash;
    NEW.proposal_id := NULL;
    NEW.approved_by := NULL;
    NEW.approved_at := NULL;
    NEW.paused_reason := NULL;
    NEW.updated_at := pg_catalog.clock_timestamp();
    IF TG_OP = 'INSERT' THEN
      NEW.created_at := NEW.updated_at;
    END IF;
    RETURN NEW;
  END IF;

  -- Activation or parameter update on a live policy requires an approved R3 proposal for this exact policy_hash.
  IF NEW.status <> 'active' OR v_actor IS DISTINCT FROM 'user' OR v_user IS NULL
     OR NOT ludy_ads.approved_execution(
       'ads.autopilot.policy_activate',
       pg_catalog.jsonb_build_object('adAccountId', NEW.ad_account_id::text, 'policyHash', v_hash),
       NEW.monthly_cap
     ) THEN
    RAISE EXCEPTION 'ADS_AUTOPILOT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT p.id INTO v_proposal
  FROM ludy_kernel.proposal p
  WHERE p.org_id = NEW.org_id
    AND p.command = 'ads.autopilot.policy_activate'
    AND p.status = 'approved'
    AND p.decided_by = v_user
    AND p.decided_at = pg_catalog.now()
    AND p.payload @> pg_catalog.jsonb_build_object('adAccountId', NEW.ad_account_id::text, 'policyHash', v_hash)
  ORDER BY p.id DESC
  LIMIT 1;
  IF v_proposal IS NULL THEN
    RAISE EXCEPTION 'ADS_AUTOPILOT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  NEW.policy_hash := v_hash;
  NEW.proposal_id := v_proposal;
  NEW.approved_by := v_user;
  NEW.approved_at := pg_catalog.clock_timestamp();
  NEW.paused_reason := NULL;
  NEW.updated_at := NEW.approved_at;
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := NEW.approved_at;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.autopilot_policy_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS autopilot_policy_guard ON ludy_ads.ad_autopilot_policy;
CREATE TRIGGER autopilot_policy_guard BEFORE INSERT OR UPDATE ON ludy_ads.ad_autopilot_policy FOR EACH ROW EXECUTE FUNCTION ludy_ads.autopilot_policy_guard();
ALTER TABLE ludy_ads.ad_autopilot_policy ENABLE ALWAYS TRIGGER autopilot_policy_guard;

-- Guard on ad_autopilot_action: system context only, standing policy required for autonomous
-- actions on INSERT, immutable identity fields on UPDATE, and non-increasing spend_delta enforced.
CREATE OR REPLACE FUNCTION ludy_ads.autopilot_action_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_policy record;
BEGIN
  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
       AND (pg_catalog.to_jsonb(NEW) - 'legal_entity_id') = (pg_catalog.to_jsonb(OLD) - 'legal_entity_id') THEN
      RETURN NEW;
    END IF;
    IF NEW IS NOT DISTINCT FROM OLD THEN
      RETURN OLD;
    END IF;
  END IF;
  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'ADS_AUTOPILOT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT ap.id, ap.ad_account_id, ap.status, ap.policy_hash, ap.proposal_id INTO v_policy
    FROM ludy_ads.ad_autopilot_policy ap
    WHERE ap.org_id = NEW.org_id AND ap.id = NEW.policy_id;
    IF NOT FOUND
       OR v_policy.ad_account_id IS DISTINCT FROM NEW.ad_account_id
       OR NEW.policy_hash IS DISTINCT FROM v_policy.policy_hash
       OR NEW.policy_proposal_id IS DISTINCT FROM v_policy.proposal_id THEN
      RAISE EXCEPTION 'ADS_AUTOPILOT_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.action_kind IN ('auto_pause', 'auto_budget_lower', 'auto_rebalance') THEN
      IF NEW.spend_delta > 0 OR NOT ludy_ads.autopilot_standing_now(NEW.policy_id) THEN
        RAISE EXCEPTION 'ADS_AUTOPILOT_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    END IF;
    NEW.created_at := pg_catalog.clock_timestamp();
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.policy_id IS DISTINCT FROM OLD.policy_id OR NEW.ad_account_id IS DISTINCT FROM OLD.ad_account_id
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key OR NEW.action_kind IS DISTINCT FROM OLD.action_kind
     OR NEW.reason_code IS DISTINCT FROM OLD.reason_code
     OR NEW.policy_hash IS DISTINCT FROM OLD.policy_hash OR NEW.policy_proposal_id IS DISTINCT FROM OLD.policy_proposal_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'ADS_AUTOPILOT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NEW.action_kind IN ('auto_pause', 'auto_budget_lower', 'auto_rebalance') AND NEW.spend_delta > 0 THEN
    RAISE EXCEPTION 'ADS_AUTOPILOT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  NEW.updated_at := pg_catalog.clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.autopilot_action_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS autopilot_action_guard ON ludy_ads.ad_autopilot_action;
CREATE TRIGGER autopilot_action_guard BEFORE INSERT OR UPDATE ON ludy_ads.ad_autopilot_action FOR EACH ROW EXECUTE FUNCTION ludy_ads.autopilot_action_guard();
ALTER TABLE ludy_ads.ad_autopilot_action ENABLE ALWAYS TRIGGER autopilot_action_guard;

-- ============================================================================
-- 4. Lower-first rebalance enforcement on ludy_ads.ad_manage_change
-- ============================================================================
ALTER TABLE ludy_ads.ad_manage_change ADD COLUMN IF NOT EXISTS autopilot_action_id uuid;
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'ad_manage_change_autopilot_action_fk' AND conrelid = 'ludy_ads.ad_manage_change'::regclass
  ) THEN
    ALTER TABLE ludy_ads.ad_manage_change
      ADD CONSTRAINT ad_manage_change_autopilot_action_fk
      FOREIGN KEY (org_id, autopilot_action_id) REFERENCES ludy_ads.ad_autopilot_action (org_id, id) ON DELETE CASCADE;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS ad_manage_change_autopilot_idx
  ON ludy_ads.ad_manage_change (org_id, autopilot_action_id) WHERE autopilot_action_id IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_ads.manage_change_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := CASE WHEN ludy_kernel.ctx_actor_type() = 'user' THEN ludy_kernel.ctx_user_id() END;
  v_role text;
  v_launch record;
  v_hold record;
  v_setting record;
  v_account record;
  v_object record;
  v_action record;
  v_policy record;
  v_loser record;
  v_loser_hold record;
  v_winner_days integer;
  v_loser_days integer;
  v_command text;
  v_match jsonb;
  v_amount numeric;
  v_proposal uuid;
  v_payload jsonb;
  v_today date;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
      RETURN NEW;
    END IF;
    IF NEW.state <> 'queued' OR NEW.code IS NOT NULL OR NEW.settled_on IS NOT NULL OR NEW.settled_at IS NOT NULL THEN
      RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    IF NEW.autopilot_action_id IS NOT NULL THEN
      -- Autonomous Uy Autopilot path: system actor only, standing R3 policy required, lower-first rebalance invariant.
      IF v_actor IS DISTINCT FROM 'system' THEN
        RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      IF NEW.kind NOT IN ('pause', 'budget_lower', 'budget_raise') THEN
        RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      SELECT aa.id, aa.policy_id, aa.ad_account_id, aa.action_kind, aa.policy_hash, aa.policy_proposal_id
      INTO v_action
      FROM ludy_ads.ad_autopilot_action aa
      WHERE aa.org_id = NEW.org_id AND aa.id = NEW.autopilot_action_id;
      IF NOT FOUND OR v_action.ad_account_id <> NEW.ad_account_id THEN
        RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      SELECT ap.id, ap.proposal_id, ap.policy_hash, ap.approved_by, ap.auto_pause_enabled, ap.auto_rebalance_enabled
      INTO v_policy
      FROM ludy_ads.ad_autopilot_policy ap
      WHERE ap.org_id = NEW.org_id AND ap.id = v_action.policy_id;
      IF NOT FOUND
         OR v_action.policy_hash IS DISTINCT FROM v_policy.policy_hash
         OR v_action.policy_proposal_id IS DISTINCT FROM v_policy.proposal_id
         OR NOT ludy_ads.autopilot_standing(NEW.org_id, v_policy.id, v_policy.proposal_id) THEN
        RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    ELSE
      -- Original human path (unchanged).
      IF v_user IS NULL THEN
        RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      SELECT m.role INTO v_role FROM ludy_kernel.tenant_member m WHERE m.org_id = NEW.org_id AND m.user_id = v_user;
      IF v_role IS DISTINCT FROM 'owner' AND v_role IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    END IF;

    SELECT l.state, l.ad_account_id, l.start_on, l.currency INTO v_launch FROM ludy_ads.ad_launch l WHERE l.org_id = NEW.org_id AND l.id = NEW.launch_id;
    IF NOT FOUND OR v_launch.ad_account_id <> NEW.ad_account_id OR v_launch.state NOT IN ('live', 'needs_attention') OR (v_launch.state = 'needs_attention' AND NEW.kind <> 'pause') THEN
      RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    -- The object is one the launch recorded, with the platform's id as recorded.
    SELECT o.level, o.external_id INTO v_object FROM ludy_ads.ad_object o WHERE o.org_id = NEW.org_id AND o.launch_id = NEW.launch_id AND o.slot = NEW.slot;
    IF NOT FOUND OR v_object.level <> NEW.level OR v_object.external_id <> NEW.object_id THEN
      RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    SELECT s.write_enabled, s.launches_blocked INTO v_setting FROM ludy_ads.ad_org_setting s WHERE s.org_id = NEW.org_id ORDER BY s.id LIMIT 1;
    SELECT a.write_enabled, a.time_zone INTO v_account FROM ludy_ads.ad_account a WHERE a.org_id = NEW.org_id AND a.id = NEW.ad_account_id;
    -- Anything but a pause needs running ads on for the org and the account; what can start or raise spend also needs launches not blocked.
    IF NEW.kind <> 'pause' AND (v_setting.write_enabled IS NOT TRUE OR v_account.write_enabled IS NOT TRUE) THEN
      RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.kind IN ('resume', 'budget_raise', 'schedule_extend') AND v_setting.launches_blocked IS NOT FALSE THEN
      RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    -- What can start or raise spend is refused for an ad set or a campaign that was archived: it no longer delivers.
    IF NEW.kind IN ('resume', 'budget_raise', 'schedule_extend') AND EXISTS (
         SELECT 1 FROM ludy_ads.ad_manage_change x WHERE x.org_id = NEW.org_id AND x.launch_id = NEW.launch_id AND x.kind = 'archive' AND x.state = 'applied' AND x.slot IN ('campaign', 'ad_set')) THEN
      RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    SELECT h.daily_budget, h.end_on INTO v_hold FROM ludy_ads.launch_hold(NEW.org_id, NEW.launch_id) h;
    v_today := ludy_ads.launch_today(v_account.time_zone);
    IF NEW.kind IN ('budget_lower', 'budget_raise') THEN
      IF NEW.from_budget IS DISTINCT FROM v_hold.daily_budget THEN
        RAISE EXCEPTION 'ADS_MANAGE_STALE' USING ERRCODE = '42501';
      END IF;
    ELSIF NEW.kind IN ('schedule_shorten', 'schedule_extend') THEN
      IF NEW.from_end_on IS DISTINCT FROM v_hold.end_on THEN
        RAISE EXCEPTION 'ADS_MANAGE_STALE' USING ERRCODE = '42501';
      END IF;
      IF NEW.kind = 'schedule_extend' AND NEW.to_end_on - v_launch.start_on > 89 THEN
        RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      IF NEW.kind = 'schedule_shorten' AND (NEW.to_end_on < v_launch.start_on OR NEW.to_end_on < v_today) THEN
        RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    END IF;
    IF NEW.kind IN ('budget_lower', 'schedule_shorten') AND EXISTS (
         SELECT 1 FROM ludy_ads.ad_manage_change u
         WHERE u.org_id = NEW.org_id AND u.launch_id = NEW.launch_id AND u.state = 'unclear'
           AND u.family = CASE NEW.kind WHEN 'budget_lower' THEN 'budget' ELSE 'schedule' END
           AND u.seq > COALESCE((SELECT pg_catalog.max(a.seq) FROM ludy_ads.ad_manage_change a WHERE a.org_id = u.org_id AND a.launch_id = u.launch_id AND a.family = u.family AND a.state = 'applied'), 0)) THEN
      RAISE EXCEPTION 'ADS_MANAGE_UNCLEAR' USING ERRCODE = '42501';
    END IF;

    IF NEW.autopilot_action_id IS NOT NULL THEN
      IF NEW.kind = 'pause' THEN
        IF v_policy.auto_pause_enabled IS NOT TRUE OR NEW.proposal_id IS NOT NULL THEN
          RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
        END IF;
      ELSIF NEW.kind = 'budget_lower' THEN
        IF (v_policy.auto_pause_enabled IS NOT TRUE AND v_policy.auto_rebalance_enabled IS NOT TRUE) OR NEW.proposal_id IS NOT NULL THEN
          RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
        END IF;
      ELSIF NEW.kind = 'budget_raise' THEN
        -- LOWER-FIRST INVARIANT: winner raise is ONLY allowed after paired loser budget_lower is applied,
        -- on a different launch, with raise <= confirmed lowered amount, and at most once per action.
        IF v_policy.auto_rebalance_enabled IS NOT TRUE OR v_action.action_kind <> 'auto_rebalance' THEN
          RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
        END IF;
        IF EXISTS (
          SELECT 1 FROM ludy_ads.ad_manage_change r
          WHERE r.org_id = NEW.org_id AND r.autopilot_action_id = NEW.autopilot_action_id AND r.kind = 'budget_raise'
        ) THEN
          RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
        END IF;
        SELECT c.launch_id, c.from_budget, c.to_budget, c.seq INTO v_loser
        FROM ludy_ads.ad_manage_change c
        WHERE c.org_id = NEW.org_id
          AND c.autopilot_action_id = NEW.autopilot_action_id
          AND c.kind = 'budget_lower'
          AND c.state = 'applied'
          AND c.launch_id <> NEW.launch_id
        ORDER BY c.seq DESC
        LIMIT 1;
        IF NOT FOUND OR (NEW.to_budget - NEW.from_budget) <= 0 OR (NEW.to_budget - NEW.from_budget) > (v_loser.from_budget - v_loser.to_budget) THEN
          RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
        END IF;
        -- Refuse winner raise if loser's campaign or ad_set was already paused/archived (or no ad was active) when loser budget_lower was queued,
        -- or if winner's campaign/ad_set is currently paused/archived (or has no active ad).
        IF EXISTS (
          SELECT 1 FROM ludy_ads.ad_manage_change x
          WHERE x.org_id = NEW.org_id AND x.launch_id = v_loser.launch_id
            AND x.seq < v_loser.seq AND x.slot IN ('campaign', 'ad_set')
            AND x.kind = 'archive' AND x.state = 'applied'
        ) OR EXISTS (
          SELECT 1 FROM (VALUES ('campaign'), ('ad_set')) AS sl(slot)
          WHERE COALESCE((
            SELECT x.kind FROM ludy_ads.ad_manage_change x
            WHERE x.org_id = NEW.org_id AND x.launch_id = v_loser.launch_id
              AND x.seq < v_loser.seq AND x.slot = sl.slot
              AND x.kind IN ('pause', 'resume', 'archive')
              AND (x.state = 'applied' OR (x.state = 'unclear' AND x.kind = 'resume'))
            ORDER BY x.seq DESC LIMIT 1
          ), 'resume') <> 'resume'
        ) OR NOT EXISTS (
          SELECT 1 FROM ludy_ads.ad_object ao
          WHERE ao.org_id = NEW.org_id AND ao.launch_id = v_loser.launch_id AND ao.level = 'ad'
            AND NOT EXISTS (
              SELECT 1 FROM ludy_ads.ad_manage_change x
              WHERE x.org_id = NEW.org_id AND x.launch_id = v_loser.launch_id
                AND x.seq < v_loser.seq AND x.slot = ao.slot
                AND x.kind = 'archive' AND x.state = 'applied'
            )
            AND COALESCE((
              SELECT x.kind FROM ludy_ads.ad_manage_change x
              WHERE x.org_id = NEW.org_id AND x.launch_id = v_loser.launch_id
                AND x.seq < v_loser.seq AND x.slot = ao.slot
                AND x.kind IN ('pause', 'resume', 'archive')
                AND (x.state = 'applied' OR (x.state = 'unclear' AND x.kind = 'resume'))
              ORDER BY x.seq DESC LIMIT 1
            ), 'resume') = 'resume'
        ) OR EXISTS (
          SELECT 1 FROM ludy_ads.ad_manage_change x
          WHERE x.org_id = NEW.org_id AND x.launch_id = NEW.launch_id
            AND x.slot IN ('campaign', 'ad_set')
            AND x.kind = 'archive' AND x.state = 'applied'
        ) OR EXISTS (
          SELECT 1 FROM (VALUES ('campaign'), ('ad_set')) AS sl(slot)
          WHERE COALESCE((
            SELECT x.kind FROM ludy_ads.ad_manage_change x
            WHERE x.org_id = NEW.org_id AND x.launch_id = NEW.launch_id
              AND x.slot = sl.slot
              AND x.kind IN ('pause', 'resume', 'archive')
              AND (x.state = 'applied' OR (x.state = 'unclear' AND x.kind = 'resume'))
            ORDER BY x.seq DESC LIMIT 1
          ), 'resume') <> 'resume'
        ) OR NOT EXISTS (
          SELECT 1 FROM ludy_ads.ad_object ao
          WHERE ao.org_id = NEW.org_id AND ao.launch_id = NEW.launch_id AND ao.level = 'ad'
            AND NOT EXISTS (
              SELECT 1 FROM ludy_ads.ad_manage_change x
              WHERE x.org_id = NEW.org_id AND x.launch_id = NEW.launch_id
                AND x.slot = ao.slot
                AND x.kind = 'archive' AND x.state = 'applied'
            )
            AND COALESCE((
              SELECT x.kind FROM ludy_ads.ad_manage_change x
              WHERE x.org_id = NEW.org_id AND x.launch_id = NEW.launch_id
                AND x.slot = ao.slot
                AND x.kind IN ('pause', 'resume', 'archive')
                AND (x.state = 'applied' OR (x.state = 'unclear' AND x.kind = 'resume'))
              ORDER BY x.seq DESC LIMIT 1
            ), 'resume') = 'resume'
        ) THEN
          RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
        END IF;
        -- Remaining-days commitment conservation: total remaining commitment added to winner must never exceed
        -- total remaining commitment released by loser (prevents moving daily budget from a 1-day loser to a 30-day winner).
        SELECT lh.end_on INTO v_loser_hold FROM ludy_ads.launch_hold(NEW.org_id, v_loser.launch_id) lh;
        v_winner_days := GREATEST(v_hold.end_on - v_today + 1, 0);
        v_loser_days := GREATEST(v_loser_hold.end_on - v_today + 1, 0);
        IF v_winner_days <= 0 OR v_loser_days <= 0
           OR (NEW.to_budget - NEW.from_budget) * v_winner_days > (v_loser.from_budget - v_loser.to_budget) * v_loser_days THEN
          RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
        END IF;
        NEW.proposal_id := v_policy.proposal_id;
      END IF;
      NEW.requested_by := v_policy.approved_by;
      NEW.created_at := pg_catalog.clock_timestamp();
      NEW.updated_at := NEW.created_at;
      RETURN NEW;
    END IF;

    IF NEW.kind IN ('resume', 'budget_raise', 'schedule_extend') THEN
      v_command := CASE NEW.kind WHEN 'resume' THEN 'ads.object.resume' WHEN 'budget_raise' THEN 'ads.budget.raise' ELSE 'ads.schedule.extend' END;
      v_amount := CASE NEW.kind
        WHEN 'budget_raise' THEN NEW.to_budget * (v_hold.end_on - v_launch.start_on + 1)
        WHEN 'schedule_extend' THEN v_hold.daily_budget * (NEW.to_end_on - v_launch.start_on + 1)
        ELSE v_hold.daily_budget * (v_hold.end_on - v_launch.start_on + 1) END;
      v_match := pg_catalog.jsonb_build_object('launchId', NEW.launch_id::text, 'adAccountId', NEW.ad_account_id::text, 'slot', NEW.slot);
      IF NOT ludy_ads.approved_execution(v_command, v_match, v_amount) THEN
        RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      SELECT p.id, p.payload INTO v_proposal, v_payload FROM ludy_kernel.proposal p
      WHERE p.org_id = NEW.org_id AND p.command = v_command AND p.status = 'approved' AND p.payload @> v_match AND p.decided_by = v_user AND p.decided_at = pg_catalog.now()
      ORDER BY p.id DESC LIMIT 1;
      IF v_proposal IS NULL
         OR (NEW.kind = 'budget_raise' AND (v_payload ->> 'toBudget')::numeric IS DISTINCT FROM NEW.to_budget)
         OR (NEW.kind = 'schedule_extend' AND (v_payload ->> 'toEndOn')::date IS DISTINCT FROM NEW.to_end_on) THEN
        RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      NEW.proposal_id := v_proposal;
    ELSIF NEW.proposal_id IS NOT NULL THEN
      RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    NEW.requested_by := v_user;
    NEW.created_at := pg_catalog.clock_timestamp();
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;

  -- UPDATE.
  IF NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id AND (pg_catalog.to_jsonb(NEW) - 'legal_entity_id' - 'family') = (pg_catalog.to_jsonb(OLD) - 'legal_entity_id' - 'family') THEN
    RETURN NEW;
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.id IS DISTINCT FROM OLD.id OR NEW.ad_account_id IS DISTINCT FROM OLD.ad_account_id OR NEW.launch_id IS DISTINCT FROM OLD.launch_id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.slot IS DISTINCT FROM OLD.slot OR NEW.level IS DISTINCT FROM OLD.level OR NEW.object_id IS DISTINCT FROM OLD.object_id
     OR NEW.from_budget IS DISTINCT FROM OLD.from_budget OR NEW.to_budget IS DISTINCT FROM OLD.to_budget OR NEW.from_end_on IS DISTINCT FROM OLD.from_end_on
     OR NEW.to_end_on IS DISTINCT FROM OLD.to_end_on OR NEW.proposal_id IS DISTINCT FROM OLD.proposal_id OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
     OR NEW.autopilot_action_id IS DISTINCT FROM OLD.autopilot_action_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NEW.state IS NOT DISTINCT FROM OLD.state AND NEW.code IS NOT DISTINCT FROM OLD.code AND NEW.settled_on IS NOT DISTINCT FROM OLD.settled_on AND NEW.settled_at IS NOT DISTINCT FROM OLD.settled_at THEN
    RETURN OLD;
  END IF;
  IF OLD.state = 'unclear' THEN
    IF v_actor IS DISTINCT FROM 'system' OR NEW.state NOT IN ('applied', 'failed') OR EXISTS (
         SELECT 1 FROM ludy_ads.ad_manage_change x
         WHERE x.org_id = OLD.org_id AND x.launch_id = OLD.launch_id AND x.family = OLD.family AND x.seq > OLD.seq AND x.state IN ('queued', 'applied', 'unclear')) THEN
      RAISE EXCEPTION 'ADS_MANAGE_FROZEN' USING ERRCODE = '42501';
    END IF;
  ELSIF OLD.state <> 'queued' THEN
    RAISE EXCEPTION 'ADS_MANAGE_FROZEN' USING ERRCODE = '42501';
  END IF;
  IF v_user IS NOT NULL THEN
    SELECT m.role INTO v_role FROM ludy_kernel.tenant_member m WHERE m.org_id = OLD.org_id AND m.user_id = v_user;
  END IF;
  IF NEW.state = 'cancelled' THEN
    IF v_actor IS DISTINCT FROM 'system' AND v_role IS DISTINCT FROM 'owner' AND v_role IS DISTINCT FROM 'admin' THEN
      RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF EXISTS (SELECT 1 FROM ludy_kernel.external_call e WHERE e.org_id = OLD.org_id AND e.key LIKE 'ads.manage:' || OLD.id::text || ':%') THEN
      RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.state IN ('applied', 'failed', 'unclear') THEN
    IF v_actor IS DISTINCT FROM 'system' THEN
      RAISE EXCEPTION 'ADS_MANAGE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  ELSE
    RAISE EXCEPTION 'ADS_MANAGE_STATE' USING ERRCODE = '42501';
  END IF;
  IF NEW.state = 'applied' THEN
    SELECT a.time_zone INTO v_account FROM ludy_ads.ad_account a WHERE a.org_id = OLD.org_id AND a.id = OLD.ad_account_id;
    NEW.settled_on := ludy_ads.launch_today(v_account.time_zone);
  ELSE
    NEW.settled_on := NULL;
  END IF;
  NEW.settled_at := pg_catalog.clock_timestamp();
  NEW.updated_at := NEW.settled_at;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.manage_change_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS manage_change_guard ON ludy_ads.ad_manage_change;
CREATE TRIGGER manage_change_guard BEFORE INSERT OR UPDATE ON ludy_ads.ad_manage_change FOR EACH ROW EXECUTE FUNCTION ludy_ads.manage_change_guard();
ALTER TABLE ludy_ads.ad_manage_change ENABLE ALWAYS TRIGGER manage_change_guard;

-- System-only helper (SECURITY INVOKER) to queue an autopilot manage change and emit ads.manage.queued
-- through ludy_kernel.emit. Because manage_change_guard is ENABLE ALWAYS, every safety invariant still
-- runs on the INSERT (including standing policy and lower-first verification).
CREATE OR REPLACE FUNCTION ludy_ads.autopilot_queue_manage_change(
  p_action_id uuid,
  p_launch_id uuid,
  p_ad_account_id uuid,
  p_legal_entity_id uuid,
  p_kind text,
  p_slot text,
  p_level text,
  p_object_id text,
  p_from_budget numeric,
  p_to_budget numeric
) RETURNS uuid
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_id uuid;
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'ADS_AUTOPILOT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  INSERT INTO ludy_ads.ad_manage_change (
    org_id, ad_account_id, launch_id, legal_entity_id,
    kind, slot, level, object_id,
    from_budget, to_budget, autopilot_action_id
  ) VALUES (
    v_org, p_ad_account_id, p_launch_id, p_legal_entity_id,
    p_kind, p_slot, p_level, p_object_id,
    p_from_budget, p_to_budget, p_action_id
  )
  RETURNING id INTO v_id;

  PERFORM ludy_kernel.emit(
    'ads.manage.queued',
    pg_catalog.jsonb_build_object('changeId', v_id, 'launchId', p_launch_id, 'adAccountId', p_ad_account_id),
    NULL
  );

  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.autopilot_queue_manage_change(uuid, uuid, uuid, uuid, text, text, text, text, numeric, numeric)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.autopilot_queue_manage_change(uuid, uuid, uuid, uuid, text, text, text, text, numeric, numeric)
  TO ludy_tenant;

-- ============================================================================
-- 5. pg-boss queue for Uy Autopilot per-org sweeps
-- ============================================================================
-- migration-lint: cross-module #13209 register pg-boss queue for Uy Autopilot per-org sweeps
SELECT ludy_jobs.create_queue('ads-autopilot', '{"policy":"stately","deadLetter":"kernel-job.dlq"}'::jsonb);

-- ============================================================================
-- 6. Restate ludy_kernel.org_purge(integer) verbatim adding ad_manage_change, ad_autopilot_action, and ad_autopilot_policy ahead of ludy_kernel.proposal
-- ============================================================================
-- migration-lint: cross-module #13209 org_purge restates the full cross-module table list from 20270610210000_ludy_crm_rep_mailbox_sync.sql verbatim, deleting ludy_ads.ad_manage_change, ludy_ads.ad_autopilot_action, and ludy_ads.ad_autopilot_policy ahead of ludy_kernel.proposal and ludy_ads.ad_account
CREATE OR REPLACE FUNCTION ludy_kernel.org_purge(p_min_days integer)
 RETURNS TABLE(outcome text, counts jsonb, blob_keys text[])
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_refusal text;
  v_n bigint;
  v_t text;
  v_deleted jsonb := '{}'::jsonb;
  v_pinned jsonb := '{}'::jsonb;
  v_anonymized bigint;
  v_keep_proposal uuid[];
  v_keep_task uuid[];
  v_keep_position uuid[];
  v_keep_run uuid[];
  v_keep_agent uuid[];
  v_keep_variant uuid[];
  v_keep_post uuid[];
  v_keep_connection uuid[];
  v_keep_party uuid[];
  v_keep_file uuid[];
  v_keep_signed_file uuid[];
  v_keys text[];
  v_conversation_keys text[];
  v_note_attachment_keys text[];
  v_project_attachment_keys text[];
  v_hr_cv_keys text[];
  v_coworker_attachment_keys text[];
  v_prev_lc_messages text;
  v_pin_lc_messages boolean := false;
  -- Rows of these tables are deleted whole, in this order (children before the rows they reference).
  v_kernel_first text[] := ARRAY[
    'ludy_email.provider_event_pending', 'ludy_email.provider_account_secret', 'ludy_email.provider_account',
    'ludy_email.webhook_delivery', 'ludy_email.webhook_endpoint',
    'ludy_email.api_daily_usage',
    'ludy_email.journey_step_log', 'ludy_email.journey_enrollment', 'ludy_email.journey',
    'ludy_email.sequence_enrollment', 'ludy_email.sequence_step', 'ludy_email.sequence',
    'ludy_email.signup_form', 'ludy_email.topic',
    'ludy_email.template_version', 'ludy_email.template', 'ludy_email.dkim_key', 'ludy_email.sender_domain',
    'ludy_messenger.outgoing_webhook_delivery', 'ludy_messenger.outgoing_webhook', 'ludy_messenger.incoming_webhook', 'ludy_messenger.read_cursor', 'ludy_messenger.message_reaction', 'ludy_messenger.message', 'ludy_messenger.channel_member', 'ludy_messenger.channel',
    'ludy_analytics.anomaly_alert', 'ludy_analytics.query_usage_daily', 'ludy_analytics.saved_view', 'ludy_analytics.cohort_retention_daily', 'ludy_analytics.metric_daily', 'ludy_analytics.data_source',
    'ludy_kernel.contact_point',
    'ludy_kernel.api_key',
    'ludy_kernel.external_mcp_action_proposal', 'ludy_kernel.external_mcp_tool', 'ludy_kernel.external_mcp_server_secret', 'ludy_kernel.external_mcp_server',
    'ludy_sign.api_key',
    'ludy_sign.playbook_check', 'ludy_sign.playbook_rule',
    'ludy_sign.webhook_delivery', 'ludy_sign.webhook',
    'ludy_sign.brand_settings', 'ludy_sign.reminder_settings', 'ludy_sign.messaging_delivery', 'ludy_sign.messaging_settings', 'ludy_sign.org_seal_config', 'ludy_sign.member_signature', 'ludy_sign.org_stamp',
    'ludy_sign.kyc_check',
    'ludy_sign.envelope_obligation',
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection', 'ludy_sign.member_ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_catalog_source', 'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_anchor_receipt', 'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_change_request',
    'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer_page_view', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope_post_seal_state', 'ludy_sign.envelope',
    'ludy_kernel.member_vy_memory', 'ludy_kernel.member_vy_result',
    'ludy_hr.preboarding_invite', 'ludy_hr.record_minutes', 'ludy_hr.interview_booking_link', 'ludy_hr.interview_scorecard', 'ludy_hr.job_offer', 'ludy_hr.candidate', 'ludy_hr.job_opening',
    'ludy_hr.payroll_bank_template', 'ludy_hr.dependent_request', 'ludy_hr.payroll_dependent', 'ludy_hr.kiosk_offline_punch', 'ludy_hr.employee_kiosk_pin', 'ludy_hr.branch_qr_secret', 'ludy_hr.attendance_log', 'ludy_hr.kiosk_device', 'ludy_hr.attendance_qr_config', 'ludy_hr.workplace_geofence', 'ludy_hr.overtime_request', 'ludy_hr.probation_review', 'ludy_hr.leave_request', 'ludy_hr.payroll_leave_entry', 'ludy_hr.offboarding_task', 'ludy_hr.employee_asset_handover', 'ludy_hr.onboarding_submission', 'ludy_hr.one_on_one_note', 'ludy_hr.okr_key_result', 'ludy_hr.okr_objective', 'ludy_hr.shift_open_claim', 'ludy_hr.shift_open_slot', 'ludy_hr.shift_swap_request', 'ludy_hr.shift_assignment', 'ludy_hr.shift_staffing_target', 'ludy_hr.shift_template', 'ludy_hr.pulse_participation', 'ludy_hr.pulse_response', 'ludy_hr.pulse_survey_secret', 'ludy_hr.pulse_survey', 'ludy_hr.chat_delivery', 'ludy_hr.member_chat_link', 'ludy_hr.chat_channel_target', 'ludy_hr.chat_channel', 'ludy_hr.contractor_payout', 'ludy_hr.contractor_commitment', 'ludy_hr.contractor', 'ludy_hr.payroll_employee', 'ludy_hr.work_location', 'ludy_hr.department',
    'ludy_meetings.sample_dismissal', 'ludy_meetings.tracker_alert', 'ludy_meetings.tracker_term', 'ludy_meetings.glossary_term', 'ludy_meetings.minutes_template', 'ludy_meetings.chat_post_body', 'ludy_meetings.chat_post', 'ludy_meetings.chat_channel_target', 'ludy_meetings.chat_channel', 'ludy_meetings.morning_brief_lines', 'ludy_meetings.morning_notice', 'ludy_meetings.weekly_notice', 'ludy_meetings.calendar_agenda', 'ludy_meetings.bot_session', 'ludy_meetings.capture_session', 'ludy_meetings.hook_delivery', 'ludy_meetings.member_hook', 'ludy_meetings.minutes_version', 'ludy_meetings.translation', 'ludy_meetings.meeting_brief_draft', 'ludy_meetings.meeting_note', 'ludy_meetings.media_key', 'ludy_meetings.minutes_hr_link', 'ludy_meetings.minutes_link', 'ludy_meetings.meeting_label', 'ludy_meetings.action_item', 'ludy_meetings.meeting_result', 'ludy_meetings.transcript_segment', 'ludy_meetings.live_line', 'ludy_meetings.live_chunk', 'ludy_meetings.audio_segment', 'ludy_meetings.meeting_video', 'ludy_meetings.meeting_reader', 'ludy_meetings.meeting',
    'ludy_kernel.zalo_broadcast', 'ludy_kernel.zalo_broadcast_opt_out', 'ludy_kernel.zalo_broadcast_config',
    'ludy_crm.dy_action_bundle', 'ludy_crm.pre_meeting_brief',
    'ludy_kernel.saved_reply', 'ludy_kernel.web_chat_session', 'ludy_kernel.web_chat_widget', 'ludy_kernel.conversation_routing_cursor', 'ludy_kernel.conversation_routing_rule', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_comment_log', 'ludy_kernel.conversation_comment_opt_out', 'ludy_kernel.conversation_comment_suggestion', 'ludy_kernel.conversation_faq_hit', 'ludy_kernel.conversation_faq_suggestion', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_comment_rule', 'ludy_kernel.conversation_faq_rule', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_finance.ad_invoice_posting', 'ludy_ads.conversion_destination_secret', 'ludy_ads.conversion_event_log', 'ludy_ads.conversion_destination', 'ludy_ads.party_conversion_consent', 'ludy_ads.ad_creative_request', 'ludy_ads.ad_creative_asset', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_attachment', 'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.member_nav_prefs', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.notebook_share_otp', 'ludy_notes.notebook_share_link', 'ludy_notes.sop_onboarding_assignment', 'ludy_notes.sop_onboarding_pack_item', 'ludy_notes.sop_onboarding_pack', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
    'ludy_projects.project_rfi_submittal_entry', 'ludy_projects.project_rfi_submittal',
    'ludy_projects.project_drawing_revisions', 'ludy_projects.project_drawings',
    'ludy_projects.project_equipment_photos', 'ludy_projects.project_equipment_checkouts', 'ludy_projects.project_equipment_assets',
    'ludy_projects.project_punch_item_photos', 'ludy_projects.project_punch_items', 'ludy_projects.project_handovers',
    'ludy_projects.project_material_receipt',
    'ludy_projects.project_subcontract_cert', 'ludy_projects.project_subcontract',
    'ludy_projects.project_site_log_photo', 'ludy_projects.project_site_log',
    'ludy_projects.project_deliverable_proof_pin', 'ludy_projects.project_deliverable_proof_revision', 'ludy_projects.project_deliverable_proof',
    'ludy_projects.project_snag', 'ludy_projects.project_warranty',
    'ludy_projects.project_cash_advance_settlement', 'ludy_projects.project_cash_advance', 'ludy_projects.project_material_return', 'ludy_projects.project_material_issue',
    'ludy_projects.project_work_order_attachment', 'ludy_projects.project_work_order_submission', 'ludy_projects.project_work_order',
    'ludy_projects.project_expense',
    'ludy_projects.project_budget_line',
    'ludy_projects.project_intake_form',
    'ludy_projects.portal_notification', 'ludy_projects.portal_zns_consent', 'ludy_projects.portal_messaging_settings', 'ludy_projects.portal_otp', 'ludy_projects.portal_csat_rating', 'ludy_projects.portal_feedback', 'ludy_projects.portal_update', 'ludy_projects.portal_document_request', 'ludy_projects.portal_task', 'ludy_projects.project_change_order', 'ludy_projects.portal_link',
    'ludy_projects.github_webhook_notice', 'ludy_projects.github_webhook_hook', 'ludy_projects.github_sync_delivery', 'ludy_projects.github_task_link', 'ludy_projects.github_project_repo', 'ludy_projects.github_project_binding',
    'ludy_projects.project_cycle_snapshot', 'ludy_projects.project_cycle_task_history',
    'ludy_projects.project_comms_read', 'ludy_projects.project_comms_attachment', 'ludy_projects.project_comms_bookmark', 'ludy_projects.project_comms_message', 'ludy_projects.project_comms_thread', 'ludy_projects.project_comms_channel',
    'ludy_projects.task_attachment', 'ludy_projects.task_attachment_blob_cleanup', 'ludy_projects.project_automation_proposal', 'ludy_projects.project_automation_run', 'ludy_projects.project_automation_rule', 'ludy_projects.project_issue_template', 'ludy_projects.project_task_label', 'ludy_projects.project_label', 'ludy_projects.project_triage_item', 'ludy_projects.time_entry', 'ludy_projects.task_dependency', 'ludy_projects.project_task', 'ludy_projects.project_column', 'ludy_projects.project_cycle', 'ludy_projects.project_goal_link', 'ludy_projects.project_goal', 'ludy_projects.project_task_field_value', 'ludy_projects.project_custom_field', 'ludy_projects.project_meta_field_value', 'ludy_projects.project_meta_field', 'ludy_projects.sop_playbook_run', 'ludy_projects.sop_playbook', 'ludy_projects.project_milestone', 'ludy_projects.project_member', 'ludy_projects.member_capacity', 'ludy_projects.project_saved_view', 'ludy_projects.project',
    'ludy_kernel.activity', 'ludy_kernel.agent_wakeup', 'ludy_kernel.extraction',
    'ludy_kernel.push_subscription', 'ludy_kernel.native_push_device', 'ludy_kernel.native_push_sent', 'ludy_kernel.notification', 'ludy_kernel.notification_mute', 'ludy_kernel.inbox_item',
    'ludy_kernel.mail_event', 'ludy_kernel.mail_suppression', 'ludy_kernel.mail_message',
    'ludy_kernel.org_external_link', 'ludy_kernel.member_invite', 'ludy_kernel.auth_session_org', 'ludy_kernel.inbound_drop',
    'ludy_kernel.idempotency_key', 'ludy_kernel.extension_token', 'ludy_kernel.extension_auth_code', 'ludy_kernel.agent_wake_delivery', 'ludy_kernel.agent_wake_signal_seen', 'ludy_kernel.agent_grant_wake', 'ludy_kernel.agent_grant', 'ludy_kernel.partner_grant', 'ludy_kernel.oauth_state', 'ludy_kernel.outbox_pending', 'ludy_kernel.outbox_held',
    'ludy_kernel.proposal_policy', 'ludy_kernel.refusal_tally', 'ludy_kernel.tax_lookup_cache', 'ludy_kernel.tax_obligation_done',
    'ludy_kernel.usage_deferral', 'ludy_kernel.file_upload', 'ludy_kernel.record_le',
    'ludy_kernel.ai_overage_event', 'ludy_kernel.ai_step', 'ludy_kernel.coworker_provision_retry', 'ludy_kernel.ai_budget_reservation', 'ludy_kernel.budget_policy', 'ludy_kernel.kill_switch', 'ludy_kernel.credential', 'ludy_kernel.subject_key', 'ludy_kernel.calendar_credential',
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_notice', 'ludy_finance.payment_collection_hook', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.lead_score_snapshot', 'ludy_crm.lead_score_rule', 'ludy_crm.restock_waitlist', 'ludy_crm.party_loyalty', 'ludy_crm.loyalty_tier', 'ludy_crm.lifecycle_reminder', 'ludy_crm.party_profile', 'ludy_crm.price_list_item', 'ludy_crm.price_list', 'ludy_crm.item_bundle_line', 'ludy_crm.item_bundle', 'ludy_crm.sales_target', 'ludy_crm.rep_mailbox_proposal', 'ludy_crm.rep_mailbox_message', 'ludy_crm.rep_mailbox_credential', 'ludy_crm.rep_mailbox_connection', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.group_session_registration', 'ludy_crm.group_session', 'ludy_crm.session_credit_ledger', 'ludy_crm.customer_service_pack', 'ludy_crm.service_pack_template', 'ludy_crm.customer_feedback', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.retainer_cycle', 'ludy_crm.retainer', 'ludy_crm.referral_conversion', 'ludy_crm.customer_referral_code', 'ludy_crm.referral_program', 'ludy_crm.promo_redemption', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.affiliate_commission_ledger', 'ludy_crm.order_return_claim', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.gift_card_ledger', 'ludy_crm.sales_order_payment_milestone', 'ludy_crm.customer_portal_link', 'ludy_crm.sales_order_link', 'ludy_crm.sales_order', 'ludy_crm.affiliate_partner', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote_payment_milestone', 'ludy_crm.quote', 'ludy_crm.gift_card', 'ludy_crm.promo_code', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.custom_field_value', 'ludy_crm.custom_field_definition', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.pipeline', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page',
    'ludy_social.campaign_qr_scan_daily', 'ludy_social.campaign_qr',
    'ludy_social.landing_page_catalog_item', 'ludy_social.landing_page_submission', 'ludy_social.landing_page',
    'ludy_social.marketing_campaign_item', 'ludy_social.marketing_campaign',
    'ludy_social.brand_voice',
    'ludy_social.calendar_feed', 'ludy_social.calendar_note', 'ludy_social.channel_policy',
    'ludy_social.channel_set', 'ludy_social.chat_alert_target', 'ludy_social.chat_alert',
    'ludy_social.feed_item', 'ludy_social.feed', 'ludy_social.idea_label', 'ludy_social.idea',
    'ludy_social.post_label', 'ludy_social.queue_slot', 'ludy_social.queue', 'ludy_social.label',
    'ludy_social.link_preview', 'ludy_social.listening_item', 'ludy_social.listening_source_secret', 'ludy_social.listening_source',
    'ludy_social.media_tag', 'ludy_social.metric_snapshot',
    'ludy_social.notification', 'ludy_social.notification_mail_off', 'ludy_social.notification_mute', 'ludy_social.occasion_off',
    'ludy_social.post_comment', 'ludy_social.post_media', 'ludy_social.post_version', 'ludy_social.publish_hold', 'ludy_social.report_link',
    'ludy_social.report_schedule_run', 'ludy_social.report_schedule', 'ludy_social.review_feedback',
    'ludy_social.review_link_post', 'ludy_social.review_link', 'ludy_social.short_link_click',
    'ludy_social.short_link', 'ludy_social.snippet', 'ludy_social.watermark', 'ludy_social.report_branding', 'ludy_social.goal', 'ludy_social.banned_word', 'ludy_social.external_import', 'ludy_social.external_post', 'ludy_social.review_check', 'ludy_social.digest_week', 'ludy_social.channel_option', 'ludy_social.media_attribution', 'ludy_social.saved_view', 'ludy_social.media_archive'];
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ORG_PURGE_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'ORG_PURGE_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('kernel.org.purge:' || v_org::text, 0));
  PERFORM 1 FROM ludy_kernel.tenant t WHERE t.org_id = v_org FOR UPDATE;
  v_refusal := ludy_kernel.org_purge_refusal(v_org, p_min_days);
  IF v_refusal IS NOT NULL THEN
    outcome := v_refusal;
    RETURN NEXT;
    RETURN;
  END IF;

  PERFORM pg_catalog.set_config('ludy.org_purge', v_org::text, true);
  DELETE FROM ludy_crm.attribution_touch t WHERE t.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_crm.attribution_touch', v_n);
  DELETE FROM ludy_email.campaign_link cl WHERE cl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_link', v_n);
  DELETE FROM ludy_email.campaign_recipient cr WHERE cr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_recipient', v_n);
  DELETE FROM ludy_email.campaign_approval ca WHERE ca.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_approval', v_n);
  DELETE FROM ludy_email.campaign c WHERE c.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign', v_n);
  DELETE FROM ludy_email.audience_member am WHERE am.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.audience_member', v_n);
  DELETE FROM ludy_email.audience a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.audience', v_n);
  DELETE FROM ludy_email.marketing_setting ms WHERE ms.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.marketing_setting', v_n);
  DELETE FROM ludy_email.unsubscribe_revocation ur WHERE ur.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.unsubscribe_revocation', v_n);
  DELETE FROM ludy_email.opt_in_token oit WHERE oit.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.opt_in_token', v_n);
  DELETE FROM ludy_email.subscription sub WHERE sub.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.subscription', v_n);
  DELETE FROM ludy_email.consent_event ce WHERE ce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.consent_event', v_n);
  DELETE FROM ludy_kernel.task_comment c WHERE c.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.task_comment', v_n);
  DELETE FROM ludy_social.post_approval a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post_approval', v_n);
  DELETE FROM ludy_sign.signing_event se WHERE se.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_sign.signing_event', v_n);
  v_keep_signed_file := ARRAY(SELECT d.signed_file_id FROM ludy_finance.einvoice_draft d WHERE d.org_id = v_org AND d.signed_file_id IS NOT NULL);
  DELETE FROM ludy_finance.einvoice_notice n WHERE n.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_notice', v_n);
  DELETE FROM ludy_finance.disbursement_webhook_notice dwn WHERE dwn.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_notice', v_n);
  DELETE FROM ludy_finance.disbursement_webhook_event dwe WHERE dwe.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_event', v_n);
  DELETE FROM ludy_finance.disbursement_webhook_hook dwh WHERE dwh.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_hook', v_n);
  DELETE FROM ludy_finance.disbursement_batch_item dbi WHERE dbi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_batch_item', v_n);
  DELETE FROM ludy_finance.disbursement_batch db WHERE db.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_batch', v_n);
  DELETE FROM ludy_finance.disbursement_limit_policy dlp WHERE dlp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_limit_policy', v_n);
  DELETE FROM ludy_finance.supplier_payment sp WHERE sp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_payment', v_n);
  DELETE FROM ludy_finance.supplier_bank_account_change h WHERE h.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account_change', v_n);
  DELETE FROM ludy_finance.supplier_bank_account b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account', v_n);
  DELETE FROM ludy_finance.recurring_invoice_generation rig WHERE rig.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_invoice_generation', v_n);
  DELETE FROM ludy_finance.recurring_invoice_template rit WHERE rit.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_invoice_template', v_n);
  DELETE FROM ludy_finance.recurring_sales_invoice_run rsr WHERE rsr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_sales_invoice_run', v_n);
  DELETE FROM ludy_finance.recurring_sales_invoice rsi WHERE rsi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_sales_invoice', v_n);
  DELETE FROM ludy_finance.einvoice_draft_line l WHERE l.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_draft_line', v_n);
  DELETE FROM ludy_finance.einvoice_draft d WHERE d.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_draft', v_n);
  DELETE FROM ludy_hr.candidate_email_delivery ced WHERE ced.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.candidate_email_delivery', v_n);
  DELETE FROM ludy_hr.candidate_stage_transition cst WHERE cst.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.candidate_stage_transition', v_n);
  DELETE FROM ludy_hr.attendance_import_batch aib WHERE aib.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_import_batch', v_n);
  DELETE FROM ludy_hr.employee_profile_change_request pcr WHERE pcr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_profile_change_request', v_n);
  DELETE FROM ludy_hr.employment_letter_request elr WHERE elr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employment_letter_request', v_n);
  DELETE FROM ludy_hr.pit_finalization_item pfi WHERE pfi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.pit_finalization_item', v_n);
  DELETE FROM ludy_hr.approval_delegation ad WHERE ad.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.approval_delegation', v_n);
  DELETE FROM ludy_hr.salary_advance_installment sai WHERE sai.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.salary_advance_installment', v_n);
  DELETE FROM ludy_hr.salary_advance_request r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.salary_advance_request', v_n);
  DELETE FROM ludy_hr.leave_carryover_entry lce WHERE lce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.leave_carryover_entry', v_n);
  DELETE FROM ludy_hr.employee_recognition_discipline erd WHERE erd.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_recognition_discipline', v_n);
  DELETE FROM ludy_hr.payroll_adjustment_item a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_adjustment_item', v_n);
  DELETE FROM ludy_hr.commission_statement_line csl WHERE csl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.commission_statement_line', v_n);
  DELETE FROM ludy_hr.commission_plan cp WHERE cp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.commission_plan', v_n);
  DELETE FROM ludy_hr.headcount_budget_line hbl WHERE hbl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.headcount_budget_line', v_n);
  DELETE FROM ludy_hr.payroll_budget_plan pbp WHERE pbp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_budget_plan', v_n);
  DELETE FROM ludy_hr.global_deduction_rule gdr WHERE gdr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.global_deduction_rule', v_n);
  DELETE FROM ludy_hr.staff_expense_claim sec WHERE sec.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.staff_expense_claim', v_n);
  DELETE FROM ludy_hr.staff_expense_policy sep WHERE sep.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.staff_expense_policy', v_n);
  DELETE FROM ludy_hr.business_trip_expense bte WHERE bte.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.business_trip_expense', v_n);
  DELETE FROM ludy_hr.kpi_commission_entry kce WHERE kce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.kpi_commission_entry', v_n);
  DELETE FROM ludy_hr.recurring_allowance ra WHERE ra.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.recurring_allowance', v_n);
  DELETE FROM ludy_hr.attendance_bonus_policy abp WHERE abp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_bonus_policy', v_n);
  DELETE FROM ludy_hr.comp_off_entry coe WHERE coe.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.comp_off_entry', v_n);
  DELETE FROM ludy_hr.timesheet_confirmation tc WHERE tc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.timesheet_confirmation', v_n);
  DELETE FROM ludy_hr.timesheet_period tp WHERE tp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.timesheet_period', v_n);
  DELETE FROM ludy_hr.attendance_correction_request acr WHERE acr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_correction_request', v_n);
  DELETE FROM ludy_hr.org_holiday_override oho WHERE oho.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.org_holiday_override', v_n);
  DELETE FROM ludy_hr.business_trip_request b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.business_trip_request', v_n);
  DELETE FROM ludy_hr.payslip_email_delivery ped WHERE ped.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payslip_email_delivery', v_n);
  DELETE FROM ludy_hr.payslip_receipt pr WHERE pr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payslip_receipt', v_n);
  DELETE FROM ludy_hr.policy_acknowledgement pa WHERE pa.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.policy_acknowledgement', v_n);
  DELETE FROM ludy_hr.bhxh_c12_reconcile bcr WHERE bcr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.bhxh_c12_reconcile', v_n);
  DELETE FROM ludy_hr.payroll_branch_allocation pba WHERE pba.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_branch_allocation', v_n);
  DELETE FROM ludy_hr.payroll_line l WHERE l.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_line', v_n);
  DELETE FROM ludy_hr.payroll_run r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_run', v_n);
  DELETE FROM ludy_hr.employee_lifecycle_change elc WHERE elc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_lifecycle_change', v_n);
  DELETE FROM ludy_hr.review_participant rp WHERE rp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_participant', v_n);
  DELETE FROM ludy_hr.review_cycle rc WHERE rc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_cycle', v_n);
  DELETE FROM ludy_hr.contract_addendum ca WHERE ca.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.contract_addendum', v_n);
  DELETE FROM ludy_hr.employee_certificate ec WHERE ec.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_certificate', v_n);
  DELETE FROM ludy_hr.employee_document ed WHERE ed.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_document', v_n);
  DELETE FROM ludy_hr.payroll_employment e WHERE e.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_employment', v_n);
  -- ludy_kernel.tax_profile_purge_gate() (BEFORE DELETE trigger a_tax_profile_purge_gate) checks the exact
  -- PG_CONTEXT caller frame for the statement below: keep `DELETE FROM ludy_kernel.tax_profile tp WHERE tp.org_id = v_org;`
  -- verbatim inside the ludy.org_purge window (covered by books-regime-write-path.db.test.ts).
  -- Pin lc_messages to 'C' when running as superuser so non-English server locales do not translate PG_CONTEXT
  -- frames (#6293), then restore the prior lc_messages value immediately after.
  v_prev_lc_messages := pg_catalog.current_setting('lc_messages', true);
  v_pin_lc_messages := coalesce(v_prev_lc_messages, '') NOT IN ('C', 'POSIX')
    AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper);
  IF v_pin_lc_messages THEN
    PERFORM pg_catalog.set_config('lc_messages', 'C', true);
  END IF;
  DELETE FROM ludy_kernel.tax_profile tp WHERE tp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.tax_profile', v_n);
  IF v_pin_lc_messages THEN
    PERFORM pg_catalog.set_config('lc_messages', coalesce(v_prev_lc_messages, ''), true);
  END IF;
  PERFORM pg_catalog.set_config('ludy.org_purge', '', true);

  v_keep_proposal := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT d.proposal_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.proposal_id IS NOT NULL
      UNION
      SELECT c.proposal_id FROM ludy_finance.cash_voucher c WHERE c.org_id = v_org AND c.proposal_id IS NOT NULL
      UNION
      SELECT j.proposal_id FROM ludy_finance.journal_voucher j WHERE j.org_id = v_org AND j.proposal_id IS NOT NULL
      UNION
      SELECT a.proposal_id FROM ludy_finance.employee_advance a WHERE a.org_id = v_org AND a.proposal_id IS NOT NULL
      UNION
      SELECT ec.proposal_id FROM ludy_finance.expense_claim ec WHERE ec.org_id = v_org AND ec.proposal_id IS NOT NULL
      UNION
      SELECT e.source_id FROM ludy_finance.journal_entry e
      WHERE e.org_id = v_org AND e.source_type = 'kernel.proposal' AND e.source_id IS NOT NULL
      UNION
      SELECT p.id FROM ludy_kernel.proposal p
      WHERE p.org_id = v_org AND p.command = 'finance.journal.reverse' AND p.status = 'executed'
        AND EXISTS (SELECT 1 FROM ludy_finance.journal_entry e
                    WHERE e.org_id = v_org AND e.source_type = 'reversal' AND e.reverses_entry_id::pg_catalog.text = pg_catalog.lower(p.payload ->> 'entryId'))
      UNION
      SELECT r.resubmitted_from FROM ludy_kernel.proposal r JOIN k ON r.org_id = v_org AND r.id = k.id WHERE r.resubmitted_from IS NOT NULL
    ) SELECT id FROM k);
  v_keep_task := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT c.task_id FROM ludy_kernel.task_comment c WHERE c.org_id = v_org
      UNION
      SELECT r.source_task_id FROM ludy_kernel.proposal r
      WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND r.source_task_id IS NOT NULL
      UNION
      SELECT t.parent_task_id FROM ludy_kernel.task t JOIN k ON t.org_id = v_org AND t.id = k.id WHERE t.parent_task_id IS NOT NULL
    ) SELECT id FROM k);
  v_keep_run := ARRAY(
    SELECT t.checkout_run_id FROM ludy_kernel.task t
    WHERE t.org_id = v_org AND t.id = ANY (v_keep_task) AND t.checkout_run_id IS NOT NULL
    UNION
    SELECT r.requested_by_run FROM ludy_kernel.proposal r
    WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND r.requested_by_run IS NOT NULL);
  v_keep_position := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT t.assignee_position_id FROM ludy_kernel.task t
      WHERE t.org_id = v_org AND t.id = ANY (v_keep_task) AND t.assignee_position_id IS NOT NULL
      UNION
      SELECT p.reports_to FROM ludy_kernel.position p JOIN k ON p.org_id = v_org AND p.id = k.id WHERE p.reports_to IS NOT NULL
    ) SELECT id FROM k);
  v_keep_agent := ARRAY(
    SELECT p.holder_agent_id FROM ludy_kernel.position p
    WHERE p.org_id = v_org AND p.id = ANY (v_keep_position) AND p.holder_agent_id IS NOT NULL
    UNION
    SELECT r.agent_id FROM ludy_kernel.ai_run r WHERE r.org_id = v_org AND r.id = ANY (v_keep_run) AND r.agent_id IS NOT NULL
    UNION
    SELECT a.agent FROM ludy_kernel.proposal r
    CROSS JOIN LATERAL (VALUES (r.requested_by_agent), (r.decided_by_agent)) a(agent)
    WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND a.agent IS NOT NULL);
  v_keep_variant := ARRAY(SELECT DISTINCT a.variant_id FROM ludy_social.post_approval a WHERE a.org_id = v_org);
  v_keep_post := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT a.post_id FROM ludy_social.post_approval a WHERE a.org_id = v_org
      UNION
      SELECT s.src FROM ludy_social.post p JOIN k ON p.org_id = v_org AND p.id = k.id
      CROSS JOIN LATERAL (VALUES (p.repost_of), (p.recurrence_source_id)) s(src) WHERE s.src IS NOT NULL
    ) SELECT id FROM k);
  v_keep_connection := ARRAY(
    SELECT DISTINCT v.channel_connection_id FROM ludy_social.post_variant v
    WHERE v.org_id = v_org AND v.id = ANY (v_keep_variant) AND v.channel_connection_id IS NOT NULL);
  v_keep_party := ARRAY(
    SELECT d.party_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.party_id IS NOT NULL
    UNION
    SELECT c.party_id FROM ludy_finance.cash_voucher c WHERE c.org_id = v_org AND c.party_id IS NOT NULL
    UNION
    SELECT l.party_id FROM ludy_finance.journal_line l WHERE l.org_id = v_org AND l.party_id IS NOT NULL);
  v_keep_file := ARRAY(
    SELECT d.source_file_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.source_file_id IS NOT NULL
    UNION
    SELECT x.file_id
    FROM ludy_finance.purchase_document d
    JOIN ludy_kernel.extraction x ON x.org_id = d.org_id AND x.original_of_proposal_id = d.proposal_id
    WHERE d.org_id = v_org AND d.proposal_id IS NOT NULL
    UNION
    SELECT l.file_id FROM ludy_finance.portal_invoice_list l WHERE l.org_id = v_org AND l.file_id IS NOT NULL
    UNION
    SELECT r.file_id FROM ludy_finance.tax_filing_receipt r WHERE r.org_id = v_org AND r.file_id IS NOT NULL
    UNION
    SELECT e.attachment_file_id FROM ludy_finance.tax_risk_explanation e WHERE e.org_id = v_org AND e.attachment_file_id IS NOT NULL);
  v_keep_file := v_keep_file || v_keep_signed_file;

  DELETE FROM ludy_finance.expense_claim_line WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_claim_line', v_n);
  DELETE FROM ludy_finance.expense_claim WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_claim', v_n);
  DELETE FROM ludy_finance.employee_advance WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.employee_advance', v_n);

  DELETE FROM ludy_finance.recurring_expense_generation WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_expense_generation', v_n);
  DELETE FROM ludy_finance.recurring_expense_template WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_expense_template', v_n);
  DELETE FROM ludy_finance.expense_budget WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_budget', v_n);

  DELETE FROM ludy_ads.ad_manage_change WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_manage_change', v_n);
  DELETE FROM ludy_ads.ad_autopilot_action WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_autopilot_action', v_n);
  DELETE FROM ludy_ads.ad_autopilot_policy WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_autopilot_policy', v_n);

  DELETE FROM ludy_kernel.proposal r WHERE r.org_id = v_org AND r.id <> ALL (v_keep_proposal);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.proposal', v_n);

  v_conversation_keys := ARRAY(
    SELECT a.storage_key FROM ludy_kernel.conversation_attachment a
    WHERE a.org_id = v_org AND a.state = 'stored' AND a.storage_key LIKE 'conversation/' || v_org::text || '/%' ORDER BY 1);
  v_note_attachment_keys := ARRAY(
    SELECT a.storage_key FROM ludy_notes.attachment a
    WHERE a.org_id = v_org AND a.storage_key LIKE 'notes/' || v_org::text || '/%' ORDER BY 1);
  v_project_attachment_keys := ARRAY(
    SELECT DISTINCT k FROM (
      SELECT a.storage_key AS k FROM ludy_projects.task_attachment a
      WHERE a.org_id = v_org AND a.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ca.storage_key AS k FROM ludy_projects.project_comms_attachment ca
      WHERE ca.org_id = v_org AND ca.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT d.storage_key AS k FROM ludy_projects.task_attachment_blob_cleanup d
      WHERE d.org_id = v_org AND d.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT d.storage_key AS k FROM ludy_projects.portal_document_request d
      WHERE d.org_id = v_org AND d.storage_key IS NOT NULL AND d.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT wa.storage_key AS k FROM ludy_projects.project_work_order_attachment wa
      WHERE wa.org_id = v_org AND wa.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ps.photo_storage_key AS k FROM ludy_projects.project_snag ps
      WHERE ps.org_id = v_org AND ps.photo_storage_key IS NOT NULL AND ps.photo_storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ps.resolved_photo_storage_key AS k FROM ludy_projects.project_snag ps
      WHERE ps.org_id = v_org AND ps.resolved_photo_storage_key IS NOT NULL AND ps.resolved_photo_storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT pr.storage_key AS k FROM ludy_projects.project_deliverable_proof_revision pr
      WHERE pr.org_id = v_org AND pr.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT slp.storage_key AS k FROM ludy_projects.project_site_log_photo slp
      WHERE slp.org_id = v_org AND slp.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT pip.storage_key AS k FROM ludy_projects.project_punch_item_photos pip
      WHERE pip.org_id = v_org AND pip.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT pep.storage_key AS k FROM ludy_projects.project_equipment_photos pep
      WHERE pep.org_id = v_org AND pep.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT dr.storage_key AS k FROM ludy_projects.project_drawing_revisions dr
      WHERE dr.org_id = v_org AND dr.storage_key LIKE 'projects/' || v_org::text || '/%'
    ) s ORDER BY 1);
  v_hr_cv_keys := ARRAY(
    SELECT DISTINCT c.cv_storage_key FROM ludy_hr.candidate c
    WHERE c.org_id = v_org AND c.cv_storage_key IS NOT NULL AND c.cv_storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = c.cv_storage_key)
    ORDER BY 1);
  v_coworker_attachment_keys := ARRAY(
    SELECT DISTINCT a.storage_key FROM ludy_kernel.member_coworker_attachment a
    WHERE a.org_id = v_org AND a.storage_key LIKE 'coworker/' || v_org::text || '/%' ORDER BY 1);

  INSERT INTO ludy_kernel.coworker_agent_end (org_id, coworker_key, external_agent_id)
  SELECT e.org_id, e.coworker_key, e.external_agent_id
  FROM ludy_kernel.org_coworker_entitlement e
  WHERE e.org_id = v_org
    AND e.coworker_key IN ('gm', 'finance', 'sales', 'marketing')
    AND (e.external_agent_id IS NOT NULL OR e.status = 'active' OR e.removal_pending)
  ON CONFLICT DO NOTHING;

  UPDATE ludy_hr.payroll_employee pe SET manager_employee_id = NULL
  WHERE pe.org_id = v_org AND pe.manager_employee_id IS NOT NULL;

  FOREACH v_t IN ARRAY v_kernel_first || v_social LOOP
    EXECUTE pg_catalog.format('DELETE FROM %s WHERE org_id = $1', v_t::regclass) USING v_org;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_deleted := v_deleted || pg_catalog.jsonb_build_object(v_t, v_n);
  END LOOP;

  DELETE FROM ludy_finance.stock_lot l
  WHERE l.org_id = v_org
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_move m WHERE m.org_id = v_org AND m.lot_id = l.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_transfer_line tl WHERE tl.org_id = v_org AND tl.lot_id = l.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_count_line cl WHERE cl.org_id = v_org AND cl.lot_id = l.id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.stock_lot', v_n);

  DELETE FROM ludy_finance.stock_item i
  WHERE i.org_id = v_org
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_move m WHERE m.org_id = v_org AND m.item_id = i.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_lot l WHERE l.org_id = v_org AND l.item_id = i.id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.stock_item', v_n);

  DELETE FROM ludy_social.post_variant v WHERE v.org_id = v_org AND v.id <> ALL (v_keep_variant);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post_variant', v_n);
  DELETE FROM ludy_social.post p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_post);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post', v_n);
  DELETE FROM ludy_kernel.channel_connection c WHERE c.org_id = v_org AND c.id <> ALL (v_keep_connection);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.channel_connection', v_n);

  DELETE FROM ludy_ads.ad_token_seal s WHERE s.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_token_seal', v_n);
  DELETE FROM ludy_ads.ad_token_revoke r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_token_revoke', v_n);

  DELETE FROM ludy_kernel.task t WHERE t.org_id = v_org AND t.id <> ALL (v_keep_task);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.task', v_n);
  DELETE FROM ludy_kernel.ai_run r WHERE r.org_id = v_org AND r.id <> ALL (v_keep_run);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.ai_run', v_n);
  DELETE FROM ludy_kernel.position p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_position);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.position', v_n);
  DELETE FROM ludy_kernel.agent a WHERE a.org_id = v_org AND a.id <> ALL (v_keep_agent);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.agent', v_n);

  DELETE FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.tenant_member', v_n);

  UPDATE ludy_kernel.party p SET duplicate_of = NULL
  WHERE p.org_id = v_org AND p.id = ANY (v_keep_party) AND p.duplicate_of IS NOT NULL;
  UPDATE ludy_kernel.party p SET address = NULL, email = NULL, email_trust = NULL, email_source_conversation_id = NULL, phone = NULL, phone_trust = NULL, phone_source_conversation_id = NULL, job_title = NULL, website = NULL, verified_by = NULL
  WHERE p.org_id = v_org AND p.id = ANY (v_keep_party)
    AND (p.address IS NOT NULL OR p.email IS NOT NULL OR p.email_trust IS NOT NULL OR p.email_source_conversation_id IS NOT NULL OR p.phone IS NOT NULL OR p.phone_trust IS NOT NULL OR p.phone_source_conversation_id IS NOT NULL OR p.job_title IS NOT NULL OR p.website IS NOT NULL OR p.verified_by IS NOT NULL);
  GET DIAGNOSTICS v_anonymized = ROW_COUNT;
  DELETE FROM ludy_kernel.party p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_party);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.party', v_n);

  WITH gone AS (
    DELETE FROM ludy_kernel.file f WHERE f.org_id = v_org AND f.id <> ALL (v_keep_file) RETURNING f.storage_key
  )
  SELECT pg_catalog.count(*), ARRAY(
    SELECT DISTINCT g.storage_key FROM gone g
    WHERE g.storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = g.storage_key)
    ORDER BY 1)
  INTO v_n, v_keys FROM gone;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.file', v_n);
  v_keys := ARRAY(
    SELECT DISTINCT x FROM pg_catalog.unnest(COALESCE(v_keys, ARRAY[]::text[]) || v_hr_cv_keys) AS x ORDER BY 1
  ) || v_conversation_keys || v_note_attachment_keys || v_project_attachment_keys || v_coworker_attachment_keys;

  DELETE FROM ludy_kernel.inbound_message m WHERE m.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.inbound_message', v_n);

  v_pinned := pg_catalog.jsonb_build_object(
    'ludy_kernel.task_comment', (SELECT pg_catalog.count(*) FROM ludy_kernel.task_comment c WHERE c.org_id = v_org),
    'ludy_kernel.task', pg_catalog.cardinality(v_keep_task),
    'ludy_kernel.ai_run', pg_catalog.cardinality(v_keep_run),
    'ludy_kernel.position', pg_catalog.cardinality(v_keep_position),
    'ludy_kernel.agent', pg_catalog.cardinality(v_keep_agent),
    'ludy_social.post_approval', (SELECT pg_catalog.count(*) FROM ludy_social.post_approval a WHERE a.org_id = v_org),
    'ludy_social.post_variant', pg_catalog.cardinality(v_keep_variant),
    'ludy_social.post', pg_catalog.cardinality(v_keep_post),
    'ludy_kernel.channel_connection', pg_catalog.cardinality(v_keep_connection),
    'ludy_finance.stock_lot', (SELECT pg_catalog.count(*) FROM ludy_finance.stock_lot l WHERE l.org_id = v_org),
    'ludy_finance.stock_item', (SELECT pg_catalog.count(*) FROM ludy_finance.stock_item i WHERE i.org_id = v_org));

  UPDATE ludy_kernel.tenant t SET status = 'closed' WHERE t.org_id = v_org;

  outcome := 'ok';
  counts := pg_catalog.jsonb_build_object(
    'deleted', v_deleted,
    'pinned', v_pinned,
    'anonymized', pg_catalog.jsonb_build_object('ludy_kernel.party', v_anonymized),
    'keptFiles', pg_catalog.cardinality(v_keep_file),
    'keptParties', pg_catalog.cardinality(v_keep_party),
    'keptProposals', pg_catalog.cardinality(v_keep_proposal));
  blob_keys := v_keys;
  RETURN NEXT;
END $$;

-- migration-lint: cross-module #13209 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #13209 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #13209 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #13209 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
