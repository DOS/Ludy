-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#6673, Stage 12D S12-4): Attendance machine Excel/CSV punch import batches
-- (`ludy_hr.attendance_import_batch`) for Ronald Jack, ZKTeco, MISA, and generic formats.
-- Biometric-free (PDPL Law 91/2025/QH15): stores batch metadata & SHA-256 idempotency only.
-- Owner/admin only in user context, le_scope, mcp_sealed_closed, member_vy_sealed_closed, NO_DELETE outside org_purge.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_hr.attendance_import_batch (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  vendor_format text NOT NULL CHECK (vendor_format IN ('ronald_jack', 'zkteco', 'misa', 'generic')),
  source_filename text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(source_filename)) BETWEEN 1 AND 255),
  file_sha256 text NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  period_month text NULL CHECK (period_month IS NULL OR period_month ~ '^\d{4}-\d{2}$'),
  total_rows integer NOT NULL DEFAULT 0 CHECK (total_rows >= 0),
  matched_employees integer NOT NULL DEFAULT 0 CHECK (matched_employees >= 0),
  imported_logs integer NOT NULL DEFAULT 0 CHECK (imported_logs >= 0),
  skipped_duplicates integer NOT NULL DEFAULT 0 CHECK (skipped_duplicates >= 0),
  anomaly_count integer NOT NULL DEFAULT 0 CHECK (anomaly_count >= 0),
  error_count integer NOT NULL DEFAULT 0 CHECK (error_count >= 0),
  status text NOT NULL DEFAULT 'committed' CHECK (status IN ('preview', 'committed', 'rejected')),
  imported_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  committed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT attendance_import_batch_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS attendance_import_batch_committed_sha_uq
  ON ludy_hr.attendance_import_batch (org_id, legal_entity_id, file_sha256)
  WHERE status = 'committed';

CREATE INDEX IF NOT EXISTS attendance_import_batch_entity_created_idx
  ON ludy_hr.attendance_import_batch (org_id, legal_entity_id, created_at DESC);

CREATE INDEX IF NOT EXISTS attendance_import_batch_entity_org_idx
  ON ludy_hr.attendance_import_batch (legal_entity_id, org_id);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.attendance_import_batch;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.attendance_import_batch
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill();
ALTER TABLE ludy_hr.attendance_import_batch ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.attendance_import_batch_write_guard()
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
    RAISE EXCEPTION 'HR_ATTENDANCE_IMPORT_BATCH_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.vendor_format IS DISTINCT FROM OLD.vendor_format
     OR NEW.source_filename IS DISTINCT FROM OLD.source_filename
     OR NEW.file_sha256 IS DISTINCT FROM OLD.file_sha256
     OR NEW.imported_by IS DISTINCT FROM OLD.imported_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_ATTENDANCE_IMPORT_BATCH_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = OLD.org_id
       AND m.user_id = v_user
       AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'HR_ATTENDANCE_IMPORT_BATCH_ADMIN_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.attendance_import_batch_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_attendance_import_batch_write_guard ON ludy_hr.attendance_import_batch;
CREATE TRIGGER z_attendance_import_batch_write_guard
  BEFORE UPDATE ON ludy_hr.attendance_import_batch
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.attendance_import_batch_write_guard();
ALTER TABLE ludy_hr.attendance_import_batch ENABLE ALWAYS TRIGGER z_attendance_import_batch_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.attendance_import_batch_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_ATTENDANCE_IMPORT_BATCH_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.attendance_import_batch_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_attendance_import_batch_delete_guard ON ludy_hr.attendance_import_batch;
CREATE TRIGGER z_attendance_import_batch_delete_guard
  BEFORE DELETE ON ludy_hr.attendance_import_batch
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.attendance_import_batch_delete_guard();
ALTER TABLE ludy_hr.attendance_import_batch ENABLE ALWAYS TRIGGER z_attendance_import_batch_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.attendance_import_batch');
REVOKE ALL ON TABLE ludy_hr.attendance_import_batch FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.attendance_import_batch TO ludy_tenant;
GRANT UPDATE (
  period_month,
  total_rows,
  matched_employees,
  imported_logs,
  skipped_duplicates,
  anomaly_count,
  error_count,
  status,
  committed_at,
  updated_at
) ON TABLE ludy_hr.attendance_import_batch TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.attendance_import_batch';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.attendance_import_batch AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS hr_attendance_import_batch_select ON ludy_hr.attendance_import_batch';
  EXECUTE
    'CREATE POLICY hr_attendance_import_batch_select ON ludy_hr.attendance_import_batch AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = attendance_import_batch.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS hr_attendance_import_batch_insert ON ludy_hr.attendance_import_batch';
  EXECUTE
    'CREATE POLICY hr_attendance_import_batch_insert ON ludy_hr.attendance_import_batch AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = attendance_import_batch.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '  AND (imported_by IS NULL OR imported_by = (SELECT ludy_kernel.ctx_user_id())))';

  EXECUTE 'DROP POLICY IF EXISTS hr_attendance_import_batch_update ON ludy_hr.attendance_import_batch';
  EXECUTE
    'CREATE POLICY hr_attendance_import_batch_update ON ludy_hr.attendance_import_batch AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = attendance_import_batch.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = attendance_import_batch.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS hr_attendance_import_batch_delete ON ludy_hr.attendance_import_batch';
  EXECUTE
    'CREATE POLICY hr_attendance_import_batch_delete ON ludy_hr.attendance_import_batch AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.attendance_import_batch';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.attendance_import_batch AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.attendance_import_batch';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.attendance_import_batch AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';
END $$;
