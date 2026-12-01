-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (Refs #5454, follow-up of #2633 / #2635): enforce that every new channel_order_line row starts at attempt = 1 on INSERT.
-- channel_order_line_guard() runs BEFORE UPDATE only, so a direct INSERT supplying attempt <> 1 could bypass the initial-attempt rule.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_finance.channel_order_line_insert_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.attempt <> 1 THEN
    RAISE EXCEPTION 'CHANNEL_ORDER_ATTEMPT' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.channel_order_line_insert_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS channel_order_line_insert_guard ON ludy_finance.channel_order_line;
CREATE TRIGGER channel_order_line_insert_guard BEFORE INSERT ON ludy_finance.channel_order_line
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.channel_order_line_insert_guard();
