-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#5709, Stage 8B follow-up): Re-open `exception_status = 'pending'` when an employee
-- checks out `out_of_zone` or `unverified` (with `require_on_checkout = true`) after an admin
-- already approved their morning check-in exception mid-shift (`OLD.exception_status = 'approved'`).
-- Preserves `exception_decided_by` and `exception_decided_at` from the check-in approval so prior
-- decision context remains auditable alongside the re-opened checkout alert.
-- Idempotent; applied files stay untouched.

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
      WHEN v_geo.status IN ('out_of_zone', 'unverified')
           AND (OLD.exception_status IS NULL OR OLD.exception_status = 'approved')
        THEN 'pending'
      ELSE OLD.exception_status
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
