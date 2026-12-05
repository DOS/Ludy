-- SPDX-License-Identifier: AGPL-3.0-only
-- Ads W6, automated Boost inside a monthly spending cap (issue #6511, plan docs/plan/ads-write.md W6 and Q8, owner decision 2026-12-04 "Làm, có trần chi tiêu": setting the cap and turning
-- the rule on is the person's approval of that spend). Idempotent; applied files stay untouched. Nothing here calls a platform.
--
-- A launch normally exists only inside the execution of an approved ads.campaign.launch proposal. This file adds ONE narrow second way in, the standing approval of a rule:
--
-- ludy_ads.ad_autoboost_rule      one rule per ad account: switched off by default; on only through the execution of an approved ads.autoboost.enable proposal (an owner or an admin, the
--                                 approval policy of ads.cap.set, a fresh second factor), which freezes the account, the currency, the monthly cap, the per-boost daily budget and days, the
--                                 objective, audience preset, Facebook Page and qualifying threshold under a rule hash the guard recomputes. A change of any of them is a new proposal; switching off is immediate
--                                 and an owner's, an admin's or the system's.
-- ludy_ads.ad_autoboost_post      one row per post the rule has dealt with, UNIQUE (org_id, post_id): a post is boosted by a rule once, whatever the sweep or the race. Its outcome says
--                                 whether the rule launched it or the cap sent it to a person (an Inbox proposal).
-- ludy_ads.ad_launch gains        autoboost_rule_id, set only by the system's run of the rule and never changed after.
-- ludy_ads.autoboost_standing     whether a rule's standing approval holds now: the rule on, not expired, its enable proposal approved with the rule's hash, no kill switch of the org or of ads.
-- ludy_ads.autoboost_authorizes   the one judge of an automatic boost, under the org's lock: the system's context, the standing approval, the rule's frozen values (account, currency, daily
--                                 budget, days, amount = budget times days), the flight starting today or tomorrow in the account's zone, the draft of this very post, and, for the ledger row,
--                                 the rule's monthly cap with NUMERIC arithmetic month by month over what the rule's launches still commit. The amount never exceeds the frozen one.
-- ludy_ads.launch_guard, campaign_draft_guard, launch_activation_problem   replaced: the same functions as 20261123110000, 20261121120000 and 20261123110000, each with one added branch for
--                                 a launch (or a draft, or an activation) of an automatic boost, judged by the two functions above. The human path is unchanged and is tried when the column is null.
-- The approval policy of ads.autoboost.enable (ads.cap.set's group) is in the ludy_kernel migration 20270430132100_ludy_kernel_approval_policy_ads_autoboost.sql.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_ads.ad_autoboost_rule (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  ad_account_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  -- The approved values, in the account's currency (decimal text in the commands, NUMERIC here): the month's cap, one boost's daily budget and days, what qualifies.
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  monthly_cap numeric NOT NULL CHECK (monthly_cap > 0 AND monthly_cap < 'Infinity'::numeric AND monthly_cap <> 'NaN'::numeric),
  daily_budget numeric NOT NULL CHECK (daily_budget > 0 AND daily_budget < 'Infinity'::numeric AND daily_budget <> 'NaN'::numeric),
  days integer NOT NULL CHECK (days BETWEEN 1 AND 14),
  objective text NOT NULL CHECK (objective IN ('traffic', 'engagement', 'messenger')),
  -- Who sees it (a preset of the boost panel, never a customer list) and the Facebook Page every boost runs as: both are part of what the owner approves.
  audience text NOT NULL CHECK (audience IN ('vn_all', 'vn_young', 'vn_women', 'hcm_hn')),
  page_connection_id uuid NOT NULL,
  -- A post qualifies when it did this many times better than usual (Social's own measure) and went out within the last N days.
  threshold numeric NOT NULL CHECK (threshold >= 1 AND threshold <= 100),
  within_days integer NOT NULL CHECK (within_days BETWEEN 1 AND 30),
  -- Stamped by the guard from the approved execution: the proposal, the hash of the frozen values, who approved, when, and when the approval lapses (it must be given again).
  rule_hash text CHECK (rule_hash IS NULL OR rule_hash ~ '^sha256:[0-9a-f]{64}$'),
  proposal_id uuid,
  approved_by uuid,
  approved_at timestamptz,
  expires_at timestamptz,
  switched_off_by uuid,
  switched_off_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT ad_autoboost_rule_account_uq UNIQUE (org_id, ad_account_id),
  CONSTRAINT ad_autoboost_rule_page_fk FOREIGN KEY (org_id, page_connection_id) REFERENCES ludy_kernel.channel_connection (org_id, id),
  CONSTRAINT ad_autoboost_rule_account_fk FOREIGN KEY (org_id, ad_account_id, legal_entity_id)
    REFERENCES ludy_ads.ad_account (org_id, id, legal_entity_id) ON UPDATE CASCADE ON DELETE CASCADE,
  -- A rule that is on names its approval in full.
  CONSTRAINT ad_autoboost_rule_on_ck CHECK (NOT enabled OR (rule_hash IS NOT NULL AND proposal_id IS NOT NULL AND approved_by IS NOT NULL AND approved_at IS NOT NULL AND expires_at IS NOT NULL))
);
-- The supporting indexes of the foreign keys (the legal-entity cascade and the Page's deletion read them).
CREATE INDEX IF NOT EXISTS ad_autoboost_rule_account_idx ON ludy_ads.ad_autoboost_rule (org_id, ad_account_id, legal_entity_id);
CREATE INDEX IF NOT EXISTS ad_autoboost_rule_page_idx ON ludy_ads.ad_autoboost_rule (org_id, page_connection_id);
SELECT ludy_kernel.apply_tenant_rls('ludy_ads.ad_autoboost_rule');
REVOKE UPDATE, DELETE ON ludy_ads.ad_autoboost_rule FROM ludy_tenant;
GRANT UPDATE (enabled, currency, monthly_cap, daily_budget, days, objective, audience, page_connection_id, threshold, within_days, rule_hash, proposal_id, approved_by, approved_at, expires_at, switched_off_by, switched_off_at, updated_at)
  ON ludy_ads.ad_autoboost_rule TO ludy_tenant;
DROP POLICY IF EXISTS le_scope ON ludy_ads.ad_autoboost_rule;
CREATE POLICY le_scope ON ludy_ads.ad_autoboost_rule AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));
DROP TRIGGER IF EXISTS b_legal_entity ON ludy_ads.ad_autoboost_rule;
CREATE TRIGGER b_legal_entity BEFORE INSERT ON ludy_ads.ad_autoboost_rule FOR EACH ROW EXECUTE FUNCTION ludy_ads.legal_entity_fill('ad_account_id');
ALTER TABLE ludy_ads.ad_autoboost_rule ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE TABLE IF NOT EXISTS ludy_ads.ad_autoboost_post (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  rule_id uuid NOT NULL,
  ad_account_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  -- The Social post, by id only (no foreign key between module schemas).
  post_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('launched', 'needs_approval')),
  draft_id uuid,
  launch_id uuid,
  -- The largest amount of the boost (budget times days), decimal.
  amount numeric NOT NULL CHECK (amount > 0 AND amount < 'Infinity'::numeric AND amount <> 'NaN'::numeric),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  -- Exactly once per post: whatever races, the second insert of a post is refused here.
  CONSTRAINT ad_autoboost_post_post_uq UNIQUE (org_id, post_id),
  CONSTRAINT ad_autoboost_post_rule_fk FOREIGN KEY (org_id, rule_id) REFERENCES ludy_ads.ad_autoboost_rule (org_id, id) ON DELETE CASCADE,
  CONSTRAINT ad_autoboost_post_account_fk FOREIGN KEY (org_id, ad_account_id, legal_entity_id)
    REFERENCES ludy_ads.ad_account (org_id, id, legal_entity_id) ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT ad_autoboost_post_draft_ck CHECK (outcome <> 'launched' OR draft_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS ad_autoboost_post_draft_uq ON ludy_ads.ad_autoboost_post (org_id, draft_id) WHERE draft_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ad_autoboost_post_rule_idx ON ludy_ads.ad_autoboost_post (org_id, rule_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ad_autoboost_post_account_idx ON ludy_ads.ad_autoboost_post (org_id, ad_account_id, legal_entity_id);
SELECT ludy_kernel.apply_tenant_rls('ludy_ads.ad_autoboost_post');
REVOKE UPDATE, DELETE ON ludy_ads.ad_autoboost_post FROM ludy_tenant;
GRANT UPDATE (launch_id) ON ludy_ads.ad_autoboost_post TO ludy_tenant;
DROP POLICY IF EXISTS le_scope ON ludy_ads.ad_autoboost_post;
CREATE POLICY le_scope ON ludy_ads.ad_autoboost_post AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));
DROP TRIGGER IF EXISTS b_legal_entity ON ludy_ads.ad_autoboost_post;
CREATE TRIGGER b_legal_entity BEFORE INSERT ON ludy_ads.ad_autoboost_post FOR EACH ROW EXECUTE FUNCTION ludy_ads.legal_entity_fill('ad_account_id');
ALTER TABLE ludy_ads.ad_autoboost_post ENABLE ALWAYS TRIGGER b_legal_entity;

ALTER TABLE ludy_ads.ad_launch ADD COLUMN IF NOT EXISTS autoboost_rule_id uuid;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'ad_launch_autoboost_rule_fk' AND conrelid = 'ludy_ads.ad_launch'::regclass) THEN
    ALTER TABLE ludy_ads.ad_launch ADD CONSTRAINT ad_launch_autoboost_rule_fk FOREIGN KEY (org_id, autoboost_rule_id) REFERENCES ludy_ads.ad_autoboost_rule (org_id, id) ON DELETE CASCADE;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS ad_launch_autoboost_idx ON ludy_ads.ad_launch (org_id, autoboost_rule_id) WHERE autoboost_rule_id IS NOT NULL;

-- Whether a rule's standing approval holds now (the rule on, not past its expiry, its enable proposal approved or executed and carrying the rule's hash, and no kill switch of the org or of ads).
CREATE OR REPLACE FUNCTION ludy_ads.autoboost_standing(p_org uuid, p_rule uuid, p_proposal uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1
    FROM ludy_ads.ad_autoboost_rule r
    JOIN ludy_kernel.proposal p ON p.org_id = r.org_id AND p.id = r.proposal_id
    WHERE r.org_id = p_org AND r.id = p_rule AND r.enabled AND r.expires_at > pg_catalog.now() AND r.proposal_id IS NOT DISTINCT FROM p_proposal
      AND p.command = 'ads.autoboost.enable' AND p.status IN ('approved', 'executed') AND p.payload ->> 'ruleHash' = r.rule_hash
      -- The approval stands only while the person who gave it is still an owner or an admin of the org.
      AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = r.org_id AND m.user_id = r.approved_by AND m.role IN ('owner', 'admin'))
  )
  AND NOT EXISTS (
    SELECT 1 FROM ludy_kernel.kill_switch k
    WHERE k.org_id = p_org AND k.released_at IS NULL AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'ads'))
  )
$$;
REVOKE ALL ON FUNCTION ludy_ads.autoboost_standing(uuid, uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- The same question for the command that runs a post (a clean skip instead of a refused write): of the context's own org and one rule, true only while the standing approval holds.
CREATE OR REPLACE FUNCTION ludy_ads.autoboost_standing_now(p_rule uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT COALESCE(
    (SELECT ludy_ads.autoboost_standing(r.org_id, r.id, r.proposal_id) FROM ludy_ads.ad_autoboost_rule r WHERE r.org_id = ludy_kernel.ctx_org_id() AND r.id = p_rule),
    false)
$$;
REVOKE ALL ON FUNCTION ludy_ads.autoboost_standing_now(uuid) FROM PUBLIC, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.autoboost_standing_now(uuid) TO ludy_tenant;

-- What the rule's launches commit in a window, by the LEDGER's own definition (ludy_ads.launch_commitments_pick: a stopped launch holds until its objects are paused, a raise and an extension
-- are counted, a cancelled one holds nothing), clipped to the window, NUMERIC all through. The context's own org only; the pick function lets the system, owners and admins ask.
CREATE OR REPLACE FUNCTION ludy_ads.autoboost_committed(p_rule uuid, p_from date, p_to date) RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT COALESCE(pg_catalog.sum(c.daily_budget::numeric * GREATEST(0, LEAST(c.commit_until, p_to) - GREATEST(c.start_on, p_from) + 1)), 0)
  FROM ludy_ads.ad_launch l
  CROSS JOIN LATERAL ludy_ads.launch_commitments_pick(l.currency, p_from, p_to, NULL, l.id) c
  WHERE l.org_id = ludy_kernel.ctx_org_id() AND l.autoboost_rule_id = p_rule
$$;
REVOKE ALL ON FUNCTION ludy_ads.autoboost_committed(uuid, date, date) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.autoboost_committed(uuid, date, date) TO ludy_tenant;

-- Whether a flight of the rule fits its monthly cap, the one answer both the judge below and the run's own check use. Month by month over every month the flight touches: what the rule's
-- launches still commit that month (the ledger's own definition, see autoboost_committed) plus this flight's days in the
-- month, NUMERIC all through. The cap itself passes; one cent more does not. Reads the context's own org only.
CREATE OR REPLACE FUNCTION ludy_ads.autoboost_within_cap(p_rule uuid, p_daily numeric, p_start date, p_end date) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_cap numeric;
  v_month date;
  v_from date;
  v_to date;
  v_have numeric;
  v_new numeric;
BEGIN
  IF v_org IS NULL OR p_daily IS NULL OR p_start IS NULL OR p_end IS NULL OR p_end < p_start THEN
    RETURN false;
  END IF;
  SELECT r.monthly_cap INTO v_cap FROM ludy_ads.ad_autoboost_rule r WHERE r.org_id = v_org AND r.id = p_rule;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  FOR v_month IN SELECT pg_catalog.generate_series(pg_catalog.date_trunc('month', p_start::timestamp), pg_catalog.date_trunc('month', p_end::timestamp), interval '1 month')::date LOOP
    v_from := v_month;
    v_to := (v_month + interval '1 month')::date - 1;
    v_have := ludy_ads.autoboost_committed(p_rule, v_from, v_to);
    v_new := p_daily * GREATEST(0, LEAST(p_end, v_to) - GREATEST(p_start, v_from) + 1);
    IF v_have + v_new > v_cap THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.autoboost_within_cap(uuid, numeric, date, date) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
-- The system's run asks it before it decides between a launch and a person (tenant roles: the system context runs as ludy_tenant).
GRANT EXECUTE ON FUNCTION ludy_ads.autoboost_within_cap(uuid, numeric, date, date) TO ludy_tenant;

-- The judge of an automatic boost. Answers the rule's proposal and approver, or nothing. Only the system's own context passes; it takes the org's ads lock (the lock the commands take) so
-- two runs queue and the second sees the first's commitment; and every value is the rule's frozen one: never a larger budget, more days, or another account or currency.
CREATE OR REPLACE FUNCTION ludy_ads.autoboost_authorizes(
  p_rule uuid, p_draft uuid, p_account uuid, p_currency text, p_daily numeric, p_start date, p_end date, p_amount numeric, p_check_cap boolean,
  OUT o_proposal uuid, OUT o_approver uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_r record;
  v_a record;
  v_today date;
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' OR p_rule IS NULL THEN
    RETURN;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('crove.ads.setting:' || v_org::text, 0));
  SELECT r.* INTO v_r FROM ludy_ads.ad_autoboost_rule r WHERE r.org_id = v_org AND r.id = p_rule;
  IF NOT FOUND OR NOT ludy_ads.autoboost_standing(v_org, p_rule, v_r.proposal_id) THEN
    RETURN;
  END IF;
  -- The rule's own boost, to the cent: its account, currency, daily budget and days, and an amount that is exactly the budget times the days.
  IF v_r.ad_account_id IS DISTINCT FROM p_account OR v_r.currency IS DISTINCT FROM p_currency OR v_r.daily_budget IS DISTINCT FROM p_daily
     OR p_start IS NULL OR p_end IS NULL OR (p_end - p_start + 1) IS DISTINCT FROM v_r.days OR p_amount IS DISTINCT FROM v_r.daily_budget * v_r.days THEN
    RETURN;
  END IF;
  -- The account is on for running ads and the flight starts today or tomorrow in its own zone (a far-off start could place spend in a month the cap was not computed for).
  SELECT a.time_zone, a.write_enabled, a.currency INTO v_a FROM ludy_ads.ad_account a WHERE a.org_id = v_org AND a.id = p_account;
  IF NOT FOUND OR v_a.write_enabled IS NOT TRUE OR v_a.currency IS DISTINCT FROM p_currency THEN
    RETURN;
  END IF;
  v_today := ludy_ads.launch_today(v_a.time_zone);
  IF p_start NOT BETWEEN v_today AND v_today + 1 THEN
    RETURN;
  END IF;
  -- The draft is the draft of a post this rule dealt with, with the rule's objective and budget, and its words are a person's: an AI-worded draft never launches on the rule's standing approval.
  IF NOT EXISTS (
    SELECT 1 FROM ludy_ads.ad_autoboost_post b
    JOIN ludy_ads.ad_campaign_draft d ON d.org_id = b.org_id AND d.id = b.draft_id
    WHERE b.org_id = v_org AND b.rule_id = p_rule AND b.draft_id = p_draft AND b.outcome = 'launched' AND d.source_post_id = b.post_id
      AND d.origin = 'human' AND pg_catalog.cardinality(d.ai_fields) = 0
      AND d.ad_account_id = p_account AND d.objective = v_r.objective AND d.page_connection_id IS NOT DISTINCT FROM v_r.page_connection_id AND d.daily_budget = v_r.daily_budget AND d.start_on = p_start AND d.end_on = p_end
  ) THEN
    RETURN;
  END IF;
  IF p_check_cap AND NOT ludy_ads.autoboost_within_cap(p_rule, p_daily, p_start, p_end) THEN
    RETURN;
  END IF;
  o_proposal := v_r.proposal_id;
  o_approver := v_r.approved_by;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.autoboost_authorizes(uuid, uuid, uuid, text, numeric, date, date, numeric, boolean) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- The rule row: on only through the execution of an approved ads.autoboost.enable proposal that names this account and this very rule hash, for this monthly cap; off by an owner, an admin or the system.
CREATE OR REPLACE FUNCTION ludy_ads.autoboost_rule_guard() RETURNS trigger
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
  v_hash := 'sha256:' || pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.concat_ws('|', 'ads.autoboost.v1', NEW.ad_account_id::text, NEW.currency, pg_catalog.trim_scale(NEW.monthly_cap)::text,
    pg_catalog.trim_scale(NEW.daily_budget)::text, NEW.days::text, NEW.objective, NEW.audience, NEW.page_connection_id::text, pg_catalog.trim_scale(NEW.threshold)::text, NEW.within_days::text), 'UTF8')), 'hex');
  IF TG_OP = 'INSERT' THEN
    v_frozen_changed := true;
  ELSE
    -- The one change that is not a writer's: the cascade of the account's legal entity (ON UPDATE CASCADE of the account's foreign key), which alters nothing else; tenant roles have no
    -- UPDATE grant on the column. Moving an account is never blocked by its rule, and the rule follows it.
    IF NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id AND (pg_catalog.to_jsonb(NEW) - 'legal_entity_id') = (pg_catalog.to_jsonb(OLD) - 'legal_entity_id') THEN
      RETURN NEW;
    END IF;
    IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.id IS DISTINCT FROM OLD.id OR NEW.ad_account_id IS DISTINCT FROM OLD.ad_account_id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'ADS_AUTOBOOST_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    v_frozen_changed := ROW(NEW.currency, NEW.monthly_cap, NEW.daily_budget, NEW.days, NEW.objective, NEW.audience, NEW.page_connection_id, NEW.threshold, NEW.within_days)
      IS DISTINCT FROM ROW(OLD.currency, OLD.monthly_cap, OLD.daily_budget, OLD.days, OLD.objective, OLD.audience, OLD.page_connection_id, OLD.threshold, OLD.within_days);
    -- Switching off, or an update that changes nothing the guard holds: the owner's, an admin's or the system's own, and it touches nothing else.
    IF NOT v_frozen_changed AND NEW.enabled IS NOT TRUE AND OLD.enabled IS NOT FALSE THEN
      IF v_actor IS DISTINCT FROM 'system' THEN
        SELECT m.role INTO v_role FROM ludy_kernel.tenant_member m WHERE m.org_id = OLD.org_id AND m.user_id = v_user;
        IF v_role IS DISTINCT FROM 'owner' AND v_role IS DISTINCT FROM 'admin' THEN
          RAISE EXCEPTION 'ADS_AUTOBOOST_FORBIDDEN' USING ERRCODE = '42501';
        END IF;
      END IF;
      IF NEW.rule_hash IS DISTINCT FROM OLD.rule_hash OR NEW.proposal_id IS DISTINCT FROM OLD.proposal_id OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
         OR NEW.approved_at IS DISTINCT FROM OLD.approved_at OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
        RAISE EXCEPTION 'ADS_AUTOBOOST_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      NEW.switched_off_by := v_user;
      NEW.switched_off_at := pg_catalog.clock_timestamp();
      NEW.updated_at := NEW.switched_off_at;
      RETURN NEW;
    END IF;
    IF NOT v_frozen_changed AND NEW.enabled IS NOT DISTINCT FROM OLD.enabled AND NEW.proposal_id IS NOT DISTINCT FROM OLD.proposal_id AND NEW.rule_hash IS NOT DISTINCT FROM OLD.rule_hash
       AND NEW.approved_by IS NOT DISTINCT FROM OLD.approved_by AND NEW.approved_at IS NOT DISTINCT FROM OLD.approved_at AND NEW.expires_at IS NOT DISTINCT FROM OLD.expires_at
       AND NEW.switched_off_by IS NOT DISTINCT FROM OLD.switched_off_by AND NEW.switched_off_at IS NOT DISTINCT FROM OLD.switched_off_at THEN
      RETURN OLD;
    END IF;
  END IF;
  -- Everything else is the execution of an approved proposal of this very rule: a rule is born on, or turned on, or changed, only so.
  IF NOT NEW.enabled OR v_actor IS DISTINCT FROM 'user'
     OR NOT ludy_ads.approved_execution('ads.autoboost.enable', pg_catalog.jsonb_build_object('adAccountId', NEW.ad_account_id::text, 'ruleHash', v_hash), NEW.monthly_cap) THEN
    RAISE EXCEPTION 'ADS_AUTOBOOST_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  SELECT p.id INTO v_proposal FROM ludy_kernel.proposal p
  WHERE p.org_id = NEW.org_id AND p.command = 'ads.autoboost.enable' AND p.status = 'approved' AND p.payload @> pg_catalog.jsonb_build_object('adAccountId', NEW.ad_account_id::text, 'ruleHash', v_hash)
  ORDER BY p.id DESC LIMIT 1;
  IF v_proposal IS NULL THEN
    RAISE EXCEPTION 'ADS_AUTOBOOST_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  NEW.rule_hash := v_hash;
  NEW.proposal_id := v_proposal;
  NEW.approved_by := v_user;
  NEW.approved_at := pg_catalog.clock_timestamp();
  NEW.expires_at := NEW.approved_at + interval '90 days';
  NEW.switched_off_by := NULL;
  NEW.switched_off_at := NULL;
  NEW.updated_at := NEW.approved_at;
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := NEW.approved_at;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.autoboost_rule_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS autoboost_rule_guard ON ludy_ads.ad_autoboost_rule;
CREATE TRIGGER autoboost_rule_guard BEFORE INSERT OR UPDATE ON ludy_ads.ad_autoboost_rule FOR EACH ROW EXECUTE FUNCTION ludy_ads.autoboost_rule_guard();
ALTER TABLE ludy_ads.ad_autoboost_rule ENABLE ALWAYS TRIGGER autoboost_rule_guard;

-- The post rows: the system's alone, one per post, and a launched one only while the rule's standing approval holds. Only the launch id is set afterwards, once, by the system.
CREATE OR REPLACE FUNCTION ludy_ads.autoboost_post_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_rule record;
BEGIN
  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;
  -- The cascade of the account's legal entity passes alone, for a row in any state (see the rule's guard).
  IF TG_OP = 'UPDATE' THEN
    IF NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id AND (pg_catalog.to_jsonb(NEW) - 'legal_entity_id') = (pg_catalog.to_jsonb(OLD) - 'legal_entity_id') THEN
      RETURN NEW;
    END IF;
  END IF;
  -- An update that changes nothing passes for any context (the same as launch_guard): the guard judges what changes, not who touches the row without changing it.
  IF TG_OP = 'UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN
    RETURN OLD;
  END IF;
  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'ADS_AUTOBOOST_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT r.ad_account_id, r.proposal_id INTO v_rule FROM ludy_ads.ad_autoboost_rule r WHERE r.org_id = NEW.org_id AND r.id = NEW.rule_id;
    IF NOT FOUND OR v_rule.ad_account_id IS DISTINCT FROM NEW.ad_account_id OR NOT ludy_ads.autoboost_standing(NEW.org_id, NEW.rule_id, v_rule.proposal_id) OR NEW.launch_id IS NOT NULL THEN
      RAISE EXCEPTION 'ADS_AUTOBOOST_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    NEW.created_at := pg_catalog.clock_timestamp();
    RETURN NEW;
  END IF;
  IF ROW(NEW.org_id, NEW.id, NEW.rule_id, NEW.ad_account_id, NEW.legal_entity_id, NEW.post_id, NEW.outcome, NEW.draft_id, NEW.amount, NEW.created_at)
     IS DISTINCT FROM ROW(OLD.org_id, OLD.id, OLD.rule_id, OLD.ad_account_id, OLD.legal_entity_id, OLD.post_id, OLD.outcome, OLD.draft_id, OLD.amount, OLD.created_at)
     OR OLD.launch_id IS NOT NULL OR NEW.launch_id IS NULL THEN
    RAISE EXCEPTION 'ADS_AUTOBOOST_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.autoboost_post_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS autoboost_post_guard ON ludy_ads.ad_autoboost_post;
CREATE TRIGGER autoboost_post_guard BEFORE INSERT OR UPDATE ON ludy_ads.ad_autoboost_post FOR EACH ROW EXECUTE FUNCTION ludy_ads.autoboost_post_guard();
ALTER TABLE ludy_ads.ad_autoboost_post ENABLE ALWAYS TRIGGER autoboost_post_guard;

-- The guards, each with the one added branch (the human path is unchanged and is tried when autoboost_rule_id is null).
CREATE OR REPLACE FUNCTION ludy_ads.launch_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := CASE WHEN ludy_kernel.ctx_actor_type() = 'user' THEN ludy_kernel.ctx_user_id() END;
  v_role text;
  v_match jsonb;
  v_proposal uuid;
  v_payload jsonb;
  v_setting record;
  v_account record;
  v_draft record;
  v_move text;
  v_zone text;
  v_today date;
  v_problem text;
  v_auto record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- A row of another org, or made outside any context (a raw statement of the table's owner, a definer), is left to row security, which refuses a
    -- login role's insert of another org's row; a row of the org in context is the writer's and is held here.
    IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
      RETURN NEW;
    END IF;
    IF NEW.state <> 'queued' OR NEW.attempt <> 1 OR NEW.step IS NOT NULL OR NEW.stop_reason IS NOT NULL OR NEW.started_at IS NOT NULL OR NEW.finished_at IS NOT NULL
       -- W2-4a: a launch is born with nothing wound down.
       OR NEW.wound_down_at IS NOT NULL OR NEW.wind_down_tries <> 0 OR NEW.wind_down_next_at IS NOT NULL OR NEW.wind_down_code IS NOT NULL
       -- W2-4b: nor with a request to run again.
       OR NEW.retry_requested_at IS NOT NULL OR NEW.retry_requested_by IS NOT NULL THEN
      RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    -- Ads W6 (issue #6511, owner decision 2026-12-04: setting the cap and turning the rule on is the person's approval of that spend): a launch row that names an automatic boost rule is
    -- born inside the system's run of that rule, and only while the rule's standing approval holds right now and this plan is the rule's own boost: the guard judges the rule, its frozen per-boost
    -- values, the flight and the rule's monthly cap in SQL under the org's lock (ludy_ads.autoboost_authorizes). Every other check below applies to it as to any launch.
    IF NEW.autoboost_rule_id IS NOT NULL THEN
      SELECT * INTO v_auto FROM ludy_ads.autoboost_authorizes(NEW.autoboost_rule_id, NEW.draft_id, NEW.ad_account_id, NEW.currency, NEW.daily_budget, NEW.start_on, NEW.end_on, NEW.amount, true);
      IF v_auto.o_proposal IS NULL THEN
        RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      v_proposal := v_auto.o_proposal;
      v_user := v_auto.o_approver;
    ELSE
      -- Only the execution of the approved proposal of this very plan: its draft, its hash, its account, its currency and its largest amount.
      v_match := pg_catalog.jsonb_build_object('draftId', NEW.draft_id::text, 'planHash', NEW.plan_hash, 'adAccountId', NEW.ad_account_id::text, 'currency', NEW.currency);
      IF NOT ludy_ads.approved_execution('ads.campaign.launch', v_match, NEW.amount) THEN
        RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      SELECT p.id, p.payload INTO v_proposal, v_payload FROM ludy_kernel.proposal p
      WHERE p.org_id = NEW.org_id AND p.command = 'ads.campaign.launch' AND p.status = 'approved' AND p.payload @> v_match
      ORDER BY p.id DESC LIMIT 1;
      -- The plan inside the proposal is the plan the ledger holds: the budget and the days the approver was shown.
      IF v_proposal IS NULL
         OR (v_payload #>> '{plan,dailyBudget}')::numeric IS DISTINCT FROM NEW.daily_budget
         OR (v_payload #>> '{plan,startOn}')::date IS DISTINCT FROM NEW.start_on
         OR (v_payload #>> '{plan,endOn}')::date IS DISTINCT FROM NEW.end_on THEN
        RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    END IF;
    -- The draft is the approved one of this account, approved by this proposal, for this amount.
    SELECT d.status, d.ad_account_id, d.proposal_id, d.max_spend INTO v_draft FROM ludy_ads.ad_campaign_draft d WHERE d.org_id = NEW.org_id AND d.id = NEW.draft_id;
    IF NOT FOUND OR v_draft.status <> 'approved' OR v_draft.ad_account_id <> NEW.ad_account_id OR v_draft.proposal_id IS DISTINCT FROM v_proposal OR v_draft.max_spend IS DISTINCT FROM NEW.amount THEN
      RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    -- Running ads is on for the org and for the account and launches are not blocked, as the owner's switches stand now.
    SELECT s.write_enabled, s.launches_blocked INTO v_setting FROM ludy_ads.ad_org_setting s WHERE s.org_id = NEW.org_id ORDER BY s.id LIMIT 1;
    SELECT a.write_enabled, a.currency INTO v_account FROM ludy_ads.ad_account a WHERE a.org_id = NEW.org_id AND a.id = NEW.ad_account_id;
    IF v_setting.write_enabled IS NOT TRUE OR v_setting.launches_blocked IS NOT FALSE OR v_account.write_enabled IS NOT TRUE OR v_account.currency IS DISTINCT FROM NEW.currency THEN
      RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    NEW.proposal_id := v_proposal;
    NEW.commit_until := NEW.end_on;
    NEW.created_by := COALESCE(v_user, NEW.created_by);
    NEW.updated_by := NULL;
    NEW.created_at := pg_catalog.clock_timestamp();
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;

  -- The one change that is not a writer's: the cascade of the account's legal entity (when the account moves to another entity), which alters nothing
  -- else; tenant roles have no UPDATE grant on the column. (The generated tag is left out of the comparison: a BEFORE trigger sees it before it is computed.)
  IF NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id AND (pg_catalog.to_jsonb(NEW) - 'legal_entity_id' - 'tag') = (pg_catalog.to_jsonb(OLD) - 'legal_entity_id' - 'tag') THEN
    RETURN NEW;
  END IF;
  -- The plan and who wrote it never change, whoever writes.
  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.id IS DISTINCT FROM OLD.id OR NEW.ad_account_id IS DISTINCT FROM OLD.ad_account_id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id OR NEW.draft_id IS DISTINCT FROM OLD.draft_id OR NEW.proposal_id IS DISTINCT FROM OLD.proposal_id
     OR NEW.plan_hash IS DISTINCT FROM OLD.plan_hash OR NEW.currency IS DISTINCT FROM OLD.currency OR NEW.daily_budget IS DISTINCT FROM OLD.daily_budget
     OR NEW.start_on IS DISTINCT FROM OLD.start_on OR NEW.end_on IS DISTINCT FROM OLD.end_on OR NEW.amount IS DISTINCT FROM OLD.amount
     OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.autoboost_rule_id IS DISTINCT FROM OLD.autoboost_rule_id THEN
    RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  -- A final state never changes.
  IF OLD.state IN ('stopped', 'failed', 'cancelled') AND (NEW.state IS DISTINCT FROM OLD.state OR NEW.attempt IS DISTINCT FROM OLD.attempt OR NEW.step IS DISTINCT FROM OLD.step
     OR NEW.commit_until IS DISTINCT FROM OLD.commit_until OR NEW.stop_reason IS DISTINCT FROM OLD.stop_reason OR NEW.started_at IS DISTINCT FROM OLD.started_at
     OR NEW.finished_at IS DISTINCT FROM OLD.finished_at) THEN
    RAISE EXCEPTION 'ADS_LAUNCH_FROZEN' USING ERRCODE = '42501';
  END IF;
  -- W2-4a: the wind-down of a stopped launch is the system's alone (the pause job, through the worker-only definers), and an update that touches it touches nothing else.
  IF NEW.wound_down_at IS DISTINCT FROM OLD.wound_down_at OR NEW.wind_down_tries IS DISTINCT FROM OLD.wind_down_tries
     OR NEW.wind_down_next_at IS DISTINCT FROM OLD.wind_down_next_at OR NEW.wind_down_code IS DISTINCT FROM OLD.wind_down_code THEN
    IF v_actor IS DISTINCT FROM 'system' OR OLD.state <> 'stopped' OR NEW.state IS DISTINCT FROM OLD.state OR NEW.attempt IS DISTINCT FROM OLD.attempt
       OR NEW.step IS DISTINCT FROM OLD.step OR NEW.commit_until IS DISTINCT FROM OLD.commit_until OR NEW.stop_reason IS DISTINCT FROM OLD.stop_reason
       OR NEW.started_at IS DISTINCT FROM OLD.started_at OR NEW.finished_at IS DISTINCT FROM OLD.finished_at THEN
      RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    -- A wound-down launch is never wound down again, and one that was given up on is not reopened by a run.
    IF OLD.wound_down_at IS NOT NULL OR OLD.wind_down_code IS NOT NULL THEN
      RAISE EXCEPTION 'ADS_LAUNCH_FROZEN' USING ERRCODE = '42501';
    END IF;
    NEW.updated_at := pg_catalog.clock_timestamp();
    RETURN NEW;
  END IF;
  -- W2-4b: the request to run a launch that needs attention again. It is made by an owner or an admin through ludy_ads.launch_request_retry and touches nothing else; the
  -- system takes it with the move to launching (the attempt one more, by the rule below) and clears it in the same statement, and nothing else sets or clears it.
  IF NEW.retry_requested_at IS DISTINCT FROM OLD.retry_requested_at OR NEW.retry_requested_by IS DISTINCT FROM OLD.retry_requested_by THEN
    IF NEW.state IS NOT DISTINCT FROM OLD.state THEN
      IF v_actor IS DISTINCT FROM 'user' OR OLD.state <> 'needs_attention' OR OLD.retry_requested_at IS NOT NULL OR NEW.retry_requested_at IS NULL OR NEW.retry_requested_by IS DISTINCT FROM v_user
         OR NEW.attempt IS DISTINCT FROM OLD.attempt OR NEW.step IS DISTINCT FROM OLD.step OR NEW.commit_until IS DISTINCT FROM OLD.commit_until
         OR NEW.stop_reason IS DISTINCT FROM OLD.stop_reason OR NEW.started_at IS DISTINCT FROM OLD.started_at OR NEW.finished_at IS DISTINCT FROM OLD.finished_at THEN
        RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      SELECT m.role INTO v_role FROM ludy_kernel.tenant_member m WHERE m.org_id = OLD.org_id AND m.user_id = v_user;
      IF v_role IS DISTINCT FROM 'owner' AND v_role IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      NEW.updated_at := pg_catalog.clock_timestamp();
      RETURN NEW;
    END IF;
    IF v_actor IS DISTINCT FROM 'system' OR OLD.state <> 'needs_attention' OR NEW.state <> 'launching' OR NEW.retry_requested_at IS NOT NULL OR NEW.retry_requested_by IS NOT NULL THEN
      RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;
  -- An update that changes nothing the guard cares about (the stamps aside) passes, for any context.
  IF NEW.state IS NOT DISTINCT FROM OLD.state AND NEW.attempt IS NOT DISTINCT FROM OLD.attempt AND NEW.step IS NOT DISTINCT FROM OLD.step
     AND NEW.commit_until IS NOT DISTINCT FROM OLD.commit_until AND NEW.stop_reason IS NOT DISTINCT FROM OLD.stop_reason
     AND NEW.started_at IS NOT DISTINCT FROM OLD.started_at AND NEW.finished_at IS NOT DISTINCT FROM OLD.finished_at THEN
    RETURN OLD;
  END IF;
  IF v_user IS NOT NULL THEN
    SELECT m.role INTO v_role FROM ludy_kernel.tenant_member m WHERE m.org_id = OLD.org_id AND m.user_id = v_user;
  END IF;
  -- The stamps are the database's: who and when, whatever the writer sent; the times of a start and a finish are set by the move, not by the writer.
  IF NEW.started_at IS DISTINCT FROM OLD.started_at OR NEW.finished_at IS DISTINCT FROM OLD.finished_at THEN
    RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  v_move := OLD.state || '>' || NEW.state;
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF v_move NOT IN ('queued>launching', 'queued>cancelled', 'launching>live', 'launching>failed', 'launching>needs_attention', 'launching>stopped',
                      'needs_attention>launching', 'needs_attention>failed', 'needs_attention>stopped', 'live>stopped') THEN
      RAISE EXCEPTION 'ADS_LAUNCH_STATE' USING ERRCODE = '42501';
    END IF;
    -- The writer's moves are the system's; stopping or cancelling is the system's, an owner's or an admin's.
    IF v_move IN ('queued>launching', 'launching>live', 'launching>failed', 'launching>needs_attention', 'needs_attention>launching', 'needs_attention>failed')
       AND v_actor IS DISTINCT FROM 'system' THEN
      RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    -- (Written with IS DISTINCT FROM so a context with no role, an agent's or none at all, is refused: a plain NOT (... OR ...) would be NULL, not true.)
    IF v_move IN ('queued>cancelled', 'launching>stopped', 'needs_attention>stopped', 'live>stopped')
       AND v_actor IS DISTINCT FROM 'system' AND v_role IS DISTINCT FROM 'owner' AND v_role IS DISTINCT FROM 'admin' THEN
      RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    -- W2-4b: the move that starts spend. Only the system makes it, and only when the launch's own approval, its objects, the switches and the flight all hold now: the
    -- activation job meets them, and nothing else can (the graph above is judged first, so a queued launch is still a bad move).
    IF v_move = 'launching>live' THEN
      v_problem := ludy_ads.launch_activation_problem(OLD.org_id, OLD.id);
      IF v_problem IS NOT NULL THEN
        RAISE EXCEPTION 'ADS_LAUNCH_ACTIVATION' USING ERRCODE = '42501', DETAIL = v_problem;
      END IF;
    END IF;
    -- A launch the writer has activated cannot be stopped with its whole commitment cleared: what ran counts (the commitment is shortened to the last day it
    -- ran, never cleared), whoever stops it.
    IF v_move = 'live>stopped' AND NEW.commit_until IS NULL THEN
      RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    -- W2-3, the acceptance line: a person's stop must not release spend that ran or is in flight. A launch that was started (launching, needs attention or
    -- live) may have created objects and be midway through the writer's calls, so only the system, which knows what the writer did, clears its commitment or
    -- ends it earlier than today in the account's own time zone; anyone else keeps it held to at least the earlier of what it was and today. (A queued launch has
    -- started nothing, so cancelling it releases its commitment entirely.)
    IF v_move IN ('launching>stopped', 'needs_attention>stopped', 'live>stopped') AND v_actor IS DISTINCT FROM 'system' THEN
      SELECT a.time_zone INTO v_zone FROM ludy_ads.ad_account a WHERE a.org_id = OLD.org_id AND a.id = OLD.ad_account_id;
      -- No zone recorded, or one this database does not know: the LATEST day any zone can be on right now (tomorrow in UTC), so a person can release the least. (The
      -- earliest would let a person release a day that ran in a zone ahead of UTC.) W2-4a: one definition, ludy_ads.launch_today, shared with the commands that stop.
      v_today := ludy_ads.launch_today(v_zone);
      IF NEW.commit_until IS NULL OR NEW.commit_until < LEAST(OLD.commit_until, v_today) THEN
        RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    END IF;
  ELSIF v_actor IS DISTINCT FROM 'system' THEN
    -- Without a move, the step and the commitment are the writer's: the system's.
    RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  -- The step is where the writer is: only the writer's (the system's) to set, even on a stop a person makes.
  IF v_actor IS DISTINCT FROM 'system' AND NEW.step IS DISTINCT FROM OLD.step THEN
    RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  -- The attempt counts the writer's runs: one more each time a launch that needed attention runs again, and nothing else moves it.
  IF NEW.attempt IS DISTINCT FROM (OLD.attempt + CASE WHEN v_move = 'needs_attention>launching' THEN 1 ELSE 0 END) THEN
    RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  -- A commitment only shortens, or is released: never back after it was released, never later than it was, and a cancelled launch commits nothing.
  IF NEW.state = 'cancelled' THEN
    NEW.commit_until := NULL;
  ELSIF NEW.commit_until IS DISTINCT FROM OLD.commit_until AND (OLD.commit_until IS NULL OR (NEW.commit_until IS NOT NULL AND NEW.commit_until > OLD.commit_until)) THEN
    RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  -- The time of the start and of the end, and who and when.
  IF v_move = 'queued>launching' THEN
    NEW.started_at := pg_catalog.clock_timestamp();
  END IF;
  IF NEW.state IN ('stopped', 'failed', 'cancelled') THEN
    NEW.finished_at := pg_catalog.clock_timestamp();
    NEW.stop_reason := COALESCE(NEW.stop_reason, CASE NEW.state WHEN 'cancelled' THEN 'cancelled' WHEN 'stopped' THEN 'stopped' ELSE 'failed' END);
  END IF;
  NEW.updated_by := v_user;
  NEW.updated_at := pg_catalog.clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.launch_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_ads.launch_activation_problem(p_org uuid, p_launch uuid) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_l record;
  v_d record;
  v_setting record;
  v_a record;
  v_slots text[];
  v_slot text;
  v_n integer;
BEGIN
  -- Asked by the guard (in the context of the launch's org, or none at all for a raw statement of the table's owner) and by the worker's commands (in their org's context): a
  -- context of another org is told nothing.
  IF ludy_kernel.ctx_org_id() IS NOT NULL AND p_org IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN 'org';
  END IF;
  SELECT l.draft_id, l.proposal_id, l.plan_hash, l.ad_account_id, l.currency, l.start_on, l.end_on, l.autoboost_rule_id INTO v_l FROM ludy_ads.ad_launch l WHERE l.org_id = p_org AND l.id = p_launch;
  IF NOT FOUND THEN
    RETURN 'launch';
  END IF;
  -- The proposal the row is stamped with is the approved (or executed) launch of this draft, hash, account and currency; for an automatic boost (W6, #6511) it is the rule's
  -- standing approval, which must still hold: the rule on, not expired, its enable proposal approved with the rule's hash, no kill switch (so a switch-off stops the activation too).
  IF v_l.autoboost_rule_id IS NOT NULL THEN
    IF NOT ludy_ads.autoboost_standing(p_org, v_l.autoboost_rule_id, v_l.proposal_id) THEN
      RETURN 'proposal';
    END IF;
  ELSIF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.proposal p
    WHERE p.org_id = p_org AND p.id = v_l.proposal_id AND p.command = 'ads.campaign.launch' AND p.status IN ('approved', 'executed')
      AND p.payload @> pg_catalog.jsonb_build_object('draftId', v_l.draft_id::text, 'planHash', v_l.plan_hash, 'adAccountId', v_l.ad_account_id::text, 'currency', v_l.currency)
  ) THEN
    RETURN 'proposal';
  END IF;
  SELECT d.status, d.proposal_id, pg_catalog.jsonb_array_length(d.variants) AS variants INTO v_d FROM ludy_ads.ad_campaign_draft d WHERE d.org_id = p_org AND d.id = v_l.draft_id;
  IF NOT FOUND OR v_d.status <> 'approved' OR v_d.proposal_id IS DISTINCT FROM v_l.proposal_id THEN
    RETURN 'proposal';
  END IF;
  -- Every object of the plan: a campaign, an ad set, and a creative and an ad for each text variant.
  v_slots := ARRAY['campaign', 'ad_set'];
  FOR v_n IN 1..v_d.variants LOOP
    v_slots := v_slots || ARRAY['creative_' || v_n::text, 'ad_' || v_n::text];
  END LOOP;
  IF (SELECT pg_catalog.count(*) FROM ludy_ads.ad_object o WHERE o.org_id = p_org AND o.launch_id = p_launch AND o.slot = ANY (v_slots)) <> pg_catalog.array_length(v_slots, 1) THEN
    RETURN 'objects';
  END IF;
  -- The objects that deliver (a creative has no status of its own) have each had their activation settled.
  FOREACH v_slot IN ARRAY v_slots LOOP
    IF pg_catalog.left(v_slot, 9) = 'creative_' THEN
      CONTINUE;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM ludy_kernel.external_call c
      WHERE c.org_id = p_org AND c.state = 'succeeded' AND c.key ~ ('^ads\.launch:' || p_launch::text || ':[0-9]{1,2}:activate_' || v_slot || '$')
    ) THEN
      RETURN 'activation';
    END IF;
  END LOOP;
  -- The owner's switches as they stand now, and a flight that has begun and not ended in the account's own zone.
  SELECT s.write_enabled, s.launches_blocked INTO v_setting FROM ludy_ads.ad_org_setting s WHERE s.org_id = p_org ORDER BY s.id LIMIT 1;
  SELECT a.write_enabled, a.time_zone INTO v_a FROM ludy_ads.ad_account a WHERE a.org_id = p_org AND a.id = v_l.ad_account_id;
  IF v_setting.write_enabled IS NOT TRUE OR v_setting.launches_blocked IS NOT FALSE OR v_a.write_enabled IS NOT TRUE THEN
    RETURN 'switches';
  END IF;
  IF ludy_ads.launch_today(v_a.time_zone) NOT BETWEEN v_l.start_on AND v_l.end_on THEN
    RETURN 'flight';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.launch_activation_problem(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.launch_activation_problem(uuid, uuid) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_ads.campaign_draft_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_user uuid := CASE WHEN ludy_kernel.ctx_actor_type() = 'user' THEN ludy_kernel.ctx_user_id() END;
  v_pending boolean;
  v_proposal uuid;
  v_plan_changed boolean;
  v_rule uuid;
  v_auto record;
  v_currency text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- A draft is born a draft, with its time and its author stamped here, whatever the writer sent.
    IF NEW.status <> 'draft' OR NEW.proposal_id IS NOT NULL OR NEW.approved_at IS NOT NULL OR NEW.revision <> 1 THEN
      RAISE EXCEPTION 'ADS_DRAFT_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    NEW.created_by := COALESCE(v_user, NEW.created_by);
    NEW.updated_by := NULL;
    NEW.created_at := pg_catalog.clock_timestamp();
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;
  -- The one change that is not a writer's: the cascade of the account's legal entity (ON UPDATE CASCADE of the account's foreign key, when the
  -- account moves to another entity), which alters nothing else; tenant roles have no UPDATE grant on the column. It passes for a draft in any
  -- state, so moving an account is never blocked by a draft that is over.
  IF NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id AND (pg_catalog.to_jsonb(NEW) - 'legal_entity_id') = (pg_catalog.to_jsonb(OLD) - 'legal_entity_id') THEN
    RETURN NEW;
  END IF;
  -- A draft belongs to its account for good, and an approved or discarded one is over.
  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.id IS DISTINCT FROM OLD.id OR NEW.ad_account_id IS DISTINCT FROM OLD.ad_account_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'ADS_DRAFT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF OLD.status <> 'draft' THEN
    RAISE EXCEPTION 'ADS_DRAFT_FROZEN' USING ERRCODE = '42501';
  END IF;
  -- Who wrote it never changes, and a person's edit can only take a field off the list of the ones the AI coworker drafted.
  IF NEW.origin IS DISTINCT FROM OLD.origin OR NOT (NEW.ai_fields <@ OLD.ai_fields) THEN
    RAISE EXCEPTION 'ADS_DRAFT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  v_plan_changed := ROW(NEW.name, NEW.objective, NEW.daily_budget, NEW.start_on, NEW.end_on, NEW.targeting, NEW.link_url, NEW.page_connection_id, NEW.source_post_id, NEW.media_file_id, NEW.variants, NEW.max_spend)
    IS DISTINCT FROM ROW(OLD.name, OLD.objective, OLD.daily_budget, OLD.start_on, OLD.end_on, OLD.targeting, OLD.link_url, OLD.page_connection_id, OLD.source_post_id, OLD.media_file_id, OLD.variants, OLD.max_spend);
  IF NEW.status = 'approved' THEN
    -- Only the execution of the approved proposal of this very plan: its draft, its revision and its largest amount. Or (W6, #6511) the system's run of an automatic boost rule whose standing
    -- approval holds and whose frozen per-boost values this very draft carries (ludy_ads.autoboost_authorizes, the same judge the ledger asks; the cap is judged there, at the launch row).
    SELECT b.rule_id INTO v_rule FROM ludy_ads.ad_autoboost_post b WHERE b.org_id = OLD.org_id AND b.draft_id = OLD.id;
    IF v_rule IS NOT NULL AND ludy_kernel.ctx_actor_type() = 'system' THEN
      SELECT a.currency INTO v_currency FROM ludy_ads.ad_account a WHERE a.org_id = OLD.org_id AND a.id = OLD.ad_account_id;
      IF v_plan_changed OR NEW.revision IS DISTINCT FROM OLD.revision OR OLD.max_spend IS NULL THEN
        RAISE EXCEPTION 'ADS_DRAFT_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      SELECT * INTO v_auto FROM ludy_ads.autoboost_authorizes(v_rule, OLD.id, OLD.ad_account_id, v_currency, OLD.daily_budget, OLD.start_on, OLD.end_on, OLD.max_spend, false);
      IF v_auto.o_proposal IS NULL THEN
        RAISE EXCEPTION 'ADS_DRAFT_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      v_proposal := v_auto.o_proposal;
    ELSE
      IF v_plan_changed OR NEW.revision IS DISTINCT FROM OLD.revision OR OLD.max_spend IS NULL
         OR NOT ludy_ads.approved_execution('ads.campaign.launch', pg_catalog.jsonb_build_object('draftId', OLD.id::text, 'revision', OLD.revision), OLD.max_spend) THEN
        RAISE EXCEPTION 'ADS_DRAFT_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      SELECT p.id INTO v_proposal FROM ludy_kernel.proposal p
      WHERE p.org_id = OLD.org_id AND p.command = 'ads.campaign.launch' AND p.status = 'approved' AND p.payload @> pg_catalog.jsonb_build_object('draftId', OLD.id::text, 'revision', OLD.revision)
      ORDER BY p.id DESC LIMIT 1;
    END IF;
    NEW.proposal_id := v_proposal;
    NEW.approved_at := pg_catalog.clock_timestamp();
    NEW.updated_by := v_user;
    NEW.updated_at := NEW.approved_at;
    RETURN NEW;
  END IF;
  IF NEW.status NOT IN ('draft', 'discarded') OR NEW.proposal_id IS DISTINCT FROM OLD.proposal_id OR NEW.approved_at IS DISTINCT FROM OLD.approved_at THEN
    RAISE EXCEPTION 'ADS_DRAFT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  -- A request for approval waiting in the Inbox freezes the draft: what the approver is shown is what runs.
  IF v_plan_changed OR NEW.status = 'discarded' THEN
    SELECT EXISTS (
      SELECT 1 FROM ludy_kernel.proposal p
      WHERE p.org_id = OLD.org_id AND p.command = 'ads.campaign.launch' AND p.status = 'pending' AND p.payload @> pg_catalog.jsonb_build_object('draftId', OLD.id::text)
    ) INTO v_pending;
    IF v_pending THEN
      RAISE EXCEPTION 'ADS_DRAFT_SUBMITTED' USING ERRCODE = '42501';
    END IF;
  END IF;
  -- Every change of the plan is a new revision, stamped with who and when.
  NEW.revision := CASE WHEN v_plan_changed THEN OLD.revision + 1 ELSE OLD.revision END;
  NEW.updated_by := v_user;
  NEW.updated_at := pg_catalog.clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.campaign_draft_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
