-- SPDX-License-Identifier: AGPL-3.0-only
-- Follow-up hardening for Ads write connections (issue #5970, PR #5937 review):
--   1. Explicit NULL actor guard in `ludy_kernel.channel_connector_is_owner(uuid)`: replace
--      `v_actor NOT IN ('user', 'system')` with `v_actor IS NULL OR v_actor NOT IN ('user', 'system')` so an
--      unset actor raises `NO_CONTEXT` (42501) even if `v_org` is populated.
--   2. Audit note on `ludy_kernel.credential_get(uuid)`: `credential_get` intentionally checks `status = 'active'`
--      and does NOT reject `expires_at < pg_catalog.now()`. For OAuth/marketplace providers (`zalo_oa`, `threads`,
--      `tiktok`, `youtube`, `google_business`, `x`, `pinterest`, `marketplace_*`), `channel_connection.expires_at`
--      tracks access-token expiry while `ludy_kernel.credential` holds the longer-lived refresh token;
--      `channel_refresh_due` and `refreshChannels` (`apps/kernel/src/channel-refresh.ts`) read `credential_get`
--      after `expires_at` has elapsed (worker downtime or refresh backoff, pinned in
--      `apps/kernel/test/channel-refresh.db.test.ts`), and `credential_reseal_due` / `credential_usable` reseal
--      all `status = 'active'` rows. Ads providers (`meta_ads`, `metawrite_ads`, `google_ads`, `sandbox_ads`,
--      `sandboxwrite_ads`) transition `status = 'expired'` via `kernel.channel.mark_expired` on platform refusal,
--      and `calendar_credential_get` / `meeting_platform_credential_get` follow the same `status` contract.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

-- True when the org in context holds this connection and its `connected_by` is an active non-disabled org `owner`.
-- Used by module commands (`ads.account.link_write`, `launchAccountOf`) without reading control-plane `user_account`.
CREATE OR REPLACE FUNCTION ludy_kernel.channel_connector_is_owner(p_connection_id uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
BEGIN
  IF v_org IS NULL OR v_actor IS NULL OR v_actor NOT IN ('user', 'system') THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM ludy_kernel.channel_connection c
    JOIN ludy_kernel.tenant_member m ON m.org_id = c.org_id AND m.user_id = c.connected_by
    JOIN ludy_kernel.user_account u ON u.id = m.user_id
    WHERE c.org_id = v_org AND c.id = p_connection_id AND m.role = 'owner' AND u.disabled_at IS NULL
  );
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.channel_connector_is_owner(uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.channel_connector_is_owner(uuid) TO ludy_app, ludy_worker;
