-- SPDX-License-Identifier: AGPL-3.0-only
-- Email click bot filter (#8199): allow apps/kernel/src/email-click.ts to resolve a safe redirect
-- without incrementing click_count when the shared public-edge bot filter flags a mail scanner or
-- link-preview fetcher. Keeps the exact ludy_email.campaign_click_resolve(uuid, uuid, uuid, text)
-- signature, org_app_on gate, and ludy_app grant intact.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_email.campaign_click_resolve(
  p_org_id uuid,
  p_campaign_id uuid,
  p_link_id uuid,
  p_url_hash text
)
RETURNS TABLE (target_url text, revision integer)
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_target_url text;
  v_revision integer;
  v_tracking_enabled boolean := false;
  v_count_setting text;
BEGIN
  IF p_org_id IS NULL
     OR p_campaign_id IS NULL
     OR p_link_id IS NULL
     OR p_url_hash IS NULL
     OR p_url_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;

  SELECT cl.target_url, cl.revision
    INTO v_target_url, v_revision
    FROM ludy_email.campaign_link cl
    JOIN ludy_kernel.tenant t
      ON t.org_id = cl.org_id
     AND t.status = 'active'
    JOIN ludy_email.campaign c
      ON c.org_id = cl.org_id
     AND c.id = cl.campaign_id
   WHERE cl.org_id = p_org_id
     AND cl.campaign_id = p_campaign_id
     AND cl.id = p_link_id
     AND cl.url_sha256 = p_url_hash
     AND cl.target_url ~* '^https?://'
     AND ludy_kernel.org_app_on(t.org_id, 'email');

  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT COALESCE(ms.click_tracking_enabled, false)
    INTO v_tracking_enabled
    FROM ludy_email.marketing_setting ms
   WHERE ms.org_id = p_org_id;

  v_count_setting := pg_catalog.nullif(pg_catalog.current_setting('ludy_email.click_count_enabled', true), '');
  IF COALESCE(v_tracking_enabled, false) AND COALESCE(v_count_setting, '1') <> '0' THEN
    UPDATE ludy_email.campaign_link cl
       SET click_count = cl.click_count + 1,
           last_clicked_at = pg_catalog.now(),
           updated_at = pg_catalog.now()
     WHERE cl.org_id = p_org_id
       AND cl.id = p_link_id;
  END IF;

  target_url := v_target_url;
  revision := v_revision;
  RETURN NEXT;
END $$;

REVOKE ALL ON FUNCTION ludy_email.campaign_click_resolve(uuid, uuid, uuid, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_email.campaign_click_resolve(uuid, uuid, uuid, text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.campaign_click_resolve(uuid, uuid, uuid, text) TO ludy_app;
