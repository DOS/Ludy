-- SPDX-License-Identifier: AGPL-3.0-only
-- Automatic Boost: a refused plan is recorded, and a re-approval releases what it stranded (#8201, F9 and F15).
--   - ludy_ads.ad_autoboost_post.outcome gains 'refused' (the rule looked at the post and the plan rules refused it) and the table gains `refusal`, the short code of why (a code, never words).
--     A refused post is handled like any other, so the hourly sweep stops offering it and its slot goes to a post that can be boosted.
--   - ludy_ads.autoboost_release_posts(rule) deletes, for the context's own org and one rule, the rows that are inert after a new approval: a refused row (the new rule may allow it) and a
--     launched row whose launch was cancelled by a switch-off (nothing was boosted, and the post must be eligible again). Tenant roles still cannot delete from the table: only this function can,
--     and it deletes nothing unless this very transaction approved the rule again (approved_at is stamped by the rule guard at the approval, so it is not before the transaction's start), by the
--     calling person, for a rule in the caller's legal-entity scope.
-- Idempotent: the constraint is dropped and added by name, the column and the function are created if missing.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_ads.ad_autoboost_post ADD COLUMN IF NOT EXISTS refusal text;

ALTER TABLE ludy_ads.ad_autoboost_post DROP CONSTRAINT IF EXISTS ad_autoboost_post_outcome_check;
ALTER TABLE ludy_ads.ad_autoboost_post DROP CONSTRAINT IF EXISTS ad_autoboost_post_outcome_ck;
ALTER TABLE ludy_ads.ad_autoboost_post ADD CONSTRAINT ad_autoboost_post_outcome_ck CHECK (outcome IN ('launched', 'needs_approval', 'refused'));

ALTER TABLE ludy_ads.ad_autoboost_post DROP CONSTRAINT IF EXISTS ad_autoboost_post_refusal_ck;
ALTER TABLE ludy_ads.ad_autoboost_post ADD CONSTRAINT ad_autoboost_post_refusal_ck CHECK ((outcome = 'refused') = (refusal IS NOT NULL) AND (refusal IS NULL OR refusal ~ '^[a-z_]{1,40}$'));

CREATE OR REPLACE FUNCTION ludy_ads.autoboost_release_posts(p_rule uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_count integer;
BEGIN
  IF v_org IS NULL OR p_rule IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' THEN
    RETURN 0;
  END IF;
  -- Only the transaction that approved the rule may release its posts: the rule is on, approved by the caller, and approved in this very transaction, inside the caller's entity scope.
  IF NOT EXISTS (
    SELECT 1 FROM ludy_ads.ad_autoboost_rule r
    WHERE r.org_id = v_org AND r.id = p_rule AND r.enabled AND r.approved_by = ludy_kernel.ctx_user_id() AND r.approved_at >= pg_catalog.transaction_timestamp()
      AND ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR r.legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  ) THEN
    RETURN 0;
  END IF;
  DELETE FROM ludy_ads.ad_autoboost_post b
  WHERE b.org_id = v_org AND b.rule_id = p_rule
    AND (
      b.outcome = 'refused'
      OR (b.outcome = 'launched' AND EXISTS (
        SELECT 1 FROM ludy_ads.ad_launch l
        WHERE l.org_id = b.org_id AND l.id = b.launch_id AND l.state = 'cancelled' AND l.stop_reason = 'switch_off'
      ))
    );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.autoboost_release_posts(uuid) FROM PUBLIC, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.autoboost_release_posts(uuid) TO ludy_tenant;
