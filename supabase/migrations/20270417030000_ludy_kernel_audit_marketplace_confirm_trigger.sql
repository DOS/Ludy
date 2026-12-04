-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel (issue #2802, follow-up of #2519): attach `audit_event_marketplace_confirm` to the hot
-- `ludy_kernel.audit_event` table in its own transaction with the `hot-table-retry` lock timeout loop,
-- separate from the schema ALTER TABLE locks in `20270416170000`.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

DO $$ DECLARE n int := 0; BEGIN LOOP BEGIN
    PERFORM set_config('lock_timeout', '2s', true);
    CREATE OR REPLACE TRIGGER audit_event_marketplace_confirm
      AFTER INSERT ON ludy_kernel.audit_event
      FOR EACH ROW
      WHEN (NEW.command = 'finance.marketplace.confirm' AND NEW.outcome = 'ok' AND NEW.actor_type = 'user')
      EXECUTE FUNCTION ludy_kernel.audit_event_marketplace_confirm();
    EXIT;
  EXCEPTION WHEN lock_not_available THEN n := n + 1; IF n >= 15 THEN RAISE; END IF; PERFORM pg_catalog.pg_sleep(1 + pg_catalog.random());
  END; END LOOP; END $$;
