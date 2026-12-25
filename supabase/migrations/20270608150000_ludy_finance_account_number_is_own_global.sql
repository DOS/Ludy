-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (#12909): Wise and Stripe name an account by an opaque id of their own (a balance id, a currency balance), as SePay does. The digits of such an id are never the
-- org's own account number, so ludy_finance.account_number_is_own leaves them out too. The function is otherwise the one of 20270502220000. Idempotent.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_finance.account_number_is_own(p_digits text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF p_digits IS NULL OR p_digits !~ '^[0-9]{6,20}$' THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM ludy_finance.bank_account_number n
    WHERE n.org_id = v_org
      AND n.account_number = p_digits
  ) OR EXISTS (
    SELECT 1
    FROM ludy_finance.bank_feed_account a
    WHERE a.org_id = v_org
      AND COALESCE(
        a.account_number,
        CASE
          WHEN EXISTS (
            SELECT 1
            FROM ludy_kernel.channel_connection cc
            WHERE cc.org_id = a.org_id
              AND cc.id = a.channel_connection_id
              AND cc.provider = ANY (ARRAY['bank_sepay', 'bank_wise', 'bank_stripe']::text[])
          ) THEN ''
          ELSE pg_catalog.regexp_replace(a.external_account_id, '[^0-9]', '', 'g')
        END
      ) = p_digits
  );
END $$;

REVOKE ALL ON FUNCTION ludy_finance.account_number_is_own(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_finance.account_number_is_own(text) TO ludy_tenant;
