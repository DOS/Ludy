-- SPDX-License-Identifier: AGPL-3.0-only
-- A marketplace connection says whether it runs on Ludy's OWN partner app (#5500, follow-up of #5491). Idempotent; applied files stay untouched.
--
-- The mode of a connection lived only in its sealed secret, which the API never opens (ADR-0025), so after a deployment changed its partner app a stale partner connection could not be told from a connection the seller
-- made with their own app, and the card worded both as a wrong key. One boolean, written only by the connect command (true when the API sealed a partner connection, false otherwise; a seller never sends it), lets the
-- list say so and the card tell a partner seller to reconnect. No backfill: a partner connection exists only where a deployment set its app, which no deployment has done yet, and every earlier row is an own-app one.
-- The column grant is for the connect command's reconnect (the same account again may move between the two modes, as it moves its App Key); nothing else writes it.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.marketplace_connection
  ADD COLUMN IF NOT EXISTS partner_app boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN ludy_finance.marketplace_connection.partner_app IS
  'True when the connection runs on the deployment''s own partner app (#5491): its sealed secret holds a mark and the app''s public id, never the app secret. Written only by finance.marketplace_connection.connect.';

GRANT UPDATE (partner_app)
  ON ludy_finance.marketplace_connection TO ludy_tenant;
