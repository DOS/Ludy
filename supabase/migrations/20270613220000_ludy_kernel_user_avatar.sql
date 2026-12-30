-- SPDX-License-Identifier: AGPL-3.0-only
-- First-party user profile avatars (#13783):
-- 1. Adds 'user_avatar' to ludy_kernel.file source CHECK constraint (never sent to Finance extraction,
--    isolated from documents/agreements/eSign/hr_evidence, populated only after server-side magic-byte
--    validation and EXIF/metadata stripping via kernel.member.avatar.set).
-- 2. Adds nullable avatar_file_id uuid on ludy_kernel.tenant_member with a composite FK to
--    ludy_kernel.file (org_id, id) so cross-org file references are impossible at the database layer
--    and org_purge (which deletes tenant_member before file) stays unaffected.
-- 3. Grants column-level UPDATE (avatar_file_id) to ludy_tenant guarded by an invoker trigger
--    (tenant_member_avatar_guard) enforcing strict self-only ownership and safe raster file constraints.
--    Zero new SECURITY DEFINER functions are introduced.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.file DROP CONSTRAINT IF EXISTS file_source_check;
ALTER TABLE ludy_kernel.file
  ADD CONSTRAINT file_source_check CHECK (
    source IN (
      'upload',
      'email',
      'social',
      'import',
      'meeting_audio',
      'meeting_video',
      'sign_document',
      'sign_sealed',
      'sign_certificate',
      'sign_attachment',
      'sign_deposit_qr',
      'sign_template_docx',
      'agreement',
      'expense_receipt',
      'hr_evidence',
      'user_avatar'
    )
  ) NOT VALID;
ALTER TABLE ludy_kernel.file VALIDATE CONSTRAINT file_source_check;

ALTER TABLE ludy_kernel.tenant_member ADD COLUMN IF NOT EXISTS avatar_file_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_kernel.tenant_member'::regclass
       AND conname = 'tenant_member_avatar_file_fk'
  ) THEN
    ALTER TABLE ludy_kernel.tenant_member
      ADD CONSTRAINT tenant_member_avatar_file_fk
      FOREIGN KEY (org_id, avatar_file_id)
      REFERENCES ludy_kernel.file (org_id, id)
      NOT VALID;
  END IF;
END $$;
ALTER TABLE ludy_kernel.tenant_member VALIDATE CONSTRAINT tenant_member_avatar_file_fk;

CREATE INDEX IF NOT EXISTS tenant_member_avatar_file_idx
  ON ludy_kernel.tenant_member (org_id, avatar_file_id)
  WHERE avatar_file_id IS NOT NULL;

GRANT UPDATE (avatar_file_id) ON ludy_kernel.tenant_member TO ludy_tenant;

-- Invoker guard: only the member themselves (user actor matching OLD.user_id in OLD.org_id) may set,
-- replace, or clear their own avatar_file_id, and any non-null file must be their own un-erased
-- user_avatar raster image (JPEG/PNG/WebP, 1 byte to 2 MiB) in the same org.
CREATE OR REPLACE FUNCTION ludy_kernel.tenant_member_avatar_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_org uuid := ludy_kernel.ctx_org_id();
  v_source text;
  v_created_by uuid;
  v_content_type text;
  v_size_bytes bigint;
  v_erased_at timestamptz;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.avatar_file_id IS NOT NULL THEN
      RAISE EXCEPTION 'AVATAR_SELF_ONLY' USING ERRCODE = '42501',
        DETAIL = 'avatar_file_id must be NULL on membership insert';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.avatar_file_id IS DISTINCT FROM OLD.avatar_file_id THEN
    IF v_actor IS DISTINCT FROM 'user'
       OR v_user IS NULL
       OR v_org IS DISTINCT FROM OLD.org_id
       OR v_user IS DISTINCT FROM OLD.user_id THEN
      RAISE EXCEPTION 'AVATAR_SELF_ONLY' USING ERRCODE = '42501',
        DETAIL = 'a member may only change their own profile avatar';
    END IF;

    IF NEW.avatar_file_id IS NOT NULL THEN
      SELECT f.source, f.created_by, f.content_type, f.size_bytes, f.erased_at
        INTO v_source, v_created_by, v_content_type, v_size_bytes, v_erased_at
        FROM ludy_kernel.file f
       WHERE f.org_id = NEW.org_id
         AND f.id = NEW.avatar_file_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'AVATAR_FILE_INVALID' USING ERRCODE = '23514',
          DETAIL = 'avatar file not found in organization';
      END IF;
      IF v_source IS DISTINCT FROM 'user_avatar' THEN
        RAISE EXCEPTION 'AVATAR_FILE_INVALID' USING ERRCODE = '23514',
          DETAIL = 'avatar file source must be user_avatar';
      END IF;
      IF v_erased_at IS NOT NULL THEN
        RAISE EXCEPTION 'AVATAR_FILE_INVALID' USING ERRCODE = '23514',
          DETAIL = 'avatar file has been erased';
      END IF;
      IF v_created_by IS DISTINCT FROM OLD.user_id THEN
        RAISE EXCEPTION 'AVATAR_SELF_ONLY' USING ERRCODE = '42501',
          DETAIL = 'avatar file must be uploaded by the same member';
      END IF;
      IF v_content_type NOT IN ('image/jpeg', 'image/png', 'image/webp') THEN
        RAISE EXCEPTION 'AVATAR_FILE_INVALID' USING ERRCODE = '23514',
          DETAIL = 'avatar file must be a JPEG, PNG, or WebP image';
      END IF;
      IF v_size_bytes < 1 OR v_size_bytes > 2097152 THEN
        RAISE EXCEPTION 'AVATAR_FILE_INVALID' USING ERRCODE = '23514',
          DETAIL = 'avatar file size must be between 1 byte and 2 MiB';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.tenant_member_avatar_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS tenant_member_avatar_guard ON ludy_kernel.tenant_member;
CREATE TRIGGER tenant_member_avatar_guard
  BEFORE INSERT OR UPDATE OF avatar_file_id ON ludy_kernel.tenant_member
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.tenant_member_avatar_guard();
ALTER TABLE ludy_kernel.tenant_member ENABLE ALWAYS TRIGGER tenant_member_avatar_guard;
