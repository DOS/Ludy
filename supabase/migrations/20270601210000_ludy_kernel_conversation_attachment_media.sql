-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel conversations (#9833, Slice 1): store customer voice notes (audio), PDF/office files, and short videos in
-- ludy_kernel.conversation_attachment under CV5c magic-byte rules, with explicit user-visible refusal state ('failed') and
-- sealed-context PDPL erasure for attachments linked to an erased person or matching personal-data probe.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.conversation_attachment
  ADD COLUMN IF NOT EXISTS media_kind text NOT NULL DEFAULT 'image',
  ADD COLUMN IF NOT EXISTS file_name text,
  ADD COLUMN IF NOT EXISTS duration_seconds integer,
  ADD COLUMN IF NOT EXISTS failure_code text,
  ADD COLUMN IF NOT EXISTS failed_at timestamptz;

ALTER TABLE ludy_kernel.conversation_attachment DROP CONSTRAINT IF EXISTS conversation_attachment_media_kind_check;
ALTER TABLE ludy_kernel.conversation_attachment ADD CONSTRAINT conversation_attachment_media_kind_check
  CHECK (media_kind IN ('image', 'audio', 'video', 'file')) NOT VALID;
ALTER TABLE ludy_kernel.conversation_attachment VALIDATE CONSTRAINT conversation_attachment_media_kind_check;

ALTER TABLE ludy_kernel.conversation_attachment DROP CONSTRAINT IF EXISTS conversation_attachment_file_name_check;
ALTER TABLE ludy_kernel.conversation_attachment ADD CONSTRAINT conversation_attachment_file_name_check
  CHECK (file_name IS NULL OR pg_catalog.length(file_name) BETWEEN 1 AND 255) NOT VALID;
ALTER TABLE ludy_kernel.conversation_attachment VALIDATE CONSTRAINT conversation_attachment_file_name_check;

ALTER TABLE ludy_kernel.conversation_attachment DROP CONSTRAINT IF EXISTS conversation_attachment_duration_seconds_check;
ALTER TABLE ludy_kernel.conversation_attachment ADD CONSTRAINT conversation_attachment_duration_seconds_check
  CHECK (duration_seconds IS NULL OR duration_seconds BETWEEN 1 AND 86400) NOT VALID;
ALTER TABLE ludy_kernel.conversation_attachment VALIDATE CONSTRAINT conversation_attachment_duration_seconds_check;

ALTER TABLE ludy_kernel.conversation_attachment DROP CONSTRAINT IF EXISTS conversation_attachment_failure_code_check;
ALTER TABLE ludy_kernel.conversation_attachment ADD CONSTRAINT conversation_attachment_failure_code_check
  CHECK (failure_code IS NULL OR failure_code ~ '^[A-Za-z0-9_.:-]{1,64}$') NOT VALID;
ALTER TABLE ludy_kernel.conversation_attachment VALIDATE CONSTRAINT conversation_attachment_failure_code_check;

ALTER TABLE ludy_kernel.conversation_attachment DROP CONSTRAINT IF EXISTS conversation_attachment_state_check;
ALTER TABLE ludy_kernel.conversation_attachment ADD CONSTRAINT conversation_attachment_state_check
  CHECK (state IN ('pending', 'stored', 'failed')) NOT VALID;
ALTER TABLE ludy_kernel.conversation_attachment VALIDATE CONSTRAINT conversation_attachment_state_check;

ALTER TABLE ludy_kernel.conversation_attachment DROP CONSTRAINT IF EXISTS conversation_attachment_content_type_check;
ALTER TABLE ludy_kernel.conversation_attachment ADD CONSTRAINT conversation_attachment_content_type_check
  CHECK (
    content_type IS NULL OR content_type IN (
      'image/jpeg', 'image/png', 'image/webp', 'image/gif',
      'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/wav', 'audio/webm', 'audio/amr',
      'video/mp4', 'video/quicktime', 'video/webm', 'video/3gpp',
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    )
  ) NOT VALID;
ALTER TABLE ludy_kernel.conversation_attachment VALIDATE CONSTRAINT conversation_attachment_content_type_check;

ALTER TABLE ludy_kernel.conversation_attachment DROP CONSTRAINT IF EXISTS conversation_attachment_state;
ALTER TABLE ludy_kernel.conversation_attachment ADD CONSTRAINT conversation_attachment_state CHECK (
  (
    state = 'pending'
    AND (source_url IS NULL OR source_ref IS NULL)
    AND stored_at IS NULL AND failed_at IS NULL AND failure_code IS NULL
    AND generation IS NULL AND sha256 IS NULL AND content_type IS NULL AND size_bytes IS NULL
  )
  OR (
    state = 'stored'
    AND source_url IS NULL AND source_ref IS NULL
    AND stored_at IS NOT NULL AND failed_at IS NULL AND failure_code IS NULL
    AND generation IS NOT NULL AND sha256 IS NOT NULL AND content_type IS NOT NULL AND size_bytes IS NOT NULL
  )
  OR (
    state = 'failed'
    AND source_url IS NULL AND source_ref IS NULL
    AND stored_at IS NULL AND failed_at IS NOT NULL AND failure_code IS NOT NULL
    AND generation IS NULL AND sha256 IS NULL AND content_type IS NULL AND size_bytes IS NULL
  )
) NOT VALID;
ALTER TABLE ludy_kernel.conversation_attachment VALIDATE CONSTRAINT conversation_attachment_state;

GRANT UPDATE (media_kind, file_name, duration_seconds, failure_code, failed_at)
  ON ludy_kernel.conversation_attachment TO ludy_tenant;

-- Stored and failed attachments are final (pending -> stored or pending -> failed once); identity and blob key never change.
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_attachment_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (NEW.org_id, NEW.id, NEW.message_id, NEW.channel_connection_id, NEW.kind, NEW.storage_key, NEW.created_at)
     IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.message_id, OLD.channel_connection_id, OLD.kind, OLD.storage_key, OLD.created_at) THEN
    RAISE EXCEPTION 'ATTACHMENT_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'an attachment keeps its message and its blob key';
  END IF;
  IF OLD.state IN ('stored', 'failed') THEN
    RAISE EXCEPTION 'ATTACHMENT_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'a finalized attachment never changes';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_attachment_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- Queue the reserved blob key when an attachment row is deleted or transitions from pending to failed (1 hour delay for
-- pending -> failed in case a racing fetch wrote bytes before the refusal settled).
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_attachment_doom() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.state = 'pending' AND NEW.state = 'failed' THEN
      INSERT INTO ludy_kernel.conversation_blob_doomed (storage_key, not_before)
      VALUES (OLD.storage_key, pg_catalog.now() + pg_catalog.make_interval(hours => 1))
      ON CONFLICT (storage_key) DO NOTHING;
    END IF;
    RETURN NEW;
  END IF;
  INSERT INTO ludy_kernel.conversation_blob_doomed (storage_key, not_before)
  VALUES (OLD.storage_key, CASE WHEN OLD.state = 'stored' THEN pg_catalog.now() ELSE pg_catalog.now() + pg_catalog.make_interval(hours => 1) END)
  ON CONFLICT (storage_key) DO NOTHING;
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_attachment_doom() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS conversation_attachment_doom ON ludy_kernel.conversation_attachment;
CREATE TRIGGER conversation_attachment_doom AFTER DELETE OR UPDATE OF state ON ludy_kernel.conversation_attachment
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.conversation_attachment_doom();

-- Sealed-context owner-only PDPL erasure helper (#9833): ludy_kernel.conversation_attachment restricts direct DELETE
-- to ctx_actor_type() = 'system', so kernel.personal_data.erase (owner user actor) calls this definer to remove
-- attachments linked to erased parties or whose filename mentions the personal-data probe. Deleting rows fires
-- conversation_attachment_doom to schedule blob deletion in the same transaction.
CREATE OR REPLACE FUNCTION ludy_kernel.personal_data_erase_conversation_attachments(
  p_party_ids uuid[],
  p_kind text,
  p_value text
) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_party_ids uuid[] := COALESCE(p_party_ids, ARRAY[]::uuid[]);
  v_match_text boolean := false;
  v_rows integer;
BEGIN
  IF v_org IS NULL
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
     OR (ludy_kernel.ctx_verified() ->> 'role') IS DISTINCT FROM 'owner' THEN
    RAISE EXCEPTION 'PERSONAL_DATA_OWNER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_kind IS NOT NULL OR p_value IS NOT NULL THEN
    PERFORM ludy_kernel.text_mention_pattern(p_kind, p_value);
    v_match_text := NOT (p_kind = 'digits' AND pg_catalog.length(p_value) < 10);
  END IF;
  DELETE FROM ludy_kernel.conversation_attachment a
  WHERE a.org_id = v_org
    AND (
      (
        pg_catalog.cardinality(v_party_ids) > 0
        AND EXISTS (
          SELECT 1
          FROM ludy_kernel.conversation_message m
          JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
          LEFT JOIN ludy_kernel.conversation_identity ci ON ci.org_id = c.org_id AND ci.id = c.identity_id
          LEFT JOIN ludy_kernel.conversation_identity mi ON mi.org_id = m.org_id AND mi.id = m.author_identity_id
          JOIN ludy_kernel.party lp
            ON lp.org_id = v_org
           AND lp.kind = 'person'
           AND lp.id = ANY (v_party_ids)
           AND (lp.id = c.party_id OR lp.id = ci.party_id OR lp.id = mi.party_id)
          WHERE m.org_id = a.org_id
            AND m.id = a.message_id
        )
      )
      OR (
        v_match_text
        AND a.file_name IS NOT NULL
        AND ludy_kernel.text_mentions(a.file_name, p_kind, p_value)
      )
    );
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.personal_data_erase_conversation_attachments(uuid[], text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.personal_data_erase_conversation_attachments(uuid[], text, text) TO ludy_app;
