-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#5423, Stage 8B): Opt-in workplace GPS & WiFi geofence configuration (`ludy_hr.workplace_geofence`)
-- and check-in/out zone verification summary columns on `ludy_hr.attendance_log`.
-- Strict PDPL 91/2025/QH15 scope: evaluates coordinates/WiFi strictly at check-in/out tap time;
-- stores zero employee GPS coordinates, zero continuous location history, and zero FaceID/biometric data.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- 1. Workplace geofence master configuration per legal entity (off by default, owner/admin managed).
CREATE TABLE IF NOT EXISTS ludy_hr.workplace_geofence (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  name text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(name)) BETWEEN 1 AND 160),
  latitude numeric(9, 6) NULL CHECK (latitude IS NULL OR (latitude >= -90 AND latitude <= 90)),
  longitude numeric(9, 6) NULL CHECK (longitude IS NULL OR (longitude >= -180 AND longitude <= 180)),
  radius_meters integer NOT NULL DEFAULT 100 CHECK (radius_meters BETWEEN 20 AND 10000),
  wifi_bssid text NULL CHECK (wifi_bssid IS NULL OR wifi_bssid ~ '^[0-9a-f]{2}(:[0-9a-f]{2}){5}$'),
  wifi_ssid text NULL CHECK (wifi_ssid IS NULL OR pg_catalog.length(pg_catalog.btrim(wifi_ssid)) BETWEEN 1 AND 64),
  enforcement_mode text NOT NULL DEFAULT 'advisory' CHECK (enforcement_mode IN ('advisory', 'strict')),
  require_on_checkout boolean NOT NULL DEFAULT false,
  enabled boolean NOT NULL DEFAULT false,
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT workplace_geofence_entity_id_uq UNIQUE (org_id, legal_entity_id, id),
  CONSTRAINT workplace_geofence_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT workplace_geofence_coords_pair_ck CHECK ((latitude IS NULL) = (longitude IS NULL)),
  CONSTRAINT workplace_geofence_rule_present_ck CHECK (
    NOT enabled OR latitude IS NOT NULL OR wifi_bssid IS NOT NULL OR wifi_ssid IS NOT NULL
  )
);

CREATE INDEX IF NOT EXISTS workplace_geofence_org_entity_idx
  ON ludy_hr.workplace_geofence (org_id, legal_entity_id, enabled, created_at DESC);

CREATE INDEX IF NOT EXISTS workplace_geofence_entity_org_idx
  ON ludy_hr.workplace_geofence (legal_entity_id, org_id);

-- Partial unique index ignores disabled rows (`enabled = false`) so disabled configs and RLS matrix fixtures never collide.
CREATE UNIQUE INDEX IF NOT EXISTS workplace_geofence_enabled_name_uq
  ON ludy_hr.workplace_geofence (org_id, legal_entity_id, pg_catalog.lower(pg_catalog.btrim(name)))
  WHERE enabled;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.workplace_geofence;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.workplace_geofence
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill();
ALTER TABLE ludy_hr.workplace_geofence ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.workplace_geofence_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_org IS NULL OR v_user IS NULL OR NEW.org_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'HR_GEOFENCE_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_GEOFENCE_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = OLD.org_id
       AND m.user_id = v_user
       AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'HR_GEOFENCE_ADMIN_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.workplace_geofence_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_workplace_geofence_write_guard ON ludy_hr.workplace_geofence;
CREATE TRIGGER z_workplace_geofence_write_guard
  BEFORE UPDATE ON ludy_hr.workplace_geofence
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.workplace_geofence_write_guard();
ALTER TABLE ludy_hr.workplace_geofence ENABLE ALWAYS TRIGGER z_workplace_geofence_write_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.workplace_geofence');
REVOKE ALL ON TABLE ludy_hr.workplace_geofence FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.workplace_geofence TO ludy_tenant;
GRANT UPDATE (
  name,
  latitude,
  longitude,
  radius_meters,
  wifi_bssid,
  wifi_ssid,
  enforcement_mode,
  require_on_checkout,
  enabled,
  updated_at
) ON TABLE ludy_hr.workplace_geofence TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.workplace_geofence';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.workplace_geofence AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS workplace_geofence_select ON ludy_hr.workplace_geofence';
  EXECUTE
    'CREATE POLICY workplace_geofence_select ON ludy_hr.workplace_geofence AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = workplace_geofence.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS workplace_geofence_insert ON ludy_hr.workplace_geofence';
  EXECUTE
    'CREATE POLICY workplace_geofence_insert ON ludy_hr.workplace_geofence AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = workplace_geofence.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '  AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id())))';

  EXECUTE 'DROP POLICY IF EXISTS workplace_geofence_update ON ludy_hr.workplace_geofence';
  EXECUTE
    'CREATE POLICY workplace_geofence_update ON ludy_hr.workplace_geofence AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = workplace_geofence.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = workplace_geofence.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS workplace_geofence_delete ON ludy_hr.workplace_geofence';
  EXECUTE
    'CREATE POLICY workplace_geofence_delete ON ludy_hr.workplace_geofence AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- 2. Pass/out-of-zone verification summary columns on `ludy_hr.attendance_log` (zero raw coordinates or BSSID stored).
ALTER TABLE ludy_hr.attendance_log
  ADD COLUMN IF NOT EXISTS geofence_id uuid NULL,
  ADD COLUMN IF NOT EXISTS geofence_status text NOT NULL DEFAULT 'not_configured',
  ADD COLUMN IF NOT EXISTS geofence_distance_meters integer NULL,
  ADD COLUMN IF NOT EXISTS wifi_verified boolean NULL,
  ADD COLUMN IF NOT EXISTS checkout_geofence_status text NULL,
  ADD COLUMN IF NOT EXISTS checkout_distance_meters integer NULL,
  ADD COLUMN IF NOT EXISTS checkout_wifi_verified boolean NULL,
  ADD COLUMN IF NOT EXISTS exception_status text NULL,
  ADD COLUMN IF NOT EXISTS exception_decided_by uuid NULL,
  ADD COLUMN IF NOT EXISTS exception_decided_at timestamptz NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.attendance_log'::regclass
       AND conname = 'attendance_log_geofence_fk'
  ) THEN
    ALTER TABLE ludy_hr.attendance_log
      ADD CONSTRAINT attendance_log_geofence_fk
      FOREIGN KEY (org_id, legal_entity_id, geofence_id)
      REFERENCES ludy_hr.workplace_geofence (org_id, legal_entity_id, id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.attendance_log'::regclass
       AND conname = 'attendance_log_geofence_status_ck'
  ) THEN
    ALTER TABLE ludy_hr.attendance_log
      ADD CONSTRAINT attendance_log_geofence_status_ck
      CHECK (geofence_status IN ('not_configured', 'verified', 'out_of_zone', 'unverified'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.attendance_log'::regclass
       AND conname = 'attendance_log_geofence_distance_ck'
  ) THEN
    ALTER TABLE ludy_hr.attendance_log
      ADD CONSTRAINT attendance_log_geofence_distance_ck
      CHECK (geofence_distance_meters IS NULL OR (geofence_distance_meters >= 0 AND geofence_distance_meters <= 50000000));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.attendance_log'::regclass
       AND conname = 'attendance_log_checkout_geofence_status_ck'
  ) THEN
    ALTER TABLE ludy_hr.attendance_log
      ADD CONSTRAINT attendance_log_checkout_geofence_status_ck
      CHECK (checkout_geofence_status IS NULL OR checkout_geofence_status IN ('not_configured', 'verified', 'out_of_zone', 'unverified'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.attendance_log'::regclass
       AND conname = 'attendance_log_checkout_distance_ck'
  ) THEN
    ALTER TABLE ludy_hr.attendance_log
      ADD CONSTRAINT attendance_log_checkout_distance_ck
      CHECK (checkout_distance_meters IS NULL OR (checkout_distance_meters >= 0 AND checkout_distance_meters <= 50000000));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.attendance_log'::regclass
       AND conname = 'attendance_log_exception_status_ck'
  ) THEN
    ALTER TABLE ludy_hr.attendance_log
      ADD CONSTRAINT attendance_log_exception_status_ck
      CHECK (exception_status IS NULL OR exception_status IN ('pending', 'approved', 'rejected'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS attendance_log_geofence_fk_idx
  ON ludy_hr.attendance_log (org_id, legal_entity_id, geofence_id)
  WHERE geofence_id IS NOT NULL;

GRANT UPDATE (
  checked_in_at,
  checked_out_at,
  check_in_method,
  worked_minutes,
  status,
  note,
  geofence_id,
  geofence_status,
  geofence_distance_meters,
  wifi_verified,
  checkout_geofence_status,
  checkout_distance_meters,
  checkout_wifi_verified,
  exception_status,
  exception_decided_by,
  exception_decided_at,
  updated_at
) ON TABLE ludy_hr.attendance_log TO ludy_tenant;

-- 3. Pure Haversine distance & SECURITY DEFINER geofence prompt/verification helpers.
CREATE OR REPLACE FUNCTION ludy_hr.haversine_meters(
  p_lat1 double precision,
  p_lon1 double precision,
  p_lat2 double precision,
  p_lon2 double precision
) RETURNS integer
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_r constant double precision := 6371000.0;
  v_dlat double precision;
  v_dlon double precision;
  v_a double precision;
  v_c double precision;
BEGIN
  IF p_lat1 IS NULL OR p_lon1 IS NULL OR p_lat2 IS NULL OR p_lon2 IS NULL THEN
    RETURN NULL;
  END IF;
  v_dlat := pg_catalog.radians(p_lat2 - p_lat1);
  v_dlon := pg_catalog.radians(p_lon2 - p_lon1);
  v_a :=
    pg_catalog.power(pg_catalog.sin(v_dlat / 2.0), 2)
    + pg_catalog.cos(pg_catalog.radians(p_lat1))
      * pg_catalog.cos(pg_catalog.radians(p_lat2))
      * pg_catalog.power(pg_catalog.sin(v_dlon / 2.0), 2);
  v_a := LEAST(1.0, GREATEST(0.0, v_a));
  v_c := 2.0 * pg_catalog.atan2(pg_catalog.sqrt(v_a), pg_catalog.sqrt(1.0 - v_a));
  RETURN LEAST(50000000, GREATEST(0, pg_catalog.round(v_r * v_c)::integer));
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.haversine_meters(double precision, double precision, double precision, double precision)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- Internal evaluator shared by verify_attendance_geofence and attendance_log insert/update triggers.
CREATE OR REPLACE FUNCTION ludy_hr._eval_attendance_geofence(
  p_org_id uuid,
  p_legal_entity_id uuid,
  p_phase text,
  p_latitude double precision,
  p_longitude double precision,
  p_wifi_bssid text,
  p_wifi_ssid text
) RETURNS TABLE (
  configured boolean,
  geofence_id uuid,
  geofence_name text,
  status text,
  distance_meters integer,
  wifi_verified boolean,
  enforcement_mode text,
  strict_blocked boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_rec record;
  v_count integer := 0;
  v_any_strict boolean := false;
  v_norm_bssid text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_wifi_bssid, ''))), '');
  v_norm_ssid text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_wifi_ssid, ''))), '');
  v_has_coords boolean := (
    p_latitude IS NOT NULL
    AND p_longitude IS NOT NULL
    AND p_latitude >= -90 AND p_latitude <= 90
    AND p_longitude >= -180 AND p_longitude <= 180
  );
  v_has_signal boolean := false;
  v_dist integer;
  v_gps_ok boolean;
  v_wifi_configured boolean;
  v_wifi_ok boolean;
  v_matched boolean := false;
  v_best_id uuid := NULL;
  v_best_name text := NULL;
  v_best_dist integer := NULL;
  v_best_wifi boolean := NULL;
  v_best_mode text := NULL;
  v_ref_id uuid := NULL;
  v_ref_name text := NULL;
  v_ref_dist integer := NULL;
  v_ref_wifi_cfg boolean := false;
  v_ref_mode text := NULL;
BEGIN
  v_has_signal := v_has_coords OR v_norm_bssid IS NOT NULL OR v_norm_ssid IS NOT NULL;

  FOR v_rec IN
    SELECT g.id, g.name, g.latitude, g.longitude, g.radius_meters,
           g.wifi_bssid, g.wifi_ssid, g.enforcement_mode
      FROM ludy_hr.workplace_geofence g
     WHERE g.org_id = p_org_id
       AND g.legal_entity_id = p_legal_entity_id
       AND g.enabled = true
       AND (p_phase <> 'checkout' OR g.require_on_checkout = true)
     ORDER BY g.created_at ASC, g.id ASC
  LOOP
    v_count := v_count + 1;
    IF v_rec.enforcement_mode = 'strict' THEN
      v_any_strict := true;
    END IF;

    IF v_rec.latitude IS NOT NULL AND v_rec.longitude IS NOT NULL AND v_has_coords THEN
      v_dist := ludy_hr.haversine_meters(
        p_latitude,
        p_longitude,
        v_rec.latitude::double precision,
        v_rec.longitude::double precision
      );
      v_gps_ok := (v_dist <= v_rec.radius_meters);
    ELSE
      v_dist := NULL;
      v_gps_ok := false;
    END IF;

    v_wifi_configured := (v_rec.wifi_bssid IS NOT NULL OR v_rec.wifi_ssid IS NOT NULL);
    IF v_rec.wifi_bssid IS NOT NULL THEN
      v_wifi_ok := (v_norm_bssid IS NOT NULL AND v_norm_bssid = v_rec.wifi_bssid);
    ELSIF v_rec.wifi_ssid IS NOT NULL THEN
      v_wifi_ok := (v_norm_ssid IS NOT NULL AND v_norm_ssid = pg_catalog.lower(pg_catalog.btrim(v_rec.wifi_ssid)));
    ELSE
      v_wifi_ok := false;
    END IF;

    IF v_ref_id IS NULL OR (v_dist IS NOT NULL AND (v_ref_dist IS NULL OR v_dist < v_ref_dist)) THEN
      v_ref_id := v_rec.id;
      v_ref_name := v_rec.name;
      v_ref_dist := v_dist;
      v_ref_wifi_cfg := v_wifi_configured;
      v_ref_mode := v_rec.enforcement_mode;
    END IF;

    IF v_gps_ok OR v_wifi_ok THEN
      IF NOT v_matched OR (v_dist IS NOT NULL AND (v_best_dist IS NULL OR v_dist < v_best_dist)) THEN
        v_matched := true;
        v_best_id := v_rec.id;
        v_best_name := v_rec.name;
        v_best_dist := v_dist;
        v_best_wifi := CASE WHEN v_wifi_configured THEN v_wifi_ok ELSE NULL END;
        v_best_mode := v_rec.enforcement_mode;
      END IF;
    END IF;
  END LOOP;

  IF v_count = 0 THEN
    configured := false;
    geofence_id := NULL;
    geofence_name := NULL;
    status := 'not_configured';
    distance_meters := NULL;
    wifi_verified := NULL;
    enforcement_mode := NULL;
    strict_blocked := false;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_matched THEN
    configured := true;
    geofence_id := v_best_id;
    geofence_name := v_best_name;
    status := 'verified';
    distance_meters := v_best_dist;
    wifi_verified := v_best_wifi;
    enforcement_mode := v_best_mode;
    strict_blocked := false;
    RETURN NEXT;
    RETURN;
  END IF;

  configured := true;
  geofence_id := v_ref_id;
  geofence_name := v_ref_name;
  status := CASE WHEN v_has_signal THEN 'out_of_zone' ELSE 'unverified' END;
  distance_meters := v_ref_dist;
  wifi_verified := CASE
    WHEN v_has_signal AND v_ref_wifi_cfg AND (v_norm_bssid IS NOT NULL OR v_norm_ssid IS NOT NULL) THEN false
    ELSE NULL
  END;
  enforcement_mode := CASE WHEN v_any_strict THEN 'strict' ELSE COALESCE(v_ref_mode, 'advisory') END;
  strict_blocked := v_any_strict;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr._eval_attendance_geofence(
  uuid, uuid, text, double precision, double precision, text, text
) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- Safe prompt metadata for self-service check-in UI (exposes neither office coordinates nor raw BSSID MAC).
CREATE OR REPLACE FUNCTION ludy_hr.self_workplace_geofence_prompts(
  p_org_id uuid,
  p_legal_entity_id uuid
) RETURNS TABLE (
  id uuid,
  name text,
  radius_meters integer,
  requires_coordinates boolean,
  requires_wifi boolean,
  wifi_ssid text,
  enforcement_mode text,
  require_on_checkout boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := ludy_kernel.ctx_le_scope();
BEGIN
  IF v_actor IS DISTINCT FROM 'user'
     OR v_user IS NULL
     OR v_org IS NULL
     OR v_org IS DISTINCT FROM p_org_id
     OR p_legal_entity_id IS NULL THEN
    RETURN;
  END IF;

  IF (
    '*' = ANY (v_le_scope)
    OR p_legal_entity_id::text = ANY (v_le_scope)
  ) IS NOT TRUE THEN
    RETURN;
  END IF;

  IF NOT (
    EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = p_org_id
         AND m.user_id = v_user
         AND m.role IN ('owner', 'admin')
    )
    OR ludy_hr.is_active_linked_employee(p_org_id, p_legal_entity_id)
  ) THEN
    RETURN;
  END IF;

  RETURN QUERY
    SELECT g.id,
           g.name,
           g.radius_meters,
           (g.latitude IS NOT NULL AND g.longitude IS NOT NULL) AS requires_coordinates,
           (g.wifi_bssid IS NOT NULL OR g.wifi_ssid IS NOT NULL) AS requires_wifi,
           g.wifi_ssid,
           g.enforcement_mode,
           g.require_on_checkout
      FROM ludy_hr.workplace_geofence g
     WHERE g.org_id = p_org_id
       AND g.legal_entity_id = p_legal_entity_id
       AND g.enabled = true
     ORDER BY g.created_at ASC, g.id ASC;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.self_workplace_geofence_prompts(uuid, uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.self_workplace_geofence_prompts(uuid, uuid) TO ludy_tenant;

-- Evaluates one-shot check-in/out coordinates & WiFi and stages transient proof for attendance_log triggers.
CREATE OR REPLACE FUNCTION ludy_hr.verify_attendance_geofence(
  p_org_id uuid,
  p_legal_entity_id uuid,
  p_phase text,
  p_latitude double precision,
  p_longitude double precision,
  p_wifi_bssid text,
  p_wifi_ssid text
) RETURNS TABLE (
  configured boolean,
  geofence_id uuid,
  geofence_name text,
  status text,
  distance_meters integer,
  wifi_verified boolean,
  enforcement_mode text,
  strict_blocked boolean
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := ludy_kernel.ctx_le_scope();
BEGIN
  PERFORM pg_catalog.set_config('ludy_hr.geofence_probe', '', true);

  IF v_actor IS DISTINCT FROM 'user'
     OR v_user IS NULL
     OR v_org IS NULL
     OR v_org IS DISTINCT FROM p_org_id
     OR p_legal_entity_id IS NULL
     OR p_phase NOT IN ('checkin', 'checkout') THEN
    RETURN;
  END IF;

  IF (
    '*' = ANY (v_le_scope)
    OR p_legal_entity_id::text = ANY (v_le_scope)
  ) IS NOT TRUE THEN
    RETURN;
  END IF;

  IF NOT (
    EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = p_org_id
         AND m.user_id = v_user
         AND m.role IN ('owner', 'admin')
    )
    OR ludy_hr.is_active_linked_employee(p_org_id, p_legal_entity_id)
  ) THEN
    RETURN;
  END IF;

  PERFORM pg_catalog.set_config(
    'ludy_hr.geofence_probe',
    pg_catalog.jsonb_build_object(
      'phase', p_phase,
      'lat', p_latitude,
      'lon', p_longitude,
      'bssid', p_wifi_bssid,
      'ssid', p_wifi_ssid
    )::text,
    true
  );

  RETURN QUERY
    SELECT e.configured, e.geofence_id, e.geofence_name, e.status,
           e.distance_meters, e.wifi_verified, e.enforcement_mode, e.strict_blocked
      FROM ludy_hr._eval_attendance_geofence(
        p_org_id, p_legal_entity_id, p_phase, p_latitude, p_longitude, p_wifi_bssid, p_wifi_ssid
      ) e;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.verify_attendance_geofence(
  uuid, uuid, text, double precision, double precision, text, text
) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.verify_attendance_geofence(
  uuid, uuid, text, double precision, double precision, text, text
) TO ludy_tenant;

-- 4. Restate `ludy_hr.attendance_log_insert_guard` and `ludy_hr.attendance_log_update_guard` with geofence verification.
CREATE OR REPLACE FUNCTION ludy_hr.attendance_log_insert_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_admin boolean;
  v_qr_hash text;
  v_probe_raw text;
  v_probe jsonb := '{}'::jsonb;
  v_lat double precision := NULL;
  v_lon double precision := NULL;
  v_bssid text := NULL;
  v_ssid text := NULL;
  v_geo record;
  v_expected_exc text;
BEGIN
  IF ludy_kernel.ctx_actor_type() IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF ludy_kernel.ctx_actor_type() <> 'user' THEN
    RAISE EXCEPTION 'user actor required to insert attendance_log' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM ludy_hr.payroll_employee e
    WHERE e.org_id = NEW.org_id
      AND e.id = NEW.employee_id
      AND e.erased_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'attendance cannot be recorded for an erased employee' USING ERRCODE = '42501';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant_member m
    WHERE m.org_id = NEW.org_id
      AND m.user_id = ludy_kernel.ctx_user_id()
      AND m.role IN ('owner', 'admin')
  ) INTO v_admin;

  v_probe_raw := NULLIF(pg_catalog.current_setting('ludy_hr.geofence_probe', true), '');
  PERFORM pg_catalog.set_config('ludy_hr.geofence_probe', '', true);

  IF v_admin THEN
    IF NEW.check_in_method = 'qr' THEN
      PERFORM pg_catalog.set_config('ludy_hr.qr_verified_hash', '', true);
    END IF;
    RETURN NEW;
  END IF;

  IF NOT ludy_hr.is_active_self_employee(NEW.org_id, NEW.employee_id) THEN
    RAISE EXCEPTION 'active linked employee required to check in' USING ERRCODE = '42501';
  END IF;

  IF NEW.check_in_method NOT IN ('web', 'qr')
     OR NEW.status <> 'missing_checkout'
     OR NEW.checked_in_at IS NULL
     OR NEW.checked_out_at IS NOT NULL
     OR NEW.worked_minutes IS NOT NULL THEN
    RAISE EXCEPTION 'self check-in must start an open missing_checkout row via web or qr' USING ERRCODE = '23514';
  END IF;

  IF NEW.work_date IS DISTINCT FROM (NEW.checked_in_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
     OR pg_catalog.abs(pg_catalog.date_part('epoch', NEW.checked_in_at - pg_catalog.now())) > 300 THEN
    RAISE EXCEPTION 'self check-in work_date or timestamp is out of server window' USING ERRCODE = '23514';
  END IF;

  IF NEW.check_in_method = 'qr' THEN
    v_qr_hash := NULLIF(pg_catalog.current_setting('ludy_hr.qr_verified_hash', true), '');
    IF v_qr_hash IS NULL OR NOT EXISTS (
      SELECT 1
      FROM ludy_hr.attendance_qr_config c
      WHERE c.org_id = NEW.org_id
        AND c.legal_entity_id = NEW.legal_entity_id
        AND c.active
        AND c.qr_secret_hash = v_qr_hash
    ) THEN
      RAISE EXCEPTION 'QR check-in requires a verified active office QR secret' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_catalog.set_config('ludy_hr.qr_verified_hash', '', true);
  END IF;

  IF v_probe_raw IS NOT NULL THEN
    BEGIN
      v_probe := v_probe_raw::jsonb;
      IF pg_catalog.jsonb_typeof(v_probe) = 'object' AND (v_probe ->> 'phase') = 'checkin' THEN
        IF pg_catalog.jsonb_typeof(v_probe -> 'lat') = 'number' THEN
          v_lat := (v_probe ->> 'lat')::double precision;
        END IF;
        IF pg_catalog.jsonb_typeof(v_probe -> 'lon') = 'number' THEN
          v_lon := (v_probe ->> 'lon')::double precision;
        END IF;
        v_bssid := v_probe ->> 'bssid';
        v_ssid := v_probe ->> 'ssid';
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_lat := NULL;
      v_lon := NULL;
      v_bssid := NULL;
      v_ssid := NULL;
    END;
  END IF;

  SELECT * INTO v_geo
    FROM ludy_hr._eval_attendance_geofence(
      NEW.org_id, NEW.legal_entity_id, 'checkin', v_lat, v_lon, v_bssid, v_ssid
    );

  IF v_geo.strict_blocked THEN
    RAISE EXCEPTION 'workplace geofence verification required before check-in' USING ERRCODE = '42501';
  END IF;

  v_expected_exc := CASE WHEN v_geo.status IN ('out_of_zone', 'unverified') THEN 'pending' ELSE NULL END;

  IF NEW.geofence_status IS DISTINCT FROM v_geo.status
     OR NEW.geofence_id IS DISTINCT FROM v_geo.geofence_id
     OR NEW.geofence_distance_meters IS DISTINCT FROM v_geo.distance_meters
     OR NEW.wifi_verified IS DISTINCT FROM v_geo.wifi_verified
     OR NEW.exception_status IS DISTINCT FROM v_expected_exc
     OR NEW.exception_decided_by IS NOT NULL
     OR NEW.exception_decided_at IS NOT NULL
     OR NEW.checkout_geofence_status IS NOT NULL
     OR NEW.checkout_distance_meters IS NOT NULL
     OR NEW.checkout_wifi_verified IS NOT NULL THEN
    RAISE EXCEPTION 'self check-in geofence summary must match server verification' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.attendance_log_insert_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.attendance_log_update_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_erased boolean;
  v_is_owner boolean := false;
  v_admin boolean := false;
  v_expected_minutes integer;
  v_expected_status text;
  v_probe_raw text;
  v_probe jsonb := '{}'::jsonb;
  v_lat double precision := NULL;
  v_lon double precision := NULL;
  v_bssid text := NULL;
  v_ssid text := NULL;
  v_geo record;
  v_expected_out_status text;
  v_expected_out_dist integer;
  v_expected_out_wifi boolean;
  v_expected_exc text;
BEGIN
  v_probe_raw := NULLIF(pg_catalog.current_setting('ludy_hr.geofence_probe', true), '');
  PERFORM pg_catalog.set_config('ludy_hr.geofence_probe', '', true);

  IF ludy_kernel.ctx_actor_type() = 'user'
     AND ludy_kernel.ctx_org_id() IS NOT DISTINCT FROM NEW.org_id THEN
    SELECT
      EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = NEW.org_id
          AND m.user_id = ludy_kernel.ctx_user_id()
          AND m.role = 'owner'
      ),
      EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = NEW.org_id
          AND m.user_id = ludy_kernel.ctx_user_id()
          AND m.role IN ('owner', 'admin')
      )
    INTO v_is_owner, v_admin;
  END IF;

  SELECT e.erased_at IS NOT NULL INTO v_erased
  FROM ludy_hr.payroll_employee e
  WHERE e.org_id = OLD.org_id AND e.id = OLD.employee_id;

  IF COALESCE(v_erased, false) THEN
    IF NEW.note IS NULL
       AND OLD.note IS NOT NULL
       AND NEW.org_id = OLD.org_id
       AND NEW.id = OLD.id
       AND NEW.legal_entity_id = OLD.legal_entity_id
       AND NEW.employee_id = OLD.employee_id
       AND NEW.work_date = OLD.work_date
       AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
       AND NEW.created_at = OLD.created_at
       AND NEW.checked_in_at IS NOT DISTINCT FROM OLD.checked_in_at
       AND NEW.checked_out_at IS NOT DISTINCT FROM OLD.checked_out_at
       AND NEW.check_in_method IS NOT DISTINCT FROM OLD.check_in_method
       AND NEW.worked_minutes IS NOT DISTINCT FROM OLD.worked_minutes
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.geofence_id IS NOT DISTINCT FROM OLD.geofence_id
       AND NEW.geofence_status IS NOT DISTINCT FROM OLD.geofence_status
       AND NEW.geofence_distance_meters IS NOT DISTINCT FROM OLD.geofence_distance_meters
       AND NEW.wifi_verified IS NOT DISTINCT FROM OLD.wifi_verified
       AND NEW.checkout_geofence_status IS NOT DISTINCT FROM OLD.checkout_geofence_status
       AND NEW.checkout_distance_meters IS NOT DISTINCT FROM OLD.checkout_distance_meters
       AND NEW.checkout_wifi_verified IS NOT DISTINCT FROM OLD.checkout_wifi_verified
       AND NEW.exception_status IS NOT DISTINCT FROM OLD.exception_status
       AND NEW.exception_decided_by IS NOT DISTINCT FROM OLD.exception_decided_by
       AND NEW.exception_decided_at IS NOT DISTINCT FROM OLD.exception_decided_at THEN
      IF v_is_owner THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'only org owner erase actor may clear notes of erased employee' USING ERRCODE = '42501';
    END IF;
    RAISE EXCEPTION 'attendance of erased employee cannot be modified' USING ERRCODE = '23514';
  END IF;

  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM NEW.org_id THEN
    RAISE EXCEPTION 'user actor required to update attendance_log' USING ERRCODE = '42501';
  END IF;

  IF v_admin THEN
    RETURN NEW;
  END IF;

  IF NOT ludy_hr.is_active_self_employee(NEW.org_id, NEW.employee_id) THEN
    RAISE EXCEPTION 'only HR admin or active owning employee may update attendance_log' USING ERRCODE = '42501';
  END IF;

  IF OLD.status <> 'missing_checkout' OR OLD.checked_in_at IS NULL OR OLD.checked_out_at IS NOT NULL THEN
    RAISE EXCEPTION 'attendance already checked out or adjusted' USING ERRCODE = '23514';
  END IF;

  IF NEW.checked_in_at IS DISTINCT FROM OLD.checked_in_at
     OR NEW.check_in_method IS DISTINCT FROM OLD.check_in_method
     OR NEW.geofence_id IS DISTINCT FROM OLD.geofence_id
     OR NEW.geofence_status IS DISTINCT FROM OLD.geofence_status
     OR NEW.geofence_distance_meters IS DISTINCT FROM OLD.geofence_distance_meters
     OR NEW.wifi_verified IS DISTINCT FROM OLD.wifi_verified
     OR NEW.exception_decided_by IS DISTINCT FROM OLD.exception_decided_by
     OR NEW.exception_decided_at IS DISTINCT FROM OLD.exception_decided_at THEN
    RAISE EXCEPTION 'self checkout cannot alter check-in time, method, or geofence summary' USING ERRCODE = '42501';
  END IF;

  IF OLD.note IS NOT NULL AND NEW.note IS NULL THEN
    RAISE EXCEPTION 'self checkout cannot clear existing attendance note' USING ERRCODE = '42501';
  END IF;

  IF NEW.checked_out_at IS NULL
     OR NEW.checked_out_at < OLD.checked_in_at
     OR pg_catalog.abs(pg_catalog.date_part('epoch', NEW.checked_out_at - pg_catalog.now())) > 300 THEN
    RAISE EXCEPTION 'self checkout must set checked_out_at within server window' USING ERRCODE = '23514';
  END IF;

  IF OLD.work_date < ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 1)
     OR OLD.work_date > (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date THEN
    RAISE EXCEPTION 'self checkout only allowed for today or yesterday shift' USING ERRCODE = '23514';
  END IF;

  v_expected_minutes := LEAST(1440, GREATEST(0, pg_catalog.floor(pg_catalog.date_part('epoch', NEW.checked_out_at - OLD.checked_in_at) / 60)))::integer;
  v_expected_status := CASE WHEN v_expected_minutes >= 360 THEN 'present' ELSE 'half_day' END;

  IF NEW.worked_minutes IS DISTINCT FROM v_expected_minutes
     OR NEW.status IS DISTINCT FROM v_expected_status THEN
    RAISE EXCEPTION 'self checkout worked_minutes and status must match server duration calculation' USING ERRCODE = '23514';
  END IF;

  IF v_probe_raw IS NOT NULL THEN
    BEGIN
      v_probe := v_probe_raw::jsonb;
      IF pg_catalog.jsonb_typeof(v_probe) = 'object' AND (v_probe ->> 'phase') = 'checkout' THEN
        IF pg_catalog.jsonb_typeof(v_probe -> 'lat') = 'number' THEN
          v_lat := (v_probe ->> 'lat')::double precision;
        END IF;
        IF pg_catalog.jsonb_typeof(v_probe -> 'lon') = 'number' THEN
          v_lon := (v_probe ->> 'lon')::double precision;
        END IF;
        v_bssid := v_probe ->> 'bssid';
        v_ssid := v_probe ->> 'ssid';
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_lat := NULL;
      v_lon := NULL;
      v_bssid := NULL;
      v_ssid := NULL;
    END;
  END IF;

  SELECT * INTO v_geo
    FROM ludy_hr._eval_attendance_geofence(
      NEW.org_id, NEW.legal_entity_id, 'checkout', v_lat, v_lon, v_bssid, v_ssid
    );

  IF v_geo.strict_blocked THEN
    RAISE EXCEPTION 'workplace geofence verification required before check-out' USING ERRCODE = '42501';
  END IF;

  IF v_geo.configured THEN
    v_expected_out_status := v_geo.status;
    v_expected_out_dist := v_geo.distance_meters;
    v_expected_out_wifi := v_geo.wifi_verified;
    v_expected_exc := CASE
      WHEN OLD.exception_status IS NOT NULL THEN OLD.exception_status
      WHEN v_geo.status IN ('out_of_zone', 'unverified') THEN 'pending'
      ELSE NULL
    END;
  ELSE
    v_expected_out_status := NULL;
    v_expected_out_dist := NULL;
    v_expected_out_wifi := NULL;
    v_expected_exc := OLD.exception_status;
  END IF;

  IF NEW.checkout_geofence_status IS DISTINCT FROM v_expected_out_status
     OR NEW.checkout_distance_meters IS DISTINCT FROM v_expected_out_dist
     OR NEW.checkout_wifi_verified IS DISTINCT FROM v_expected_out_wifi
     OR NEW.exception_status IS DISTINCT FROM v_expected_exc THEN
    RAISE EXCEPTION 'self checkout geofence summary must match server verification' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.attendance_log_update_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
