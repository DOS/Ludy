-- SPDX-License-Identifier: AGPL-3.0-only
-- marketplace_hook_set reads the connection ONCE, locked (#5550 cleanup, the Platform PO's notes on #5570). 20270408000000 asked two questions in two statements: a plain NOT EXISTS (is this a marketplace connection of the
-- org with an active channel) and then, after it, the row read FOR SHARE (is it on Ludy's own partner app). A connection unlinked in the gap between them was found by the first and gone for the second, so the INSERT then
-- failed on the foreign key (23503) instead of answering MARKETPLACE_HOOK_NOT_FOUND (22023). One locked query answers both, and a row that is gone is NOT FOUND. Everything else is as in 20270408000000: the role and
-- input checks, the partner refusal (MARKETPLACE_HOOK_PARTNER, 22023), the upsert and the dropping of the waiting pushes on a rotation.
-- Restated with CREATE OR REPLACE, which keeps the function's grants (the API login only). Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_finance.marketplace_hook_set(p_connection uuid, p_key_sha256 text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_new boolean;
  v_partner boolean;
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org AND m.user_id = ludy_kernel.ctx_user_id() AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'MARKETPLACE_HOOK_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_connection IS NULL OR p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'MARKETPLACE_HOOK_INVALID' USING ERRCODE = '22023';
  END IF;
  -- One locked read: a marketplace connection of this org whose channel is active, and its marker. FOR SHARE OF m locks the connection's row only (a reconnect's UPDATE of partner_app takes a conflicting lock), so
  -- this transaction and a reconnect to Ludy's own app are serialized. If the reconnect commits first, this sees the marker and refuses. If this commits first, the connection was still an own-app one and gets its key
  -- hook; the reconnect then marks it, and that key hook stays only until the first VERIFIED app push for the seller (marketplace_app_push_put turns every key hook of the seller's connections on the deployment's public
  -- id into an app hook). Until then a push to the key address is checked by the worker with the deployment's secret, as for any partner connection, so the address opens nothing a forged push could use.
  SELECT m.partner_app INTO v_partner
  FROM ludy_finance.marketplace_connection m
  JOIN ludy_kernel.channel_connection c ON c.org_id = m.org_id AND c.id = m.channel_connection_id AND c.status = 'active'
  WHERE m.org_id = v_org AND m.id = p_connection AND m.provider IN ('marketplace_lazada', 'marketplace_shopee', 'marketplace_tiktok_shop')
  FOR SHARE OF m;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'MARKETPLACE_HOOK_NOT_FOUND' USING ERRCODE = '22023';
  END IF;
  -- A connection made on Ludy's own app takes the app's callback address, never a key address of its own.
  IF v_partner IS TRUE THEN
    RAISE EXCEPTION 'MARKETPLACE_HOOK_PARTNER' USING ERRCODE = '22023';
  END IF;
  INSERT INTO ludy_finance.marketplace_hook AS h (org_id, marketplace_connection_id, key_sha256)
  VALUES (v_org, p_connection, p_key_sha256)
  ON CONFLICT ON CONSTRAINT marketplace_hook_connection_uq DO UPDATE SET
    kind = 'key',
    key_sha256 = EXCLUDED.key_sha256,
    generation = h.generation + 1,
    reject_token = pg_catalog.gen_random_uuid(),
    rotated_at = pg_catalog.clock_timestamp(),
    rejected_count = 0,
    rejected_window_start = NULL,
    stopped_at = NULL
  RETURNING (xmax = 0) INTO v_new;
  -- A rotation also drops the pushes still waiting for the old address: they were signed for the old hook's key and no one is to read them.
  IF NOT v_new THEN
    DELETE FROM ludy_finance.marketplace_hook_notice n USING ludy_finance.marketplace_hook h WHERE h.org_id = v_org AND h.marketplace_connection_id = p_connection AND n.org_id = h.org_id AND n.hook_id = h.id;
  END IF;
  RETURN v_new;
END $$;
