-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel conversations (#9833, Slice 2): add Dy voice-note transcript and PDF/office summary columns on
-- ludy_kernel.conversation_attachment, org-level auto_attachment_ai toggle on ludy_kernel.conversation_setting,
-- guard stored attachment immutability while allowing system-only AI state updates, and extend PDPL erasure
-- to match ai_note text as well as file_name and linked person parties.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.conversation_attachment
  ADD COLUMN IF NOT EXISTS ai_state text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS ai_note text,
  ADD COLUMN IF NOT EXISTS ai_tainted boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS ai_error_code text,
  ADD COLUMN IF NOT EXISTS ai_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS ai_completed_at timestamptz;

ALTER TABLE ludy_kernel.conversation_attachment DROP CONSTRAINT IF EXISTS conversation_attachment_ai_state_check;
ALTER TABLE ludy_kernel.conversation_attachment ADD CONSTRAINT conversation_attachment_ai_state_check
  CHECK (ai_state IN ('none', 'requested', 'ready', 'failed')) NOT VALID;
ALTER TABLE ludy_kernel.conversation_attachment VALIDATE CONSTRAINT conversation_attachment_ai_state_check;

ALTER TABLE ludy_kernel.conversation_attachment DROP CONSTRAINT IF EXISTS conversation_attachment_ai_note_check;
ALTER TABLE ludy_kernel.conversation_attachment ADD CONSTRAINT conversation_attachment_ai_note_check
  CHECK (ai_note IS NULL OR (pg_catalog.btrim(ai_note) <> '' AND pg_catalog.char_length(ai_note) <= 8000)) NOT VALID;
ALTER TABLE ludy_kernel.conversation_attachment VALIDATE CONSTRAINT conversation_attachment_ai_note_check;

ALTER TABLE ludy_kernel.conversation_attachment DROP CONSTRAINT IF EXISTS conversation_attachment_ai_tainted_check;
ALTER TABLE ludy_kernel.conversation_attachment ADD CONSTRAINT conversation_attachment_ai_tainted_check
  CHECK (ai_note IS NULL OR ai_tainted = true) NOT VALID;
ALTER TABLE ludy_kernel.conversation_attachment VALIDATE CONSTRAINT conversation_attachment_ai_tainted_check;

ALTER TABLE ludy_kernel.conversation_attachment DROP CONSTRAINT IF EXISTS conversation_attachment_ai_error_code_check;
ALTER TABLE ludy_kernel.conversation_attachment ADD CONSTRAINT conversation_attachment_ai_error_code_check
  CHECK (ai_error_code IS NULL OR ai_error_code ~ '^[A-Za-z0-9_.:-]{1,64}$') NOT VALID;
ALTER TABLE ludy_kernel.conversation_attachment VALIDATE CONSTRAINT conversation_attachment_ai_error_code_check;

ALTER TABLE ludy_kernel.conversation_attachment DROP CONSTRAINT IF EXISTS conversation_attachment_ai_invariant_check;
ALTER TABLE ludy_kernel.conversation_attachment ADD CONSTRAINT conversation_attachment_ai_invariant_check CHECK (
  (
    ai_state = 'none'
    AND ai_note IS NULL AND ai_tainted = false AND ai_error_code IS NULL AND ai_completed_at IS NULL
  )
  OR (
    ai_state = 'requested'
    AND state = 'stored' AND media_kind IN ('audio', 'file')
    AND ai_requested_at IS NOT NULL
    AND ai_note IS NULL AND ai_tainted = false AND ai_error_code IS NULL AND ai_completed_at IS NULL
  )
  OR (
    ai_state = 'ready'
    AND state = 'stored' AND media_kind IN ('audio', 'file')
    AND ai_note IS NOT NULL AND ai_tainted = true AND ai_error_code IS NULL AND ai_completed_at IS NOT NULL
  )
  OR (
    ai_state = 'failed'
    AND state = 'stored' AND media_kind IN ('audio', 'file')
    AND ai_note IS NULL AND ai_tainted = false AND ai_error_code IS NOT NULL AND ai_completed_at IS NOT NULL
  )
) NOT VALID;
ALTER TABLE ludy_kernel.conversation_attachment VALIDATE CONSTRAINT conversation_attachment_ai_invariant_check;

ALTER TABLE ludy_kernel.conversation_setting
  ADD COLUMN IF NOT EXISTS auto_attachment_ai boolean NOT NULL DEFAULT true;

GRANT UPDATE (ai_state, ai_note, ai_tainted, ai_error_code, ai_requested_at, ai_completed_at)
  ON ludy_kernel.conversation_attachment TO ludy_tenant;

GRANT UPDATE (auto_attachment_ai)
  ON ludy_kernel.conversation_setting TO ludy_tenant;

-- Stored attachment bytes and metadata are final; once stored, only the system-written AI transcript/summary fields
-- may transition. Failed attachments remain completely immutable.
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_attachment_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (NEW.org_id, NEW.id, NEW.message_id, NEW.channel_connection_id, NEW.kind, NEW.storage_key, NEW.created_at)
     IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.message_id, OLD.channel_connection_id, OLD.kind, OLD.storage_key, OLD.created_at) THEN
    RAISE EXCEPTION 'ATTACHMENT_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'an attachment keeps its message and its blob key';
  END IF;
  IF OLD.state = 'failed' THEN
    RAISE EXCEPTION 'ATTACHMENT_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'a failed attachment never changes';
  END IF;
  IF OLD.state = 'stored' THEN
    IF (
      NEW.state, NEW.media_kind, NEW.file_name, NEW.duration_seconds, NEW.source_url, NEW.source_ref,
      NEW.generation, NEW.sha256, NEW.content_type, NEW.size_bytes, NEW.width, NEW.height,
      NEW.requested_at, NEW.fetch_attempts, NEW.stored_at, NEW.failure_code, NEW.failed_at
    ) IS DISTINCT FROM (
      OLD.state, OLD.media_kind, OLD.file_name, OLD.duration_seconds, OLD.source_url, OLD.source_ref,
      OLD.generation, OLD.sha256, OLD.content_type, OLD.size_bytes, OLD.width, OLD.height,
      OLD.requested_at, OLD.fetch_attempts, OLD.stored_at, OLD.failure_code, OLD.failed_at
    ) THEN
      RAISE EXCEPTION 'ATTACHMENT_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'a stored attachment keeps its bytes and metadata';
    END IF;
    IF NEW.ai_note IS NOT NULL AND NEW.ai_tainted IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'ATTACHMENT_AI_TAINTED' USING ERRCODE = '42501', DETAIL = 'an attachment AI note is always tainted';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_attachment_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- Sealed-context owner-only PDPL erasure helper (#9833): removes attachments linked to erased person parties or whose
-- filename or Dy transcript/summary (ai_note) mentions the personal-data probe. Deleting rows fires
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
        AND (
          (a.file_name IS NOT NULL AND ludy_kernel.text_mentions(a.file_name, p_kind, p_value))
          OR (a.ai_note IS NOT NULL AND ludy_kernel.text_mentions(a.ai_note, p_kind, p_value))
        )
      )
    );
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.personal_data_erase_conversation_attachments(uuid[], text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.personal_data_erase_conversation_attachments(uuid[], text, text) TO ludy_app;
