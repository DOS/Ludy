-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (#2097, follow-up to #2095): cap how many active connections one verified bank feed notice may fan out to
-- (MAX_BANK_FEED_WEBHOOK_FANOUT = 25) and report the matched connection count so the API can emit a PII-free warning.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.bank_feed_notice_pending
  ADD COLUMN IF NOT EXISTS fanout_limit integer CHECK (fanout_limit IS NULL OR fanout_limit BETWEEN 1 AND 25);

-- Enqueues accounts named by a verified bank feed notice, counting distinct matched active connections of active Finance orgs
-- and capping per-notice fan-out at LEAST(p_cap, 25). Returns (queued, matched_count). Callable by ludy_app alone.
CREATE OR REPLACE FUNCTION ludy_finance.bank_feed_notice_enqueue_capped(p_provider text, p_accounts text[], p_cap integer)
RETURNS TABLE (queued integer, matched_count integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_cap integer;
  v_matched integer := 0;
  v_queued integer := 0;
BEGIN
  IF p_provider IS NULL OR p_provider !~ '^bank_[a-z0-9_]{1,27}$' OR p_accounts IS NULL
     OR pg_catalog.cardinality(p_accounts) NOT BETWEEN 1 AND 100
     OR p_cap IS NULL OR p_cap < 1 THEN
    RAISE EXCEPTION 'BANK_FEED_NOTICE_INVALID' USING ERRCODE = '22P02';
  END IF;
  v_cap := LEAST(p_cap, 25);
  IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_finance.bank_feed_notice_pending LIMIT 10001) s) > 10000 THEN
    RAISE EXCEPTION 'BANK_FEED_NOTICE_BACKLOG' USING ERRCODE = '53400';
  END IF;

  WITH input_accounts AS (
    SELECT a.account_id, MIN(a.ord) AS first_ord
    FROM pg_catalog.unnest(p_accounts) WITH ORDINALITY AS a(account_id, ord)
    WHERE pg_catalog.length(a.account_id) BETWEEN 1 AND 200
    GROUP BY a.account_id
  ),
  matched_connections AS (
    SELECT DISTINCT ON (c.org_id, c.id)
           ia.account_id, ia.first_ord, c.org_id, c.id AS connection_id
    FROM input_accounts ia
    JOIN ludy_finance.bank_feed_listed_account l ON l.external_account_id = ia.account_id
    JOIN ludy_kernel.channel_connection c ON c.org_id = l.org_id AND c.id = l.channel_connection_id AND c.provider = p_provider
    JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'finance')
    WHERE c.status = 'active'
    ORDER BY c.org_id, c.id, ia.first_ord
  ),
  ordered_matches AS (
    SELECT account_id,
           pg_catalog.row_number() OVER (ORDER BY first_ord, org_id, connection_id) AS rn,
           pg_catalog.count(*) OVER () AS total_matches
    FROM matched_connections
  ),
  selected_accounts AS (
    SELECT account_id, pg_catalog.count(*)::integer AS fanout_limit
    FROM ordered_matches
    WHERE rn <= v_cap
      AND total_matches > v_cap
    GROUP BY account_id
    UNION ALL
    SELECT ia.account_id, NULL::integer AS fanout_limit
    FROM input_accounts ia
    WHERE COALESCE((SELECT MAX(om.total_matches) FROM ordered_matches om), 0) <= v_cap
  ),
  ins AS (
    INSERT INTO ludy_finance.bank_feed_notice_pending (provider, external_account_id, fanout_limit)
    SELECT p_provider, sa.account_id, sa.fanout_limit
    FROM selected_accounts sa
    ON CONFLICT (provider, external_account_id) DO NOTHING
    RETURNING 1
  )
  SELECT COALESCE((SELECT MAX(om.total_matches)::integer FROM ordered_matches om), 0),
         (SELECT pg_catalog.count(*)::integer FROM ins)
  INTO v_matched, v_queued;

  IF v_queued > 0 THEN
    PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  END IF;
  RETURN QUERY SELECT v_queued, v_matched;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.bank_feed_notice_enqueue_capped(text, text[], integer)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_finance.bank_feed_notice_enqueue_capped(text, text[], integer) TO ludy_app;

-- Replaces ludy_finance.bank_feed_notice_claim(integer) (20270403150000) to bound per-account fan-out at
-- LEAST(GREATEST(COALESCE(m_fanout_limit, 25), 1), 25) active connections while preserving materialized skip-locked
-- claims and the Finance org_app_on gate.
CREATE OR REPLACE FUNCTION ludy_finance.bank_feed_notice_claim(p_limit integer)
RETURNS TABLE (org_id uuid, connection_id uuid, provider text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH picked AS MATERIALIZED (
    SELECT q.seq FROM ludy_finance.bank_feed_notice_pending q ORDER BY q.seq LIMIT LEAST(GREATEST(COALESCE(p_limit, 1), 1), 1000) FOR UPDATE SKIP LOCKED
  ),
  claimed AS (
    DELETE FROM ludy_finance.bank_feed_notice_pending p
    USING picked
    WHERE p.seq = picked.seq
    RETURNING p.provider, p.external_account_id, p.fanout_limit
  ),
  matched_all AS (
    SELECT claimed.provider AS m_claimed_provider,
           claimed.external_account_id AS account,
           claimed.fanout_limit AS m_fanout_limit,
           c.org_id AS m_org,
           c.id AS m_connection,
           c.provider AS m_provider,
           pg_catalog.row_number() OVER (PARTITION BY claimed.provider, claimed.external_account_id ORDER BY c.org_id, c.id) AS fanout_rn
    FROM claimed
    JOIN ludy_finance.bank_feed_listed_account l ON l.external_account_id = claimed.external_account_id
    JOIN ludy_kernel.channel_connection c ON c.org_id = l.org_id AND c.id = l.channel_connection_id AND c.provider = claimed.provider
    JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'finance')
    WHERE c.status = 'active'
  ),
  matched AS (
    SELECT m_claimed_provider, account, m_org, m_connection, m_provider
    FROM matched_all
    WHERE fanout_rn <= LEAST(GREATEST(COALESCE(m_fanout_limit, 25), 1), 25)
  )
  SELECT m.m_org, m.m_connection, m.m_provider FROM matched m
  UNION ALL
  SELECT NULL::uuid, NULL::uuid, NULL::text FROM claimed
  WHERE NOT EXISTS (SELECT 1 FROM matched m2 WHERE m2.account = claimed.external_account_id AND m2.m_claimed_provider = claimed.provider)
$$;

REVOKE ALL ON FUNCTION ludy_finance.bank_feed_notice_claim(integer)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_finance.bank_feed_notice_claim(integer) TO ludy_worker;
