-- SPDX-License-Identifier: AGPL-3.0-only
-- Stage 38B S38B-2 (#10095): allow active branch managers (is_active_location_manager) to
-- verify frozen timesheet periods and materialize approved pending kiosk_offline_punch rows
-- into ludy_hr.attendance_log strictly for their own managed work_location_id.

DO $$
BEGIN
  -- 1. ludy_hr.timesheet_period SELECT: allow active branch managers in the same legal entity
  --    to read period freeze status (zero PII) so hr.kiosk.offlinePunch.decide refuses frozen months.
  EXECUTE 'DROP POLICY IF EXISTS timesheet_period_select ON ludy_hr.timesheet_period';
  EXECUTE
    'CREATE POLICY timesheet_period_select ON ludy_hr.timesheet_period AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = timesheet_period.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (status IN (''published'', ''locked'') AND ludy_hr.is_active_linked_employee(timesheet_period.org_id, timesheet_period.legal_entity_id))'
    '  OR ludy_hr.has_managed_department(timesheet_period.org_id, timesheet_period.legal_entity_id)'
    '  OR EXISTS ('
    '    SELECT 1 FROM ludy_hr.department d'
    '     WHERE d.org_id = timesheet_period.org_id'
    '       AND d.legal_entity_id = timesheet_period.legal_entity_id'
    '       AND d.archived_at IS NULL'
    '       AND ludy_hr.is_active_operational_l1_delegate(timesheet_period.org_id, d.id)'
    '  )'
    '  OR EXISTS ('
    '    SELECT 1 FROM ludy_hr.work_location wl'
    '     WHERE wl.org_id = timesheet_period.org_id'
    '       AND wl.legal_entity_id = timesheet_period.legal_entity_id'
    '       AND wl.archived_at IS NULL'
    '       AND ludy_hr.is_active_location_manager(wl.org_id, wl.id)'
    '  )'
    '))';

  -- 2. ludy_hr.attendance_log SELECT: allow branch manager to read an attendance row while
  --    approving a pending kiosk_offline_punch for that employee on a kiosk at their branch.
  EXECUTE 'DROP POLICY IF EXISTS hr_attendance_log_select ON ludy_hr.attendance_log';
  EXECUTE
    'CREATE POLICY hr_attendance_log_select ON ludy_hr.attendance_log AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ('
    '  (SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS ('
    '    SELECT 1 FROM ludy_kernel.tenant_member m '
    '    WHERE m.org_id = attendance_log.org_id '
    '      AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) '
    '      AND ('
    '        m.role IN (''owner'', ''admin'')'
    '        OR (m.role <> ''viewer'' AND ludy_hr.is_self_employee(attendance_log.org_id, attendance_log.employee_id))'
    '        OR (m.role <> ''viewer'' AND attendance_log.work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(attendance_log.org_id, attendance_log.work_location_id))'
    '        OR ('
    '          m.role <> ''viewer'' '
    '          AND EXISTS ('
    '            SELECT 1 FROM ludy_hr.kiosk_offline_punch op '
    '            JOIN ludy_hr.kiosk_device d ON d.org_id = op.org_id AND d.id = op.kiosk_device_id '
    '            WHERE op.org_id = attendance_log.org_id '
    '              AND op.legal_entity_id = attendance_log.legal_entity_id '
    '              AND op.employee_id = attendance_log.employee_id '
    '              AND op.review_status = ''pending'' '
    '              AND d.work_location_id IS NOT NULL '
    '              AND ludy_hr.is_active_location_manager(d.org_id, d.work_location_id) '
    '              AND (attendance_log.work_location_id = d.work_location_id OR attendance_log.kiosk_device_id = op.kiosk_device_id) '
    '              AND attendance_log.work_date IN ('
    '                (op.device_recorded_at AT TIME ZONE ''Asia/Ho_Chi_Minh'')::date,'
    '                ((op.device_recorded_at AT TIME ZONE ''Asia/Ho_Chi_Minh'')::date - 1)'
    '              )'
    '          )'
    '        )'
    '      )'
    '  )'
    ')';

  -- 3. ludy_hr.attendance_log INSERT: allow branch manager to insert an approved offline kiosk check-in
  --    strictly for a pending kiosk_offline_punch on their managed branch kiosk device.
  EXECUTE 'DROP POLICY IF EXISTS hr_attendance_log_insert ON ludy_hr.attendance_log';
  EXECUTE
    'CREATE POLICY hr_attendance_log_insert ON ludy_hr.attendance_log AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ('
    '  (SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS ('
    '    SELECT 1 FROM ludy_kernel.tenant_member m '
    '    WHERE m.org_id = attendance_log.org_id '
    '      AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) '
    '      AND ('
    '        ('
    '          m.role IN (''owner'', ''admin'') '
    '          AND EXISTS ('
    '            SELECT 1 FROM ludy_hr.payroll_employee e '
    '            WHERE e.org_id = attendance_log.org_id '
    '              AND e.id = attendance_log.employee_id '
    '              AND e.erased_at IS NULL'
    '          )'
    '        ) '
    '        OR ('
    '          m.role <> ''viewer'' '
    '          AND ludy_hr.is_active_self_employee(attendance_log.org_id, attendance_log.employee_id) '
    '          AND attendance_log.check_in_method IN (''web'', ''qr'') '
    '          AND attendance_log.status = ''missing_checkout'' '
    '          AND attendance_log.checked_in_at IS NOT NULL '
    '          AND attendance_log.checked_out_at IS NULL '
    '          AND attendance_log.worked_minutes IS NULL'
    '        ) '
    '        OR ('
    '          m.role <> ''viewer'' '
    '          AND attendance_log.check_in_method = ''kiosk_pin'' '
    '          AND attendance_log.offline_queued = true '
    '          AND attendance_log.kiosk_device_id IS NOT NULL '
    '          AND attendance_log.work_location_id IS NOT NULL '
    '          AND attendance_log.status = ''missing_checkout'' '
    '          AND attendance_log.checked_in_at IS NOT NULL '
    '          AND attendance_log.checked_out_at IS NULL '
    '          AND attendance_log.worked_minutes IS NULL '
    '          AND ludy_hr.is_active_location_manager(attendance_log.org_id, attendance_log.work_location_id) '
    '          AND EXISTS ('
    '            SELECT 1 FROM ludy_hr.kiosk_offline_punch op '
    '            JOIN ludy_hr.kiosk_device d ON d.org_id = op.org_id AND d.id = op.kiosk_device_id '
    '            WHERE op.org_id = attendance_log.org_id '
    '              AND op.legal_entity_id = attendance_log.legal_entity_id '
    '              AND op.employee_id = attendance_log.employee_id '
    '              AND op.kiosk_device_id = attendance_log.kiosk_device_id '
    '              AND op.punch_kind = ''check_in'' '
    '              AND op.review_status = ''pending'' '
    '              AND d.work_location_id = attendance_log.work_location_id '
    '              AND attendance_log.work_date = (op.device_recorded_at AT TIME ZONE ''Asia/Ho_Chi_Minh'')::date'
    '          )'
    '        )'
    '      )'
    '  )'
    ')';

  -- 4. ludy_hr.attendance_log UPDATE: allow branch manager to close an open attendance row
  --    strictly when approving a pending check_out kiosk_offline_punch at their managed branch.
  EXECUTE 'DROP POLICY IF EXISTS hr_attendance_log_update ON ludy_hr.attendance_log';
  EXECUTE
    'CREATE POLICY hr_attendance_log_update ON ludy_hr.attendance_log AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ('
    '  (SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS ('
    '    SELECT 1 FROM ludy_kernel.tenant_member m '
    '    WHERE m.org_id = attendance_log.org_id '
    '      AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) '
    '      AND ('
    '        m.role IN (''owner'', ''admin'') '
    '        OR (m.role <> ''viewer'' AND ludy_hr.is_active_self_employee(attendance_log.org_id, attendance_log.employee_id)) '
    '        OR ('
    '          m.role <> ''viewer'' '
    '          AND EXISTS ('
    '            SELECT 1 FROM ludy_hr.kiosk_offline_punch op '
    '            JOIN ludy_hr.kiosk_device d ON d.org_id = op.org_id AND d.id = op.kiosk_device_id '
    '            WHERE op.org_id = attendance_log.org_id '
    '              AND op.legal_entity_id = attendance_log.legal_entity_id '
    '              AND op.employee_id = attendance_log.employee_id '
    '              AND op.punch_kind = ''check_out'' '
    '              AND op.review_status = ''pending'' '
    '              AND d.work_location_id IS NOT NULL '
    '              AND ludy_hr.is_active_location_manager(d.org_id, d.work_location_id) '
    '              AND (attendance_log.work_location_id = d.work_location_id OR attendance_log.kiosk_device_id = op.kiosk_device_id) '
    '              AND attendance_log.work_date IN ('
    '                (op.device_recorded_at AT TIME ZONE ''Asia/Ho_Chi_Minh'')::date,'
    '                ((op.device_recorded_at AT TIME ZONE ''Asia/Ho_Chi_Minh'')::date - 1)'
    '              )'
    '          )'
    '        )'
    '      )'
    '  )'
    ') '
    'WITH CHECK ('
    '  (SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS ('
    '    SELECT 1 FROM ludy_kernel.tenant_member m '
    '    WHERE m.org_id = attendance_log.org_id '
    '      AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) '
    '      AND ('
    '        m.role IN (''owner'', ''admin'') '
    '        OR ('
    '          m.role <> ''viewer'' '
    '          AND ludy_hr.is_active_self_employee(attendance_log.org_id, attendance_log.employee_id) '
    '          AND attendance_log.check_in_method IN (''web'', ''qr'', ''kiosk_pin'') '
    '          AND attendance_log.status IN (''present'', ''half_day'')'
    '        ) '
    '        OR ('
    '          m.role <> ''viewer'' '
    '          AND attendance_log.status IN (''present'', ''half_day'') '
    '          AND EXISTS ('
    '            SELECT 1 FROM ludy_hr.kiosk_offline_punch op '
    '            JOIN ludy_hr.kiosk_device d ON d.org_id = op.org_id AND d.id = op.kiosk_device_id '
    '            WHERE op.org_id = attendance_log.org_id '
    '              AND op.legal_entity_id = attendance_log.legal_entity_id '
    '              AND op.employee_id = attendance_log.employee_id '
    '              AND op.punch_kind = ''check_out'' '
    '              AND op.review_status = ''pending'' '
    '              AND d.work_location_id IS NOT NULL '
    '              AND ludy_hr.is_active_location_manager(d.org_id, d.work_location_id) '
    '              AND (attendance_log.work_location_id = d.work_location_id OR attendance_log.kiosk_device_id = op.kiosk_device_id) '
    '              AND attendance_log.work_date IN ('
    '                (op.device_recorded_at AT TIME ZONE ''Asia/Ho_Chi_Minh'')::date,'
    '                ((op.device_recorded_at AT TIME ZONE ''Asia/Ho_Chi_Minh'')::date - 1)'
    '              )'
    '          )'
    '        )'
    '      )'
    '  )'
    ')';
END $$;

-- 5. Update attendance_log_insert_guard() to permit branch-manager offline kiosk check-in approval.
CREATE OR REPLACE FUNCTION ludy_hr.attendance_log_insert_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_admin boolean;
  v_qr_hash text;
  v_rot_raw text;
  v_rot jsonb := NULL;
  v_rot_secret_id uuid := NULL;
  v_rot_loc_id uuid := NULL;
  v_rot_verified boolean := false;
  v_probe_raw text;
  v_probe jsonb := '{}'::jsonb;
  v_lat double precision := NULL;
  v_lon double precision := NULL;
  v_bssid text := NULL;
  v_ssid text := NULL;
  v_geo record;
  v_expected_exc text;
  v_loc_entity uuid;
  v_loc_archived timestamptz;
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

  v_qr_hash := NULLIF(pg_catalog.current_setting('ludy_hr.qr_verified_hash', true), '');
  v_rot_raw := NULLIF(pg_catalog.current_setting('ludy_hr.qr_verified_rotating', true), '');
  IF NEW.check_in_method = 'qr' THEN
    PERFORM pg_catalog.set_config('ludy_hr.qr_verified_hash', '', true);
    PERFORM pg_catalog.set_config('ludy_hr.qr_verified_rotating', '', true);
  END IF;

  IF v_admin THEN
    IF NEW.work_location_id IS NOT NULL THEN
      SELECT wl.legal_entity_id, wl.archived_at INTO v_loc_entity, v_loc_archived
        FROM ludy_hr.work_location wl
       WHERE wl.org_id = NEW.org_id AND wl.id = NEW.work_location_id;
      IF NOT FOUND OR v_loc_entity IS DISTINCT FROM NEW.legal_entity_id OR v_loc_archived IS NOT NULL THEN
        RAISE EXCEPTION 'attendance log work location must be active and belong to the same legal entity' USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- Branch manager approving a pending offline kiosk check-in for their managed branch.
  IF NEW.check_in_method = 'kiosk_pin'
     AND NEW.offline_queued = true
     AND NEW.kiosk_device_id IS NOT NULL
     AND NEW.work_location_id IS NOT NULL
     AND NEW.status = 'missing_checkout'
     AND NEW.checked_in_at IS NOT NULL
     AND NEW.checked_out_at IS NULL
     AND NEW.worked_minutes IS NULL
     AND NEW.created_by IS NOT DISTINCT FROM ludy_kernel.ctx_user_id()
     AND NEW.qr_mode IS NULL
     AND NEW.geofence_id IS NULL
     AND NEW.geofence_status = 'not_configured'
     AND NEW.geofence_distance_meters IS NULL
     AND NEW.wifi_verified IS NULL
     AND NEW.checkout_geofence_status IS NULL
     AND NEW.checkout_distance_meters IS NULL
     AND NEW.checkout_wifi_verified IS NULL
     AND NEW.exception_status IS NULL
     AND NEW.exception_decided_by IS NULL
     AND NEW.exception_decided_at IS NULL
     AND NEW.note IS NULL
     AND ludy_hr.is_active_location_manager(NEW.org_id, NEW.work_location_id) THEN
    SELECT wl.legal_entity_id, wl.archived_at INTO v_loc_entity, v_loc_archived
      FROM ludy_hr.work_location wl
     WHERE wl.org_id = NEW.org_id AND wl.id = NEW.work_location_id;
    IF NOT FOUND OR v_loc_entity IS DISTINCT FROM NEW.legal_entity_id OR v_loc_archived IS NOT NULL THEN
      RAISE EXCEPTION 'attendance log work location must be active and belong to the same legal entity' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (
      SELECT 1
        FROM ludy_hr.timesheet_period tp
       WHERE tp.org_id = NEW.org_id
         AND tp.legal_entity_id = NEW.legal_entity_id
         AND tp.month = pg_catalog.to_char(NEW.work_date, 'YYYY-MM')
         AND tp.status = 'locked'
    ) THEN
      RAISE EXCEPTION 'HR_KIOSK_TIMESHEET_LOCKED' USING ERRCODE = '42501';
    END IF;
    IF ludy_hr.hr_stage6b_payroll_run_locked(
      NEW.org_id,
      NEW.legal_entity_id,
      pg_catalog.to_char(NEW.work_date, 'YYYY-MM')
    ) THEN
      RAISE EXCEPTION 'HR_KIOSK_PAYROLL_LOCKED' USING ERRCODE = '42501';
    END IF;
    IF EXISTS (
      SELECT 1
        FROM ludy_hr.kiosk_offline_punch op
        JOIN ludy_hr.kiosk_device d
          ON d.org_id = op.org_id AND d.id = op.kiosk_device_id
       WHERE op.org_id = NEW.org_id
         AND op.legal_entity_id = NEW.legal_entity_id
         AND op.employee_id = NEW.employee_id
         AND op.kiosk_device_id = NEW.kiosk_device_id
         AND op.punch_kind = 'check_in'
         AND op.review_status = 'pending'
         AND d.work_location_id = NEW.work_location_id
         AND NEW.work_date = (op.device_recorded_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
         AND NEW.checked_in_at = op.device_recorded_at
         AND (
           op.pin_verified = true
           OR EXISTS (
             SELECT 1
               FROM ludy_hr.payroll_employee e
              WHERE e.org_id = op.org_id
                AND e.id = op.employee_id
                AND e.home_location_id = d.work_location_id
                AND e.erased_at IS NULL
           )
         )
    ) THEN
      RETURN NEW;
    END IF;
  END IF;

  IF NOT ludy_hr.is_active_self_employee(NEW.org_id, NEW.employee_id) THEN
    RAISE EXCEPTION 'active linked employee required to check in' USING ERRCODE = '42501';
  END IF;

  IF NEW.check_in_method NOT IN ('web', 'qr')
     OR NEW.status <> 'missing_checkout'
     OR NEW.checked_in_at IS NULL
     OR NEW.checked_out_at IS NOT NULL
     OR NEW.worked_minutes IS NOT NULL
     OR NEW.kiosk_device_id IS NOT NULL
     OR NEW.offline_queued THEN
    RAISE EXCEPTION 'self check-in must start an open missing_checkout row via web or qr' USING ERRCODE = '23514';
  END IF;

  IF NEW.check_in_method <> 'qr' AND NEW.qr_mode IS NOT NULL THEN
    RAISE EXCEPTION 'qr_mode is only valid for qr check-in' USING ERRCODE = '23514';
  END IF;

  IF NEW.work_date IS DISTINCT FROM (NEW.checked_in_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
     OR pg_catalog.abs(pg_catalog.date_part('epoch', NEW.checked_in_at - pg_catalog.now())) > 300 THEN
    RAISE EXCEPTION 'self check-in work_date or timestamp is out of server window' USING ERRCODE = '23514';
  END IF;

  IF NEW.check_in_method = 'qr' THEN
    IF NEW.qr_mode = 'rotating' THEN
      IF v_rot_raw IS NOT NULL THEN
        BEGIN
          v_rot := v_rot_raw::jsonb;
          IF pg_catalog.jsonb_typeof(v_rot) = 'object'
             AND (v_rot ->> 'org_id')::uuid = NEW.org_id
             AND (v_rot ->> 'legal_entity_id')::uuid = NEW.legal_entity_id
             AND NULLIF(v_rot ->> 'secret_id', '') IS NOT NULL THEN
            v_rot_secret_id := (v_rot ->> 'secret_id')::uuid;
            v_rot_loc_id := CASE WHEN NULLIF(v_rot ->> 'work_location_id', '') IS NOT NULL
              THEN (v_rot ->> 'work_location_id')::uuid ELSE NULL END;
            SELECT EXISTS (
              SELECT 1
                FROM ludy_hr.branch_qr_secret s
                LEFT JOIN ludy_hr.work_location wl
                  ON wl.org_id = s.org_id AND wl.legal_entity_id = s.legal_entity_id AND wl.id = s.work_location_id
               WHERE s.org_id = NEW.org_id
                 AND s.legal_entity_id = NEW.legal_entity_id
                 AND s.id = v_rot_secret_id
                 AND s.active = true
                 AND s.work_location_id IS NOT DISTINCT FROM v_rot_loc_id
                 AND (s.work_location_id IS NULL OR wl.archived_at IS NULL)
            ) INTO v_rot_verified;
          END IF;
        EXCEPTION WHEN OTHERS THEN
          v_rot_verified := false;
        END;
      END IF;
      IF NOT v_rot_verified THEN
        RAISE EXCEPTION 'Rotating QR check-in requires a verified active branch QR token' USING ERRCODE = '42501';
      END IF;
      IF v_rot_loc_id IS NOT NULL AND NEW.work_location_id IS DISTINCT FROM v_rot_loc_id THEN
        RAISE EXCEPTION 'Rotating QR check-in work_location_id must match verified branch QR' USING ERRCODE = '23514';
      END IF;
    ELSE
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
    END IF;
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

  IF NEW.work_location_id IS NOT NULL THEN
    IF v_rot_verified AND v_rot_loc_id IS NOT NULL AND NEW.work_location_id = v_rot_loc_id THEN
      NULL;
    ELSIF v_geo.status IS DISTINCT FROM 'verified' OR v_geo.geofence_id IS NULL OR NOT EXISTS (
      SELECT 1
        FROM ludy_hr.workplace_geofence g
        JOIN ludy_hr.work_location wl
          ON wl.org_id = g.org_id
         AND wl.legal_entity_id = g.legal_entity_id
         AND wl.id = g.work_location_id
       WHERE g.org_id = NEW.org_id
         AND g.legal_entity_id = NEW.legal_entity_id
         AND g.id = v_geo.geofence_id
         AND g.work_location_id = NEW.work_location_id
         AND wl.archived_at IS NULL
    ) THEN
      RAISE EXCEPTION 'self check-in work_location_id must match verified geofence or be null (or match rotating branch QR)' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION ludy_hr.attendance_log_insert_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.attendance_log_insert_guard() FROM %I', v_role);
  END LOOP;
END $$;

-- 6. Update attendance_log_update_guard() to permit branch-manager offline kiosk check-out approval.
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
  v_loc_entity uuid;
  v_loc_archived timestamptz;
  v_kiosk_checkout text;
BEGIN
  -- Allow PostgreSQL FK ON DELETE SET NULL(work_location_id) when a work_location row is deleted.
  IF OLD.work_location_id IS NOT NULL
     AND NEW.work_location_id IS NULL
     AND NEW.org_id = OLD.org_id
     AND NEW.id = OLD.id
     AND NEW.legal_entity_id = OLD.legal_entity_id
     AND NEW.employee_id = OLD.employee_id
     AND NEW.work_date = OLD.work_date
     AND NEW.checked_in_at IS NOT DISTINCT FROM OLD.checked_in_at
     AND NEW.checked_out_at IS NOT DISTINCT FROM OLD.checked_out_at
     AND NEW.check_in_method IS NOT DISTINCT FROM OLD.check_in_method
     AND NEW.worked_minutes IS NOT DISTINCT FROM OLD.worked_minutes
     AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.note IS NOT DISTINCT FROM OLD.note
     AND NEW.geofence_id IS NOT DISTINCT FROM OLD.geofence_id
     AND NEW.geofence_status IS NOT DISTINCT FROM OLD.geofence_status
     AND NEW.geofence_distance_meters IS NOT DISTINCT FROM OLD.geofence_distance_meters
     AND NEW.wifi_verified IS NOT DISTINCT FROM OLD.wifi_verified
     AND NEW.checkout_geofence_status IS NOT DISTINCT FROM OLD.checkout_geofence_status
     AND NEW.checkout_distance_meters IS NOT DISTINCT FROM OLD.checkout_distance_meters
     AND NEW.checkout_wifi_verified IS NOT DISTINCT FROM OLD.checkout_wifi_verified
     AND NEW.exception_status IS NOT DISTINCT FROM OLD.exception_status
     AND NEW.exception_decided_by IS NOT DISTINCT FROM OLD.exception_decided_by
     AND NEW.exception_decided_at IS NOT DISTINCT FROM OLD.exception_decided_at
     AND NEW.kiosk_device_id IS NOT DISTINCT FROM OLD.kiosk_device_id
     AND NEW.offline_queued IS NOT DISTINCT FROM OLD.offline_queued
     AND NEW.qr_mode IS NOT DISTINCT FROM OLD.qr_mode
     AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
     AND NEW.created_at = OLD.created_at
     AND NOT EXISTS (SELECT 1 FROM ludy_hr.work_location wl WHERE wl.org_id = OLD.org_id AND wl.id = OLD.work_location_id) THEN
    RETURN NEW;
  END IF;

  -- Allow PostgreSQL FK ON DELETE SET NULL(kiosk_device_id) when a kiosk_device row is deleted.
  IF OLD.kiosk_device_id IS NOT NULL
     AND NEW.kiosk_device_id IS NULL
     AND NEW.org_id = OLD.org_id
     AND NEW.id = OLD.id
     AND NEW.legal_entity_id = OLD.legal_entity_id
     AND NEW.employee_id = OLD.employee_id
     AND NEW.work_date = OLD.work_date
     AND NEW.work_location_id IS NOT DISTINCT FROM OLD.work_location_id
     AND NEW.checked_in_at IS NOT DISTINCT FROM OLD.checked_in_at
     AND NEW.checked_out_at IS NOT DISTINCT FROM OLD.checked_out_at
     AND NEW.check_in_method IS NOT DISTINCT FROM OLD.check_in_method
     AND NEW.worked_minutes IS NOT DISTINCT FROM OLD.worked_minutes
     AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.note IS NOT DISTINCT FROM OLD.note
     AND NEW.geofence_id IS NOT DISTINCT FROM OLD.geofence_id
     AND NEW.geofence_status IS NOT DISTINCT FROM OLD.geofence_status
     AND NEW.geofence_distance_meters IS NOT DISTINCT FROM OLD.geofence_distance_meters
     AND NEW.wifi_verified IS NOT DISTINCT FROM OLD.wifi_verified
     AND NEW.checkout_geofence_status IS NOT DISTINCT FROM OLD.checkout_geofence_status
     AND NEW.checkout_distance_meters IS NOT DISTINCT FROM OLD.checkout_distance_meters
     AND NEW.checkout_wifi_verified IS NOT DISTINCT FROM OLD.checkout_wifi_verified
     AND NEW.exception_status IS NOT DISTINCT FROM OLD.exception_status
     AND NEW.exception_decided_by IS NOT DISTINCT FROM OLD.exception_decided_by
     AND NEW.exception_decided_at IS NOT DISTINCT FROM OLD.exception_decided_at
     AND NEW.offline_queued IS NOT DISTINCT FROM OLD.offline_queued
     AND NEW.qr_mode IS NOT DISTINCT FROM OLD.qr_mode
     AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
     AND NEW.created_at = OLD.created_at
     AND NOT EXISTS (SELECT 1 FROM ludy_hr.kiosk_device kd WHERE kd.org_id = OLD.org_id AND kd.id = OLD.kiosk_device_id) THEN
    RETURN NEW;
  END IF;

  v_probe_raw := NULLIF(pg_catalog.current_setting('ludy_hr.geofence_probe', true), '');
  PERFORM pg_catalog.set_config('ludy_hr.geofence_probe', '', true);

  v_kiosk_checkout := NULLIF(pg_catalog.current_setting('ludy_hr.kiosk_pin_checkout', true), '');
  PERFORM pg_catalog.set_config('ludy_hr.kiosk_pin_checkout', '', true);

  SELECT e.erased_at IS NOT NULL INTO v_erased
  FROM ludy_hr.payroll_employee e
  WHERE e.org_id = OLD.org_id AND e.id = OLD.employee_id;

  -- Allow paired kiosk PIN checkout invoked from ludy_hr.public_kiosk_pin_punch (no sealed tenant context).
  IF ludy_kernel.ctx_actor_type() IS NULL
     AND NOT COALESCE(v_erased, false)
     AND v_kiosk_checkout = OLD.org_id::text || ':' || OLD.id::text
     AND OLD.status = 'missing_checkout'
     AND OLD.checked_in_at IS NOT NULL
     AND OLD.checked_out_at IS NULL
     AND NEW.checked_out_at IS NOT NULL
     AND NEW.checked_out_at >= OLD.checked_in_at
     AND NEW.org_id = OLD.org_id
     AND NEW.id = OLD.id
     AND NEW.legal_entity_id = OLD.legal_entity_id
     AND NEW.employee_id = OLD.employee_id
     AND NEW.work_date = OLD.work_date
     AND NEW.work_location_id IS NOT DISTINCT FROM OLD.work_location_id
     AND NEW.kiosk_device_id IS NOT DISTINCT FROM OLD.kiosk_device_id
     AND NEW.checked_in_at IS NOT DISTINCT FROM OLD.checked_in_at
     AND NEW.check_in_method IS NOT DISTINCT FROM OLD.check_in_method
     AND NEW.note IS NOT DISTINCT FROM OLD.note
     AND NEW.geofence_id IS NOT DISTINCT FROM OLD.geofence_id
     AND NEW.geofence_status IS NOT DISTINCT FROM OLD.geofence_status
     AND NEW.geofence_distance_meters IS NOT DISTINCT FROM OLD.geofence_distance_meters
     AND NEW.wifi_verified IS NOT DISTINCT FROM OLD.wifi_verified
     AND NEW.checkout_geofence_status IS NOT DISTINCT FROM OLD.checkout_geofence_status
     AND NEW.checkout_distance_meters IS NOT DISTINCT FROM OLD.checkout_distance_meters
     AND NEW.checkout_wifi_verified IS NOT DISTINCT FROM OLD.checkout_wifi_verified
     AND NEW.exception_status IS NOT DISTINCT FROM OLD.exception_status
     AND NEW.exception_decided_by IS NOT DISTINCT FROM OLD.exception_decided_by
     AND NEW.exception_decided_at IS NOT DISTINCT FROM OLD.exception_decided_at
     AND NEW.offline_queued IS NOT DISTINCT FROM OLD.offline_queued
     AND NEW.qr_mode IS NOT DISTINCT FROM OLD.qr_mode
     AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
     AND NEW.created_at = OLD.created_at THEN
    v_expected_minutes := LEAST(
      1440,
      GREATEST(0, pg_catalog.floor(pg_catalog.date_part('epoch', NEW.checked_out_at - OLD.checked_in_at) / 60))
    )::integer;
    v_expected_status := CASE WHEN v_expected_minutes >= 360 THEN 'present' ELSE 'half_day' END;
    IF NEW.worked_minutes = v_expected_minutes AND NEW.status = v_expected_status THEN
      RETURN NEW;
    END IF;
  END IF;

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

  IF COALESCE(v_erased, false) THEN
    IF NEW.note IS NULL
       AND OLD.note IS NOT NULL
       AND NEW.org_id = OLD.org_id
       AND NEW.id = OLD.id
       AND NEW.legal_entity_id = OLD.legal_entity_id
       AND NEW.employee_id = OLD.employee_id
       AND NEW.work_date = OLD.work_date
       AND NEW.work_location_id IS NOT DISTINCT FROM OLD.work_location_id
       AND NEW.kiosk_device_id IS NOT DISTINCT FROM OLD.kiosk_device_id
       AND NEW.offline_queued IS NOT DISTINCT FROM OLD.offline_queued
       AND NEW.qr_mode IS NOT DISTINCT FROM OLD.qr_mode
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
    IF NEW.work_location_id IS NOT NULL AND NEW.work_location_id IS DISTINCT FROM OLD.work_location_id THEN
      SELECT wl.legal_entity_id, wl.archived_at INTO v_loc_entity, v_loc_archived
        FROM ludy_hr.work_location wl
       WHERE wl.org_id = NEW.org_id AND wl.id = NEW.work_location_id;
      IF NOT FOUND OR v_loc_entity IS DISTINCT FROM NEW.legal_entity_id OR v_loc_archived IS NOT NULL THEN
        RAISE EXCEPTION 'attendance log work location must be active and belong to the same legal entity' USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- Branch manager approving a pending offline kiosk check-out for their managed branch.
  IF OLD.status = 'missing_checkout'
     AND OLD.checked_in_at IS NOT NULL
     AND OLD.checked_out_at IS NULL
     AND NEW.checked_out_at IS NOT NULL
     AND NEW.checked_out_at >= OLD.checked_in_at
     AND NEW.org_id = OLD.org_id
     AND NEW.id = OLD.id
     AND NEW.legal_entity_id = OLD.legal_entity_id
     AND NEW.employee_id = OLD.employee_id
     AND NEW.work_date = OLD.work_date
     AND NEW.work_location_id IS NOT DISTINCT FROM OLD.work_location_id
     AND NEW.kiosk_device_id IS NOT DISTINCT FROM OLD.kiosk_device_id
     AND NEW.checked_in_at IS NOT DISTINCT FROM OLD.checked_in_at
     AND NEW.check_in_method IS NOT DISTINCT FROM OLD.check_in_method
     AND NEW.note IS NOT DISTINCT FROM OLD.note
     AND NEW.geofence_id IS NOT DISTINCT FROM OLD.geofence_id
     AND NEW.geofence_status IS NOT DISTINCT FROM OLD.geofence_status
     AND NEW.geofence_distance_meters IS NOT DISTINCT FROM OLD.geofence_distance_meters
     AND NEW.wifi_verified IS NOT DISTINCT FROM OLD.wifi_verified
     AND NEW.checkout_geofence_status IS NOT DISTINCT FROM OLD.checkout_geofence_status
     AND NEW.checkout_distance_meters IS NOT DISTINCT FROM OLD.checkout_distance_meters
     AND NEW.checkout_wifi_verified IS NOT DISTINCT FROM OLD.checkout_wifi_verified
     AND NEW.exception_status IS NOT DISTINCT FROM OLD.exception_status
     AND NEW.exception_decided_by IS NOT DISTINCT FROM OLD.exception_decided_by
     AND NEW.exception_decided_at IS NOT DISTINCT FROM OLD.exception_decided_at
     AND NEW.offline_queued IS NOT DISTINCT FROM OLD.offline_queued
     AND NEW.qr_mode IS NOT DISTINCT FROM OLD.qr_mode
     AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
     AND NEW.created_at = OLD.created_at THEN
    v_expected_minutes := LEAST(
      1440,
      GREATEST(0, pg_catalog.floor(pg_catalog.date_part('epoch', NEW.checked_out_at - OLD.checked_in_at) / 60))
    )::integer;
    v_expected_status := CASE WHEN v_expected_minutes >= 360 THEN 'present' ELSE 'half_day' END;
    IF NEW.worked_minutes = v_expected_minutes
       AND NEW.status = v_expected_status
       AND EXISTS (
         SELECT 1
           FROM ludy_hr.kiosk_offline_punch op
           JOIN ludy_hr.kiosk_device d
             ON d.org_id = op.org_id AND d.id = op.kiosk_device_id
          WHERE op.org_id = OLD.org_id
            AND op.legal_entity_id = OLD.legal_entity_id
            AND op.employee_id = OLD.employee_id
            AND op.punch_kind = 'check_out'
            AND op.review_status = 'pending'
            AND op.device_recorded_at = NEW.checked_out_at
            AND d.work_location_id IS NOT NULL
            AND ludy_hr.is_active_location_manager(d.org_id, d.work_location_id)
            AND (OLD.work_location_id = d.work_location_id OR OLD.kiosk_device_id = op.kiosk_device_id)
            AND OLD.work_date IN (
              (op.device_recorded_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,
              ((op.device_recorded_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 1)
            )
            AND (
              op.pin_verified = true
              OR EXISTS (
                SELECT 1
                  FROM ludy_hr.payroll_employee e
                 WHERE e.org_id = op.org_id
                   AND e.id = op.employee_id
                   AND e.home_location_id = d.work_location_id
                   AND e.erased_at IS NULL
              )
            )
       ) THEN
      IF EXISTS (
        SELECT 1
          FROM ludy_hr.timesheet_period tp
         WHERE tp.org_id = OLD.org_id
           AND tp.legal_entity_id = OLD.legal_entity_id
           AND tp.month = pg_catalog.to_char(OLD.work_date, 'YYYY-MM')
           AND tp.status = 'locked'
      ) THEN
        RAISE EXCEPTION 'HR_KIOSK_TIMESHEET_LOCKED' USING ERRCODE = '42501';
      END IF;
      IF ludy_hr.hr_stage6b_payroll_run_locked(
        OLD.org_id,
        OLD.legal_entity_id,
        pg_catalog.to_char(OLD.work_date, 'YYYY-MM')
      ) THEN
        RAISE EXCEPTION 'HR_KIOSK_PAYROLL_LOCKED' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
  END IF;

  IF NOT ludy_hr.is_active_self_employee(NEW.org_id, NEW.employee_id) THEN
    RAISE EXCEPTION 'only HR admin or active owning employee may update attendance_log' USING ERRCODE = '42501';
  END IF;

  IF OLD.status <> 'missing_checkout' OR OLD.checked_in_at IS NULL OR OLD.checked_out_at IS NOT NULL THEN
    RAISE EXCEPTION 'attendance already checked out or adjusted' USING ERRCODE = '23514';
  END IF;

  IF NEW.checked_in_at IS DISTINCT FROM OLD.checked_in_at
     OR NEW.check_in_method IS DISTINCT FROM OLD.check_in_method
     OR NEW.work_location_id IS DISTINCT FROM OLD.work_location_id
     OR NEW.kiosk_device_id IS DISTINCT FROM OLD.kiosk_device_id
     OR NEW.offline_queued IS DISTINCT FROM OLD.offline_queued
     OR NEW.qr_mode IS DISTINCT FROM OLD.qr_mode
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
REVOKE ALL ON FUNCTION ludy_hr.attendance_log_update_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.attendance_log_update_guard() FROM %I', v_role);
  END LOOP;
END $$;

-- 7. Update hr_stage6b_payroll_run_locked() so active branch managers (is_active_location_manager)
--    in the target legal entity can check boolean payroll lock status when approving offline kiosk punches.
CREATE OR REPLACE FUNCTION ludy_hr.hr_stage6b_payroll_run_locked(
  p_org_id uuid,
  p_legal_entity_id uuid,
  p_month text
)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := ludy_kernel.ctx_le_scope();
  v_role text;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_legal_entity_id IS NULL OR p_month IS NULL THEN
    RAISE EXCEPTION 'hr_stage6b_payroll_run_locked: invalid organization, entity, or month context' USING ERRCODE = '42501';
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RAISE EXCEPTION 'hr_stage6b_payroll_run_locked: a user context is required' USING ERRCODE = '42501';
  END IF;
  IF (
    '*' = ANY (v_le_scope)
    OR p_legal_entity_id::text = ANY (v_le_scope)
  ) IS NOT TRUE THEN
    RAISE EXCEPTION 'hr_stage6b_payroll_run_locked: legal entity outside caller scope' USING ERRCODE = '42501';
  END IF;
  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RAISE EXCEPTION 'hr_stage6b_payroll_run_locked: insufficient role' USING ERRCODE = '42501';
  END IF;
  IF v_role = 'member' THEN
    IF NOT EXISTS (
      SELECT 1 FROM ludy_hr.payroll_employee e
       WHERE e.org_id = v_org
         AND e.legal_entity_id = p_legal_entity_id
         AND e.user_id = v_user
         AND e.erased_at IS NULL
    ) AND NOT EXISTS (
      SELECT 1 FROM ludy_hr.department d
       WHERE d.org_id = v_org
         AND d.legal_entity_id = p_legal_entity_id
         AND d.manager_user_id = v_user
         AND d.archived_at IS NULL
    ) AND NOT EXISTS (
      SELECT 1 FROM ludy_hr.work_location wl
       WHERE wl.org_id = v_org
         AND wl.legal_entity_id = p_legal_entity_id
         AND wl.archived_at IS NULL
         AND ludy_hr.is_active_location_manager(wl.org_id, wl.id)
    ) THEN
      RAISE EXCEPTION 'hr_stage6b_payroll_run_locked: caller has no HR scope in legal entity' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM ludy_hr.payroll_run r
     WHERE r.org_id = v_org
       AND r.legal_entity_id = p_legal_entity_id
       AND r.month = p_month
       AND r.status <> 'draft'
  );
END $$;
REVOKE ALL ON FUNCTION ludy_hr.hr_stage6b_payroll_run_locked(uuid, uuid, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.hr_stage6b_payroll_run_locked(uuid, uuid, text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.hr_stage6b_payroll_run_locked(uuid, uuid, text) TO ludy_tenant;

-- 8. Update public_kiosk_offline_enqueue() so PIN-free offline sync releases the transient
--    pending_attempts lookup slot (without clearing failed_attempts or locked_until).
CREATE OR REPLACE FUNCTION ludy_hr.public_kiosk_offline_enqueue(
  p_org_id uuid,
  p_device_id uuid,
  p_employee_id uuid,
  p_client_punch_id text,
  p_punch_kind text,
  p_device_recorded_at timestamptz,
  p_pin_verified boolean DEFAULT false
)
RETURNS TABLE(
  id uuid,
  review_status text,
  clock_skew_seconds integer,
  duplicate boolean
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_dev record;
  v_pin record;
  v_client_id text;
  v_now timestamptz;
  v_skew integer;
  v_row record;
  v_was_inserted boolean := false;
  v_pin_verified boolean;
BEGIN
  IF p_org_id IS NULL
     OR p_device_id IS NULL
     OR p_employee_id IS NULL
     OR p_device_recorded_at IS NULL
     OR p_punch_kind NOT IN ('check_in', 'check_out') THEN
    RETURN;
  END IF;

  v_client_id := pg_catalog.btrim(COALESCE(p_client_punch_id, ''));
  IF pg_catalog.length(v_client_id) < 1 OR pg_catalog.length(v_client_id) > 128 THEN
    RETURN;
  END IF;

  SELECT d.org_id, d.id, d.legal_entity_id
    INTO v_dev
    FROM ludy_hr.kiosk_device d
    JOIN ludy_kernel.tenant t ON t.org_id = d.org_id
    LEFT JOIN ludy_hr.work_location wl
      ON wl.org_id = d.org_id
     AND wl.legal_entity_id = d.legal_entity_id
     AND wl.id = d.work_location_id
   WHERE d.org_id = p_org_id
     AND d.id = p_device_id
     AND d.status = 'active'
     AND d.pin_enabled = true
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(d.org_id, 'hr')
     AND (d.work_location_id IS NULL OR wl.archived_at IS NULL);

  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = v_dev.org_id
       AND e.legal_entity_id = v_dev.legal_entity_id
       AND e.id = p_employee_id
       AND e.status = 'active'
       AND e.erased_at IS NULL
  ) THEN
    RETURN;
  END IF;

  v_now := pg_catalog.now();
  v_pin_verified := COALESCE(p_pin_verified, false);

  IF v_pin_verified THEN
    SELECT p.id, p.pending_attempts, p.pending_claimed_at, p.locked_until
      INTO v_pin
      FROM ludy_hr.employee_kiosk_pin p
     WHERE p.org_id = v_dev.org_id
       AND p.legal_entity_id = v_dev.legal_entity_id
       AND p.employee_id = p_employee_id
     FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'HR_KIOSK_PIN_NOT_SET' USING ERRCODE = 'P0002';
    END IF;

    IF v_pin.locked_until IS NOT NULL AND v_pin.locked_until > v_now THEN
      RAISE EXCEPTION 'HR_KIOSK_PIN_LOCKED' USING ERRCODE = '42501';
    END IF;

    IF v_pin.pending_attempts <= 0
       OR v_pin.pending_claimed_at IS NULL
       OR v_pin.pending_claimed_at < v_now - interval '60 seconds' THEN
      RAISE EXCEPTION 'HR_KIOSK_PIN_NOT_VERIFIED' USING ERRCODE = '42501';
    END IF;
  END IF;

  v_skew := LEAST(2147483647::double precision, GREATEST(-2147483648::double precision, pg_catalog.round(pg_catalog.date_part('epoch', v_now - p_device_recorded_at))))::integer;

  UPDATE ludy_hr.kiosk_device d
     SET last_seen_at = v_now,
         updated_at = v_now
   WHERE d.org_id = v_dev.org_id AND d.id = v_dev.id;

  INSERT INTO ludy_hr.kiosk_offline_punch (
    org_id, legal_entity_id, kiosk_device_id, employee_id, client_punch_id,
    punch_kind, device_recorded_at, server_received_at, clock_skew_seconds,
    pin_verified, review_status, updated_at
  ) VALUES (
    v_dev.org_id, v_dev.legal_entity_id, v_dev.id, p_employee_id, v_client_id,
    p_punch_kind, p_device_recorded_at, v_now, v_skew,
    v_pin_verified, 'pending', v_now
  )
  ON CONFLICT (org_id, kiosk_device_id, client_punch_id) DO NOTHING
  RETURNING ludy_hr.kiosk_offline_punch.id, ludy_hr.kiosk_offline_punch.review_status, ludy_hr.kiosk_offline_punch.clock_skew_seconds
  INTO v_row;
  v_was_inserted := FOUND;

  IF v_pin_verified THEN
    UPDATE ludy_hr.employee_kiosk_pin p
       SET failed_attempts = 0,
           pending_attempts = 0,
           pending_claimed_at = NULL,
           lockout_count = 0,
           locked_until = NULL,
           updated_at = v_now
     WHERE p.org_id = v_dev.org_id
       AND p.id = v_pin.id;
  ELSE
    -- Release the transient lookup slot claimed on the PIN-free offline-sync path without
    -- resetting failed_attempts or locked_until so PIN-free syncs never throttle online PINs.
    UPDATE ludy_hr.employee_kiosk_pin p
       SET pending_attempts = GREATEST(0, p.pending_attempts - 1),
           pending_claimed_at = CASE WHEN p.pending_attempts <= 1 THEN NULL ELSE p.pending_claimed_at END,
           updated_at = v_now
     WHERE p.org_id = v_dev.org_id
       AND p.legal_entity_id = v_dev.legal_entity_id
       AND p.employee_id = p_employee_id
       AND p.pending_attempts > 0
       AND p.pending_claimed_at IS NOT NULL
       AND p.pending_claimed_at >= v_now - interval '5 seconds';
  END IF;

  IF v_was_inserted THEN
    id := v_row.id;
    review_status := v_row.review_status;
    clock_skew_seconds := v_row.clock_skew_seconds;
    duplicate := false;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT op.id, op.review_status, op.clock_skew_seconds
    INTO v_row
    FROM ludy_hr.kiosk_offline_punch op
   WHERE op.org_id = v_dev.org_id
     AND op.kiosk_device_id = v_dev.id
     AND op.client_punch_id = v_client_id;

  IF FOUND THEN
    id := v_row.id;
    review_status := v_row.review_status;
    clock_skew_seconds := v_row.clock_skew_seconds;
    duplicate := true;
    RETURN NEXT;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION ludy_hr.public_kiosk_offline_enqueue(uuid, uuid, uuid, text, text, timestamptz, boolean) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.public_kiosk_offline_enqueue(uuid, uuid, uuid, text, text, timestamptz, boolean) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.public_kiosk_offline_enqueue(uuid, uuid, uuid, text, text, timestamptz, boolean) TO ludy_app;
