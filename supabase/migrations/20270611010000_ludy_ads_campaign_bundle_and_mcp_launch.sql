-- SPDX-License-Identifier: AGPL-3.0-only
-- Multi-platform campaign bundle grouping and Vy-to-Uy prepared launch proposal bridge (Wave K3, #13208):
--   1. Adds nullable, immutable-after-insert `bundle_id` to `ludy_ads.ad_campaign_draft` with a partial org+bundle index.
--      `ludy_tenant` already holds table-level SELECT and INSERT on `ad_campaign_draft` (and column-level UPDATE excluding immutable keys),
--      so `bundle_id` is writable on insert and cannot be overwritten on update.
--   2. Registers `ads.campaign.launch` in `ludy_kernel.mcp_proposal_command` (`ludy.ads.draft`, `ads.campaign_launch`, `ADR-0051`)
--      so `kernel.mcp.propose` can open server-prepared R3 campaign launch proposals via `ads.campaign.prepare_launch`.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_ads.ad_campaign_draft
  ADD COLUMN IF NOT EXISTS bundle_id uuid;

CREATE INDEX IF NOT EXISTS ad_campaign_draft_bundle_idx
  ON ludy_ads.ad_campaign_draft (org_id, bundle_id)
  WHERE bundle_id IS NOT NULL;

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
  -- A draft belongs to its account and bundle for good, and an approved or discarded one is over.
  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.id IS DISTINCT FROM OLD.id OR NEW.ad_account_id IS DISTINCT FROM OLD.ad_account_id
     OR NEW.bundle_id IS DISTINCT FROM OLD.bundle_id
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

-- Allow server-side ads.campaign.prepare_launch inside sealed MCP company contexts holding ludy.ads.draft
-- to check live launch commitments against org/account spend caps, verifying the live company grant,
-- kill switch, and grantor owner/admin role using standard context accessors only.
CREATE OR REPLACE FUNCTION ludy_ads.launch_commitments_pick(p_currency text, p_from date, p_to date, p_except uuid, p_only uuid)
RETURNS TABLE (ad_account_id uuid, currency text, daily_budget text, start_on date, commit_until date)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_agent uuid;
  v_grantor uuid;
  v_role text;
BEGIN
  IF v_org IS NULL OR v_actor IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor = 'user' THEN
    SELECT m.role INTO v_role FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org AND m.user_id = ludy_kernel.ctx_user_id();
  ELSIF v_actor = 'agent'
        AND ludy_kernel.ctx_run_id() IS NULL
        AND ludy_kernel.ctx_position_id() IS NULL THEN
    v_agent := ludy_kernel.ctx_agent_id();
    IF v_agent IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM ludy_kernel.kill_switch k
         WHERE k.org_id = v_org AND k.released_at IS NULL
           AND ((k.scope = 'org' AND k.target = '*') OR (k.scope = 'agent' AND k.target = v_agent::text))
       ) THEN
      SELECT g.user_id INTO v_grantor
      FROM ludy_kernel.agent_grant g
      WHERE g.org_id = v_org
        AND g.id = v_agent
        AND g.kind = 'company'
        AND g.revoked_at IS NULL
        AND g.expires_at > pg_catalog.clock_timestamp()
        AND 'ludy.ads.draft' = ANY (g.scopes)
        AND 'ludy.read' = ANY (g.scopes);
      IF v_grantor IS NOT NULL THEN
        SELECT m.role INTO v_role FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org AND m.user_id = v_grantor;
      END IF;
    END IF;
  END IF;
  IF v_actor IS DISTINCT FROM 'system' AND v_role IS DISTINCT FROM 'owner' AND v_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH launches AS (
    SELECT l.id, l.ad_account_id, l.currency, l.start_on, l.daily_budget AS ledger_budget, h.daily_budget AS hold_budget,
           LEAST(c.until, a.ended) AS until
    FROM ludy_ads.ad_launch l
    JOIN ludy_ads.ad_account acc ON acc.org_id = l.org_id AND acc.id = l.ad_account_id
    CROSS JOIN LATERAL ludy_ads.launch_hold(l.org_id, l.id) h
    CROSS JOIN LATERAL (
      SELECT CASE WHEN l.state = 'stopped' AND l.started_at IS NOT NULL AND l.wound_down_at IS NULL THEN GREATEST(l.commit_until, h.end_on)
                  WHEN l.state = 'stopped' AND l.started_at IS NOT NULL AND l.wound_down_at IS NOT NULL THEN GREATEST(
                    l.commit_until,
                    LEAST(h.end_on, ludy_ads.launch_day_at(acc.time_zone, l.wound_down_at)),
                    CASE WHEN EXISTS (SELECT 1 FROM ludy_ads.ad_manage_change x WHERE x.org_id = l.org_id AND x.launch_id = l.id AND x.kind = 'schedule_extend' AND x.state IN ('applied', 'unclear', 'queued'))
                      THEN LEAST(h.end_on, (l.finished_at AT TIME ZONE 'UTC')::date + 1)
                      ELSE l.commit_until END
                  )
                  WHEN l.state = 'stopped' AND EXISTS (SELECT 1 FROM ludy_ads.ad_manage_change x WHERE x.org_id = l.org_id AND x.launch_id = l.id AND x.kind = 'schedule_extend' AND x.state IN ('applied', 'unclear', 'queued'))
                    THEN GREATEST(l.commit_until, LEAST(h.end_on, (l.finished_at AT TIME ZONE 'UTC')::date + 1))
                  WHEN l.state IN ('stopped', 'failed', 'cancelled') THEN l.commit_until
                  ELSE h.end_on END AS until
    ) c
    CROSS JOIN LATERAL (
      SELECT COALESCE((SELECT pg_catalog.max(x.settled_on) FROM ludy_ads.ad_manage_change x
                       WHERE x.org_id = l.org_id AND x.launch_id = l.id AND x.kind = 'archive' AND x.state = 'applied' AND x.slot IN ('campaign', 'ad_set')), 'infinity'::date) AS ended
    ) a
    WHERE l.org_id = v_org AND l.currency = p_currency AND l.commit_until IS NOT NULL AND LEAST(c.until, a.ended) >= p_from AND l.start_on <= p_to
      AND (p_except IS NULL OR l.id <> p_except) AND (p_only IS NULL OR l.id = p_only)
  ), ch AS (
    SELECT c.launch_id, c.seq, c.kind, c.state, c.to_budget, c.settled_on,
           (c.created_at AT TIME ZONE 'UTC')::date - 1 AS asked_from
    FROM ludy_ads.ad_manage_change c
    WHERE c.org_id = v_org AND c.family = 'budget' AND c.state IN ('applied', 'unclear', 'queued')
      AND c.launch_id IN (SELECT x.id FROM launches x)
  ), moving AS (
    SELECT DISTINCT launch_id FROM ch WHERE kind = 'budget_raise' OR state = 'applied'
  ), days AS (
    SELECT x.id AS launch_id, d::date AS day
    FROM launches x
    JOIN moving m ON m.launch_id = x.id
    CROSS JOIN LATERAL pg_catalog.generate_series(GREATEST(x.start_on, p_from)::timestamp, LEAST(x.until, p_to)::timestamp, interval '1 day') d
  ), cand AS (
    SELECT d.launch_id, d.day, x.ledger_budget AS budget
    FROM days d JOIN launches x ON x.id = d.launch_id
    WHERE NOT EXISTS (SELECT 1 FROM ch j WHERE j.launch_id = d.launch_id AND j.state = 'applied' AND j.settled_on + 1 <= d.day)
    UNION ALL
    SELECT d.launch_id, d.day, i.to_budget
    FROM days d JOIN ch i ON i.launch_id = d.launch_id
    WHERE ((i.kind = 'budget_raise' AND d.day >= i.asked_from) OR (i.kind = 'budget_lower' AND i.state = 'applied' AND d.day >= i.settled_on + 1))
      AND NOT EXISTS (SELECT 1 FROM ch j WHERE j.launch_id = d.launch_id AND j.state = 'applied' AND j.seq > i.seq AND j.settled_on + 1 <= d.day)
  )
  SELECT x.ad_account_id, x.currency, p.budget::text, p.day, p.day
  FROM (SELECT c.launch_id, c.day, pg_catalog.max(c.budget) AS budget FROM cand c GROUP BY c.launch_id, c.day) p
  JOIN launches x ON x.id = p.launch_id
  UNION ALL
  SELECT x.ad_account_id, x.currency, x.hold_budget::text, x.start_on, x.until
  FROM launches x
  WHERE NOT EXISTS (SELECT 1 FROM moving m WHERE m.launch_id = x.id)
  ORDER BY 1, 4, 5;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.launch_commitments_pick(text, date, date, uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- migration-lint: cross-module #13208 registers ads.campaign.launch in ludy_kernel.mcp_proposal_command for Wave K3 prepared MCP proposals
INSERT INTO ludy_kernel.mcp_proposal_command (command, scope, kind, adr) VALUES
  ('ads.campaign.launch', 'ludy.ads.draft', 'ads.campaign_launch', 'ADR-0051')
ON CONFLICT (command) DO UPDATE SET scope = EXCLUDED.scope, kind = EXCLUDED.kind, adr = EXCLUDED.adr;
