-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #5290, slice a; follow-up of #5262): materialize the batch the three remaining Finance claim functions pick, so PostgreSQL never plans their
-- `WHERE <key> IN (SELECT ... ORDER BY ... LIMIT n FOR UPDATE SKIP LOCKED)` as a semi-join that may run the subselect more than once, and a claim always takes at most
-- LEAST(GREATEST(COALESCE(p_limit, 1), 1), 1000) rows whatever the planner statistics say. The same change #5262 made to ludy_finance.bank_feed_hook_claim
-- (20270402230000_ludy_finance_bank_feed_hook_claim_limit.sql): `WITH picked AS MATERIALIZED (<the old subselect>)`, and the DELETE or UPDATE joins `picked`.
-- Idempotent (CREATE OR REPLACE); applied files stay untouched. Nothing else changes: each body is, line for line, the latest one of its function (marketplace_hook_claim:
-- 20270328170000_ludy_finance_marketplace_hook_reject_generation.sql; bank_feed_notice_claim: 20270104020200_crove_finance_org_apps_bank_notice.sql with the crove_ names
-- the rebrand of 20270316140000 made ludy_; misa_amis_callback_claim: 20270328230000_ludy_finance_misa_amis_callback_followups.sql), apart from the CTE and the join and
-- COALESCE(p_limit, 1) (GREATEST ignores a NULL, so a NULL limit already claimed one row: the COALESCE only says so). Signatures and return types are unchanged, so each
-- function keeps its owner and its ACL (the worker login alone may run it): CREATE OR REPLACE does not touch them.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_finance.marketplace_hook_claim
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.marketplace_hook_claim(p_limit integer)
RETURNS TABLE (org_id uuid, hook_id uuid, marketplace_connection_id uuid, channel_connection_id uuid, adapter text, platform text, dedupe_key text, authorization_header text, body bytea, request_url text, generation integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  PERFORM ludy_finance.marketplace_hook_sweep();
  RETURN QUERY
  WITH picked AS MATERIALIZED (
    SELECT q.org_id, q.id FROM ludy_finance.marketplace_hook_notice q ORDER BY q.received_at, q.id LIMIT LEAST(GREATEST(COALESCE(p_limit, 1), 1), 1000) FOR UPDATE SKIP LOCKED
  ),
  claimed AS (
    DELETE FROM ludy_finance.marketplace_hook_notice n
    USING picked
    WHERE n.org_id = picked.org_id AND n.id = picked.id
    RETURNING n.org_id AS c_org, n.hook_id AS c_hook, n.dedupe_key AS c_dedupe, n.authorization_header AS c_authorization, n.body AS c_body, n.request_url AS c_url
  )
  SELECT cl.c_org, COALESCE(h.reject_token, h.id), m.id, m.channel_connection_id, pg_catalog.substr(m.provider, 13), m.platform, cl.c_dedupe, cl.c_authorization, cl.c_body, cl.c_url, h.generation
  FROM claimed cl
  JOIN ludy_finance.marketplace_hook h ON h.org_id = cl.c_org AND h.id = cl.c_hook AND h.stopped_at IS NULL
  JOIN ludy_finance.marketplace_connection m ON m.org_id = h.org_id AND m.id = h.marketplace_connection_id
  JOIN ludy_kernel.channel_connection c ON c.org_id = m.org_id AND c.id = m.channel_connection_id AND c.status = 'active'
  JOIN ludy_kernel.tenant t ON t.org_id = h.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'finance');
END $$;

-- ---------------------------------------------------------------------------
-- 2. ludy_finance.bank_feed_notice_claim
-- ---------------------------------------------------------------------------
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
  matched AS (
    SELECT claimed.provider AS m_claimed_provider, claimed.external_account_id AS account, c.org_id AS m_org, c.id AS m_connection, c.provider AS m_provider
    FROM claimed
    JOIN ludy_finance.bank_feed_listed_account l ON l.external_account_id = claimed.external_account_id
    JOIN ludy_kernel.channel_connection c ON c.org_id = l.org_id AND c.id = l.channel_connection_id AND c.provider = claimed.provider
    JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'finance')
    WHERE c.status = 'active'
  )
  SELECT m.m_org, m.m_connection, m.m_provider FROM matched m
  UNION ALL
  SELECT NULL::uuid, NULL::uuid, NULL::text FROM claimed
  WHERE NOT EXISTS (SELECT 1 FROM matched m2 WHERE m2.account = claimed.external_account_id AND m2.m_claimed_provider = claimed.provider)
$$;

-- The ACL this function has had since 20261108130000 (the worker login alone), asserted again because the migration lint knows the function only under its old crove_ name.
REVOKE ALL ON FUNCTION ludy_finance.bank_feed_notice_claim(integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_finance.bank_feed_notice_claim(integer) TO ludy_worker;

-- ---------------------------------------------------------------------------
-- 3. ludy_finance.misa_amis_callback_claim
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.misa_amis_callback_claim(p_limit integer)
RETURNS TABLE (
  seq bigint, org_refid uuid, voucher_type integer, org_company_code text, success boolean, error_code text, error_message text,
  m_org_id uuid, m_connection_id uuid, m_state text, m_attempts integer, m_voucher_type integer, m_org_company_code text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RETURN QUERY
  WITH picked AS MATERIALIZED (
    SELECT q.seq FROM ludy_finance.misa_amis_callback_pending q
    WHERE (q.claimed_at IS NULL OR q.claimed_at < pg_catalog.now() - interval '5 minutes')
      AND q.received_at >= pg_catalog.now() - interval '7 days'
    ORDER BY q.seq LIMIT LEAST(GREATEST(COALESCE(p_limit, 1), 1), 1000) FOR UPDATE SKIP LOCKED
  ),
  taken AS (
    UPDATE ludy_finance.misa_amis_callback_pending p
    SET claimed_at = pg_catalog.now()
    FROM picked
    WHERE p.seq = picked.seq
    RETURNING p.seq, p.org_refid, p.voucher_type, p.org_company_code, p.success, p.error_code, p.error_message, p.product
  )
  SELECT t.seq, t.org_refid, t.voucher_type, t.org_company_code, t.success, t.error_code, t.error_message,
         h.org_id, h.connection_id, h.state, h.attempts, h.voucher_type, h.org_company_code
  FROM taken t
  LEFT JOIN LATERAL (
    SELECT x.org_id, x.connection_id, x.state, x.attempts, x.voucher_type, c.org_company_code
    FROM (
      SELECT p0.org_id, p0.connection_id, p0.state, p0.attempts, p0.voucher_type,
             pg_catalog.count(*) OVER () AS holder_count
      FROM ludy_finance.misa_amis_push p0
      WHERE p0.org_refid = t.org_refid
    ) x
    JOIN ludy_finance.misa_amis_connection c ON c.org_id = x.org_id AND c.id = x.connection_id AND c.product = t.product
    JOIN ludy_kernel.tenant tn ON tn.org_id = x.org_id AND tn.status = 'active'
    WHERE x.holder_count = 1 AND ludy_kernel.org_app_on(x.org_id, 'finance')
  ) h ON true
  ORDER BY t.seq;
END $$;
