-- SPDX-License-Identifier: AGPL-3.0-only
-- PDPL erasure tombstone for immutable ludy_kernel.file rows with source = 'hr_evidence' (#13285; Refs #13235, #13212).
-- Adds a one-way erased_at column guarded by its own trigger (file_erased_guard) so ludy_kernel.file_guard()
-- and ludy_kernel.org_purge() stay untouched and zero SECURITY DEFINER functions are introduced.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.file ADD COLUMN IF NOT EXISTS erased_at timestamptz;

-- Only an org owner inside the hr.payroll.employee.erase flow (ludy.hr_evidence_erase = '1') may move
-- erased_at from NULL to now() on an hr_evidence row. Never cleared, never altered, never set on INSERT
-- or on any other file source.
CREATE OR REPLACE FUNCTION ludy_kernel.file_erased_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_is_owner boolean := false;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.erased_at IS NOT NULL THEN
      RAISE EXCEPTION 'FILE_ERASED_IMMUTABLE' USING ERRCODE = '42501',
        DETAIL = 'a file cannot be inserted already erased';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.erased_at IS DISTINCT FROM OLD.erased_at THEN
    IF OLD.erased_at IS NOT NULL OR NEW.erased_at IS NULL THEN
      RAISE EXCEPTION 'FILE_ERASED_IMMUTABLE' USING ERRCODE = '42501',
        DETAIL = 'an erasure tombstone is one-way and permanent';
    END IF;
    IF OLD.source <> 'hr_evidence' THEN
      RAISE EXCEPTION 'FILE_ERASED_IMMUTABLE' USING ERRCODE = '42501',
        DETAIL = 'only hr_evidence files support PDPL erasure tombstones';
    END IF;
    IF v_actor IS DISTINCT FROM 'user'
       OR v_user IS NULL
       OR ludy_kernel.ctx_org_id() IS DISTINCT FROM OLD.org_id THEN
      RAISE EXCEPTION 'FILE_ERASED_IMMUTABLE' USING ERRCODE = '42501',
        DETAIL = 'only an authenticated org owner may tombstone erased hr_evidence files';
    END IF;
    SELECT EXISTS (
      SELECT 1
        FROM ludy_kernel.tenant_member m
       WHERE m.org_id = OLD.org_id
         AND m.user_id = v_user
         AND m.role = 'owner'
    ) INTO v_is_owner;
    IF NOT v_is_owner THEN
      RAISE EXCEPTION 'FILE_ERASED_IMMUTABLE' USING ERRCODE = '42501',
        DETAIL = 'only an org owner may tombstone erased hr_evidence files';
    END IF;
    IF COALESCE(pg_catalog.current_setting('ludy.hr_evidence_erase', true), '') <> '1' THEN
      RAISE EXCEPTION 'FILE_ERASED_IMMUTABLE' USING ERRCODE = '42501',
        DETAIL = 'hr_evidence erasure tombstone requires the employee erasure command context';
    END IF;
    NEW.erased_at := pg_catalog.now();
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.file_erased_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS file_erased_guard ON ludy_kernel.file;
CREATE TRIGGER file_erased_guard BEFORE INSERT OR UPDATE OF erased_at ON ludy_kernel.file
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.file_erased_guard();
ALTER TABLE ludy_kernel.file ENABLE ALWAYS TRIGGER file_erased_guard;
