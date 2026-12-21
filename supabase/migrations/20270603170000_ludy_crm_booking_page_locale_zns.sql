-- SPDX-License-Identifier: AGPL-3.0-only
-- Global mode CRM ZNS gating (#11197):
-- 1. Include znsAvailable on ludy_crm.booking_page JSON so public booking pages hide the VN-only Zalo ZNS
--    opt-in checkbox for global orgs unless the org already has an active Zalo OA channel configured.
-- 2. Guard ludy_crm.booking_request_zns (and by delegation ludy_crm.booking_request_signed_deal) so even a
--    crafted POST with znsConsent for a global org without an active Zalo OA channel records the booking cleanly
--    without storing ZNS consent metadata.
-- Keeps exact function signatures, org_app_on delegations, pinned search_path, and ludy_app-only execute grants.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_crm.booking_page(p_org text, p_type text, p_from timestamptz, p_to timestamptz)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid;
  v_name text;
  v_type_id uuid;
  v_type ludy_crm.event_type;
  v_zns_available boolean;
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_to <= p_from OR p_to - p_from > interval '62 days' THEN
    RAISE EXCEPTION 'invalid range' USING ERRCODE = '22023';
  END IF;
  SELECT b.org_id, b.org_name, b.event_type_id INTO v_org, v_name, v_type_id FROM ludy_crm.booking_event_type(p_org, p_type) b;
  IF v_org IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT e.* INTO v_type FROM ludy_crm.event_type e WHERE e.org_id = v_org AND e.id = v_type_id;
  SELECT
    COALESCE(t.localization_pack, 'vn') = 'vn'
    OR EXISTS (
      SELECT 1
      FROM ludy_kernel.channel_connection cc
      WHERE cc.org_id = t.org_id
        AND cc.provider = 'zalo_oa'
        AND cc.status = 'active'
    )
  INTO v_zns_available
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_org;
  RETURN pg_catalog.jsonb_build_object(
    'orgName', v_name,
    'znsAvailable', COALESCE(v_zns_available, false),
    'eventType', pg_catalog.jsonb_build_object(
      'slug', v_type.slug, 'title', v_type.title, 'description', v_type.description, 'durationMin', v_type.duration_min,
      'bufferBeforeMin', v_type.buffer_before_min, 'bufferAfterMin', v_type.buffer_after_min, 'minNoticeMin', v_type.min_notice_min,
      'horizonDays', v_type.horizon_days, 'dailyLimit', v_type.daily_limit, 'locationKind', v_type.location_kind),
    'assignment', v_type.assignment,
    -- The lead host's hours and busy time, as before #1373 (an API still on the earlier release reads these).
    'hours', coalesce((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('weekday', r.weekday, 'start', r.start_minute, 'end', r.end_minute, 'timeZone', r.time_zone)
        ORDER BY r.weekday, r.start_minute)
      FROM ludy_kernel.availability_rule r WHERE r.org_id = v_org AND r.user_id = v_type.host_user_id), '[]'::jsonb),
    'busy', coalesce((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(ev.starts_at, ev.ends_at) ORDER BY ev.starts_at)
      FROM ludy_kernel.calendar_event ev
      WHERE ev.org_id = v_org AND ev.user_id = v_type.host_user_id AND ev.status = 'active'
        AND ev.starts_at < p_to AND ev.starts_at > p_from - interval '31 days' AND ev.ends_at > p_from), '[]'::jsonb),
    -- Every host who may still host (the lead first, then the co-hosts in their order), each with their weekly hours
    -- and busy time around the range, widened by the longest event (31 days) on the left: times only, no names.
    'hosts', coalesce((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'hours', coalesce((
          SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('weekday', r.weekday, 'start', r.start_minute, 'end', r.end_minute, 'timeZone', r.time_zone)
            ORDER BY r.weekday, r.start_minute)
          FROM ludy_kernel.availability_rule r WHERE r.org_id = v_org AND r.user_id = h.user_id), '[]'::jsonb),
        'busy', coalesce((
          SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(ev.starts_at, ev.ends_at) ORDER BY ev.starts_at)
          FROM ludy_kernel.calendar_event ev
          WHERE ev.org_id = v_org AND ev.user_id = h.user_id AND ev.status = 'active'
            AND ev.starts_at < p_to AND ev.starts_at > p_from - interval '31 days' AND ev.ends_at > p_from), '[]'::jsonb))
        ORDER BY h.position)
      FROM pg_catalog.unnest(ARRAY[v_type.host_user_id] OPERATOR(pg_catalog.||) v_type.co_host_user_ids) WITH ORDINALITY AS h (user_id, position)
      JOIN ludy_kernel.tenant_member m ON m.org_id = v_org AND m.user_id = h.user_id AND m.role IN ('owner', 'admin', 'member')), '[]'::jsonb),
    -- The type's confirmed bookings in the range, for its daily limit (the API counts them per day in the host's zone).
    'booked', coalesce((
      SELECT pg_catalog.jsonb_agg(bk.starts_at ORDER BY bk.starts_at)
      FROM ludy_crm.booking bk
      WHERE bk.org_id = v_org AND bk.event_type_id = v_type.id AND bk.status = 'confirmed'
        AND bk.starts_at >= p_from - interval '1 day' AND bk.starts_at < p_to + interval '1 day'), '[]'::jsonb));
END $$;

REVOKE ALL ON FUNCTION ludy_crm.booking_page(text, text, timestamptz, timestamptz) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.booking_page(text, text, timestamptz, timestamptz) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.booking_page(text, text, timestamptz, timestamptz) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_crm.booking_request_zns(
  p_org text,
  p_type text,
  p_starts_at timestamptz,
  p_name text,
  p_email text,
  p_phone text,
  p_note text,
  p_time_zone text,
  p_token_sha256 bytea,
  p_deal_id uuid,
  p_zns_consent_version text
)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_id uuid;
  v_ver text;
BEGIN
  -- Delegates org_app_on and every booking check to booking_request_deal (which delegates to booking_request).
  v_id := ludy_crm.booking_request_deal(p_org, p_type, p_starts_at, p_name, p_email, p_phone, p_note, p_time_zone, p_token_sha256, p_deal_id);
  v_ver := NULLIF(pg_catalog.btrim(p_zns_consent_version), '');
  IF v_id IS NOT NULL AND v_ver IS NOT NULL AND pg_catalog.char_length(v_ver) <= 64
     AND p_phone IS NOT NULL AND pg_catalog.btrim(p_phone) <> '' THEN
    -- Typed phone + ticked box on the public page is unproven until verified via Zalo OA share-info or a member (#8197).
    -- Skip recording ZNS consent for global orgs without an active Zalo OA channel (#11197).
    UPDATE ludy_crm.booking bk
    SET zns_consent_at = pg_catalog.now(),
        zns_consent_version = v_ver,
        zns_consent_source = 'page_unverified'
    FROM ludy_kernel.tenant t
    WHERE bk.request_token_sha256 = p_token_sha256
      AND bk.id = v_id
      AND t.org_id = bk.org_id
      AND (
        COALESCE(t.localization_pack, 'vn') = 'vn'
        OR EXISTS (
          SELECT 1
          FROM ludy_kernel.channel_connection cc
          WHERE cc.org_id = bk.org_id
            AND cc.provider = 'zalo_oa'
            AND cc.status = 'active'
        )
      );
  END IF;
  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION ludy_crm.booking_request_zns(text, text, timestamptz, text, text, text, text, text, bytea, uuid, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.booking_request_zns(text, text, timestamptz, text, text, text, text, text, bytea, uuid, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.booking_request_zns(text, text, timestamptz, text, text, text, text, text, bytea, uuid, text) TO ludy_app;
