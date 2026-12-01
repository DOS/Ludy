-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (#2097, follow-up to #2095): bound per-account fan-out in bank_feed_notice_claim to at most 25 active
-- connections per (provider, external_account_id) and report the max per-account matched connection count from
-- bank_feed_notice_enqueue_capped so the API can emit a PII-free structured warning without dropping distinct accounts.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- Enqueues every valid unique account named by a verified bank feed notice (matching bank_feed_notice_enqueue's
-- 1..100 account bound without dropping distinct accounts) and computes the highest per-account active-connection
-- count across active Finance orgs so acceptBankFeedWebhook can log when per-account fan-out exceeds 25.
CREATE OR REPLACE FUNCTION ludy_finance.bank_feed_notice_enqueue_capped(p_provider text, p_accounts text[])
RETURNS TABLE (queued integer, matched_count integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_matched integer := 0;
  v_queued integer := 0;
BEGIN
  IF p_provider IS NULL OR p_provider !~ '^bank_[a-z0-9_]{1,27}$' OR p_accounts IS NULL
     OR pg_catalog.cardinality(p_accounts) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'BANK_FEED_NOTICE_INVALID' USING ERRCODE = '22P02';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_finance.bank_feed_notice_pending LIMIT 10001) s) > 10000 THEN
    RAISE EXCEPTION 'BANK_FEED_NOTICE_BACKLOG' USING ERRCODE = '53400';
  END IF;

  WITH input_accounts AS (
    SELECT DISTINCT a AS account_id
    FROM pg_catalog.unnest(p_accounts) AS a
    WHERE pg_catalog.length(a) BETWEEN 1 AND 200
  ),
  matched_connections AS (
    SELECT DISTINCT ia.account_id, c.org_id, c.id AS connection_id
    FROM input_accounts ia
    JOIN ludy_finance.bank_feed_listed_account l ON l.external_account_id = ia.account_id
    JOIN ludy_kernel.channel_connection c ON c.org_id = l.org_id AND c.id = l.channel_connection_id AND c.provider = p_provider
    JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'finance')
    WHERE c.status = 'active'
  ),
  per_account_counts AS (
    SELECT account_id, pg_catalog.count(*)::integer AS connection_count
    FROM matched_connections
    GROUP BY account_id
  ),
  ins AS (
    INSERT INTO ludy_finance.bank_feed_notice_pending (provider, external_account_id)
    SELECT p_provider, ia.account_id
    FROM input_accounts ia
    ON CONFLICT (provider, external_account_id) DO NOTHING
    RETURNING 1
  )
  SELECT COALESCE((SELECT pg_catalog.max(pac.connection_count)::integer FROM per_account_counts pac), 0),
         (SELECT pg_catalog.count(*)::integer FROM ins)
  INTO v_matched, v_queued;

  IF v_queued > 0 THEN
    PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  END IF;
  RETURN QUERY SELECT v_queued, v_matched;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.bank_feed_notice_enqueue_capped(text, text[])
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_finance.bank_feed_notice_enqueue_capped(text, text[]) TO ludy_app;

-- Replaces ludy_finance.bank_feed_notice_claim(integer) (20270403150000) to bound per-account fan-out at
-- 25 active connections (MAX_BANK_FEED_WEBHOOK_FANOUT in apps/kernel/src/bank-feed-webhook.ts) while preserving
-- materialized skip-locked claims and the Finance org_app_on gate.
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
    RETURNING p.provider, p.external_account_id
  ),
  matched_ranked AS (
    SELECT claimed.provider AS m_claimed_provider,
           claimed.external_account_id AS account,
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
    FROM matched_ranked
    WHERE fanout_rn <= 25
  )
  SELECT m.m_org, m.m_connection, m.m_provider FROM matched m
  UNION ALL
  SELECT NULL::uuid, NULL::uuid, NULL::text FROM claimed
  WHERE NOT EXISTS (SELECT 1 FROM matched m2 WHERE m2.account = claimed.external_account_id AND m2.m_claimed_provider = claimed.provider)
$$;

REVOKE ALL ON FUNCTION ludy_finance.bank_feed_notice_claim(integer)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_finance.bank_feed_notice_claim(integer) TO ludy_worker;
