-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #13215: Per-org fairness for customer journey due claims, sargable marketing guard indexes,
-- and journey_step_log lookup index for consecutive deferred_cap deduplication.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Supporting partial indexes on ludy_kernel mail tables for computeGuardMetrics
--    7-day window and shared warm-up yesterday window (#13215).
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #13215 partial marketing index on ludy_kernel.mail_message for computeGuardMetrics 7-day window and warm-up yesterday window
CREATE INDEX IF NOT EXISTS mail_message_marketing_org_effective_ts_idx
  ON ludy_kernel.mail_message (org_id, COALESCE(sent_at, created_at))
  WHERE stream = 'marketing';

-- migration-lint: cross-module #13215 partial guard-event index on ludy_kernel.mail_event for computeGuardMetrics 7-day complaint and hard-bounce counts
CREATE INDEX IF NOT EXISTS mail_event_org_guard_occurred_idx
  ON ludy_kernel.mail_event (org_id, occurred_at)
  WHERE kind IN ('complaint', 'bounce_hard');

-- ---------------------------------------------------------------------------
-- 2. Lookup index on ludy_email.journey_step_log for latest outcome per
--    (org_id, enrollment_id, node_id) when deduplicating deferred_cap rows.
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS journey_step_log_enrollment_node_exec_idx
  ON ludy_email.journey_step_log (org_id, enrollment_id, node_id, executed_at DESC, id DESC);

-- ---------------------------------------------------------------------------
-- 3. Per-org fair worker sweep claim helper (ludy_worker only).
--    Two unambiguous overloads:
--      - (p_limit integer, p_per_org_cap integer): explicit per-org cap
--      - (p_limit integer DEFAULT 50): backward-compatible 0/1-arg entry point
--        delegating with default per-org cap of 10.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.journey_enrollments_due_claim(
  p_limit integer,
  p_per_org_cap integer
)
RETURNS TABLE (org_id uuid, enrollment_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH ranked AS (
    SELECT
      e.org_id,
      e.id AS enrollment_id,
      e.next_run_at,
      pg_catalog.row_number() OVER (
        PARTITION BY e.org_id
        ORDER BY e.next_run_at ASC, e.id ASC
      ) AS org_rank
    FROM ludy_email.journey_enrollment e
    JOIN ludy_email.journey j
      ON j.org_id = e.org_id AND j.id = e.journey_id
    JOIN ludy_kernel.tenant t
      ON t.org_id = e.org_id AND t.status = 'active'
    WHERE ludy_kernel.org_app_on(e.org_id, 'email')
      AND j.status = 'active'
      AND e.status IN ('active', 'waiting')
      AND e.next_run_at IS NOT NULL
      AND e.next_run_at <= pg_catalog.now()
  )
  SELECT r.org_id, r.enrollment_id
    FROM ranked r
   WHERE r.org_rank <= LEAST(GREATEST(COALESCE(p_per_org_cap, 10), 1), 200)
   ORDER BY r.org_rank ASC, r.next_run_at ASC, r.enrollment_id ASC
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200)
$$;

REVOKE ALL ON FUNCTION ludy_email.journey_enrollments_due_claim(integer, integer)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.journey_enrollments_due_claim(integer, integer)
  TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_email.journey_enrollments_due_claim(
  p_limit integer DEFAULT 50
)
RETURNS TABLE (org_id uuid, enrollment_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT org_id, enrollment_id
    FROM ludy_email.journey_enrollments_due_claim(p_limit, 10)
$$;

REVOKE ALL ON FUNCTION ludy_email.journey_enrollments_due_claim(integer)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.journey_enrollments_due_claim(integer)
  TO ludy_worker;
