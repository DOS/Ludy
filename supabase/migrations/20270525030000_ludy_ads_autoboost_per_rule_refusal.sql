-- SPDX-License-Identifier: AGPL-3.0-only
-- Automated Boost review follow-ups (#8427, follow-up of #8423 / #8201):
--   1. Per-rule refusal scope on ludy_ads.ad_autoboost_post: drop org-wide UNIQUE (org_id, post_id) and replace it with
--      - ad_autoboost_post_rule_post_uq: UNIQUE (org_id, rule_id, post_id) so a rule records at most one row per post;
--      - ad_autoboost_post_active_post_uq: partial UNIQUE (org_id, post_id) WHERE outcome <> 'refused' so a post is still launched or sent for approval at most once across all rules in the org,
--        while a refusal under rule A never blocks rule B from evaluating the same post.
--      Supporting partial indexes serve per-rule handled lookups (ads.autoboost.due) and actionable refusal wakes (ads.wake.autoboost_refusals).
--   2. Audit the release: add ludy_ads.autoboost_release_posts_detail(uuid) returning the total released count and up to 50 released post ids (newest first) in one atomic DELETE ... RETURNING,
--      under the exact same sealed-context guards as ludy_ads.autoboost_release_posts(uuid) (ctx_org_id, user actor who approved the rule in this transaction, and caller legal-entity scope).
--      ludy_ads.autoboost_release_posts(uuid) delegates to it so both share one single source of truth.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_ads.ad_autoboost_post DROP CONSTRAINT IF EXISTS ad_autoboost_post_post_uq;

CREATE UNIQUE INDEX IF NOT EXISTS ad_autoboost_post_rule_post_uq
  ON ludy_ads.ad_autoboost_post (org_id, rule_id, post_id);

CREATE UNIQUE INDEX IF NOT EXISTS ad_autoboost_post_active_post_uq
  ON ludy_ads.ad_autoboost_post (org_id, post_id)
  WHERE outcome <> 'refused';

CREATE INDEX IF NOT EXISTS ad_autoboost_post_refused_idx
  ON ludy_ads.ad_autoboost_post (org_id, created_at DESC, id)
  WHERE outcome = 'refused';

CREATE INDEX IF NOT EXISTS ad_autoboost_post_active_created_idx
  ON ludy_ads.ad_autoboost_post (org_id, created_at DESC, id)
  WHERE outcome <> 'refused';

CREATE OR REPLACE FUNCTION ludy_ads.autoboost_release_posts_detail(p_rule uuid)
RETURNS TABLE (released_count integer, released_post_ids uuid[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_count integer;
  v_ids uuid[];
BEGIN
  IF v_org IS NULL OR p_rule IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' THEN
    RETURN QUERY SELECT 0, ARRAY[]::uuid[];
    RETURN;
  END IF;
  -- Only the transaction that approved the rule may release its posts: the rule is on, approved by the caller, and approved in this very transaction, inside the caller's entity scope.
  IF NOT EXISTS (
    SELECT 1 FROM ludy_ads.ad_autoboost_rule r
    WHERE r.org_id = v_org AND r.id = p_rule AND r.enabled AND r.approved_by = ludy_kernel.ctx_user_id() AND r.approved_at >= pg_catalog.transaction_timestamp()
      AND ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR r.legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  ) THEN
    RETURN QUERY SELECT 0, ARRAY[]::uuid[];
    RETURN;
  END IF;
  WITH deleted AS (
    DELETE FROM ludy_ads.ad_autoboost_post b
    WHERE b.org_id = v_org AND b.rule_id = p_rule
      AND (
        b.outcome = 'refused'
        OR (b.outcome = 'launched' AND EXISTS (
          SELECT 1 FROM ludy_ads.ad_launch l
          WHERE l.org_id = b.org_id AND l.id = b.launch_id AND l.state = 'cancelled' AND l.stop_reason = 'switch_off'
        ))
      )
    RETURNING b.post_id, b.created_at, b.id
  ),
  capped AS (
    SELECT d.post_id, d.created_at, d.id
    FROM deleted d
    ORDER BY d.created_at DESC, d.id
    LIMIT 50
  )
  SELECT
    (SELECT pg_catalog.count(*)::integer FROM deleted),
    COALESCE((SELECT pg_catalog.array_agg(c.post_id ORDER BY c.created_at DESC, c.id) FROM capped c), ARRAY[]::uuid[])
  INTO v_count, v_ids;
  RETURN QUERY SELECT v_count, v_ids;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.autoboost_release_posts_detail(uuid) FROM PUBLIC, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.autoboost_release_posts_detail(uuid) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_ads.autoboost_release_posts(p_rule uuid) RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT d.released_count FROM ludy_ads.autoboost_release_posts_detail(p_rule) d
$$;
REVOKE ALL ON FUNCTION ludy_ads.autoboost_release_posts(uuid) FROM PUBLIC, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.autoboost_release_posts(uuid) TO ludy_tenant;
