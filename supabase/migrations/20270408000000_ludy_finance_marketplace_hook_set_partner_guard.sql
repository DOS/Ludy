-- SPDX-License-Identifier: AGPL-3.0-only
-- A connection made on Ludy's OWN partner app never gets a key hook (#5550, L5 of the review of #5518). Its pushes come to the app's one callback address and are stored for it through an app hook; a key address for it
-- would be a second, unauthenticated way in. rpc.ts already refuses it (MARKETPLACE_PUSH_UNSUPPORTED), but the command can be run by anything that holds the runtime, so the refusal is made here too: the definer reads the
-- connection's own marker (marketplace_connection.partner_app, written only by the connect command from the deployment's app, #5500) and refuses with MARKETPLACE_HOOK_PARTNER (22023). The SQL cannot know the
-- deployment's current public key (it is configuration), so it follows the marker; a connection the deployment's app change left marked is refused until it reconnects (a reconnect with the seller's own app clears the marker,
-- one on Ludy's app writes it again), which is also what the card says. An own-app connection (marker false) is unchanged, including the one whose app hook turns back into a key hook.
-- Restated from 20270407000000 with the one added check; CREATE OR REPLACE keeps the function's grants (the API login only). Idempotent; applied files stay untouched.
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
  IF NOT EXISTS (
    SELECT 1 FROM ludy_finance.marketplace_connection m
    JOIN ludy_kernel.channel_connection c ON c.org_id = m.org_id AND c.id = m.channel_connection_id AND c.status = 'active'
    WHERE m.org_id = v_org AND m.id = p_connection AND m.provider IN ('marketplace_lazada', 'marketplace_shopee', 'marketplace_tiktok_shop')
  ) THEN
    RAISE EXCEPTION 'MARKETPLACE_HOOK_NOT_FOUND' USING ERRCODE = '22023';
  END IF;
  -- A connection made on Ludy's own app takes the app's callback address, never a key address of its own. The row is read FOR SHARE (a reconnect's UPDATE of partner_app takes a conflicting lock), so a reconnect to
  -- Ludy's app that commits at the same moment cannot leave a key hook behind: the reconnect waits for this transaction, or this one waits for it and then sees the marker.
  SELECT m.partner_app INTO v_partner FROM ludy_finance.marketplace_connection m WHERE m.org_id = v_org AND m.id = p_connection FOR SHARE;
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
