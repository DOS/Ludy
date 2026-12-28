-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #13305: Per-org fairness for drip sequence due claims, per-org due index,
-- and bounded one-time recovery of recent guard-paused sequence enrollments.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Per-org partial due index so LATERAL top-K claim and bulk deferral stop
--    after p_per_org_cap / BULK_CAP_DEFER_LIMIT rows without scanning other orgs.
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS sequence_enrollment_org_due_idx
  ON ludy_email.sequence_enrollment (org_id, next_send_at ASC, id ASC)
  WHERE status = 'active' AND next_send_at IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. Per-org fair worker sweep claim helper (ludy_worker only).
--    Two unambiguous overloads matching journey_enrollments_due_claim (#13215):
--      - (p_limit integer, p_per_org_cap integer): explicit per-org cap using
--        LATERAL top-K per active org so a skewed backlog cannot starve other orgs
--      - (p_limit integer DEFAULT 50): backward-compatible 0/1-arg entry point
--        delegating with default per-org cap of 10.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.sequence_enrollments_due_claim(
  p_limit integer,
  p_per_org_cap integer
)
RETURNS TABLE (org_id uuid, enrollment_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH any_due AS (
    SELECT 1
      FROM ludy_email.sequence_enrollment e
     WHERE e.status = 'active'
       AND e.next_send_at IS NOT NULL
       AND e.next_send_at <= pg_catalog.now()
     LIMIT 1
  ),
  candidate_orgs AS (
    SELECT DISTINCT s.org_id
      FROM ludy_email.sequence s
     WHERE s.status = 'active'
       AND EXISTS (SELECT 1 FROM any_due)
  ),
  active_orgs AS (
    SELECT c.org_id
      FROM candidate_orgs c
      JOIN ludy_kernel.tenant t
        ON t.org_id = c.org_id AND t.status = 'active'
     WHERE ludy_kernel.org_app_on(c.org_id, 'email')
  ),
  per_org AS (
    SELECT picked.org_id, picked.enrollment_id, picked.next_send_at, picked.org_rank
      FROM active_orgs o
      CROSS JOIN LATERAL (
        SELECT
          e.org_id,
          e.id AS enrollment_id,
          e.next_send_at,
          pg_catalog.row_number() OVER (ORDER BY e.next_send_at ASC, e.id ASC) AS org_rank
        FROM ludy_email.sequence_enrollment e
        JOIN ludy_email.sequence s
          ON s.org_id = e.org_id AND s.id = e.sequence_id
        WHERE e.org_id = o.org_id
          AND s.status = 'active'
          AND e.status = 'active'
          AND e.next_send_at IS NOT NULL
          AND e.next_send_at <= pg_catalog.now()
        ORDER BY e.next_send_at ASC, e.id ASC
        LIMIT LEAST(GREATEST(COALESCE(p_per_org_cap, 10), 1), 200)
      ) picked
  )
  SELECT p.org_id, p.enrollment_id
    FROM per_org p
   ORDER BY p.org_rank ASC, p.next_send_at ASC, p.enrollment_id ASC
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200)
$$;

REVOKE ALL ON FUNCTION ludy_email.sequence_enrollments_due_claim(integer, integer)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.sequence_enrollments_due_claim(integer, integer)
  TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_email.sequence_enrollments_due_claim(
  p_limit integer DEFAULT 50
)
RETURNS TABLE (org_id uuid, enrollment_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT org_id, enrollment_id
    FROM ludy_email.sequence_enrollments_due_claim(p_limit, 10)
$$;

REVOKE ALL ON FUNCTION ludy_email.sequence_enrollments_due_claim(integer)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.sequence_enrollments_due_claim(integer)
  TO ludy_worker;

-- ---------------------------------------------------------------------------
-- 3. Bounded one-time recovery of recent guard-paused enrollments (#13305).
--    Prior to this fix, only marketing guard pause wrote status = 'paused' on
--    sequence_enrollment. Restore at most one recently paused row (last 14 days)
--    per (org_id, sequence_id, contact_point_id) when no active or newer
--    enrollment exists (so manually re-enrolled contacts who already completed
--    or stopped are never emailed again), the sequence is still active and
--    approved with remaining steps, and the contact is still non-erased and
--    subscribed. Spread next_send_at deterministically over 1..60 min (or
--    6h1m..6h10m if the guard is still paused) so dispatch re-runs full live
--    consent, suppression, reply, and cap checks without a thundering herd.
--    Idempotent on re-run.
-- ---------------------------------------------------------------------------
WITH candidates AS (
  SELECT DISTINCT ON (e.org_id, e.sequence_id, e.contact_point_id)
    e.org_id,
    e.id,
    (ms.guard_paused_at IS NOT NULL) AS guard_still_paused
  FROM ludy_email.sequence_enrollment e
  JOIN ludy_email.sequence s
    ON s.org_id = e.org_id
   AND s.id = e.sequence_id
  JOIN ludy_kernel.tenant t
    ON t.org_id = e.org_id
   AND t.status = 'active'
  JOIN ludy_kernel.contact_point cp
    ON cp.org_id = e.org_id
   AND cp.id = e.contact_point_id
   AND cp.erased_at IS NULL
  JOIN ludy_email.subscription sub
    ON sub.org_id = e.org_id
   AND sub.contact_point_id = e.contact_point_id
   AND sub.topic_id = s.topic_id
   AND sub.status = 'subscribed'
  LEFT JOIN ludy_email.marketing_setting ms
    ON ms.org_id = e.org_id
  WHERE e.status = 'paused'
    AND COALESCE(e.stopped_at, e.updated_at) >= pg_catalog.now() - interval '14 days'
    AND s.status = 'active'
    AND s.approved_content_hash IS NOT NULL
    AND ludy_kernel.org_app_on(e.org_id, 'email')
    AND EXISTS (
      SELECT 1
        FROM ludy_email.sequence_step st
       WHERE st.org_id = e.org_id
         AND st.sequence_id = e.sequence_id
         AND st.step_order > e.current_step
    )
    AND NOT EXISTS (
      SELECT 1
        FROM ludy_email.sequence_enrollment other_e
       WHERE other_e.org_id = e.org_id
         AND other_e.sequence_id = e.sequence_id
         AND other_e.contact_point_id = e.contact_point_id
         AND other_e.id <> e.id
         AND (
           other_e.status = 'active'
           OR other_e.enrolled_at > e.enrolled_at
           OR (other_e.enrolled_at = e.enrolled_at AND other_e.id > e.id)
         )
    )
  ORDER BY
    e.org_id,
    e.sequence_id,
    e.contact_point_id,
    e.enrolled_at DESC,
    e.id DESC
)
UPDATE ludy_email.sequence_enrollment AS e
   SET status = 'active',
       stopped_at = NULL,
       next_send_at = pg_catalog.now()
         + CASE WHEN c.guard_still_paused THEN interval '6 hours 1 minute' ELSE interval '1 minute' END
         + (
             pg_catalog.abs(
               pg_catalog.hashtextextended(e.id::text, 0)
               % CASE WHEN c.guard_still_paused THEN 541 ELSE 3541 END
             )::int * interval '1 second'
           ),
       updated_at = pg_catalog.now()
  FROM candidates c
 WHERE e.org_id = c.org_id
   AND e.id = c.id;
