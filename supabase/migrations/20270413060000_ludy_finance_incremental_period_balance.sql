-- SPDX-License-Identifier: AGPL-3.0-only
-- Incremental period balance reconciliation (issue #1415). Idempotent; applied files stay untouched.
--
-- ludy_finance.period_balance_cursor
--   Single-row worker cursor tracking the last clean pass, the last full pass, and the high-water mark
--   (created_at, id) of journal entries verified so far. Global machinery table without org_id: RLS enabled
--   with no policies, all direct table grants revoked, agent write guard installed, reached only through the
--   worker-only SECURITY DEFINER functions below.
--
-- ludy_finance.period_balance_incremental_differences(timestamptz, uuid, int, int)
--   Compares journal_line sums against period_balance_delta rows only for journal entries created after the
--   cursor (or within an optional overlap window), returning the same reference-only mismatch rows as
--   ludy_finance.period_balance_differences(int).
--
-- ludy_finance.period_balance_entry_watermark(timestamptz, uuid, int)
--   Returns the entry count and latest (created_at, id) watermark for the same candidate window, so the
--   worker reads both inside one REPEATABLE READ snapshot and advances the cursor only on a clean pass.
--
-- ludy_finance.period_balance_cursor_get() / period_balance_cursor_advance(...)
--   Worker-only cursor accessors.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_finance.period_balance_cursor (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  last_clean_at timestamptz NOT NULL,
  last_full_pass_at timestamptz NOT NULL,
  last_checked_entry_created_at timestamptz,
  last_checked_entry_id uuid,
  last_mode text NOT NULL CHECK (last_mode IN ('full', 'incremental')),
  last_checked_entries bigint NOT NULL DEFAULT 0 CHECK (last_checked_entries >= 0),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT period_balance_cursor_entry_pair CHECK ((last_checked_entry_created_at IS NULL) = (last_checked_entry_id IS NULL))
);

ALTER TABLE ludy_finance.period_balance_cursor ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE ludy_finance.period_balance_cursor FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_finance.period_balance_cursor FROM %I', v_role);
  END LOOP;
END
$$;
SELECT ludy_kernel.agent_write_guard_install('ludy_finance.period_balance_cursor');

CREATE OR REPLACE FUNCTION ludy_finance.period_balance_cursor_get()
RETURNS TABLE (
  last_clean_at timestamptz,
  last_full_pass_at timestamptz,
  last_checked_entry_created_at timestamptz,
  last_checked_entry_id uuid,
  last_mode text,
  last_checked_entries bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT c.last_clean_at,
         c.last_full_pass_at,
         c.last_checked_entry_created_at,
         c.last_checked_entry_id,
         c.last_mode,
         c.last_checked_entries
  FROM ludy_finance.period_balance_cursor c
  WHERE c.id = 1;
END $$;

CREATE OR REPLACE FUNCTION ludy_finance.period_balance_cursor_advance(
  p_mode text,
  p_checked_entries bigint,
  p_entry_created_at timestamptz,
  p_entry_id uuid,
  p_now timestamptz DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := coalesce(p_now, pg_catalog.now());
  v_has_row boolean;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_mode IS NULL OR p_mode NOT IN ('full', 'incremental') THEN
    RAISE EXCEPTION 'MODE_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_checked_entries IS NULL OR p_checked_entries < 0 THEN
    RAISE EXCEPTION 'CHECKED_INVALID' USING ERRCODE = '22023';
  END IF;
  IF (p_entry_created_at IS NULL) <> (p_entry_id IS NULL) THEN
    RAISE EXCEPTION 'CURSOR_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_mode = 'incremental' THEN
    SELECT EXISTS (SELECT 1 FROM ludy_finance.period_balance_cursor c WHERE c.id = 1) INTO v_has_row;
    IF NOT v_has_row THEN
      RAISE EXCEPTION 'CURSOR_NOT_INITIALIZED' USING ERRCODE = '22023';
    END IF;
  END IF;

  INSERT INTO ludy_finance.period_balance_cursor (
    id,
    last_clean_at,
    last_full_pass_at,
    last_checked_entry_created_at,
    last_checked_entry_id,
    last_mode,
    last_checked_entries,
    updated_at
  )
  VALUES (
    1,
    v_now,
    v_now,
    p_entry_created_at,
    p_entry_id,
    p_mode,
    p_checked_entries,
    v_now
  )
  ON CONFLICT (id) DO UPDATE
    SET last_clean_at = EXCLUDED.last_clean_at,
        last_full_pass_at = CASE
          WHEN EXCLUDED.last_mode = 'full' THEN EXCLUDED.last_full_pass_at
          ELSE ludy_finance.period_balance_cursor.last_full_pass_at
        END,
        last_checked_entry_created_at = CASE
          WHEN EXCLUDED.last_checked_entry_created_at IS NULL THEN ludy_finance.period_balance_cursor.last_checked_entry_created_at
          WHEN ludy_finance.period_balance_cursor.last_checked_entry_created_at IS NULL THEN EXCLUDED.last_checked_entry_created_at
          WHEN (EXCLUDED.last_checked_entry_created_at, EXCLUDED.last_checked_entry_id) >
               (ludy_finance.period_balance_cursor.last_checked_entry_created_at, ludy_finance.period_balance_cursor.last_checked_entry_id)
            THEN EXCLUDED.last_checked_entry_created_at
          ELSE ludy_finance.period_balance_cursor.last_checked_entry_created_at
        END,
        last_checked_entry_id = CASE
          WHEN EXCLUDED.last_checked_entry_created_at IS NULL THEN ludy_finance.period_balance_cursor.last_checked_entry_id
          WHEN ludy_finance.period_balance_cursor.last_checked_entry_created_at IS NULL THEN EXCLUDED.last_checked_entry_id
          WHEN (EXCLUDED.last_checked_entry_created_at, EXCLUDED.last_checked_entry_id) >
               (ludy_finance.period_balance_cursor.last_checked_entry_created_at, ludy_finance.period_balance_cursor.last_checked_entry_id)
            THEN EXCLUDED.last_checked_entry_id
          ELSE ludy_finance.period_balance_cursor.last_checked_entry_id
        END,
        last_mode = EXCLUDED.last_mode,
        last_checked_entries = EXCLUDED.last_checked_entries,
        updated_at = EXCLUDED.updated_at;
END $$;

CREATE OR REPLACE FUNCTION ludy_finance.period_balance_entry_watermark(
  p_since_created_at timestamptz,
  p_since_entry_id uuid,
  p_overlap_seconds int DEFAULT 0
)
RETURNS TABLE (checked_entries bigint, max_created_at timestamptz, max_entry_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_window_start timestamptz;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_overlap_seconds IS NULL OR p_overlap_seconds < 0 OR p_overlap_seconds > 3600 THEN
    RAISE EXCEPTION 'OVERLAP_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_since_created_at IS NULL AND p_since_entry_id IS NOT NULL THEN
    RAISE EXCEPTION 'CURSOR_INVALID' USING ERRCODE = '22023';
  END IF;

  v_window_start := CASE
    WHEN p_since_created_at IS NULL THEN NULL
    WHEN p_overlap_seconds > 0 THEN p_since_created_at - pg_catalog.make_interval(secs => p_overlap_seconds)
    ELSE p_since_created_at
  END;

  IF v_window_start IS NULL THEN
    RETURN QUERY
    WITH latest AS (
      SELECT e.created_at, e.id
      FROM ludy_finance.journal_entry e
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT 1
    )
    SELECT (SELECT pg_catalog.count(*)::bigint FROM ludy_finance.journal_entry),
           (SELECT l.created_at FROM latest l),
           (SELECT l.id FROM latest l);
    RETURN;
  END IF;

  RETURN QUERY
  WITH candidate_entries AS (
    SELECT e.created_at, e.id
    FROM ludy_finance.journal_entry e
    WHERE e.created_at >= v_window_start
      AND (
        p_overlap_seconds > 0
        OR p_since_entry_id IS NULL
        OR (e.created_at, e.id) > (p_since_created_at, p_since_entry_id)
      )
  ), latest AS (
    SELECT c.created_at, c.id
    FROM candidate_entries c
    ORDER BY c.created_at DESC, c.id DESC
    LIMIT 1
  )
  SELECT (SELECT pg_catalog.count(*)::bigint FROM candidate_entries) AS checked_entries,
         (SELECT l.created_at FROM latest l) AS max_created_at,
         (SELECT l.id FROM latest l) AS max_entry_id;
END $$;

CREATE OR REPLACE FUNCTION ludy_finance.period_balance_incremental_differences(
  p_since_created_at timestamptz,
  p_since_entry_id uuid,
  p_overlap_seconds int,
  p_limit int
)
RETURNS TABLE (org_id uuid, account_code text, period_month date, entry_id uuid, mismatch text[])
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_window_start timestamptz;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'LIMIT_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_overlap_seconds IS NULL OR p_overlap_seconds < 0 OR p_overlap_seconds > 3600 THEN
    RAISE EXCEPTION 'OVERLAP_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_since_created_at IS NULL AND p_since_entry_id IS NOT NULL THEN
    RAISE EXCEPTION 'CURSOR_INVALID' USING ERRCODE = '22023';
  END IF;

  v_window_start := CASE
    WHEN p_since_created_at IS NULL THEN NULL
    WHEN p_overlap_seconds > 0 THEN p_since_created_at - pg_catalog.make_interval(secs => p_overlap_seconds)
    ELSE p_since_created_at
  END;

  IF v_window_start IS NULL THEN
    RETURN QUERY
    SELECT d.org_id, d.account_code, d.period_month, d.entry_id, d.mismatch
    FROM ludy_finance.period_balance_differences(p_limit) d;
    RETURN;
  END IF;

  RETURN QUERY
  WITH candidate_entries AS (
    SELECT e.org_id,
           e.id AS entry_id,
           pg_catalog.date_trunc('month', e.entry_date)::date AS period_month,
           e.legal_entity_id
    FROM ludy_finance.journal_entry e
    WHERE e.created_at >= v_window_start
      AND (
        p_overlap_seconds > 0
        OR p_since_entry_id IS NULL
        OR (e.created_at, e.id) > (p_since_created_at, p_since_entry_id)
      )
  ), ledger AS (
    SELECT l.org_id,
           l.entry_id,
           l.account_code,
           c.period_month,
           c.legal_entity_id,
           pg_catalog.bool_or(l.legal_entity_id <> c.legal_entity_id) AS line_entity_differs,
           pg_catalog.sum(l.debit) AS debit,
           pg_catalog.sum(l.credit) AS credit,
           pg_catalog.count(*) AS line_count
    FROM candidate_entries c
    JOIN ludy_finance.journal_line l
      ON l.org_id = c.org_id AND l.entry_id = c.entry_id
    GROUP BY 1, 2, 3, 4, 5
  ), deltas AS (
    SELECT d.org_id,
           d.entry_id,
           d.account_code,
           d.period_month,
           d.legal_entity_id,
           d.debit,
           d.credit,
           d.line_count
    FROM candidate_entries c
    JOIN ludy_finance.period_balance_delta d
      ON d.org_id = c.org_id AND d.entry_id = c.entry_id
  ), compared AS (
    SELECT coalesce(g.org_id, d.org_id) AS org_id,
           coalesce(g.account_code, d.account_code) AS account_code,
           coalesce(g.period_month, d.period_month) AS period_month,
           coalesce(g.entry_id, d.entry_id) AS entry_id,
           ARRAY(SELECT v.m FROM (VALUES
             (CASE WHEN d.org_id IS NULL THEN 'missing' END),
             (CASE WHEN g.org_id IS NULL THEN 'extra' END),
             (CASE WHEN g.org_id IS NOT NULL AND d.org_id IS NOT NULL AND g.debit <> d.debit THEN 'debit' END),
             (CASE WHEN g.org_id IS NOT NULL AND d.org_id IS NOT NULL AND g.credit <> d.credit THEN 'credit' END),
             (CASE WHEN g.org_id IS NOT NULL AND d.org_id IS NOT NULL AND g.line_count <> d.line_count THEN 'lines' END),
             (CASE WHEN g.org_id IS NOT NULL AND (g.line_entity_differs OR (d.org_id IS NOT NULL AND g.legal_entity_id <> d.legal_entity_id))
                   THEN 'legal_entity' END)
           ) AS v (m) WHERE v.m IS NOT NULL) AS mismatch
    FROM ledger g
    FULL JOIN deltas d
      ON d.org_id = g.org_id AND d.entry_id = g.entry_id AND d.account_code = g.account_code AND d.period_month = g.period_month
  )
  SELECT c.org_id, c.account_code, c.period_month, c.entry_id, c.mismatch
  FROM compared c
  WHERE pg_catalog.cardinality(c.mismatch) > 0
  ORDER BY c.org_id, c.account_code COLLATE "C", c.period_month, c.entry_id
  LIMIT p_limit;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.period_balance_cursor_get() FROM PUBLIC;
REVOKE ALL ON FUNCTION ludy_finance.period_balance_cursor_advance(text, bigint, timestamptz, uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION ludy_finance.period_balance_entry_watermark(timestamptz, uuid, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION ludy_finance.period_balance_incremental_differences(timestamptz, uuid, int, int) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.period_balance_cursor_get() FROM %I', v_role);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.period_balance_cursor_advance(text, bigint, timestamptz, uuid, timestamptz) FROM %I', v_role);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.period_balance_entry_watermark(timestamptz, uuid, int) FROM %I', v_role);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.period_balance_incremental_differences(timestamptz, uuid, int, int) FROM %I', v_role);
  END LOOP;
END
$$;

GRANT EXECUTE ON FUNCTION ludy_finance.period_balance_cursor_get() TO ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_finance.period_balance_cursor_advance(text, bigint, timestamptz, uuid, timestamptz) TO ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_finance.period_balance_entry_watermark(timestamptz, uuid, int) TO ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_finance.period_balance_incremental_differences(timestamptz, uuid, int, int) TO ludy_worker;
