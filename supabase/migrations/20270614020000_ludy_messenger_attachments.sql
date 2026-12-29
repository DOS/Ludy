-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Messenger attachments (#13802 Slice 2):
-- 1. Adds 'messenger_attachment' to ludy_kernel.file source CHECK constraint (isolated from
--    Finance extraction, direct /api/files/:id reads, and org exports; populated only after
--    server-side magic-byte validation, allowlist gating, and raster EXIF/metadata stripping).
-- 2. Adds bounded attachments jsonb column on ludy_messenger.message (max 5 items, <= 16 KiB)
--    with an invoker BEFORE INSERT/UPDATE guard enforcing same-org, non-erased, uploader-owned
--    messenger_attachment files and strict safe MIME allowlist.
-- 3. Relaxes body non-empty check so attachment-only messages are valid when attachments is non-empty.
-- 4. Extends ludy_messenger.message_immutable_guard() so attachments are immutable after send
--    and may only be cleared to '[]'::jsonb on soft-delete (deleted_at IS NOT NULL).
-- 5. Adds partial indexes for channel-scoped attachment lookup (download auth) and Files tab listing.
-- Zero new tables, zero new SECURITY DEFINER functions, zero org_purge restatement needed.
SET LOCAL lock_timeout = '2s';

-- 1. Extend ludy_kernel.file.source CHECK constraint.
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
      'user_avatar',
      'messenger_attachment'
    )
  ) NOT VALID;
ALTER TABLE ludy_kernel.file VALIDATE CONSTRAINT file_source_check;

-- 2. Add bounded attachments jsonb column to ludy_messenger.message.
ALTER TABLE ludy_messenger.message
  ADD COLUMN IF NOT EXISTS attachments jsonb NOT NULL DEFAULT '[]'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_messenger.message'::regclass
       AND conname = 'message_attachments_check'
  ) THEN
    ALTER TABLE ludy_messenger.message
      ADD CONSTRAINT message_attachments_check CHECK (
        pg_catalog.jsonb_typeof(attachments) = 'array'
        AND pg_catalog.jsonb_array_length(attachments) <= 5
        AND pg_catalog.octet_length(attachments::text) <= 16384
      ) NOT VALID;
  END IF;
END $$;
ALTER TABLE ludy_messenger.message VALIDATE CONSTRAINT message_attachments_check;

-- 3. Replace inline body check constraint so attachment-only messages are valid.
DO $$
DECLARE
  v_conname text;
BEGIN
  FOR v_conname IN
    SELECT c.conname
      FROM pg_catalog.pg_constraint c
     WHERE c.conrelid = 'ludy_messenger.message'::regclass
       AND c.contype = 'c'
       AND c.conname <> 'message_body_check'
       AND pg_catalog.pg_get_constraintdef(c.oid) ILIKE '%btrim(body)%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE ludy_messenger.message DROP CONSTRAINT %I', v_conname);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_messenger.message'::regclass
       AND conname = 'message_body_check'
  ) THEN
    ALTER TABLE ludy_messenger.message
      ADD CONSTRAINT message_body_check CHECK (
        pg_catalog.char_length(body) <= 10000
        AND (
          deleted_at IS NOT NULL
          OR pg_catalog.char_length(pg_catalog.btrim(body)) >= 1
          OR pg_catalog.jsonb_array_length(attachments) >= 1
        )
      ) NOT VALID;
  END IF;
END $$;
ALTER TABLE ludy_messenger.message VALIDATE CONSTRAINT message_body_check;

-- 4. Restate message_immutable_guard() to lock attachments (cleared only on soft-delete).
CREATE OR REPLACE FUNCTION ludy_messenger.message_immutable_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF ludy_kernel.ctx_org_id() IS NOT NULL AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.channel_id IS DISTINCT FROM OLD.channel_id
     OR NEW.parent_message_id IS DISTINCT FROM OLD.parent_message_id
     OR NEW.sender_kind IS DISTINCT FROM OLD.sender_kind
     OR NEW.app_name IS DISTINCT FROM OLD.app_name
     OR (NEW.app_card IS DISTINCT FROM OLD.app_card AND NOT (NEW.deleted_at IS NOT NULL AND NEW.app_card IS NULL))
     OR (NEW.attachments IS DISTINCT FROM OLD.attachments AND NOT (NEW.deleted_at IS NOT NULL AND NEW.attachments = '[]'::jsonb))
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (NEW.author_user_id IS DISTINCT FROM OLD.author_user_id AND NEW.author_user_id IS NOT NULL)
     OR (NEW.approval_id IS DISTINCT FROM OLD.approval_id AND NEW.approval_id IS NOT NULL) THEN
    RAISE EXCEPTION 'MESSENGER_MESSAGE_IMMUTABLE_COLUMNS' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.message_immutable_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- 5. Invoker guard validating every element in NEW.attachments against ludy_kernel.file.
CREATE OR REPLACE FUNCTION ludy_messenger.message_attachments_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_item jsonb;
  v_file_id_text text;
  v_file_id uuid;
  v_seen uuid[] := ARRAY[]::uuid[];
  v_source text;
  v_created_by uuid;
  v_content_type text;
  v_size_bytes bigint;
  v_erased_at timestamptz;
BEGIN
  IF pg_catalog.jsonb_array_length(NEW.attachments) = 0 THEN
    RETURN NEW;
  END IF;

  IF NEW.sender_kind <> 'user' OR NEW.author_user_id IS NULL THEN
    RAISE EXCEPTION 'MESSENGER_ATTACHMENT_INVALID' USING ERRCODE = '23514',
      DETAIL = 'only user messages may carry file attachments';
  END IF;

  IF NEW.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'MESSENGER_ATTACHMENT_INVALID' USING ERRCODE = '23514',
      DETAIL = 'deleted messages must not carry file attachments';
  END IF;

  FOR v_item IN SELECT pg_catalog.jsonb_array_elements(NEW.attachments) LOOP
    IF pg_catalog.jsonb_typeof(v_item) <> 'object' THEN
      RAISE EXCEPTION 'MESSENGER_ATTACHMENT_INVALID' USING ERRCODE = '23514',
        DETAIL = 'attachment entry must be a JSON object';
    END IF;

    v_file_id_text := v_item ->> 'fileId';
    IF v_file_id_text IS NULL OR v_file_id_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'MESSENGER_ATTACHMENT_INVALID' USING ERRCODE = '23514',
        DETAIL = 'attachment fileId must be a UUID';
    END IF;
    v_file_id := v_file_id_text::uuid;

    IF v_file_id = ANY(v_seen) THEN
      RAISE EXCEPTION 'MESSENGER_ATTACHMENT_INVALID' USING ERRCODE = '23514',
        DETAIL = 'duplicate attachment fileId in message';
    END IF;
    v_seen := pg_catalog.array_append(v_seen, v_file_id);

    SELECT f.source, f.created_by, f.content_type, f.size_bytes, f.erased_at
      INTO v_source, v_created_by, v_content_type, v_size_bytes, v_erased_at
      FROM ludy_kernel.file f
     WHERE f.org_id = NEW.org_id
       AND f.id = v_file_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'MESSENGER_ATTACHMENT_INVALID' USING ERRCODE = '23514',
        DETAIL = 'attachment file not found in organization';
    END IF;
    IF v_source IS DISTINCT FROM 'messenger_attachment' THEN
      RAISE EXCEPTION 'MESSENGER_ATTACHMENT_INVALID' USING ERRCODE = '23514',
        DETAIL = 'attachment file source must be messenger_attachment';
    END IF;
    IF v_erased_at IS NOT NULL THEN
      RAISE EXCEPTION 'MESSENGER_ATTACHMENT_INVALID' USING ERRCODE = '23514',
        DETAIL = 'attachment file has been erased';
    END IF;
    IF v_created_by IS DISTINCT FROM NEW.author_user_id THEN
      RAISE EXCEPTION 'MESSENGER_ATTACHMENT_FORBIDDEN' USING ERRCODE = '42501',
        DETAIL = 'attachment file must be uploaded by the message author';
    END IF;
    IF v_content_type IN ('image/jpeg', 'image/png', 'image/webp', 'image/gif') THEN
      IF v_size_bytes < 1 OR v_size_bytes > 10485760 THEN
        RAISE EXCEPTION 'MESSENGER_ATTACHMENT_INVALID' USING ERRCODE = '23514',
          DETAIL = 'image attachment size must be between 1 byte and 10 MiB';
      END IF;
    ELSIF v_content_type IN (
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/zip',
      'text/plain',
      'text/csv',
      'text/markdown'
    ) THEN
      IF v_size_bytes < 1 OR v_size_bytes > 20971520 THEN
        RAISE EXCEPTION 'MESSENGER_ATTACHMENT_INVALID' USING ERRCODE = '23514',
          DETAIL = 'document attachment size must be between 1 byte and 20 MiB';
      END IF;
    ELSE
      RAISE EXCEPTION 'MESSENGER_ATTACHMENT_INVALID' USING ERRCODE = '23514',
        DETAIL = 'unsupported attachment content type';
    END IF;
  END LOOP;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_messenger.message_attachments_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS message_attachments_guard ON ludy_messenger.message;
CREATE TRIGGER message_attachments_guard
  BEFORE INSERT OR UPDATE OF attachments ON ludy_messenger.message
  FOR EACH ROW EXECUTE FUNCTION ludy_messenger.message_attachments_guard();
ALTER TABLE ludy_messenger.message ENABLE ALWAYS TRIGGER message_attachments_guard;

-- 6. Partial indexes for fast channel-scoped attachment download lookup and Files tab listing.
CREATE INDEX IF NOT EXISTS message_attachments_gin_idx
  ON ludy_messenger.message USING gin (attachments jsonb_path_ops)
  WHERE pg_catalog.jsonb_array_length(attachments) > 0;

CREATE INDEX IF NOT EXISTS message_channel_files_idx
  ON ludy_messenger.message (org_id, channel_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL AND pg_catalog.jsonb_array_length(attachments) > 0;

-- 7. Restrictive RLS policy on ludy_kernel.file for messenger_attachment metadata isolation:
-- non-members of private/DM channels and non-user/AI contexts cannot read filename, sha256,
-- storage_key, or created_by of Messenger attachments directly from ludy_kernel.file.
DROP POLICY IF EXISTS file_messenger_attachment_read ON ludy_kernel.file;
-- migration-lint: cross-module the policy checks channel access on ludy_messenger.message (#13802 Slice 2)
CREATE POLICY file_messenger_attachment_read ON ludy_kernel.file
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    source <> 'messenger_attachment'
    OR (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (
        created_by = (SELECT ludy_kernel.ctx_user_id())
        OR EXISTS (
          SELECT 1
            FROM ludy_messenger.message m
           WHERE m.org_id = file.org_id
             AND m.deleted_at IS NULL
             AND pg_catalog.jsonb_array_length(m.attachments) > 0
             AND m.attachments @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('fileId', file.id::text))
             AND ludy_messenger.can_access_channel(m.org_id, m.channel_id)
        )
      )
    )
  );
