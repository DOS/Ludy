-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index (Not using this, this is just a regular migration)

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_sign.envelope_anchor_receipt
  ADD COLUMN IF NOT EXISTS batch_id uuid,
  ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0 AND attempt_count <= 100);

DROP FUNCTION IF EXISTS ludy_sign.anchor_sweep_candidates(integer, uuid[]);

CREATE FUNCTION ludy_sign.anchor_sweep_candidates(
  p_limit integer,
  p_skip_orgs uuid[] DEFAULT '{}'::uuid[]
)
RETURNS TABLE (
  org_id uuid,
  envelope_id uuid,
  sealed_sha256 text,
  receipt_status ludy_sign.anchor_receipt_status,
  batch_id uuid,
  provider_id text,
  provider_kind text,
  merkle_root text,
  merkle_proof_json jsonb,
  attempt_count integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH now_ts AS MATERIALIZED (
    SELECT pg_catalog.clock_timestamp() AS ts
  )
  SELECT
    e.org_id,
    e.id AS envelope_id,
    e.sealed_sha256,
    r.status AS receipt_status,
    r.batch_id,
    r.provider_id,
    r.provider_kind,
    r.merkle_root,
    r.merkle_proof_json,
    r.attempt_count
  FROM now_ts
  CROSS JOIN ludy_sign.envelope e
  JOIN ludy_kernel.tenant t
    ON t.org_id = e.org_id
   AND t.status IN ('active', 'offboarding')
   AND NOT ('sign' = ANY (t.apps_off))
  LEFT JOIN ludy_sign.envelope_anchor_receipt r
    ON r.org_id = e.org_id
   AND r.envelope_id = e.id
  WHERE e.status = 'completed'
    AND e.seal_status = 'sealed'
    AND e.sealed_sha256 IS NOT NULL
    AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
    AND NOT (e.org_id = ANY (COALESCE(p_skip_orgs, '{}'::uuid[])))
    AND (
      r.id IS NULL
      OR (
        r.status IN ('failed', 'pending')
        AND r.updated_at <= now_ts.ts - interval '15 minutes'
        AND r.attempt_count < 8
      )
    )
  ORDER BY e.completed_at NULLS LAST, e.id
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 100), 500))
$$;

REVOKE ALL ON FUNCTION ludy_sign.anchor_sweep_candidates(integer, uuid[]) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_sign.anchor_sweep_candidates(integer, uuid[]) FROM %I', v_role);
  END LOOP;
END;
$$;
GRANT EXECUTE ON FUNCTION ludy_sign.anchor_sweep_candidates(integer, uuid[]) TO ludy_worker;

