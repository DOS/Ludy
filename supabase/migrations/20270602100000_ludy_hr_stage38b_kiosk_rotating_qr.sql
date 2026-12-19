-- SPDX-License-Identifier: AGPL-3.0-only
-- HR Stage 38B Slice 1 (#10094): Branch Rotating Anti-Buddy-Punch QR, Paired Kiosk Devices,
-- Employee Kiosk PINs, Offline Punch Staging Queue, RLS Foundation, Sealed Tenant Definers,
-- Public Kiosk Definers, and Org Purge Restatement.
-- Zero biometric, FaceID, photo, or continuous GPS tracking stored (Vietnam PDPL 91/2025/QH15).

-- ============================================================================
-- 1. ludy_hr.branch_qr_secret (MACHINERY: RLS enabled, zero login-role grants)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.branch_qr_secret (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  work_location_id uuid,
  hmac_key bytea NOT NULL CHECK (pg_catalog.octet_length(hmac_key) = 32),
  rotation_seconds integer NOT NULL DEFAULT 30 CHECK (rotation_seconds IN (30, 45, 60)),
  active boolean NOT NULL DEFAULT true,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT branch_qr_secret_entity_fk
    FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT branch_qr_secret_location_fk
    FOREIGN KEY (org_id, legal_entity_id, work_location_id)
    REFERENCES ludy_hr.work_location (org_id, legal_entity_id, id) ON DELETE SET NULL (work_location_id)
);

CREATE INDEX IF NOT EXISTS branch_qr_secret_org_entity_loc_idx
  ON ludy_hr.branch_qr_secret (org_id, legal_entity_id, work_location_id);

CREATE INDEX IF NOT EXISTS branch_qr_secret_entity_idx
  ON ludy_hr.branch_qr_secret (legal_entity_id, org_id);

CREATE UNIQUE INDEX IF NOT EXISTS branch_qr_secret_active_uq
  ON ludy_hr.branch_qr_secret (org_id, legal_entity_id, work_location_id) NULLS NOT DISTINCT
  WHERE active;

ALTER TABLE ludy_hr.branch_qr_secret ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE ludy_hr.branch_qr_secret FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.branch_qr_secret FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.branch_qr_secret;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.branch_qr_secret
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill();
ALTER TABLE ludy_hr.branch_qr_secret ENABLE ALWAYS TRIGGER b_legal_entity;

SELECT ludy_kernel.agent_write_guard_install('ludy_hr.branch_qr_secret');

-- ============================================================================
-- 2. ludy_hr.employee_kiosk_pin (MACHINERY: RLS enabled, zero login-role grants)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.employee_kiosk_pin (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  kiosk_code text NOT NULL CHECK (kiosk_code ~ '^[A-Za-z0-9_-]{2,24}$'),
  pin_salt bytea NOT NULL CHECK (pg_catalog.octet_length(pin_salt) = 16),
  pin_hash text NOT NULL CHECK (pin_hash ~ '^[0-9a-f]{64}$'),
  failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0 AND failed_attempts <= 100),
  pending_attempts integer NOT NULL DEFAULT 0 CHECK (pending_attempts >= 0 AND pending_attempts <= 100),
  pending_claimed_at timestamptz,
  lockout_count integer NOT NULL DEFAULT 0 CHECK (lockout_count >= 0 AND lockout_count <= 20),
  locked_until timestamptz,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT employee_kiosk_pin_employee_uq UNIQUE (org_id, employee_id),
  CONSTRAINT employee_kiosk_pin_code_uq UNIQUE (org_id, legal_entity_id, kiosk_code),
  CONSTRAINT employee_kiosk_pin_entity_fk
    FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT employee_kiosk_pin_employee_fk
    FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS employee_kiosk_pin_org_entity_idx
  ON ludy_hr.employee_kiosk_pin (org_id, legal_entity_id);

CREATE INDEX IF NOT EXISTS employee_kiosk_pin_employee_fk_idx
  ON ludy_hr.employee_kiosk_pin (org_id, legal_entity_id, employee_id);

CREATE INDEX IF NOT EXISTS employee_kiosk_pin_entity_idx
  ON ludy_hr.employee_kiosk_pin (legal_entity_id, org_id);

ALTER TABLE ludy_hr.employee_kiosk_pin ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE ludy_hr.employee_kiosk_pin FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.employee_kiosk_pin FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.employee_kiosk_pin;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.employee_kiosk_pin
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.employee_kiosk_pin ENABLE ALWAYS TRIGGER b_legal_entity;

SELECT ludy_kernel.agent_write_guard_install('ludy_hr.employee_kiosk_pin');

-- ============================================================================
-- 3. ludy_hr.kiosk_device (Tenant RLS + le_scope + mcp/member_vy sealed closed)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.kiosk_device (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  work_location_id uuid,
  device_name text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(device_name)) BETWEEN 1 AND 120),
  token_sha256 text NOT NULL CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  pin_enabled boolean NOT NULL DEFAULT true,
  qr_enabled boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  last_seen_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT kiosk_device_org_entity_id_uq UNIQUE (org_id, legal_entity_id, id),
  CONSTRAINT kiosk_device_token_sha256_uq UNIQUE (token_sha256),
  CONSTRAINT kiosk_device_entity_fk
    FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT kiosk_device_location_fk
    FOREIGN KEY (org_id, legal_entity_id, work_location_id)
    REFERENCES ludy_hr.work_location (org_id, legal_entity_id, id) ON DELETE SET NULL (work_location_id)
);

CREATE INDEX IF NOT EXISTS kiosk_device_org_entity_status_idx
  ON ludy_hr.kiosk_device (org_id, legal_entity_id, status);

CREATE INDEX IF NOT EXISTS kiosk_device_org_location_idx
  ON ludy_hr.kiosk_device (org_id, legal_entity_id, work_location_id);

CREATE INDEX IF NOT EXISTS kiosk_device_entity_idx
  ON ludy_hr.kiosk_device (legal_entity_id, org_id);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.kiosk_device;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.kiosk_device
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill();
ALTER TABLE ludy_hr.kiosk_device ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.kiosk_device_write_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_loc_entity uuid;
  v_loc_archived timestamptz;
BEGIN
  IF ludy_kernel.ctx_actor_type() IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.status = 'revoked' AND NEW.status IS DISTINCT FROM 'revoked' THEN
    RAISE EXCEPTION 'HR_KIOSK_DEVICE_REVOKED' USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.work_location_id IS NOT NULL AND NEW.work_location_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM ludy_hr.work_location wl WHERE wl.org_id = OLD.org_id AND wl.id = OLD.work_location_id) THEN
    RETURN NEW;
  END IF;

  IF NEW.work_location_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.work_location_id IS DISTINCT FROM OLD.work_location_id) THEN
    SELECT wl.legal_entity_id, wl.archived_at INTO v_loc_entity, v_loc_archived
      FROM ludy_hr.work_location wl
     WHERE wl.org_id = NEW.org_id AND wl.id = NEW.work_location_id;
    IF NOT FOUND OR v_loc_entity IS DISTINCT FROM NEW.legal_entity_id OR v_loc_archived IS NOT NULL THEN
      RAISE EXCEPTION 'kiosk device work location must be active and belong to the same legal entity' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_hr.kiosk_device_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_kiosk_device_write_guard ON ludy_hr.kiosk_device;
CREATE TRIGGER z_kiosk_device_write_guard
  BEFORE INSERT OR UPDATE ON ludy_hr.kiosk_device
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.kiosk_device_write_guard();
ALTER TABLE ludy_hr.kiosk_device ENABLE ALWAYS TRIGGER z_kiosk_device_write_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.kiosk_device');
SELECT ludy_kernel.agent_write_guard_install('ludy_hr.kiosk_device');
REVOKE ALL ON TABLE ludy_hr.kiosk_device FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.kiosk_device FROM %I', v_role);
  END LOOP;
END $$;

GRANT SELECT, INSERT ON TABLE ludy_hr.kiosk_device TO ludy_tenant;
GRANT UPDATE (device_name, work_location_id, token_sha256, pin_enabled, qr_enabled, status, last_seen_at, revoked_at, revoked_by, updated_at)
  ON TABLE ludy_hr.kiosk_device TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.kiosk_device';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.kiosk_device AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.kiosk_device';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.kiosk_device AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.kiosk_device';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.kiosk_device AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';

  EXECUTE 'DROP POLICY IF EXISTS kiosk_device_select ON ludy_hr.kiosk_device';
  EXECUTE
    'CREATE POLICY kiosk_device_select ON ludy_hr.kiosk_device AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = kiosk_device.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(kiosk_device.org_id, kiosk_device.work_location_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS kiosk_device_insert ON ludy_hr.kiosk_device';
  EXECUTE
    'CREATE POLICY kiosk_device_insert ON ludy_hr.kiosk_device AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = kiosk_device.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(kiosk_device.org_id, kiosk_device.work_location_id))'
    ') AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id())))';

  EXECUTE 'DROP POLICY IF EXISTS kiosk_device_update ON ludy_hr.kiosk_device';
  EXECUTE
    'CREATE POLICY kiosk_device_update ON ludy_hr.kiosk_device AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = kiosk_device.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(kiosk_device.org_id, kiosk_device.work_location_id))'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = kiosk_device.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(kiosk_device.org_id, kiosk_device.work_location_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS kiosk_device_delete ON ludy_hr.kiosk_device';
  EXECUTE
    'CREATE POLICY kiosk_device_delete ON ludy_hr.kiosk_device AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 4. ludy_hr.kiosk_offline_punch (Tenant SELECT/UPDATE, INSERT closed to tenant)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.kiosk_offline_punch (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  kiosk_device_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  client_punch_id text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(client_punch_id)) BETWEEN 1 AND 128),
  punch_kind text NOT NULL CHECK (punch_kind IN ('check_in', 'check_out')),
  device_recorded_at timestamptz NOT NULL,
  server_received_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  clock_skew_seconds integer NOT NULL DEFAULT 0,
  pin_verified boolean NOT NULL DEFAULT false,
  review_status text NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending', 'approved', 'rejected')),
  reviewed_by uuid,
  reviewed_at timestamptz,
  review_note text CHECK (review_note IS NULL OR pg_catalog.length(pg_catalog.btrim(review_note)) BETWEEN 1 AND 500),
  attendance_log_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT kiosk_offline_punch_idempotent_uq UNIQUE (org_id, kiosk_device_id, client_punch_id),
  CONSTRAINT kiosk_offline_punch_entity_fk
    FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT kiosk_offline_punch_device_fk
    FOREIGN KEY (org_id, legal_entity_id, kiosk_device_id)
    REFERENCES ludy_hr.kiosk_device (org_id, legal_entity_id, id) ON DELETE CASCADE,
  CONSTRAINT kiosk_offline_punch_employee_fk
    FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id) ON DELETE CASCADE,
  CONSTRAINT kiosk_offline_punch_attendance_fk
    FOREIGN KEY (org_id, attendance_log_id)
    REFERENCES ludy_hr.attendance_log (org_id, id) ON DELETE SET NULL (attendance_log_id)
);

CREATE INDEX IF NOT EXISTS kiosk_offline_punch_org_status_idx
  ON ludy_hr.kiosk_offline_punch (org_id, legal_entity_id, review_status, server_received_at DESC);

CREATE INDEX IF NOT EXISTS kiosk_offline_punch_org_employee_idx
  ON ludy_hr.kiosk_offline_punch (org_id, employee_id, device_recorded_at DESC);

CREATE INDEX IF NOT EXISTS kiosk_offline_punch_device_fk_idx
  ON ludy_hr.kiosk_offline_punch (org_id, legal_entity_id, kiosk_device_id);

CREATE INDEX IF NOT EXISTS kiosk_offline_punch_employee_fk_idx
  ON ludy_hr.kiosk_offline_punch (org_id, legal_entity_id, employee_id);

CREATE INDEX IF NOT EXISTS kiosk_offline_punch_attendance_fk_idx
  ON ludy_hr.kiosk_offline_punch (org_id, attendance_log_id)
  WHERE attendance_log_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS kiosk_offline_punch_entity_idx
  ON ludy_hr.kiosk_offline_punch (legal_entity_id, org_id);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.kiosk_offline_punch;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.kiosk_offline_punch
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.kiosk_offline_punch ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.kiosk_offline_punch_update_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF ludy_kernel.ctx_actor_type() IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF NEW.attendance_log_id IS NOT NULL
     AND NEW.attendance_log_id IS DISTINCT FROM OLD.attendance_log_id THEN
    IF NOT EXISTS (
      SELECT 1
        FROM ludy_hr.attendance_log a
       WHERE a.org_id = NEW.org_id
         AND a.legal_entity_id = NEW.legal_entity_id
         AND a.employee_id = NEW.employee_id
         AND a.id = NEW.attendance_log_id
    ) THEN
      RAISE EXCEPTION 'kiosk offline punch attendance link must belong to the same org, legal entity, and employee'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_hr.kiosk_offline_punch_update_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.kiosk_offline_punch_update_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_kiosk_offline_punch_update_guard ON ludy_hr.kiosk_offline_punch;
CREATE TRIGGER z_kiosk_offline_punch_update_guard
  BEFORE UPDATE ON ludy_hr.kiosk_offline_punch
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.kiosk_offline_punch_update_guard();
ALTER TABLE ludy_hr.kiosk_offline_punch ENABLE ALWAYS TRIGGER z_kiosk_offline_punch_update_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.kiosk_offline_punch');
SELECT ludy_kernel.agent_write_guard_install('ludy_hr.kiosk_offline_punch');
REVOKE ALL ON TABLE ludy_hr.kiosk_offline_punch FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.kiosk_offline_punch FROM %I', v_role);
  END LOOP;
END $$;

GRANT SELECT ON TABLE ludy_hr.kiosk_offline_punch TO ludy_tenant;
GRANT UPDATE (review_status, reviewed_by, reviewed_at, review_note, attendance_log_id, updated_at)
  ON TABLE ludy_hr.kiosk_offline_punch TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.kiosk_offline_punch';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.kiosk_offline_punch AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.kiosk_offline_punch';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.kiosk_offline_punch AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.kiosk_offline_punch';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.kiosk_offline_punch AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';

  EXECUTE 'DROP POLICY IF EXISTS kiosk_offline_punch_select ON ludy_hr.kiosk_offline_punch';
  EXECUTE
    'CREATE POLICY kiosk_offline_punch_select ON ludy_hr.kiosk_offline_punch AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = kiosk_offline_punch.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR EXISTS (SELECT 1 FROM ludy_hr.kiosk_device d WHERE d.org_id = kiosk_offline_punch.org_id AND d.id = kiosk_offline_punch.kiosk_device_id AND d.work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(d.org_id, d.work_location_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS kiosk_offline_punch_insert ON ludy_hr.kiosk_offline_punch';
  EXECUTE
    'CREATE POLICY kiosk_offline_punch_insert ON ludy_hr.kiosk_offline_punch AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK (false)';

  EXECUTE 'DROP POLICY IF EXISTS kiosk_offline_punch_update ON ludy_hr.kiosk_offline_punch';
  EXECUTE
    'CREATE POLICY kiosk_offline_punch_update ON ludy_hr.kiosk_offline_punch AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = kiosk_offline_punch.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR EXISTS (SELECT 1 FROM ludy_hr.kiosk_device d WHERE d.org_id = kiosk_offline_punch.org_id AND d.id = kiosk_offline_punch.kiosk_device_id AND d.work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(d.org_id, d.work_location_id))'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = kiosk_offline_punch.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR EXISTS (SELECT 1 FROM ludy_hr.kiosk_device d WHERE d.org_id = kiosk_offline_punch.org_id AND d.id = kiosk_offline_punch.kiosk_device_id AND d.work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(d.org_id, d.work_location_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS kiosk_offline_punch_delete ON ludy_hr.kiosk_offline_punch';
  EXECUTE
    'CREATE POLICY kiosk_offline_punch_delete ON ludy_hr.kiosk_offline_punch AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 5. Additive columns, constraints, and guard updates on ludy_hr.attendance_log
-- ============================================================================
ALTER TABLE ludy_hr.attendance_log
  ADD COLUMN IF NOT EXISTS kiosk_device_id uuid,
  ADD COLUMN IF NOT EXISTS offline_queued boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS qr_mode text CHECK (qr_mode IS NULL OR qr_mode IN ('static', 'rotating'));

DO $$
DECLARE
  v_conname name;
BEGIN
  FOR v_conname IN
    SELECT c.conname
      FROM pg_catalog.pg_constraint c
     WHERE c.conrelid = 'ludy_hr.attendance_log'::regclass
       AND c.contype = 'c'
       AND c.conname <> 'attendance_log_check_in_method_chk'
       AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%check_in_method%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE ludy_hr.attendance_log DROP CONSTRAINT IF EXISTS %I', v_conname);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'attendance_log_check_in_method_chk'
       AND conrelid = 'ludy_hr.attendance_log'::regclass
  ) THEN
    ALTER TABLE ludy_hr.attendance_log
      ADD CONSTRAINT attendance_log_check_in_method_chk
      CHECK (check_in_method IN ('web', 'qr', 'manual', 'kiosk_pin'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'attendance_log_kiosk_device_fk'
       AND conrelid = 'ludy_hr.attendance_log'::regclass
  ) THEN
    ALTER TABLE ludy_hr.attendance_log
      ADD CONSTRAINT attendance_log_kiosk_device_fk
      FOREIGN KEY (org_id, legal_entity_id, kiosk_device_id)
      REFERENCES ludy_hr.kiosk_device (org_id, legal_entity_id, id) ON DELETE SET NULL (kiosk_device_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS attendance_log_org_kiosk_device_idx
  ON ludy_hr.attendance_log (org_id, legal_entity_id, kiosk_device_id)
  WHERE kiosk_device_id IS NOT NULL;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS hr_attendance_log_update ON ludy_hr.attendance_log';
  EXECUTE
    'CREATE POLICY hr_attendance_log_update ON ludy_hr.attendance_log AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ('
    '  (SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS ('
    '    SELECT 1 FROM ludy_kernel.tenant_member m '
    '    WHERE m.org_id = attendance_log.org_id '
    '      AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) '
    '      AND (m.role IN (''owner'', ''admin'') OR (m.role <> ''viewer'' AND ludy_hr.is_active_self_employee(attendance_log.org_id, attendance_log.employee_id)))'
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
    '        )'
    '      )'
    '  )'
    ')';
END $$;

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
REVOKE ALL ON FUNCTION ludy_hr.attendance_log_update_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- ============================================================================
-- 6. Sealed tenant SECURITY DEFINER functions (8 EXEMPT definers, ludy_tenant)
-- ============================================================================

-- 6.1 ludy_hr.rotating_qr_get_or_create
CREATE OR REPLACE FUNCTION ludy_hr.rotating_qr_get_or_create(
  p_org_id uuid,
  p_legal_entity_id uuid,
  p_work_location_id uuid,
  p_rotation_seconds integer
)
RETURNS TABLE(
  secret_id uuid,
  work_location_id uuid,
  rotation_seconds integer,
  token text,
  expires_at timestamptz,
  step bigint
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_is_admin boolean := false;
  v_rot integer := COALESCE(p_rotation_seconds, 30);
  v_row record;
  v_key bytea;
  v_step bigint;
  v_mac text;
  v_lock_key text;
BEGIN
  IF ludy_kernel.ctx_actor_type() <> 'user'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id
     OR p_legal_entity_id IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NOT (
    '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    OR p_legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF v_rot NOT IN (30, 45, 60) THEN
    RAISE EXCEPTION 'HR_ROTATING_QR_INVALID_ROTATION' USING ERRCODE = '22023';
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = p_org_id
       AND m.user_id = ludy_kernel.ctx_user_id()
       AND m.role IN ('owner', 'admin')
  ) INTO v_is_admin;

  IF NOT v_is_admin THEN
    IF p_work_location_id IS NULL
       OR NOT ludy_hr.is_active_location_manager(p_org_id, p_work_location_id) THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.legal_entity le
     WHERE le.org_id = p_org_id AND le.id = p_legal_entity_id
  ) THEN
    RAISE EXCEPTION 'LEGAL_ENTITY_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF p_work_location_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM ludy_hr.work_location wl
       WHERE wl.org_id = p_org_id
         AND wl.legal_entity_id = p_legal_entity_id
         AND wl.id = p_work_location_id
         AND wl.archived_at IS NULL
    ) THEN
      RAISE EXCEPTION 'HR_WORK_LOCATION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  v_lock_key := 'hr_branch_qr:' || p_org_id::text || ':' || p_legal_entity_id::text || ':' || COALESCE(p_work_location_id::text, 'default');
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_lock_key, 0));

  SELECT s.id, s.work_location_id, s.rotation_seconds, s.hmac_key
    INTO v_row
    FROM ludy_hr.branch_qr_secret s
   WHERE s.org_id = p_org_id
     AND s.legal_entity_id = p_legal_entity_id
     AND s.work_location_id IS NOT DISTINCT FROM p_work_location_id
     AND s.active = true
   LIMIT 1;

  IF NOT FOUND THEN
    v_key := pg_catalog.sha256(
      pg_catalog.convert_to(
        pg_catalog.gen_random_uuid()::text || ':' || pg_catalog.gen_random_uuid()::text || ':' || pg_catalog.gen_random_uuid()::text,
        'UTF8'
      )
    );
    INSERT INTO ludy_hr.branch_qr_secret (
      org_id, legal_entity_id, work_location_id, hmac_key, rotation_seconds, active, created_by
    ) VALUES (
      p_org_id, p_legal_entity_id, p_work_location_id, v_key, v_rot, true, ludy_kernel.ctx_user_id()
    )
    RETURNING id, ludy_hr.branch_qr_secret.work_location_id, ludy_hr.branch_qr_secret.rotation_seconds, hmac_key
    INTO v_row;
  ELSIF p_rotation_seconds IS NOT NULL AND v_row.rotation_seconds IS DISTINCT FROM p_rotation_seconds THEN
    RAISE EXCEPTION 'HR_ROTATING_QR_INTERVAL_MISMATCH' USING ERRCODE = '22023';
  END IF;

  v_step := pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.now()) / v_row.rotation_seconds)::bigint;
  v_mac := pg_catalog.left(
    pg_catalog.encode(
      ludy_hr.pulse_hmac_sha256(
        v_row.hmac_key,
        'lqr1:' || p_org_id::text || ':' || p_legal_entity_id::text || ':' || COALESCE(v_row.work_location_id::text, '') || ':' || v_row.id::text || ':' || v_step::text
      ),
      'hex'
    ),
    32
  );

  secret_id := v_row.id;
  work_location_id := v_row.work_location_id;
  rotation_seconds := v_row.rotation_seconds;
  token := 'lqr1.' || v_row.id::text || '.' || v_step::text || '.' || v_mac;
  expires_at := pg_catalog.to_timestamp((v_step + 1) * v_row.rotation_seconds);
  step := v_step;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION ludy_hr.rotating_qr_get_or_create(uuid, uuid, uuid, integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.rotating_qr_get_or_create(uuid, uuid, uuid, integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.rotating_qr_get_or_create(uuid, uuid, uuid, integer) TO ludy_tenant;

-- 6.2 ludy_hr.rotating_qr_rotate
CREATE OR REPLACE FUNCTION ludy_hr.rotating_qr_rotate(
  p_org_id uuid,
  p_legal_entity_id uuid,
  p_work_location_id uuid,
  p_rotation_seconds integer
)
RETURNS TABLE(
  secret_id uuid,
  work_location_id uuid,
  rotation_seconds integer,
  token text,
  expires_at timestamptz,
  step bigint,
  rotated_at timestamptz
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_is_admin boolean := false;
  v_rot integer := COALESCE(p_rotation_seconds, 30);
  v_key bytea;
  v_row record;
  v_step bigint;
  v_mac text;
  v_lock_key text;
BEGIN
  IF ludy_kernel.ctx_actor_type() <> 'user'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id
     OR p_legal_entity_id IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NOT (
    '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    OR p_legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF v_rot NOT IN (30, 45, 60) THEN
    RAISE EXCEPTION 'HR_ROTATING_QR_INVALID_ROTATION' USING ERRCODE = '22023';
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = p_org_id
       AND m.user_id = ludy_kernel.ctx_user_id()
       AND m.role IN ('owner', 'admin')
  ) INTO v_is_admin;

  IF NOT v_is_admin THEN
    IF p_work_location_id IS NULL
       OR NOT ludy_hr.is_active_location_manager(p_org_id, p_work_location_id) THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.legal_entity le
     WHERE le.org_id = p_org_id AND le.id = p_legal_entity_id
  ) THEN
    RAISE EXCEPTION 'LEGAL_ENTITY_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF p_work_location_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM ludy_hr.work_location wl
       WHERE wl.org_id = p_org_id
         AND wl.legal_entity_id = p_legal_entity_id
         AND wl.id = p_work_location_id
         AND wl.archived_at IS NULL
    ) THEN
      RAISE EXCEPTION 'HR_WORK_LOCATION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  v_lock_key := 'hr_branch_qr:' || p_org_id::text || ':' || p_legal_entity_id::text || ':' || COALESCE(p_work_location_id::text, 'default');
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_lock_key, 0));

  UPDATE ludy_hr.branch_qr_secret s
     SET active = false,
         updated_at = pg_catalog.now()
   WHERE s.org_id = p_org_id
     AND s.legal_entity_id = p_legal_entity_id
     AND s.work_location_id IS NOT DISTINCT FROM p_work_location_id
     AND s.active = true;

  v_key := pg_catalog.sha256(
    pg_catalog.convert_to(
      pg_catalog.gen_random_uuid()::text || ':' || pg_catalog.gen_random_uuid()::text || ':' || pg_catalog.gen_random_uuid()::text,
      'UTF8'
    )
  );

  INSERT INTO ludy_hr.branch_qr_secret (
    org_id, legal_entity_id, work_location_id, hmac_key, rotation_seconds, active, created_by
  ) VALUES (
    p_org_id, p_legal_entity_id, p_work_location_id, v_key, v_rot, true, ludy_kernel.ctx_user_id()
  )
  RETURNING id, ludy_hr.branch_qr_secret.work_location_id, ludy_hr.branch_qr_secret.rotation_seconds, hmac_key, created_at
  INTO v_row;

  v_step := pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.now()) / v_row.rotation_seconds)::bigint;
  v_mac := pg_catalog.left(
    pg_catalog.encode(
      ludy_hr.pulse_hmac_sha256(
        v_row.hmac_key,
        'lqr1:' || p_org_id::text || ':' || p_legal_entity_id::text || ':' || COALESCE(v_row.work_location_id::text, '') || ':' || v_row.id::text || ':' || v_step::text
      ),
      'hex'
    ),
    32
  );

  secret_id := v_row.id;
  work_location_id := v_row.work_location_id;
  rotation_seconds := v_row.rotation_seconds;
  token := 'lqr1.' || v_row.id::text || '.' || v_step::text || '.' || v_mac;
  expires_at := pg_catalog.to_timestamp((v_step + 1) * v_row.rotation_seconds);
  step := v_step;
  rotated_at := v_row.created_at;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION ludy_hr.rotating_qr_rotate(uuid, uuid, uuid, integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.rotating_qr_rotate(uuid, uuid, uuid, integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.rotating_qr_rotate(uuid, uuid, uuid, integer) TO ludy_tenant;

-- 6.3 ludy_hr.verify_rotating_attendance_qr
CREATE OR REPLACE FUNCTION ludy_hr.verify_rotating_attendance_qr(
  p_org_id uuid,
  p_legal_entity_id uuid,
  p_token text
)
RETURNS TABLE(
  valid boolean,
  work_location_id uuid,
  secret_id uuid
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_parts text[];
  v_secret_id uuid;
  v_step bigint;
  v_presented_mac text;
  v_row record;
  v_now_step bigint;
  v_expected_mac text;
  v_presented_bytes bytea;
  v_expected_bytes bytea;
  v_diff integer := 0;
  v_i integer;
BEGIN
  PERFORM pg_catalog.set_config('ludy_hr.qr_verified_rotating', '', true);

  IF ludy_kernel.ctx_actor_type() <> 'user'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id
     OR p_legal_entity_id IS NULL
     OR p_token IS NULL THEN
    valid := false;
    work_location_id := NULL;
    secret_id := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  IF NOT (
    '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    OR p_legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
  ) THEN
    valid := false;
    work_location_id := NULL;
    secret_id := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = p_org_id
       AND m.user_id = ludy_kernel.ctx_user_id()
       AND m.role <> 'viewer'
  ) THEN
    valid := false;
    work_location_id := NULL;
    secret_id := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = p_org_id
       AND e.legal_entity_id = p_legal_entity_id
       AND e.user_id = ludy_kernel.ctx_user_id()
       AND e.erased_at IS NULL
       AND e.status = 'active'
  ) THEN
    valid := false;
    work_location_id := NULL;
    secret_id := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  IF pg_catalog.btrim(p_token) !~ '^lqr1\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[0-9]{1,18}\.[0-9a-f]{32}$' THEN
    valid := false;
    work_location_id := NULL;
    secret_id := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  v_parts := pg_catalog.string_to_array(pg_catalog.btrim(p_token), '.');
  v_secret_id := v_parts[2]::uuid;
  v_step := v_parts[3]::bigint;
  v_presented_mac := v_parts[4];

  SELECT s.id, s.work_location_id, s.hmac_key, s.rotation_seconds
    INTO v_row
    FROM ludy_hr.branch_qr_secret s
    LEFT JOIN ludy_hr.work_location wl
      ON wl.org_id = s.org_id AND wl.legal_entity_id = s.legal_entity_id AND wl.id = s.work_location_id
   WHERE s.org_id = p_org_id
     AND s.legal_entity_id = p_legal_entity_id
     AND s.id = v_secret_id
     AND s.active = true
     AND (s.work_location_id IS NULL OR wl.archived_at IS NULL);

  IF NOT FOUND THEN
    valid := false;
    work_location_id := NULL;
    secret_id := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  v_now_step := pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.now()) / v_row.rotation_seconds)::bigint;
  IF pg_catalog.abs(v_step - v_now_step) > 1 THEN
    valid := false;
    work_location_id := NULL;
    secret_id := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  v_expected_mac := pg_catalog.left(
    pg_catalog.encode(
      ludy_hr.pulse_hmac_sha256(
        v_row.hmac_key,
        'lqr1:' || p_org_id::text || ':' || p_legal_entity_id::text || ':' || COALESCE(v_row.work_location_id::text, '') || ':' || v_row.id::text || ':' || v_step::text
      ),
      'hex'
    ),
    32
  );

  v_presented_bytes := pg_catalog.decode(v_presented_mac, 'hex');
  v_expected_bytes := pg_catalog.decode(v_expected_mac, 'hex');
  v_diff := 0;
  FOR v_i IN 0..15 LOOP
    v_diff := v_diff | (pg_catalog.get_byte(v_presented_bytes, v_i) # pg_catalog.get_byte(v_expected_bytes, v_i));
  END LOOP;

  IF v_diff = 0 THEN
    PERFORM pg_catalog.set_config(
      'ludy_hr.qr_verified_rotating',
      pg_catalog.jsonb_build_object(
        'org_id', p_org_id,
        'legal_entity_id', p_legal_entity_id,
        'secret_id', v_row.id,
        'work_location_id', v_row.work_location_id
      )::text,
      true
    );
    valid := true;
    work_location_id := v_row.work_location_id;
    secret_id := v_row.id;
    RETURN NEXT;
    RETURN;
  END IF;

  valid := false;
  work_location_id := NULL;
  secret_id := NULL;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION ludy_hr.verify_rotating_attendance_qr(uuid, uuid, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.verify_rotating_attendance_qr(uuid, uuid, text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.verify_rotating_attendance_qr(uuid, uuid, text) TO ludy_tenant;

-- 6.4 ludy_hr.kiosk_pin_list_meta
CREATE OR REPLACE FUNCTION ludy_hr.kiosk_pin_list_meta(
  p_org_id uuid,
  p_legal_entity_id uuid
)
RETURNS TABLE(
  employee_id uuid,
  display_name text,
  home_location_id uuid,
  has_pin boolean,
  kiosk_code text,
  failed_attempts integer,
  locked_until timestamptz,
  updated_at timestamptz,
  kiosk_enabled boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_role text;
  v_uid uuid;
  v_is_admin boolean := false;
  v_is_branch_mgr boolean := false;
  v_kiosk_enabled boolean := false;
BEGIN
  IF ludy_kernel.ctx_actor_type() <> 'user'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id
     OR p_legal_entity_id IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NOT (
    '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    OR p_legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  v_uid := ludy_kernel.ctx_user_id();
  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = p_org_id AND m.user_id = v_uid;

  IF NOT FOUND OR v_role = 'viewer' THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_hr.kiosk_device kd
     WHERE kd.org_id = p_org_id
       AND kd.legal_entity_id = p_legal_entity_id
       AND kd.status = 'active'
       AND kd.pin_enabled = true
  ) INTO v_kiosk_enabled;

  v_is_admin := v_role IN ('owner', 'admin');

  IF v_is_admin THEN
    RETURN QUERY
      SELECT
        e.id AS employee_id,
        e.display_name,
        e.home_location_id,
        (p.id IS NOT NULL) AS has_pin,
        p.kiosk_code,
        COALESCE(p.failed_attempts, 0) AS failed_attempts,
        p.locked_until,
        p.updated_at,
        v_kiosk_enabled AS kiosk_enabled
      FROM ludy_hr.payroll_employee e
      LEFT JOIN ludy_hr.employee_kiosk_pin p
        ON p.org_id = e.org_id
       AND p.legal_entity_id = e.legal_entity_id
       AND p.employee_id = e.id
      WHERE e.org_id = p_org_id
        AND e.legal_entity_id = p_legal_entity_id
        AND e.erased_at IS NULL
        AND (e.status = 'active' OR p.id IS NOT NULL)
      ORDER BY e.display_name ASC, e.id ASC;
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_hr.work_location wl
     WHERE wl.org_id = p_org_id
       AND wl.legal_entity_id = p_legal_entity_id
       AND wl.manager_user_id = v_uid
       AND wl.archived_at IS NULL
  ) INTO v_is_branch_mgr;

  IF v_is_branch_mgr THEN
    RETURN QUERY
      SELECT
        e.id AS employee_id,
        e.display_name,
        e.home_location_id,
        (p.id IS NOT NULL) AS has_pin,
        p.kiosk_code,
        COALESCE(p.failed_attempts, 0) AS failed_attempts,
        p.locked_until,
        p.updated_at,
        v_kiosk_enabled AS kiosk_enabled
      FROM ludy_hr.payroll_employee e
      LEFT JOIN ludy_hr.employee_kiosk_pin p
        ON p.org_id = e.org_id
       AND p.legal_entity_id = e.legal_entity_id
       AND p.employee_id = e.id
      WHERE e.org_id = p_org_id
        AND e.legal_entity_id = p_legal_entity_id
        AND e.erased_at IS NULL
        AND (e.status = 'active' OR p.id IS NOT NULL)
        AND (
          e.user_id = v_uid
          OR (e.home_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(p_org_id, e.home_location_id))
        )
      ORDER BY e.display_name ASC, e.id ASC;
    RETURN;
  END IF;

  RETURN QUERY
    SELECT
      e.id AS employee_id,
      e.display_name,
      e.home_location_id,
      (p.id IS NOT NULL) AS has_pin,
      p.kiosk_code,
      COALESCE(p.failed_attempts, 0) AS failed_attempts,
      p.locked_until,
      p.updated_at,
      v_kiosk_enabled AS kiosk_enabled
    FROM ludy_hr.payroll_employee e
    LEFT JOIN ludy_hr.employee_kiosk_pin p
      ON p.org_id = e.org_id
     AND p.legal_entity_id = e.legal_entity_id
     AND p.employee_id = e.id
    WHERE e.org_id = p_org_id
      AND e.legal_entity_id = p_legal_entity_id
      AND e.user_id = v_uid
      AND e.erased_at IS NULL;
END;
$$;
REVOKE ALL ON FUNCTION ludy_hr.kiosk_pin_list_meta(uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.kiosk_pin_list_meta(uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.kiosk_pin_list_meta(uuid, uuid) TO ludy_tenant;

-- 6.5 ludy_hr.kiosk_pin_upsert
CREATE OR REPLACE FUNCTION ludy_hr.kiosk_pin_upsert(
  p_org_id uuid,
  p_legal_entity_id uuid,
  p_employee_id uuid,
  p_kiosk_code text,
  p_pin_salt bytea,
  p_pin_hash text
)
RETURNS TABLE(
  employee_id uuid,
  kiosk_code text,
  updated_at timestamptz
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_uid uuid;
  v_role text;
  v_emp record;
  v_code text;
  v_saved record;
BEGIN
  IF ludy_kernel.ctx_actor_type() <> 'user'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id
     OR p_legal_entity_id IS NULL
     OR p_employee_id IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NOT (
    '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    OR p_legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  v_uid := ludy_kernel.ctx_user_id();
  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = p_org_id AND m.user_id = v_uid;

  IF NOT FOUND OR v_role = 'viewer' THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT e.id, e.user_id, e.home_location_id, e.status, e.erased_at
    INTO v_emp
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = p_org_id
     AND e.legal_entity_id = p_legal_entity_id
     AND e.id = p_employee_id;

  IF NOT FOUND THEN
    IF v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RAISE EXCEPTION 'HR_EMPLOYEE_NOT_ACTIVE' USING ERRCODE = 'P0002';
  END IF;

  IF v_role NOT IN ('owner', 'admin') THEN
    IF v_emp.user_id IS DISTINCT FROM v_uid
       AND NOT (v_emp.home_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(p_org_id, v_emp.home_location_id)) THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF v_emp.erased_at IS NOT NULL OR v_emp.status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'HR_EMPLOYEE_NOT_ACTIVE' USING ERRCODE = 'P0002';
  END IF;

  v_code := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_kiosk_code, '')));
  IF v_code !~ '^[A-Z0-9_-]{2,24}$' THEN
    RAISE EXCEPTION 'HR_KIOSK_CODE_INVALID' USING ERRCODE = '22023';
  END IF;

  IF p_pin_salt IS NULL OR pg_catalog.octet_length(p_pin_salt) <> 16
     OR p_pin_hash IS NULL OR p_pin_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'HR_KIOSK_PIN_HASH_INVALID' USING ERRCODE = '22023';
  END IF;

  INSERT INTO ludy_hr.employee_kiosk_pin (
    org_id, legal_entity_id, employee_id, kiosk_code, pin_salt, pin_hash,
    failed_attempts, pending_attempts, pending_claimed_at, lockout_count, locked_until, updated_by, updated_at
  ) VALUES (
    p_org_id, p_legal_entity_id, p_employee_id, v_code, p_pin_salt, p_pin_hash,
    0, 0, NULL, 0, NULL, v_uid, pg_catalog.now()
  )
  ON CONFLICT ON CONSTRAINT employee_kiosk_pin_employee_uq DO UPDATE
    SET kiosk_code = EXCLUDED.kiosk_code,
        pin_salt = EXCLUDED.pin_salt,
        pin_hash = EXCLUDED.pin_hash,
        failed_attempts = 0,
        pending_attempts = 0,
        pending_claimed_at = NULL,
        lockout_count = 0,
        locked_until = NULL,
        updated_by = v_uid,
        updated_at = pg_catalog.now()
  RETURNING ludy_hr.employee_kiosk_pin.employee_id, ludy_hr.employee_kiosk_pin.kiosk_code, ludy_hr.employee_kiosk_pin.updated_at
  INTO v_saved;

  employee_id := v_saved.employee_id;
  kiosk_code := v_saved.kiosk_code;
  updated_at := v_saved.updated_at;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION ludy_hr.kiosk_pin_upsert(uuid, uuid, uuid, text, bytea, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.kiosk_pin_upsert(uuid, uuid, uuid, text, bytea, text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.kiosk_pin_upsert(uuid, uuid, uuid, text, bytea, text) TO ludy_tenant;

-- 6.6 ludy_hr.kiosk_pin_clear
CREATE OR REPLACE FUNCTION ludy_hr.kiosk_pin_clear(
  p_org_id uuid,
  p_legal_entity_id uuid,
  p_employee_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_uid uuid;
  v_role text;
  v_emp record;
BEGIN
  IF ludy_kernel.ctx_actor_type() <> 'user'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id
     OR p_legal_entity_id IS NULL
     OR p_employee_id IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NOT (
    '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    OR p_legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  v_uid := ludy_kernel.ctx_user_id();
  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = p_org_id AND m.user_id = v_uid;

  IF NOT FOUND OR v_role = 'viewer' THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT e.id, e.home_location_id, e.erased_at
    INTO v_emp
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = p_org_id
     AND e.legal_entity_id = p_legal_entity_id
     AND e.id = p_employee_id;

  IF NOT FOUND THEN
    IF v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN false;
  END IF;

  IF v_role NOT IN ('owner', 'admin') THEN
    IF v_emp.erased_at IS NOT NULL
       OR v_emp.home_location_id IS NULL
       OR NOT ludy_hr.is_active_location_manager(p_org_id, v_emp.home_location_id) THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  DELETE FROM ludy_hr.employee_kiosk_pin p
   WHERE p.org_id = p_org_id
     AND p.legal_entity_id = p_legal_entity_id
     AND p.employee_id = p_employee_id;

  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION ludy_hr.kiosk_pin_clear(uuid, uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.kiosk_pin_clear(uuid, uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.kiosk_pin_clear(uuid, uuid, uuid) TO ludy_tenant;

-- 6.7 ludy_hr.kiosk_pin_unlock
CREATE OR REPLACE FUNCTION ludy_hr.kiosk_pin_unlock(
  p_org_id uuid,
  p_legal_entity_id uuid,
  p_employee_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_uid uuid;
  v_role text;
  v_emp record;
BEGIN
  IF ludy_kernel.ctx_actor_type() <> 'user'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id
     OR p_legal_entity_id IS NULL
     OR p_employee_id IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NOT (
    '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    OR p_legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  v_uid := ludy_kernel.ctx_user_id();
  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = p_org_id AND m.user_id = v_uid;

  IF NOT FOUND OR v_role = 'viewer' THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT e.id, e.home_location_id, e.status, e.erased_at
    INTO v_emp
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = p_org_id
     AND e.legal_entity_id = p_legal_entity_id
     AND e.id = p_employee_id;

  IF NOT FOUND THEN
    IF v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RAISE EXCEPTION 'HR_EMPLOYEE_NOT_ACTIVE' USING ERRCODE = 'P0002';
  END IF;

  IF v_role NOT IN ('owner', 'admin') THEN
    IF v_emp.home_location_id IS NULL
       OR NOT ludy_hr.is_active_location_manager(p_org_id, v_emp.home_location_id) THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF v_emp.erased_at IS NOT NULL OR v_emp.status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'HR_EMPLOYEE_NOT_ACTIVE' USING ERRCODE = 'P0002';
  END IF;

  UPDATE ludy_hr.employee_kiosk_pin p
     SET failed_attempts = 0,
         pending_attempts = 0,
         pending_claimed_at = NULL,
         lockout_count = 0,
         locked_until = NULL,
         updated_by = v_uid,
         updated_at = pg_catalog.now()
   WHERE p.org_id = p_org_id
     AND p.legal_entity_id = p_legal_entity_id
     AND p.employee_id = p_employee_id;

  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION ludy_hr.kiosk_pin_unlock(uuid, uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.kiosk_pin_unlock(uuid, uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.kiosk_pin_unlock(uuid, uuid, uuid) TO ludy_tenant;

-- 6.8 ludy_hr.kiosk_pin_anomaly_stats
CREATE OR REPLACE FUNCTION ludy_hr.kiosk_pin_anomaly_stats(
  p_org_id uuid,
  p_legal_entity_id uuid,
  p_from_date date,
  p_to_date date
)
RETURNS TABLE(
  locked_count integer,
  elevated_failure_count integer,
  total_failed_attempts integer,
  offline_pending_count integer,
  offline_high_skew_count integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_uid uuid;
  v_role text;
  v_is_admin boolean := false;
  v_is_branch_mgr boolean := false;
  v_from date := COALESCE(p_from_date, ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 7));
  v_to date := COALESCE(p_to_date, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date);
BEGIN
  IF ludy_kernel.ctx_actor_type() <> 'user'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id
     OR p_legal_entity_id IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NOT (
    '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    OR p_legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  v_uid := ludy_kernel.ctx_user_id();
  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = p_org_id AND m.user_id = v_uid;

  IF NOT FOUND OR v_role = 'viewer' THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  v_is_admin := v_role IN ('owner', 'admin');
  IF NOT v_is_admin THEN
    SELECT EXISTS (
      SELECT 1
        FROM ludy_hr.work_location wl
       WHERE wl.org_id = p_org_id
         AND wl.legal_entity_id = p_legal_entity_id
         AND wl.manager_user_id = v_uid
         AND wl.archived_at IS NULL
    ) INTO v_is_branch_mgr;
    IF NOT v_is_branch_mgr THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT
    COALESCE(pg_catalog.count(*) FILTER (WHERE p.locked_until IS NOT NULL AND p.locked_until > pg_catalog.now()), 0)::integer,
    COALESCE(pg_catalog.count(*) FILTER (WHERE p.failed_attempts >= 3), 0)::integer,
    COALESCE(pg_catalog.sum(p.failed_attempts), 0)::integer
  INTO locked_count, elevated_failure_count, total_failed_attempts
  FROM ludy_hr.employee_kiosk_pin p
  JOIN ludy_hr.payroll_employee e
    ON e.org_id = p.org_id
   AND e.legal_entity_id = p.legal_entity_id
   AND e.id = p.employee_id
  WHERE p.org_id = p_org_id
    AND p.legal_entity_id = p_legal_entity_id
    AND e.erased_at IS NULL
    AND (
      v_is_admin
      OR (e.home_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(p_org_id, e.home_location_id))
    );

  SELECT
    COALESCE(pg_catalog.count(*) FILTER (WHERE op.review_status = 'pending'), 0)::integer,
    COALESCE(pg_catalog.count(*) FILTER (WHERE pg_catalog.abs(op.clock_skew_seconds) > 300), 0)::integer
  INTO offline_pending_count, offline_high_skew_count
  FROM ludy_hr.kiosk_offline_punch op
  JOIN ludy_hr.kiosk_device d
    ON d.org_id = op.org_id
   AND d.legal_entity_id = op.legal_entity_id
   AND d.id = op.kiosk_device_id
  WHERE op.org_id = p_org_id
    AND op.legal_entity_id = p_legal_entity_id
    AND (op.device_recorded_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date BETWEEN v_from AND v_to
    AND (
      v_is_admin
      OR (d.work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(p_org_id, d.work_location_id))
    );

  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION ludy_hr.kiosk_pin_anomaly_stats(uuid, uuid, date, date) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.kiosk_pin_anomaly_stats(uuid, uuid, date, date) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.kiosk_pin_anomaly_stats(uuid, uuid, date, date) TO ludy_tenant;

-- ============================================================================
-- 7. Public Kiosk SECURITY DEFINER functions (7 ludy_app-executable definers)
--    Every definer enforces ludy_kernel.org_app_on(<alias>.org_id, 'hr') and
--    tenant active status directly in SQL.
-- ============================================================================

-- 7.1 ludy_hr.public_kiosk_resolve_device
CREATE OR REPLACE FUNCTION ludy_hr.public_kiosk_resolve_device(
  p_token_sha256 text
)
RETURNS TABLE(
  org_id uuid,
  org_name text,
  device_id uuid,
  legal_entity_id uuid,
  work_location_id uuid,
  work_location_code text,
  work_location_name text,
  device_name text,
  pin_enabled boolean,
  qr_enabled boolean,
  rotation_seconds integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;

  RETURN QUERY
    SELECT
      d.org_id,
      t.name AS org_name,
      d.id AS device_id,
      d.legal_entity_id,
      d.work_location_id,
      wl.code AS work_location_code,
      wl.name AS work_location_name,
      d.device_name,
      d.pin_enabled,
      d.qr_enabled,
      COALESCE(s.rotation_seconds, 30) AS rotation_seconds
    FROM ludy_hr.kiosk_device d
    JOIN ludy_kernel.tenant t
      ON t.org_id = d.org_id
    LEFT JOIN ludy_hr.work_location wl
      ON wl.org_id = d.org_id
     AND wl.legal_entity_id = d.legal_entity_id
     AND wl.id = d.work_location_id
    LEFT JOIN ludy_hr.branch_qr_secret s
      ON s.org_id = d.org_id
     AND s.legal_entity_id = d.legal_entity_id
     AND s.work_location_id IS NOT DISTINCT FROM d.work_location_id
     AND s.active = true
    WHERE d.token_sha256 = p_token_sha256
      AND d.status = 'active'
      AND t.status = 'active'
      AND ludy_kernel.org_app_on(d.org_id, 'hr')
      AND (d.work_location_id IS NULL OR wl.archived_at IS NULL)
    LIMIT 1;
END;
$$;
REVOKE ALL ON FUNCTION ludy_hr.public_kiosk_resolve_device(text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.public_kiosk_resolve_device(text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.public_kiosk_resolve_device(text) TO ludy_app;

-- 7.2 ludy_hr.public_kiosk_touch_device
CREATE OR REPLACE FUNCTION ludy_hr.public_kiosk_touch_device(
  p_org_id uuid,
  p_device_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_org_id IS NULL OR p_device_id IS NULL THEN
    RETURN false;
  END IF;

  UPDATE ludy_hr.kiosk_device d
     SET last_seen_at = pg_catalog.now(),
         updated_at = pg_catalog.now()
    FROM ludy_kernel.tenant t
   WHERE d.org_id = p_org_id
     AND d.id = p_device_id
     AND d.status = 'active'
     AND t.org_id = d.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(d.org_id, 'hr')
     AND (
       d.work_location_id IS NULL
       OR EXISTS (
         SELECT 1
           FROM ludy_hr.work_location wl
          WHERE wl.org_id = d.org_id
            AND wl.legal_entity_id = d.legal_entity_id
            AND wl.id = d.work_location_id
            AND wl.archived_at IS NULL
       )
     );

  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION ludy_hr.public_kiosk_touch_device(uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.public_kiosk_touch_device(uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.public_kiosk_touch_device(uuid, uuid) TO ludy_app;

-- 7.3 ludy_hr.public_kiosk_issue_qr
CREATE OR REPLACE FUNCTION ludy_hr.public_kiosk_issue_qr(
  p_org_id uuid,
  p_device_id uuid
)
RETURNS TABLE(
  secret_id uuid,
  work_location_id uuid,
  rotation_seconds integer,
  token text,
  expires_at timestamptz,
  next_token text,
  next_expires_at timestamptz,
  step bigint
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_dev record;
  v_row record;
  v_key bytea;
  v_step bigint;
  v_mac text;
  v_next_mac text;
  v_lock_key text;
BEGIN
  IF p_org_id IS NULL OR p_device_id IS NULL THEN
    RETURN;
  END IF;

  SELECT d.org_id, d.id, d.legal_entity_id, d.work_location_id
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
     AND d.qr_enabled = true
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(d.org_id, 'hr')
     AND (d.work_location_id IS NULL OR wl.archived_at IS NULL);

  IF NOT FOUND THEN
    RETURN;
  END IF;

  v_lock_key := 'hr_branch_qr:' || v_dev.org_id::text || ':' || v_dev.legal_entity_id::text || ':' || COALESCE(v_dev.work_location_id::text, 'default');
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_lock_key, 0));

  SELECT s.id, s.work_location_id, s.rotation_seconds, s.hmac_key
    INTO v_row
    FROM ludy_hr.branch_qr_secret s
   WHERE s.org_id = v_dev.org_id
     AND s.legal_entity_id = v_dev.legal_entity_id
     AND s.work_location_id IS NOT DISTINCT FROM v_dev.work_location_id
     AND s.active = true
   LIMIT 1;

  IF NOT FOUND THEN
    v_key := pg_catalog.sha256(
      pg_catalog.convert_to(
        pg_catalog.gen_random_uuid()::text || ':' || pg_catalog.gen_random_uuid()::text || ':' || pg_catalog.gen_random_uuid()::text,
        'UTF8'
      )
    );
    INSERT INTO ludy_hr.branch_qr_secret (
      org_id, legal_entity_id, work_location_id, hmac_key, rotation_seconds, active
    ) VALUES (
      v_dev.org_id, v_dev.legal_entity_id, v_dev.work_location_id, v_key, 30, true
    )
    RETURNING id, ludy_hr.branch_qr_secret.work_location_id, ludy_hr.branch_qr_secret.rotation_seconds, hmac_key
    INTO v_row;
  END IF;

  UPDATE ludy_hr.kiosk_device d
     SET last_seen_at = pg_catalog.now(),
         updated_at = pg_catalog.now()
   WHERE d.org_id = v_dev.org_id AND d.id = v_dev.id;

  v_step := pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.now()) / v_row.rotation_seconds)::bigint;
  v_mac := pg_catalog.left(
    pg_catalog.encode(
      ludy_hr.pulse_hmac_sha256(
        v_row.hmac_key,
        'lqr1:' || v_dev.org_id::text || ':' || v_dev.legal_entity_id::text || ':' || COALESCE(v_row.work_location_id::text, '') || ':' || v_row.id::text || ':' || v_step::text
      ),
      'hex'
    ),
    32
  );
  v_next_mac := pg_catalog.left(
    pg_catalog.encode(
      ludy_hr.pulse_hmac_sha256(
        v_row.hmac_key,
        'lqr1:' || v_dev.org_id::text || ':' || v_dev.legal_entity_id::text || ':' || COALESCE(v_row.work_location_id::text, '') || ':' || v_row.id::text || ':' || (v_step + 1)::text
      ),
      'hex'
    ),
    32
  );

  secret_id := v_row.id;
  work_location_id := v_row.work_location_id;
  rotation_seconds := v_row.rotation_seconds;
  token := 'lqr1.' || v_row.id::text || '.' || v_step::text || '.' || v_mac;
  expires_at := pg_catalog.to_timestamp((v_step + 1) * v_row.rotation_seconds);
  next_token := 'lqr1.' || v_row.id::text || '.' || (v_step + 1)::text || '.' || v_next_mac;
  next_expires_at := pg_catalog.to_timestamp((v_step + 2) * v_row.rotation_seconds);
  step := v_step;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION ludy_hr.public_kiosk_issue_qr(uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.public_kiosk_issue_qr(uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.public_kiosk_issue_qr(uuid, uuid) TO ludy_app;

-- 7.4 ludy_hr.public_kiosk_pin_lookup
-- Atomically locks the employee_kiosk_pin row FOR UPDATE and claims an in-flight
-- verification slot (pending_attempts) so concurrent brute-force requests cannot
-- bypass the 5-attempt lockout before scrypt verification finishes.
CREATE OR REPLACE FUNCTION ludy_hr.public_kiosk_pin_lookup(
  p_org_id uuid,
  p_device_id uuid,
  p_kiosk_code text
)
RETURNS TABLE(
  employee_id uuid,
  legal_entity_id uuid,
  pin_salt bytea,
  pin_hash text,
  failed_attempts integer,
  locked_until timestamptz,
  is_locked boolean
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_code text;
  v_dev record;
  v_pin record;
  v_now timestamptz;
  v_failed integer;
  v_pending integer;
  v_locked timestamptz;
BEGIN
  IF p_org_id IS NULL OR p_device_id IS NULL OR p_kiosk_code IS NULL THEN
    RETURN;
  END IF;

  v_code := pg_catalog.upper(pg_catalog.btrim(p_kiosk_code));
  IF v_code !~ '^[A-Z0-9_-]{2,24}$' THEN
    RETURN;
  END IF;

  SELECT d.org_id, d.legal_entity_id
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

  SELECT p.id, p.employee_id, p.legal_entity_id, p.pin_salt, p.pin_hash,
         p.failed_attempts, p.pending_attempts, p.pending_claimed_at, p.locked_until
    INTO v_pin
    FROM ludy_hr.employee_kiosk_pin p
    JOIN ludy_hr.payroll_employee e
      ON e.org_id = p.org_id
     AND e.legal_entity_id = p.legal_entity_id
     AND e.id = p.employee_id
   WHERE p.org_id = v_dev.org_id
     AND p.legal_entity_id = v_dev.legal_entity_id
     AND p.kiosk_code = v_code
     AND e.status = 'active'
     AND e.erased_at IS NULL
   FOR UPDATE OF p;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  v_now := pg_catalog.now();
  IF v_pin.locked_until IS NOT NULL AND v_pin.locked_until > v_now THEN
    employee_id := v_pin.employee_id;
    legal_entity_id := v_pin.legal_entity_id;
    pin_salt := NULL;
    pin_hash := NULL;
    failed_attempts := v_pin.failed_attempts;
    locked_until := v_pin.locked_until;
    is_locked := true;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_pin.locked_until IS NOT NULL AND v_pin.locked_until <= v_now THEN
    v_failed := 0;
    v_pending := 0;
    v_locked := NULL;
  ELSE
    v_failed := v_pin.failed_attempts;
    -- Stale in-flight verification claims older than 60s age out automatically so a crashed request never locks an employee.
    IF v_pin.pending_claimed_at IS NULL OR v_pin.pending_claimed_at < v_now - interval '60 seconds' THEN
      v_pending := 0;
    ELSE
      v_pending := v_pin.pending_attempts;
    END IF;
    v_locked := NULL;
  END IF;

  IF (v_failed + v_pending) >= 5 THEN
    -- Throttle concurrent/in-flight bursts without permanently fabricating failures;
    -- permanent lockouts are persisted only after verified failed attempts in public_kiosk_pin_record_failure.
    employee_id := v_pin.employee_id;
    legal_entity_id := v_pin.legal_entity_id;
    pin_salt := NULL;
    pin_hash := NULL;
    failed_attempts := v_failed;
    locked_until := COALESCE(v_pin.pending_claimed_at + interval '60 seconds', v_now + interval '60 seconds');
    is_locked := true;
    RETURN NEXT;
    RETURN;
  END IF;

  UPDATE ludy_hr.employee_kiosk_pin p
     SET failed_attempts = v_failed,
         pending_attempts = LEAST(100, v_pending + 1),
         pending_claimed_at = v_now,
         locked_until = NULL,
         updated_at = v_now
   WHERE p.org_id = v_dev.org_id
     AND p.id = v_pin.id;

  employee_id := v_pin.employee_id;
  legal_entity_id := v_pin.legal_entity_id;
  pin_salt := v_pin.pin_salt;
  pin_hash := v_pin.pin_hash;
  failed_attempts := v_failed;
  locked_until := NULL;
  is_locked := false;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION ludy_hr.public_kiosk_pin_lookup(uuid, uuid, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.public_kiosk_pin_lookup(uuid, uuid, text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.public_kiosk_pin_lookup(uuid, uuid, text) TO ludy_app;

-- 7.5 ludy_hr.public_kiosk_pin_record_failure
CREATE OR REPLACE FUNCTION ludy_hr.public_kiosk_pin_record_failure(
  p_org_id uuid,
  p_device_id uuid,
  p_employee_id uuid
)
RETURNS TABLE(
  failed_attempts integer,
  locked_until timestamptz,
  is_locked boolean
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_dev record;
  v_pin record;
  v_now timestamptz;
  v_next_attempts integer;
  v_next_pending integer;
  v_next_lockout_count integer;
  v_lock_minutes integer;
  v_next_locked timestamptz;
BEGIN
  IF p_org_id IS NULL OR p_device_id IS NULL OR p_employee_id IS NULL THEN
    RETURN;
  END IF;

  SELECT d.org_id, d.legal_entity_id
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

  SELECT p.id, p.failed_attempts, p.pending_attempts, p.pending_claimed_at, p.lockout_count, p.locked_until
    INTO v_pin
    FROM ludy_hr.employee_kiosk_pin p
   WHERE p.org_id = v_dev.org_id
     AND p.legal_entity_id = v_dev.legal_entity_id
     AND p.employee_id = p_employee_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  v_now := pg_catalog.now();
  v_next_lockout_count := v_pin.lockout_count;

  IF v_pin.locked_until IS NOT NULL AND v_pin.locked_until <= v_now THEN
    v_next_attempts := 1;
    v_next_locked := NULL;
    v_next_pending := 0;
  ELSE
    v_next_attempts := LEAST(100, v_pin.failed_attempts + 1);
    IF v_next_attempts >= 5 THEN
      -- Escalate repeated lockouts (15m -> 30m -> 60m -> 120m -> 240m cap) until successful punch or admin unlock.
      v_next_lockout_count := LEAST(20, v_pin.lockout_count + 1);
      v_lock_minutes := 15 * (2 ^ LEAST(v_next_lockout_count - 1, 4))::integer;
      v_next_locked := v_now + pg_catalog.make_interval(mins => v_lock_minutes);
      v_next_pending := 0;
    ELSE
      v_next_locked := v_pin.locked_until;
      v_next_pending := GREATEST(0, v_pin.pending_attempts - 1);
    END IF;
  END IF;

  UPDATE ludy_hr.employee_kiosk_pin p
     SET failed_attempts = v_next_attempts,
         pending_attempts = v_next_pending,
         pending_claimed_at = CASE WHEN v_next_pending = 0 THEN NULL ELSE p.pending_claimed_at END,
         lockout_count = v_next_lockout_count,
         locked_until = v_next_locked,
         updated_at = v_now
   WHERE p.org_id = v_dev.org_id
     AND p.id = v_pin.id;

  failed_attempts := v_next_attempts;
  locked_until := v_next_locked;
  is_locked := (v_next_locked IS NOT NULL AND v_next_locked > v_now);
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION ludy_hr.public_kiosk_pin_record_failure(uuid, uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.public_kiosk_pin_record_failure(uuid, uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.public_kiosk_pin_record_failure(uuid, uuid, uuid) TO ludy_app;

-- 7.6 ludy_hr.public_kiosk_pin_punch
CREATE OR REPLACE FUNCTION ludy_hr.public_kiosk_pin_punch(
  p_org_id uuid,
  p_device_id uuid,
  p_employee_id uuid,
  p_punch_kind text,
  p_client_punch_id text,
  p_punched_at timestamptz
)
RETURNS TABLE(
  attendance_log_id uuid,
  work_date date,
  punch_kind text,
  status text,
  already_recorded boolean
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
  v_ts timestamptz;
  v_today date;
  v_yesterday date;
  v_inserted record;
  v_was_inserted boolean := false;
  v_existing record;
  v_mins integer;
  v_next_status text;
BEGIN
  IF p_org_id IS NULL OR p_device_id IS NULL OR p_employee_id IS NULL
     OR p_punch_kind NOT IN ('check_in', 'check_out') THEN
    RETURN;
  END IF;

  SELECT d.org_id, d.id, d.legal_entity_id, d.work_location_id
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

  SELECT p.id, p.failed_attempts, p.pending_attempts, p.pending_claimed_at, p.locked_until
    INTO v_pin
    FROM ludy_hr.employee_kiosk_pin p
   WHERE p.org_id = v_dev.org_id
     AND p.legal_entity_id = v_dev.legal_entity_id
     AND p.employee_id = p_employee_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'HR_KIOSK_PIN_NOT_SET' USING ERRCODE = 'P0002';
  END IF;

  IF v_pin.locked_until IS NOT NULL AND v_pin.locked_until > pg_catalog.now() THEN
    RAISE EXCEPTION 'HR_KIOSK_PIN_LOCKED' USING ERRCODE = '42501';
  END IF;

  -- Require an active recent verification slot claimed via public_kiosk_pin_lookup (within 60s).
  IF v_pin.pending_attempts <= 0
     OR v_pin.pending_claimed_at IS NULL
     OR v_pin.pending_claimed_at < pg_catalog.now() - interval '60 seconds' THEN
    RAISE EXCEPTION 'HR_KIOSK_PIN_NOT_VERIFIED' USING ERRCODE = '42501';
  END IF;

  UPDATE ludy_hr.kiosk_device d
     SET last_seen_at = pg_catalog.now(),
         updated_at = pg_catalog.now()
   WHERE d.org_id = v_dev.org_id AND d.id = v_dev.id;

  v_ts := COALESCE(p_punched_at, pg_catalog.now());
  IF pg_catalog.abs(pg_catalog.date_part('epoch', v_ts - pg_catalog.now())) > 300 THEN
    v_ts := pg_catalog.now();
  END IF;
  v_today := (v_ts AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  v_yesterday := v_today - 1;

  IF p_punch_kind = 'check_in' THEN
    INSERT INTO ludy_hr.attendance_log (
      org_id, legal_entity_id, employee_id, work_date,
      checked_in_at, checked_out_at, check_in_method, worked_minutes, status,
      work_location_id, kiosk_device_id, offline_queued, updated_at
    ) VALUES (
      v_dev.org_id, v_dev.legal_entity_id, p_employee_id, v_today,
      v_ts, NULL, 'kiosk_pin', NULL, 'missing_checkout',
      v_dev.work_location_id, v_dev.id, false, pg_catalog.now()
    )
    ON CONFLICT (org_id, employee_id, work_date) DO NOTHING
    RETURNING id, ludy_hr.attendance_log.work_date, ludy_hr.attendance_log.status
    INTO v_inserted;
    v_was_inserted := FOUND;

    UPDATE ludy_hr.employee_kiosk_pin p
       SET failed_attempts = 0,
           pending_attempts = 0,
           pending_claimed_at = NULL,
           lockout_count = 0,
           locked_until = NULL,
           updated_at = pg_catalog.now()
     WHERE p.org_id = v_dev.org_id
       AND p.id = v_pin.id;

    IF v_was_inserted THEN
      attendance_log_id := v_inserted.id;
      work_date := v_inserted.work_date;
      punch_kind := 'check_in';
      status := v_inserted.status;
      already_recorded := false;
      RETURN NEXT;
      RETURN;
    END IF;

    SELECT a.id, a.work_date, a.status
      INTO v_existing
      FROM ludy_hr.attendance_log a
     WHERE a.org_id = v_dev.org_id
       AND a.employee_id = p_employee_id
       AND a.work_date = v_today;

    IF FOUND THEN
      attendance_log_id := v_existing.id;
      work_date := v_existing.work_date;
      punch_kind := 'check_in';
      status := v_existing.status;
      already_recorded := true;
      RETURN NEXT;
    END IF;
    RETURN;
  END IF;

  SELECT a.id, a.work_date, a.checked_in_at, a.checked_out_at, a.status
    INTO v_existing
    FROM ludy_hr.attendance_log a
   WHERE a.org_id = v_dev.org_id
     AND a.legal_entity_id = v_dev.legal_entity_id
     AND a.employee_id = p_employee_id
     AND a.work_date IN (v_today, v_yesterday)
     AND a.checked_in_at IS NOT NULL
     AND a.checked_out_at IS NULL
     AND a.status = 'missing_checkout'
   ORDER BY a.work_date DESC
   LIMIT 1
   FOR UPDATE;

  IF NOT FOUND THEN
    -- Valid PIN was verified, so release the claim and reset counters without raising (which would roll back the release).
    UPDATE ludy_hr.employee_kiosk_pin p
       SET failed_attempts = 0,
           pending_attempts = 0,
           pending_claimed_at = NULL,
           lockout_count = 0,
           locked_until = NULL,
           updated_at = pg_catalog.now()
     WHERE p.org_id = v_dev.org_id
       AND p.id = v_pin.id;

    attendance_log_id := NULL;
    work_date := v_today;
    punch_kind := 'check_out';
    status := 'not_checked_in';
    already_recorded := false;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_ts < v_existing.checked_in_at THEN
    v_ts := v_existing.checked_in_at;
  END IF;

  v_mins := LEAST(1440, GREATEST(0, pg_catalog.floor(pg_catalog.date_part('epoch', v_ts - v_existing.checked_in_at) / 60)))::integer;
  v_next_status := CASE WHEN v_mins >= 360 THEN 'present' ELSE 'half_day' END;

  PERFORM pg_catalog.set_config('ludy_hr.kiosk_pin_checkout', v_dev.org_id::text || ':' || v_existing.id::text, true);
  UPDATE ludy_hr.attendance_log a
     SET checked_out_at = v_ts,
         worked_minutes = v_mins,
         status = v_next_status,
         updated_at = pg_catalog.now()
   WHERE a.org_id = v_dev.org_id
     AND a.id = v_existing.id;
  PERFORM pg_catalog.set_config('ludy_hr.kiosk_pin_checkout', '', true);

  UPDATE ludy_hr.employee_kiosk_pin p
     SET failed_attempts = 0,
         pending_attempts = 0,
         pending_claimed_at = NULL,
         lockout_count = 0,
         locked_until = NULL,
         updated_at = pg_catalog.now()
   WHERE p.org_id = v_dev.org_id
     AND p.id = v_pin.id;

  attendance_log_id := v_existing.id;
  work_date := v_existing.work_date;
  punch_kind := 'check_out';
  status := v_next_status;
  already_recorded := false;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION ludy_hr.public_kiosk_pin_punch(uuid, uuid, uuid, text, text, timestamptz) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.public_kiosk_pin_punch(uuid, uuid, uuid, text, text, timestamptz) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.public_kiosk_pin_punch(uuid, uuid, uuid, text, text, timestamptz) TO ludy_app;

-- 7.7 ludy_hr.public_kiosk_offline_enqueue
CREATE OR REPLACE FUNCTION ludy_hr.public_kiosk_offline_enqueue(
  p_org_id uuid,
  p_device_id uuid,
  p_employee_id uuid,
  p_client_punch_id text,
  p_punch_kind text,
  p_device_recorded_at timestamptz,
  p_pin_verified boolean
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

-- ============================================================================
-- 8. Org Purge Restatement (verbatim from 20270602090000_ludy_finance_recurring_sales_invoices.sql
--    plus ludy_hr.kiosk_offline_punch, employee_kiosk_pin, branch_qr_secret, kiosk_device)
-- ============================================================================
-- migration-lint: cross-module #10094 org_purge restates the full cross-module table list from 20270602090000_ludy_finance_recurring_sales_invoices.sql to include ludy_hr.kiosk_offline_punch, ludy_hr.employee_kiosk_pin, ludy_hr.branch_qr_secret, and ludy_hr.kiosk_device
CREATE OR REPLACE FUNCTION ludy_kernel.org_purge(p_min_days integer)
 RETURNS TABLE(outcome text, counts jsonb, blob_keys text[])
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_refusal text;
  v_n bigint;
  v_t text;
  v_deleted jsonb := '{}'::jsonb;
  v_pinned jsonb := '{}'::jsonb;
  v_anonymized bigint;
  v_keep_proposal uuid[];
  v_keep_task uuid[];
  v_keep_position uuid[];
  v_keep_run uuid[];
  v_keep_agent uuid[];
  v_keep_variant uuid[];
  v_keep_post uuid[];
  v_keep_connection uuid[];
  v_keep_party uuid[];
  v_keep_file uuid[];
  v_keep_signed_file uuid[];
  v_keys text[];
  v_conversation_keys text[];
  v_note_attachment_keys text[];
  v_project_attachment_keys text[];
  v_hr_cv_keys text[];
  v_prev_lc_messages text;
  v_pin_lc_messages boolean := false;
  -- Rows of these tables are deleted whole, in this order (children before the rows they reference).
  v_kernel_first text[] := ARRAY[
    'ludy_email.sequence_enrollment', 'ludy_email.sequence_step', 'ludy_email.sequence',
    'ludy_email.signup_form', 'ludy_email.topic',
    'ludy_email.template_version', 'ludy_email.template', 'ludy_email.dkim_key', 'ludy_email.sender_domain',
    'ludy_messenger.read_cursor', 'ludy_messenger.message_reaction', 'ludy_messenger.message', 'ludy_messenger.channel_member', 'ludy_messenger.channel',
    'ludy_analytics.anomaly_alert', 'ludy_analytics.query_usage_daily', 'ludy_analytics.saved_view', 'ludy_analytics.cohort_retention_daily', 'ludy_analytics.metric_daily', 'ludy_analytics.data_source',
    'ludy_kernel.contact_point',
    'ludy_sign.api_key',
    'ludy_sign.playbook_check', 'ludy_sign.playbook_rule',
    'ludy_sign.webhook_delivery', 'ludy_sign.webhook',
    'ludy_sign.brand_settings', 'ludy_sign.reminder_settings', 'ludy_sign.member_signature', 'ludy_sign.org_stamp',
    'ludy_sign.kyc_check',
    'ludy_sign.envelope_obligation',
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_anchor_receipt', 'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope',
    'ludy_kernel.member_vy_memory', 'ludy_kernel.member_vy_result',
    'ludy_hr.preboarding_invite', 'ludy_hr.record_minutes', 'ludy_hr.interview_booking_link', 'ludy_hr.interview_scorecard', 'ludy_hr.job_offer', 'ludy_hr.candidate', 'ludy_hr.job_opening',
    'ludy_hr.payroll_bank_template', 'ludy_hr.dependent_request', 'ludy_hr.payroll_dependent', 'ludy_hr.kiosk_offline_punch', 'ludy_hr.employee_kiosk_pin', 'ludy_hr.branch_qr_secret', 'ludy_hr.attendance_log', 'ludy_hr.kiosk_device', 'ludy_hr.attendance_qr_config', 'ludy_hr.workplace_geofence', 'ludy_hr.overtime_request', 'ludy_hr.probation_review', 'ludy_hr.leave_request', 'ludy_hr.payroll_leave_entry', 'ludy_hr.offboarding_task', 'ludy_hr.employee_asset_handover', 'ludy_hr.onboarding_submission', 'ludy_hr.one_on_one_note', 'ludy_hr.okr_key_result', 'ludy_hr.okr_objective', 'ludy_hr.shift_open_claim', 'ludy_hr.shift_open_slot', 'ludy_hr.shift_swap_request', 'ludy_hr.shift_assignment', 'ludy_hr.shift_staffing_target', 'ludy_hr.shift_template', 'ludy_hr.pulse_participation', 'ludy_hr.pulse_response', 'ludy_hr.pulse_survey_secret', 'ludy_hr.pulse_survey', 'ludy_hr.chat_delivery', 'ludy_hr.member_chat_link', 'ludy_hr.chat_channel_target', 'ludy_hr.chat_channel', 'ludy_hr.contractor_payout', 'ludy_hr.contractor_commitment', 'ludy_hr.contractor', 'ludy_hr.payroll_employee', 'ludy_hr.work_location', 'ludy_hr.department',
    'ludy_meetings.sample_dismissal', 'ludy_meetings.tracker_alert', 'ludy_meetings.tracker_term', 'ludy_meetings.glossary_term', 'ludy_meetings.minutes_template', 'ludy_meetings.chat_post_body', 'ludy_meetings.chat_post', 'ludy_meetings.chat_channel_target', 'ludy_meetings.chat_channel', 'ludy_meetings.morning_brief_lines', 'ludy_meetings.morning_notice', 'ludy_meetings.weekly_notice', 'ludy_meetings.calendar_agenda', 'ludy_meetings.bot_session', 'ludy_meetings.capture_session', 'ludy_meetings.hook_delivery', 'ludy_meetings.member_hook', 'ludy_meetings.minutes_version', 'ludy_meetings.translation', 'ludy_meetings.meeting_brief_draft', 'ludy_meetings.meeting_note', 'ludy_meetings.media_key', 'ludy_meetings.minutes_hr_link', 'ludy_meetings.minutes_link', 'ludy_meetings.meeting_label', 'ludy_meetings.action_item', 'ludy_meetings.meeting_result', 'ludy_meetings.transcript_segment', 'ludy_meetings.live_line', 'ludy_meetings.live_chunk', 'ludy_meetings.audio_segment', 'ludy_meetings.meeting_video', 'ludy_meetings.meeting_reader', 'ludy_meetings.meeting',
    'ludy_kernel.zalo_broadcast', 'ludy_kernel.zalo_broadcast_opt_out', 'ludy_kernel.zalo_broadcast_config',
    'ludy_crm.dy_action_bundle', 'ludy_crm.pre_meeting_brief',
    'ludy_kernel.saved_reply', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_finance.ad_invoice_posting', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
    'ludy_projects.project_intake_form',
    'ludy_projects.portal_otp', 'ludy_projects.portal_feedback', 'ludy_projects.portal_update', 'ludy_projects.portal_task', 'ludy_projects.portal_link',
    'ludy_projects.github_webhook_notice', 'ludy_projects.github_webhook_hook', 'ludy_projects.github_sync_delivery', 'ludy_projects.github_task_link', 'ludy_projects.github_project_repo', 'ludy_projects.github_project_binding',
    'ludy_projects.project_cycle_snapshot', 'ludy_projects.project_cycle_task_history',
    'ludy_projects.project_comms_read', 'ludy_projects.project_comms_attachment', 'ludy_projects.project_comms_bookmark', 'ludy_projects.project_comms_message', 'ludy_projects.project_comms_thread', 'ludy_projects.project_comms_channel',
    'ludy_projects.task_attachment', 'ludy_projects.task_attachment_blob_cleanup', 'ludy_projects.project_automation_proposal', 'ludy_projects.project_automation_run', 'ludy_projects.project_automation_rule', 'ludy_projects.project_issue_template', 'ludy_projects.project_task_label', 'ludy_projects.project_label', 'ludy_projects.project_triage_item', 'ludy_projects.time_entry', 'ludy_projects.task_dependency', 'ludy_projects.project_task', 'ludy_projects.project_column', 'ludy_projects.project_cycle', 'ludy_projects.project_goal_link', 'ludy_projects.project_goal', 'ludy_projects.project_task_field_value', 'ludy_projects.project_custom_field', 'ludy_projects.project_meta_field_value', 'ludy_projects.project_meta_field', 'ludy_projects.sop_playbook_run', 'ludy_projects.sop_playbook', 'ludy_projects.project_milestone', 'ludy_projects.project_member', 'ludy_projects.member_capacity', 'ludy_projects.project_saved_view', 'ludy_projects.project',
    'ludy_kernel.activity', 'ludy_kernel.agent_wakeup', 'ludy_kernel.extraction',
    'ludy_kernel.push_subscription', 'ludy_kernel.native_push_device', 'ludy_kernel.native_push_sent', 'ludy_kernel.notification', 'ludy_kernel.notification_mute', 'ludy_kernel.inbox_item',
    'ludy_kernel.mail_event', 'ludy_kernel.mail_suppression', 'ludy_kernel.mail_message',
    'ludy_kernel.org_external_link', 'ludy_kernel.member_invite', 'ludy_kernel.auth_session_org', 'ludy_kernel.inbound_drop',
    'ludy_kernel.idempotency_key', 'ludy_kernel.extension_token', 'ludy_kernel.extension_auth_code', 'ludy_kernel.agent_wake_delivery', 'ludy_kernel.agent_wake_signal_seen', 'ludy_kernel.agent_grant_wake', 'ludy_kernel.agent_grant', 'ludy_kernel.oauth_state', 'ludy_kernel.outbox_pending', 'ludy_kernel.outbox_held',
    'ludy_kernel.proposal_policy', 'ludy_kernel.refusal_tally', 'ludy_kernel.tax_lookup_cache', 'ludy_kernel.tax_obligation_done',
    'ludy_kernel.usage_deferral', 'ludy_kernel.file_upload', 'ludy_kernel.record_le',
    'ludy_kernel.ai_step', 'ludy_kernel.coworker_provision_retry', 'ludy_kernel.ai_budget_reservation', 'ludy_kernel.budget_policy', 'ludy_kernel.kill_switch', 'ludy_kernel.credential', 'ludy_kernel.subject_key', 'ludy_kernel.calendar_credential',
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_profile', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page', 'ludy_social.brand_voice',
    'ludy_social.calendar_feed', 'ludy_social.calendar_note', 'ludy_social.channel_policy',
    'ludy_social.channel_set', 'ludy_social.chat_alert_target', 'ludy_social.chat_alert',
    'ludy_social.feed_item', 'ludy_social.feed', 'ludy_social.idea_label', 'ludy_social.idea',
    'ludy_social.post_label', 'ludy_social.queue_slot', 'ludy_social.queue', 'ludy_social.label',
    'ludy_social.link_preview', 'ludy_social.listening_item', 'ludy_social.listening_source_secret', 'ludy_social.listening_source',
    'ludy_social.media_tag', 'ludy_social.metric_snapshot',
    'ludy_social.notification', 'ludy_social.notification_mail_off', 'ludy_social.notification_mute', 'ludy_social.occasion_off',
    'ludy_social.post_comment', 'ludy_social.post_media', 'ludy_social.post_version', 'ludy_social.publish_hold', 'ludy_social.report_link',
    'ludy_social.report_schedule_run', 'ludy_social.report_schedule', 'ludy_social.review_feedback',
    'ludy_social.review_link_post', 'ludy_social.review_link', 'ludy_social.short_link_click',
    'ludy_social.short_link', 'ludy_social.snippet', 'ludy_social.watermark', 'ludy_social.report_branding', 'ludy_social.goal', 'ludy_social.banned_word', 'ludy_social.external_import', 'ludy_social.external_post', 'ludy_social.review_check', 'ludy_social.digest_week', 'ludy_social.channel_option', 'ludy_social.media_attribution', 'ludy_social.saved_view', 'ludy_social.media_archive'];
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ORG_PURGE_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'ORG_PURGE_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('kernel.org.purge:' || v_org::text, 0));
  PERFORM 1 FROM ludy_kernel.tenant t WHERE t.org_id = v_org FOR UPDATE;
  v_refusal := ludy_kernel.org_purge_refusal(v_org, p_min_days);
  IF v_refusal IS NOT NULL THEN
    outcome := v_refusal;
    RETURN NEXT;
    RETURN;
  END IF;

  PERFORM pg_catalog.set_config('ludy.org_purge', v_org::text, true);
  DELETE FROM ludy_email.campaign_link cl WHERE cl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_link', v_n);
  DELETE FROM ludy_email.campaign_recipient cr WHERE cr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_recipient', v_n);
  DELETE FROM ludy_email.campaign_approval ca WHERE ca.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_approval', v_n);
  DELETE FROM ludy_email.campaign c WHERE c.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign', v_n);
  DELETE FROM ludy_email.audience_member am WHERE am.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.audience_member', v_n);
  DELETE FROM ludy_email.audience a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.audience', v_n);
  DELETE FROM ludy_email.marketing_setting ms WHERE ms.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.marketing_setting', v_n);
  DELETE FROM ludy_email.unsubscribe_revocation ur WHERE ur.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.unsubscribe_revocation', v_n);
  DELETE FROM ludy_email.opt_in_token oit WHERE oit.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.opt_in_token', v_n);
  DELETE FROM ludy_email.subscription sub WHERE sub.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.subscription', v_n);
  DELETE FROM ludy_email.consent_event ce WHERE ce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.consent_event', v_n);
  DELETE FROM ludy_kernel.task_comment c WHERE c.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.task_comment', v_n);
  DELETE FROM ludy_social.post_approval a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post_approval', v_n);
  DELETE FROM ludy_sign.signing_event se WHERE se.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_sign.signing_event', v_n);
  v_keep_signed_file := ARRAY(SELECT d.signed_file_id FROM ludy_finance.einvoice_draft d WHERE d.org_id = v_org AND d.signed_file_id IS NOT NULL);
  DELETE FROM ludy_finance.einvoice_notice n WHERE n.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_notice', v_n);
  DELETE FROM ludy_finance.supplier_payment sp WHERE sp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_payment', v_n);
  DELETE FROM ludy_finance.supplier_bank_account_change h WHERE h.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account_change', v_n);
  DELETE FROM ludy_finance.supplier_bank_account b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account', v_n);
  DELETE FROM ludy_finance.recurring_sales_invoice_run rsr WHERE rsr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_sales_invoice_run', v_n);
  DELETE FROM ludy_finance.recurring_sales_invoice rsi WHERE rsi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_sales_invoice', v_n);
  DELETE FROM ludy_finance.einvoice_draft_line l WHERE l.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_draft_line', v_n);
  DELETE FROM ludy_finance.einvoice_draft d WHERE d.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_draft', v_n);
  DELETE FROM ludy_hr.review_participant rp WHERE rp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_participant', v_n);
  DELETE FROM ludy_hr.review_cycle rc WHERE rc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_cycle', v_n);
  DELETE FROM ludy_hr.candidate_email_delivery ced WHERE ced.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.candidate_email_delivery', v_n);
  DELETE FROM ludy_hr.candidate_stage_transition cst WHERE cst.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.candidate_stage_transition', v_n);
  DELETE FROM ludy_hr.attendance_import_batch aib WHERE aib.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_import_batch', v_n);
  DELETE FROM ludy_hr.employee_profile_change_request pcr WHERE pcr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_profile_change_request', v_n);
  DELETE FROM ludy_hr.employment_letter_request elr WHERE elr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employment_letter_request', v_n);
  DELETE FROM ludy_hr.pit_finalization_item pfi WHERE pfi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.pit_finalization_item', v_n);
  DELETE FROM ludy_hr.approval_delegation ad WHERE ad.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.approval_delegation', v_n);
  DELETE FROM ludy_hr.salary_advance_installment sai WHERE sai.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.salary_advance_installment', v_n);
  DELETE FROM ludy_hr.salary_advance_request r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.salary_advance_request', v_n);
  DELETE FROM ludy_hr.leave_carryover_entry lce WHERE lce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.leave_carryover_entry', v_n);
  DELETE FROM ludy_hr.employee_recognition_discipline erd WHERE erd.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_recognition_discipline', v_n);
  DELETE FROM ludy_hr.payroll_adjustment_item a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_adjustment_item', v_n);
  DELETE FROM ludy_hr.business_trip_expense bte WHERE bte.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.business_trip_expense', v_n);
  DELETE FROM ludy_hr.kpi_commission_entry kce WHERE kce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.kpi_commission_entry', v_n);
  DELETE FROM ludy_hr.recurring_allowance ra WHERE ra.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.recurring_allowance', v_n);
  DELETE FROM ludy_hr.comp_off_entry coe WHERE coe.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.comp_off_entry', v_n);
  DELETE FROM ludy_hr.timesheet_confirmation tc WHERE tc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.timesheet_confirmation', v_n);
  DELETE FROM ludy_hr.timesheet_period tp WHERE tp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.timesheet_period', v_n);
  DELETE FROM ludy_hr.attendance_correction_request acr WHERE acr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_correction_request', v_n);
  DELETE FROM ludy_hr.org_holiday_override oho WHERE oho.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.org_holiday_override', v_n);
  DELETE FROM ludy_hr.business_trip_request b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.business_trip_request', v_n);
  DELETE FROM ludy_hr.payslip_email_delivery ped WHERE ped.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payslip_email_delivery', v_n);
  DELETE FROM ludy_hr.payslip_receipt pr WHERE pr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payslip_receipt', v_n);
  DELETE FROM ludy_hr.policy_acknowledgement pa WHERE pa.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.policy_acknowledgement', v_n);
  DELETE FROM ludy_hr.bhxh_c12_reconcile bcr WHERE bcr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.bhxh_c12_reconcile', v_n);
  DELETE FROM ludy_hr.payroll_line l WHERE l.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_line', v_n);
  DELETE FROM ludy_hr.payroll_run r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_run', v_n);
  DELETE FROM ludy_hr.contract_addendum ca WHERE ca.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.contract_addendum', v_n);
  DELETE FROM ludy_hr.employee_certificate ec WHERE ec.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_certificate', v_n);
  DELETE FROM ludy_hr.employee_document ed WHERE ed.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_document', v_n);
  DELETE FROM ludy_hr.payroll_employment e WHERE e.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_employment', v_n);
  -- ludy_kernel.tax_profile_purge_gate() (BEFORE DELETE trigger a_tax_profile_purge_gate) checks the exact
  -- PG_CONTEXT caller frame for the statement below: keep `DELETE FROM ludy_kernel.tax_profile tp WHERE tp.org_id = v_org;`
  -- verbatim inside the ludy.org_purge window (covered by books-regime-write-path.db.test.ts).
  -- Pin lc_messages to 'C' when running as superuser so non-English server locales do not translate PG_CONTEXT
  -- frames (#6293), then restore the prior lc_messages value immediately after.
  v_prev_lc_messages := pg_catalog.current_setting('lc_messages', true);
  v_pin_lc_messages := coalesce(v_prev_lc_messages, '') NOT IN ('C', 'POSIX')
    AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper);
  IF v_pin_lc_messages THEN
    PERFORM pg_catalog.set_config('lc_messages', 'C', true);
  END IF;
  DELETE FROM ludy_kernel.tax_profile tp WHERE tp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.tax_profile', v_n);
  IF v_pin_lc_messages THEN
    PERFORM pg_catalog.set_config('lc_messages', coalesce(v_prev_lc_messages, ''), true);
  END IF;
  PERFORM pg_catalog.set_config('ludy.org_purge', '', true);

  v_keep_proposal := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT d.proposal_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.proposal_id IS NOT NULL
      UNION
      SELECT c.proposal_id FROM ludy_finance.cash_voucher c WHERE c.org_id = v_org AND c.proposal_id IS NOT NULL
      UNION
      SELECT j.proposal_id FROM ludy_finance.journal_voucher j WHERE j.org_id = v_org AND j.proposal_id IS NOT NULL
      UNION
      SELECT a.proposal_id FROM ludy_finance.employee_advance a WHERE a.org_id = v_org AND a.proposal_id IS NOT NULL
      UNION
      SELECT ec.proposal_id FROM ludy_finance.expense_claim ec WHERE ec.org_id = v_org AND ec.proposal_id IS NOT NULL
      UNION
      SELECT e.source_id FROM ludy_finance.journal_entry e
      WHERE e.org_id = v_org AND e.source_type = 'kernel.proposal' AND e.source_id IS NOT NULL
      UNION
      SELECT p.id FROM ludy_kernel.proposal p
      WHERE p.org_id = v_org AND p.command = 'finance.journal.reverse' AND p.status = 'executed'
        AND EXISTS (SELECT 1 FROM ludy_finance.journal_entry e
                    WHERE e.org_id = v_org AND e.source_type = 'reversal' AND e.reverses_entry_id::pg_catalog.text = pg_catalog.lower(p.payload ->> 'entryId'))
      UNION
      SELECT r.resubmitted_from FROM ludy_kernel.proposal r JOIN k ON r.org_id = v_org AND r.id = k.id WHERE r.resubmitted_from IS NOT NULL
    ) SELECT id FROM k);
  v_keep_task := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT c.task_id FROM ludy_kernel.task_comment c WHERE c.org_id = v_org
      UNION
      SELECT r.source_task_id FROM ludy_kernel.proposal r
      WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND r.source_task_id IS NOT NULL
      UNION
      SELECT t.parent_task_id FROM ludy_kernel.task t JOIN k ON t.org_id = v_org AND t.id = k.id WHERE t.parent_task_id IS NOT NULL
    ) SELECT id FROM k);
  v_keep_run := ARRAY(
    SELECT t.checkout_run_id FROM ludy_kernel.task t
    WHERE t.org_id = v_org AND t.id = ANY (v_keep_task) AND t.checkout_run_id IS NOT NULL
    UNION
    SELECT r.requested_by_run FROM ludy_kernel.proposal r
    WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND r.requested_by_run IS NOT NULL);
  v_keep_position := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT t.assignee_position_id FROM ludy_kernel.task t
      WHERE t.org_id = v_org AND t.id = ANY (v_keep_task) AND t.assignee_position_id IS NOT NULL
      UNION
      SELECT p.reports_to FROM ludy_kernel.position p JOIN k ON p.org_id = v_org AND p.id = k.id WHERE p.reports_to IS NOT NULL
    ) SELECT id FROM k);
  v_keep_agent := ARRAY(
    SELECT p.holder_agent_id FROM ludy_kernel.position p
    WHERE p.org_id = v_org AND p.id = ANY (v_keep_position) AND p.holder_agent_id IS NOT NULL
    UNION
    SELECT r.agent_id FROM ludy_kernel.ai_run r WHERE r.org_id = v_org AND r.id = ANY (v_keep_run) AND r.agent_id IS NOT NULL
    UNION
    SELECT a.agent FROM ludy_kernel.proposal r
    CROSS JOIN LATERAL (VALUES (r.requested_by_agent), (r.decided_by_agent)) a(agent)
    WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND a.agent IS NOT NULL);
  v_keep_variant := ARRAY(SELECT DISTINCT a.variant_id FROM ludy_social.post_approval a WHERE a.org_id = v_org);
  v_keep_post := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT a.post_id FROM ludy_social.post_approval a WHERE a.org_id = v_org
      UNION
      SELECT s.src FROM ludy_social.post p JOIN k ON p.org_id = v_org AND p.id = k.id
      CROSS JOIN LATERAL (VALUES (p.repost_of), (p.recurrence_source_id)) s(src) WHERE s.src IS NOT NULL
    ) SELECT id FROM k);
  v_keep_connection := ARRAY(
    SELECT DISTINCT v.channel_connection_id FROM ludy_social.post_variant v
    WHERE v.org_id = v_org AND v.id = ANY (v_keep_variant) AND v.channel_connection_id IS NOT NULL);
  v_keep_party := ARRAY(
    SELECT d.party_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.party_id IS NOT NULL
    UNION
    SELECT c.party_id FROM ludy_finance.cash_voucher c WHERE c.org_id = v_org AND c.party_id IS NOT NULL
    UNION
    SELECT l.party_id FROM ludy_finance.journal_line l WHERE l.org_id = v_org AND l.party_id IS NOT NULL);
  v_keep_file := ARRAY(
    SELECT d.source_file_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.source_file_id IS NOT NULL
    UNION
    SELECT x.file_id
    FROM ludy_finance.purchase_document d
    JOIN ludy_kernel.extraction x ON x.org_id = d.org_id AND x.original_of_proposal_id = d.proposal_id
    WHERE d.org_id = v_org AND d.proposal_id IS NOT NULL
    UNION
    SELECT l.file_id FROM ludy_finance.portal_invoice_list l WHERE l.org_id = v_org AND l.file_id IS NOT NULL
    UNION
    SELECT r.file_id FROM ludy_finance.tax_filing_receipt r WHERE r.org_id = v_org AND r.file_id IS NOT NULL
    UNION
    SELECT e.attachment_file_id FROM ludy_finance.tax_risk_explanation e WHERE e.org_id = v_org AND e.attachment_file_id IS NOT NULL);
  v_keep_file := v_keep_file || v_keep_signed_file;

  DELETE FROM ludy_finance.expense_claim_line WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_claim_line', v_n);
  DELETE FROM ludy_finance.expense_claim WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_claim', v_n);
  DELETE FROM ludy_finance.employee_advance WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.employee_advance', v_n);

  DELETE FROM ludy_finance.recurring_expense_generation WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_expense_generation', v_n);
  DELETE FROM ludy_finance.recurring_expense_template WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_expense_template', v_n);
  DELETE FROM ludy_finance.expense_budget WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_budget', v_n);

  DELETE FROM ludy_kernel.proposal r WHERE r.org_id = v_org AND r.id <> ALL (v_keep_proposal);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.proposal', v_n);

  v_conversation_keys := ARRAY(
    SELECT a.storage_key FROM ludy_kernel.conversation_attachment a
    WHERE a.org_id = v_org AND a.state = 'stored' AND a.storage_key LIKE 'conversation/' || v_org::text || '/%' ORDER BY 1);
  v_note_attachment_keys := ARRAY(
    SELECT a.storage_key FROM ludy_notes.attachment a
    WHERE a.org_id = v_org AND a.storage_key LIKE 'notes/' || v_org::text || '/%' ORDER BY 1);
  v_project_attachment_keys := ARRAY(
    SELECT DISTINCT k FROM (
      SELECT a.storage_key AS k FROM ludy_projects.task_attachment a
      WHERE a.org_id = v_org AND a.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ca.storage_key AS k FROM ludy_projects.project_comms_attachment ca
      WHERE ca.org_id = v_org AND ca.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT d.storage_key AS k FROM ludy_projects.task_attachment_blob_cleanup d
      WHERE d.org_id = v_org AND d.storage_key LIKE 'projects/' || v_org::text || '/%'
    ) s ORDER BY 1);
  v_hr_cv_keys := ARRAY(
    SELECT DISTINCT c.cv_storage_key FROM ludy_hr.candidate c
    WHERE c.org_id = v_org AND c.cv_storage_key IS NOT NULL AND c.cv_storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = c.cv_storage_key)
    ORDER BY 1);

  -- The org's `gm` row is about to go with the other kernel rows: when it holds a gateway agent id, that id moves to the hand-off queue first, so the worker can still end the agent
  -- (#7291). The purge never calls the gateway and never waits for it; the queue entry outlives the purge with the org's kept tenant row.
  INSERT INTO ludy_kernel.coworker_agent_end (org_id, external_agent_id)
  SELECT e.org_id, e.external_agent_id
  FROM ludy_kernel.org_coworker_entitlement e
  WHERE e.org_id = v_org AND e.coworker_key = 'gm' AND e.external_agent_id IS NOT NULL
  ON CONFLICT (org_id, external_agent_id) DO NOTHING;

  FOREACH v_t IN ARRAY v_kernel_first || v_social LOOP
    EXECUTE pg_catalog.format('DELETE FROM %s WHERE org_id = $1', v_t::regclass) USING v_org;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_deleted := v_deleted || pg_catalog.jsonb_build_object(v_t, v_n);
  END LOOP;

  DELETE FROM ludy_finance.stock_lot l
  WHERE l.org_id = v_org
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_move m WHERE m.org_id = v_org AND m.lot_id = l.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_transfer_line tl WHERE tl.org_id = v_org AND tl.lot_id = l.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_count_line cl WHERE cl.org_id = v_org AND cl.lot_id = l.id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.stock_lot', v_n);

  DELETE FROM ludy_finance.stock_item i
  WHERE i.org_id = v_org
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_move m WHERE m.org_id = v_org AND m.item_id = i.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_lot l WHERE l.org_id = v_org AND l.item_id = i.id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.stock_item', v_n);

  DELETE FROM ludy_social.post_variant v WHERE v.org_id = v_org AND v.id <> ALL (v_keep_variant);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post_variant', v_n);
  DELETE FROM ludy_social.post p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_post);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post', v_n);
  DELETE FROM ludy_kernel.channel_connection c WHERE c.org_id = v_org AND c.id <> ALL (v_keep_connection);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.channel_connection', v_n);

  DELETE FROM ludy_ads.ad_token_seal s WHERE s.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_token_seal', v_n);
  DELETE FROM ludy_ads.ad_token_revoke r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_token_revoke', v_n);

  DELETE FROM ludy_kernel.task t WHERE t.org_id = v_org AND t.id <> ALL (v_keep_task);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.task', v_n);
  DELETE FROM ludy_kernel.ai_run r WHERE r.org_id = v_org AND r.id <> ALL (v_keep_run);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.ai_run', v_n);
  DELETE FROM ludy_kernel.position p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_position);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.position', v_n);
  DELETE FROM ludy_kernel.agent a WHERE a.org_id = v_org AND a.id <> ALL (v_keep_agent);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.agent', v_n);

  DELETE FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.tenant_member', v_n);

  UPDATE ludy_kernel.party p SET duplicate_of = NULL
  WHERE p.org_id = v_org AND p.id = ANY (v_keep_party) AND p.duplicate_of IS NOT NULL;
  UPDATE ludy_kernel.party p SET address = NULL, email = NULL, email_trust = NULL, email_source_conversation_id = NULL, phone = NULL, phone_trust = NULL, phone_source_conversation_id = NULL, job_title = NULL, website = NULL, verified_by = NULL
  WHERE p.org_id = v_org AND p.id = ANY (v_keep_party)
    AND (p.address IS NOT NULL OR p.email IS NOT NULL OR p.email_trust IS NOT NULL OR p.email_source_conversation_id IS NOT NULL OR p.phone IS NOT NULL OR p.phone_trust IS NOT NULL OR p.phone_source_conversation_id IS NOT NULL OR p.job_title IS NOT NULL OR p.website IS NOT NULL OR p.verified_by IS NOT NULL);
  GET DIAGNOSTICS v_anonymized = ROW_COUNT;
  DELETE FROM ludy_kernel.party p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_party);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.party', v_n);

  WITH gone AS (
    DELETE FROM ludy_kernel.file f WHERE f.org_id = v_org AND f.id <> ALL (v_keep_file) RETURNING f.storage_key
  )
  SELECT pg_catalog.count(*), ARRAY(
    SELECT DISTINCT g.storage_key FROM gone g
    WHERE g.storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = g.storage_key)
    ORDER BY 1)
  INTO v_n, v_keys FROM gone;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.file', v_n);
  v_keys := ARRAY(
    SELECT DISTINCT x FROM pg_catalog.unnest(COALESCE(v_keys, ARRAY[]::text[]) || v_hr_cv_keys) AS x ORDER BY 1
  ) || v_conversation_keys || v_note_attachment_keys || v_project_attachment_keys;

  DELETE FROM ludy_kernel.inbound_message m WHERE m.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.inbound_message', v_n);

  v_pinned := pg_catalog.jsonb_build_object(
    'ludy_kernel.task_comment', (SELECT pg_catalog.count(*) FROM ludy_kernel.task_comment c WHERE c.org_id = v_org),
    'ludy_kernel.task', pg_catalog.cardinality(v_keep_task),
    'ludy_kernel.ai_run', pg_catalog.cardinality(v_keep_run),
    'ludy_kernel.position', pg_catalog.cardinality(v_keep_position),
    'ludy_kernel.agent', pg_catalog.cardinality(v_keep_agent),
    'ludy_social.post_approval', (SELECT pg_catalog.count(*) FROM ludy_social.post_approval a WHERE a.org_id = v_org),
    'ludy_social.post_variant', pg_catalog.cardinality(v_keep_variant),
    'ludy_social.post', pg_catalog.cardinality(v_keep_post),
    'ludy_kernel.channel_connection', pg_catalog.cardinality(v_keep_connection),
    'ludy_finance.stock_lot', (SELECT pg_catalog.count(*) FROM ludy_finance.stock_lot l WHERE l.org_id = v_org),
    'ludy_finance.stock_item', (SELECT pg_catalog.count(*) FROM ludy_finance.stock_item i WHERE i.org_id = v_org));

  UPDATE ludy_kernel.tenant t SET status = 'closed' WHERE t.org_id = v_org;

  outcome := 'ok';
  counts := pg_catalog.jsonb_build_object(
    'deleted', v_deleted,
    'pinned', v_pinned,
    'anonymized', pg_catalog.jsonb_build_object('ludy_kernel.party', v_anonymized),
    'keptFiles', pg_catalog.cardinality(v_keep_file),
    'keptParties', pg_catalog.cardinality(v_keep_party),
    'keptProposals', pg_catalog.cardinality(v_keep_proposal));
  blob_keys := v_keys;
  RETURN NEXT;
END $$;

-- migration-lint: cross-module #10094 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #10094 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #10094 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #10094 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
