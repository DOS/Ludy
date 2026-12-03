-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Slice 7c-2 (#6022): Signer-side clause Q&A threads (ludy_sign.envelope_comment),
-- OTP-gated ludy_sign.public_add_comment, public_record_view thread projection, and
-- relationship_kind = 'revision' lineage support.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Allow relationship_kind = 'revision' on ludy_sign.envelope + envelope_guard()
-- ---------------------------------------------------------------------------

ALTER TABLE ludy_sign.envelope
  DROP CONSTRAINT IF EXISTS envelope_relationship_kind_ck;
ALTER TABLE ludy_sign.envelope
  ADD CONSTRAINT envelope_relationship_kind_ck
  CHECK (relationship_kind IS NULL OR relationship_kind IN ('renewal', 'addendum', 'termination', 'revision'));

CREATE OR REPLACE FUNCTION ludy_sign.envelope_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_old jsonb;
  v_new jsonb;
  v_keep text[] := ARRAY['version', 'updated_at'];
  v_cur_role oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER);
  v_inherit_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.template_inherit_inspect(uuid,uuid)'::pg_catalog.regprocedure);
  v_correct_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.correct_signer_recipient(uuid,uuid,text,text,text,text,boolean,timestamptz)'::pg_catalog.regprocedure);
  v_cleanup_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.cleanup_meeting_minutes_envelopes(uuid,uuid,boolean,uuid[])'::pg_catalog.regprocedure);
  v_doc_sync_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.envelope_document_sync()'::pg_catalog.regprocedure);
  v_packet_pages integer := 0;
BEGIN
  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'only a draft envelope can be deleted';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
      RETURN NEW;
    END IF;
    IF NEW.status <> 'draft' OR NEW.inspect_status <> 'pending' OR NEW.inspect_error IS NOT NULL
       OR NEW.direct_link_id IS NOT NULL
       OR NEW.page_count IS NOT NULL OR NEW.page_dimensions_json IS NOT NULL OR NEW.detected_tags_json IS NOT NULL
       OR NEW.seal_status IS NOT NULL
       OR NEW.sealed_file_id IS NOT NULL OR NEW.sealed_storage_key IS NOT NULL
       OR NEW.sealed_generation IS NOT NULL OR NEW.sealed_sha256 IS NOT NULL
       OR NEW.certificate_file_id IS NOT NULL OR NEW.certificate_storage_key IS NOT NULL
       OR NEW.certificate_generation IS NOT NULL OR NEW.certificate_sha256 IS NOT NULL
       OR NEW.certificate_code IS NOT NULL OR NEW.sent_at IS NOT NULL OR NEW.completed_at IS NOT NULL
       OR NEW.declined_at IS NOT NULL OR NEW.decline_acknowledged_at IS NOT NULL OR NEW.decline_acknowledged_by IS NOT NULL
       OR NEW.voided_at IS NOT NULL OR NEW.voided_by IS NOT NULL
       OR NEW.void_reason IS NOT NULL OR NEW.expired_at IS NOT NULL
       OR NEW.retained_org_visible IS NOT NULL OR NEW.retained_reader_ids IS NOT NULL THEN
      RAISE EXCEPTION 'ENVELOPE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'an envelope starts as an uninspected draft without sealing or completion data';
    END IF;
    IF NEW.parent_envelope_id IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1
        FROM ludy_sign.envelope p
        WHERE p.org_id = NEW.org_id
          AND p.id = NEW.parent_envelope_id
          AND p.source_kind <> 'meeting_minutes'
          AND (
            (NEW.relationship_kind = 'revision' AND p.status IN ('draft', 'sent', 'in_progress', 'declined', 'voided', 'expired'))
            OR (NEW.relationship_kind IN ('renewal', 'addendum', 'termination') AND p.status = 'completed')
          )
          AND (
            p.source_kind <> 'hr_contract'
            OR (NEW.source_kind = 'hr_contract' AND NEW.source_id IS NOT DISTINCT FROM p.source_id)
          )
      ) THEN
        RAISE EXCEPTION 'SIGN_INVALID_PARENT' USING ERRCODE = '42501', DETAIL = 'parent envelope is invalid for this relationship kind in the organization';
      END IF;
    END IF;
    IF NEW.share_summary_with_signers IS TRUE OR NEW.shared_summary_json IS NOT NULL THEN
      IF v_actor <> 'user'
         OR ludy_kernel.ctx_agent_id() IS NOT NULL
         OR ludy_kernel.ctx_user_id() IS NULL
         OR NOT EXISTS (
           SELECT 1 FROM ludy_kernel.tenant_member m
           WHERE m.org_id = NEW.org_id
             AND m.user_id = ludy_kernel.ctx_user_id()
             AND m.role IN ('owner', 'admin', 'member')
             AND (m.role IN ('owner', 'admin') OR m.user_id = NEW.created_by)
         ) THEN
        RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'only the envelope creator, owner, or admin can set the counterparty summary';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;
  v_old := pg_catalog.to_jsonb(OLD) - v_keep;
  v_new := pg_catalog.to_jsonb(NEW) - v_keep;
  IF v_old IS NOT DISTINCT FROM v_new THEN
    RETURN NEW;
  END IF;
  IF (NEW.org_id, NEW.id, NEW.created_by, NEW.created_at,
      NEW.source_kind, NEW.source_id, NEW.source_revision, NEW.direct_link_id, NEW.source_file_id, NEW.source_storage_key, NEW.source_generation, NEW.source_sha256,
      NEW.parent_envelope_id, NEW.relationship_kind)
     IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.created_by, OLD.created_at,
      OLD.source_kind, OLD.source_id, OLD.source_revision, OLD.direct_link_id, OLD.source_file_id, OLD.source_storage_key, OLD.source_generation, OLD.source_sha256,
      OLD.parent_envelope_id, OLD.relationship_kind) THEN
    RAISE EXCEPTION 'ENVELOPE_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'envelope identity, lineage, and source document columns are immutable';
  END IF;
  IF OLD.status = 'draft'
     AND NEW.status = 'draft'
     AND v_inherit_owner IS NOT NULL
     AND v_cur_role = v_inherit_owner
     AND pg_catalog.current_setting('ludy.sign_template_inherit', true) IS NOT DISTINCT FROM NEW.id::text
     AND OLD.inspect_status = 'pending'
     AND NEW.inspect_status = 'passed'
     AND NEW.page_count IS NOT NULL
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['inspect_status', 'inspect_error', 'page_count', 'page_dimensions_json', 'detected_tags_json', 'updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['inspect_status', 'inspect_error', 'page_count', 'page_dimensions_json', 'detected_tags_json', 'updated_at']) THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'draft'
     AND NEW.status = 'draft'
     AND v_doc_sync_owner IS NOT NULL
     AND v_cur_role = v_doc_sync_owner
     AND pg_catalog.current_setting('ludy.sign_doc_sync', true) = NEW.id::text
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['inspect_status', 'inspect_error', 'page_count', 'page_dimensions_json', 'detected_tags_json', 'updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['inspect_status', 'inspect_error', 'page_count', 'page_dimensions_json', 'detected_tags_json', 'updated_at']) THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'completed'
     AND NEW.status = 'completed'
     AND NEW.sealed_file_id IS NULL
     AND OLD.sealed_file_id IS NULL
     AND v_correct_owner IS NOT NULL
     AND v_cur_role = v_correct_owner
     AND pg_catalog.current_setting('ludy.sign_correct_signer', true) = NEW.id::text
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['completed_at', 'version', 'updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['completed_at', 'version', 'updated_at']) THEN
    RETURN NEW;
  END IF;
  IF v_cleanup_owner IS NOT NULL
     AND v_cur_role = v_cleanup_owner
     AND pg_catalog.current_setting('ludy.sign_meeting_cleanup', true) = NEW.org_id::text
     AND OLD.source_kind = 'meeting_minutes' THEN
    IF OLD.status = 'completed'
       AND NEW.status = 'completed'
       AND OLD.retained_org_visible IS NULL
       AND OLD.retained_reader_ids IS NULL
       AND NEW.retained_org_visible IS NOT NULL
       AND NEW.retained_reader_ids IS NOT NULL
       AND (pg_catalog.to_jsonb(OLD) - ARRAY['retained_org_visible', 'retained_reader_ids', 'updated_at'])
           IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['retained_org_visible', 'retained_reader_ids', 'updated_at']) THEN
      RETURN NEW;
    END IF;
    IF OLD.status <> 'completed'
       AND OLD.sealed_file_id IS NULL
       AND (
         (OLD.status IN ('draft', 'sent', 'in_progress')
          AND NEW.status = 'voided'
          AND NEW.voided_at IS NOT NULL
          AND NEW.void_reason = 'meeting_deleted')
         OR (OLD.status IN ('voided', 'expired', 'declined')
             AND NEW.status = OLD.status
             AND NEW.voided_at IS NOT DISTINCT FROM OLD.voided_at
             AND NEW.void_reason IS NULL)
       )
       AND NEW.title = '[Erased meeting minutes]'
       AND NEW.subject IS NULL
       AND NEW.message IS NULL
       AND NEW.inspect_error IS NULL
       AND NEW.detected_tags_json IS NULL
       AND NEW.share_summary_with_signers IS FALSE
       AND NEW.shared_summary_json IS NULL
       AND NEW.retained_org_visible IS NULL
       AND NEW.retained_reader_ids IS NULL
       AND (pg_catalog.to_jsonb(OLD) - ARRAY[
             'status', 'voided_at', 'void_reason', 'title', 'subject', 'message',
             'inspect_error', 'detected_tags_json', 'share_summary_with_signers',
             'shared_summary_json', 'version', 'updated_at'
           ])
           IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY[
             'status', 'voided_at', 'void_reason', 'title', 'subject', 'message',
             'inspect_error', 'detected_tags_json', 'share_summary_with_signers',
             'shared_summary_json', 'version', 'updated_at'
           ]) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF (NEW.inspect_status, NEW.inspect_error, NEW.page_count, NEW.page_dimensions_json, NEW.detected_tags_json,
      NEW.seal_status, NEW.sealed_file_id, NEW.sealed_storage_key, NEW.sealed_generation, NEW.sealed_sha256,
      NEW.certificate_file_id, NEW.certificate_storage_key, NEW.certificate_generation, NEW.certificate_sha256,
      NEW.certificate_code, NEW.completed_at, NEW.declined_at, NEW.expired_at,
      NEW.retained_org_visible, NEW.retained_reader_ids)
     IS DISTINCT FROM (OLD.inspect_status, OLD.inspect_error, OLD.page_count, OLD.page_dimensions_json, OLD.detected_tags_json,
      OLD.seal_status, OLD.sealed_file_id, OLD.sealed_storage_key, OLD.sealed_generation, OLD.sealed_sha256,
      OLD.certificate_file_id, OLD.certificate_storage_key, OLD.certificate_generation, OLD.certificate_sha256,
      OLD.certificate_code, OLD.completed_at, OLD.declined_at, OLD.expired_at,
      OLD.retained_org_visible, OLD.retained_reader_ids) THEN
    RAISE EXCEPTION 'ENVELOPE_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'inspection, sealed, and completion metadata are system-managed';
  END IF;
  IF (NEW.share_summary_with_signers, NEW.shared_summary_json)
     IS DISTINCT FROM (OLD.share_summary_with_signers, OLD.shared_summary_json) THEN
    IF v_actor <> 'user'
       OR ludy_kernel.ctx_agent_id() IS NOT NULL
       OR ludy_kernel.ctx_user_id() IS NULL
       OR NOT EXISTS (
         SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = NEW.org_id
           AND m.user_id = ludy_kernel.ctx_user_id()
           AND m.role IN ('owner', 'admin', 'member')
           AND (m.role IN ('owner', 'admin') OR m.user_id = OLD.created_by)
       ) THEN
      RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'only the envelope creator, owner, or admin can update the counterparty summary';
    END IF;
  END IF;
  IF OLD.status = 'declined' AND NEW.status = 'declined' THEN
    IF OLD.decline_acknowledged_at IS NOT NULL
       OR NEW.decline_acknowledged_at IS NULL
       OR NEW.decline_acknowledged_by IS DISTINCT FROM ludy_kernel.ctx_user_id()
       OR (pg_catalog.to_jsonb(OLD) - ARRAY['decline_acknowledged_at', 'decline_acknowledged_by', 'version', 'updated_at'])
          IS DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['decline_acknowledged_at', 'decline_acknowledged_by', 'version', 'updated_at']) THEN
      RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'only decline acknowledgment metadata can change once on a declined envelope';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status IN ('draft', 'sent', 'in_progress') AND NEW.status = 'voided' THEN
    IF NEW.voided_at IS NULL OR (pg_catalog.to_jsonb(OLD) - ARRAY['status', 'voided_at', 'voided_by', 'void_reason', 'version', 'updated_at'])
       IS DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['status', 'voided_at', 'voided_by', 'void_reason', 'version', 'updated_at']) THEN
      RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'only void metadata can change when voiding';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'draft' THEN
    IF NEW.status = 'draft' THEN
      IF (NEW.sent_at, NEW.voided_at, NEW.voided_by, NEW.void_reason, NEW.decline_acknowledged_at, NEW.decline_acknowledged_by)
         IS DISTINCT FROM (OLD.sent_at, OLD.voided_at, OLD.voided_by, OLD.void_reason, OLD.decline_acknowledged_at, OLD.decline_acknowledged_by) THEN
        RAISE EXCEPTION 'ENVELOPE_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'lifecycle timestamps cannot be modified on a draft';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.status = 'sent' THEN
      IF OLD.inspect_status <> 'passed' THEN
        RAISE EXCEPTION 'ENVELOPE_NOT_INSPECTED' USING ERRCODE = '42501', DETAIL = 'source PDF must pass inspection before sending';
      END IF;
      IF EXISTS (
        SELECT 1 FROM ludy_sign.envelope_document ed
        WHERE ed.org_id = NEW.org_id
          AND ed.envelope_id = NEW.id
          AND (ed.inspect_status <> 'passed' OR ed.page_count IS NULL)
      ) THEN
        RAISE EXCEPTION 'ENVELOPE_NOT_INSPECTED' USING ERRCODE = '42501', DETAIL = 'all packet documents must pass inspection before sending';
      END IF;
      SELECT COALESCE(pg_catalog.sum(ed.page_count)::integer, 0)
      INTO v_packet_pages
      FROM ludy_sign.envelope_document ed
      WHERE ed.org_id = NEW.org_id
        AND ed.envelope_id = NEW.id;
      IF v_packet_pages > 200 THEN
        RAISE EXCEPTION 'ENVELOPE_NOT_INSPECTED' USING ERRCODE = '42501', DETAIL = 'packet page count exceeds 200 pages';
      END IF;
      IF NEW.sent_at IS NULL OR (pg_catalog.to_jsonb(OLD) - ARRAY['status', 'sent_at', 'version', 'updated_at'])
         IS DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['status', 'sent_at', 'version', 'updated_at']) THEN
        RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'only status and sent_at can change when sending';
      END IF;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'ENVELOPE_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'draft envelope can only move to sent or voided';
  END IF;
  IF OLD.status IN ('sent', 'in_progress') AND NEW.status = OLD.status THEN
    IF (pg_catalog.to_jsonb(OLD) - ARRAY['share_summary_with_signers', 'shared_summary_json', 'version', 'updated_at'])
       IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['share_summary_with_signers', 'shared_summary_json', 'version', 'updated_at']) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'envelope is frozen after leaving draft';
END $$;

-- ---------------------------------------------------------------------------
-- 2. ludy_sign.envelope_comment table, indexes, guard trigger, and RLS
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ludy_sign.envelope_comment (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  envelope_id uuid NOT NULL,
  signer_id uuid NOT NULL,
  parent_comment_id uuid NULL,
  document_id uuid NULL,
  doc_index integer NOT NULL DEFAULT 1 CHECK (doc_index BETWEEN 1 AND 5),
  page_number integer NOT NULL DEFAULT 1 CHECK (page_number BETWEEN 1 AND 200),
  quote_excerpt text NULL CHECK (quote_excerpt IS NULL OR pg_catalog.char_length(quote_excerpt) BETWEEN 1 AND 500),
  author_type text NOT NULL CHECK (author_type IN ('signer', 'member')),
  author_user_id uuid NULL REFERENCES ludy_kernel.user_account (id),
  author_label text NULL CHECK (author_label IS NULL OR pg_catalog.char_length(author_label) BETWEEN 1 AND 200),
  body text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(body)) BETWEEN 1 AND 1000),
  tainted boolean NOT NULL DEFAULT true CHECK (author_type <> 'signer' OR tainted = true),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'resolved')),
  signer_identity_hash text NULL CHECK (signer_identity_hash IS NULL OR signer_identity_hash ~ '^[0-9a-f]{64}$'),
  author_email_hash text NULL CHECK (author_email_hash IS NULL OR author_email_hash ~ '^[0-9a-f]{64}$'),
  ip_hash text NULL CHECK (ip_hash IS NULL OR ip_hash ~ '^[0-9a-f]{64}$'),
  user_agent text NULL CHECK (user_agent IS NULL OR pg_catalog.char_length(user_agent) <= 500),
  resolved_by uuid NULL REFERENCES ludy_kernel.user_account (id),
  resolved_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT envelope_comment_envelope_fk
    FOREIGN KEY (org_id, envelope_id) REFERENCES ludy_sign.envelope (org_id, id) ON DELETE CASCADE,
  CONSTRAINT envelope_comment_signer_fk
    FOREIGN KEY (org_id, signer_id) REFERENCES ludy_sign.signer (org_id, id) ON DELETE CASCADE,
  CONSTRAINT envelope_comment_parent_fk
    FOREIGN KEY (org_id, parent_comment_id) REFERENCES ludy_sign.envelope_comment (org_id, id) ON DELETE CASCADE,
  CONSTRAINT envelope_comment_document_fk
    FOREIGN KEY (org_id, document_id) REFERENCES ludy_sign.envelope_document (org_id, id) ON DELETE SET NULL,
  CONSTRAINT envelope_comment_not_self_parent_ck
    CHECK (parent_comment_id IS NULL OR parent_comment_id <> id),
  CONSTRAINT envelope_comment_resolved_pair_ck
    CHECK ((status = 'resolved' AND resolved_at IS NOT NULL) OR (status <> 'resolved' AND resolved_at IS NULL AND resolved_by IS NULL))
);

CREATE INDEX IF NOT EXISTS envelope_comment_envelope_idx
  ON ludy_sign.envelope_comment (org_id, envelope_id, created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS envelope_comment_signer_idx
  ON ludy_sign.envelope_comment (org_id, signer_id, envelope_id, signer_identity_hash, created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS envelope_comment_parent_idx
  ON ludy_sign.envelope_comment (org_id, parent_comment_id)
  WHERE parent_comment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS envelope_comment_author_user_idx
  ON ludy_sign.envelope_comment (author_user_id)
  WHERE author_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS envelope_comment_resolved_by_idx
  ON ludy_sign.envelope_comment (resolved_by)
  WHERE resolved_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS envelope_comment_document_idx
  ON ludy_sign.envelope_comment (org_id, document_id)
  WHERE document_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS envelope_comment_author_email_hash_idx
  ON ludy_sign.envelope_comment (org_id, author_email_hash)
  WHERE author_email_hash IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_sign.envelope_comment_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_env_source_kind text;
  v_signer_match boolean := false;
  v_parent record;
  v_profile record;
  v_erase_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.personal_erase_unsealed_signers(text,text)'::pg_catalog.regprocedure);
  v_cur_role oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER);
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF v_actor IS NULL OR v_actor = 'system' THEN
      RETURN OLD;
    END IF;
    IF v_erase_owner IS NOT NULL
       AND v_cur_role = v_erase_owner
       AND pg_catalog.current_setting('ludy.sign_personal_erase', true) = OLD.org_id::text
       AND v_actor = 'user'
       AND ludy_kernel.ctx_agent_id() IS NULL
       AND ludy_kernel.ctx_org_id() = OLD.org_id
       AND EXISTS (
         SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = OLD.org_id AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
       ) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'SIGN_COMMENT_IMMUTABLE'
      USING ERRCODE = '42501',
            DETAIL = 'comments cannot be deleted directly';
  END IF;

  IF v_actor IS NULL OR v_actor = 'system' THEN
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF (pg_catalog.to_jsonb(OLD) - ARRAY['updated_at'])
       IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['updated_at']) THEN
      RETURN NEW;
    END IF;

    IF (NEW.org_id, NEW.id, NEW.envelope_id, NEW.signer_id, NEW.parent_comment_id, NEW.document_id,
        NEW.doc_index, NEW.page_number, NEW.quote_excerpt, NEW.author_type, NEW.author_user_id,
        NEW.author_label, NEW.body, NEW.tainted, NEW.signer_identity_hash, NEW.author_email_hash, NEW.ip_hash, NEW.user_agent, NEW.created_at)
       IS DISTINCT FROM
       (OLD.org_id, OLD.id, OLD.envelope_id, OLD.signer_id, OLD.parent_comment_id, OLD.document_id,
        OLD.doc_index, OLD.page_number, OLD.quote_excerpt, OLD.author_type, OLD.author_user_id,
        OLD.author_label, OLD.body, OLD.tainted, OLD.signer_identity_hash, OLD.author_email_hash, OLD.ip_hash, OLD.user_agent, OLD.created_at) THEN
      RAISE EXCEPTION 'SIGN_COMMENT_IMMUTABLE'
        USING ERRCODE = '42501',
              DETAIL = 'comment identity, author, and body are immutable after insert';
    END IF;

    IF NOT (
      (OLD.status = 'open' AND NEW.status IN ('open', 'answered', 'resolved'))
      OR (OLD.status = 'answered' AND NEW.status IN ('answered', 'resolved'))
      OR (OLD.status = 'resolved' AND NEW.status = 'resolved')
    ) THEN
      RAISE EXCEPTION 'SIGN_COMMENT_INVALID_STATUS'
        USING ERRCODE = '42501',
              DETAIL = 'invalid comment status transition';
    END IF;

    IF OLD.status = 'resolved'
       AND (NEW.resolved_by IS DISTINCT FROM OLD.resolved_by OR NEW.resolved_at IS DISTINCT FROM OLD.resolved_at) THEN
      RAISE EXCEPTION 'SIGN_COMMENT_IMMUTABLE'
        USING ERRCODE = '42501',
              DETAIL = 'resolved metadata is immutable after resolution';
    END IF;

    IF OLD.status <> 'resolved' AND NEW.status = 'resolved' AND v_actor = 'user' THEN
      NEW.resolved_by := ludy_kernel.ctx_user_id();
      NEW.resolved_at := COALESCE(NEW.resolved_at, pg_catalog.now());
    END IF;

    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;

  SELECT e.source_kind
  INTO v_env_source_kind
  FROM ludy_sign.envelope e
  WHERE e.org_id = NEW.org_id
    AND e.id = NEW.envelope_id
  FOR SHARE;

  IF NOT FOUND OR v_env_source_kind IN ('hr_contract', 'meeting_minutes') THEN
    RAISE EXCEPTION 'SIGN_CONFIDENTIAL_COMMENTS_FORBIDDEN'
      USING ERRCODE = '42501',
            DETAIL = 'comments are forbidden on confidential HR contract and meeting minutes envelopes';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM ludy_sign.signer s
    WHERE s.org_id = NEW.org_id
      AND s.envelope_id = NEW.envelope_id
      AND s.id = NEW.signer_id
  )
  INTO v_signer_match;

  IF NOT v_signer_match THEN
    RAISE EXCEPTION 'SIGN_INVALID_SIGNER'
      USING ERRCODE = '23503',
            DETAIL = 'signer_id must belong to the same envelope and organization';
  END IF;

  IF NEW.parent_comment_id IS NOT NULL THEN
    SELECT c.envelope_id, c.signer_id, c.signer_identity_hash
    INTO v_parent
    FROM ludy_sign.envelope_comment c
    WHERE c.org_id = NEW.org_id
      AND c.id = NEW.parent_comment_id;

    IF NOT FOUND OR v_parent.envelope_id IS DISTINCT FROM NEW.envelope_id OR v_parent.signer_id IS DISTINCT FROM NEW.signer_id THEN
      RAISE EXCEPTION 'SIGN_INVALID_PARENT_COMMENT'
        USING ERRCODE = '23503',
              DETAIL = 'parent_comment_id must belong to the same envelope and signer thread';
    END IF;
  END IF;

  -- Bind tenant user inserts strictly to member replies authored by the authenticated ctx_user_id()
  -- so authenticated org writers can never forge 'signer' questions or spoof another user's identity.
  IF v_actor = 'user' THEN
    NEW.author_type := 'member';
    NEW.author_user_id := ludy_kernel.ctx_user_id();
    NEW.author_email_hash := NULL;
    IF pg_catalog.has_function_privilege('ludy_kernel.member_profiles(uuid[])', 'EXECUTE') THEN
      SELECT p.display_name, p.email
      INTO v_profile
      FROM ludy_kernel.member_profiles(ARRAY[NEW.author_user_id]) p
      LIMIT 1;
      NEW.author_label := pg_catalog.left(
        COALESCE(
          NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_profile.display_name, v_profile.email, ''), '[[:cntrl:]]+', ' ', 'g')), ''),
          'Sender'
        ),
        200
      );
    ELSE
      NEW.author_label := pg_catalog.left(
        COALESCE(
          NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(NEW.author_label, ''), '[[:cntrl:]]+', ' ', 'g')), ''),
          'Sender'
        ),
        200
      );
    END IF;
    IF NEW.parent_comment_id IS NULL THEN
      NEW.signer_identity_hash := NULL;
    ELSE
      NEW.signer_identity_hash := v_parent.signer_identity_hash;
    END IF;
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_sign.envelope_comment_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS envelope_comment_guard ON ludy_sign.envelope_comment;
CREATE TRIGGER envelope_comment_guard
  BEFORE INSERT OR UPDATE OR DELETE ON ludy_sign.envelope_comment
  FOR EACH ROW
  EXECUTE FUNCTION ludy_sign.envelope_comment_guard();

SELECT ludy_kernel.apply_tenant_rls('ludy_sign.envelope_comment');

DROP POLICY IF EXISTS envelope_comment_select ON ludy_sign.envelope_comment;
CREATE POLICY envelope_comment_select ON ludy_sign.envelope_comment
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_comment.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member', 'viewer')
      )
    )
  );

DROP POLICY IF EXISTS writer_insert ON ludy_sign.envelope_comment;
CREATE POLICY writer_insert ON ludy_sign.envelope_comment
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_comment.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS writer_update ON ludy_sign.envelope_comment;
CREATE POLICY writer_update ON ludy_sign.envelope_comment
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_comment.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_comment.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS writer_delete ON ludy_sign.envelope_comment;
CREATE POLICY writer_delete ON ludy_sign.envelope_comment
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) = 'system');

DROP POLICY IF EXISTS hr_contract_envelope_access ON ludy_sign.envelope_comment;
CREATE POLICY hr_contract_envelope_access ON ludy_sign.envelope_comment
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    EXISTS (
      SELECT 1
      FROM ludy_sign.envelope e
      WHERE e.org_id = envelope_comment.org_id
        AND e.id = envelope_comment.envelope_id
        AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM ludy_sign.envelope e
      WHERE e.org_id = envelope_comment.org_id
        AND e.id = envelope_comment.envelope_id
        AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
    )
  );

-- ---------------------------------------------------------------------------
-- 3. Public definer: ludy_sign.public_add_comment
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.public_add_comment(
  p_token_sha256 text,
  p_doc_index integer DEFAULT 1,
  p_page_number integer DEFAULT 1,
  p_quote_excerpt text DEFAULT NULL,
  p_body text DEFAULT '',
  p_ip_hash text DEFAULT NULL,
  p_user_agent text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_lookup record;
  v_env record;
  v_signer record;
  v_tok record;
  v_tenant record;
  v_otp_verified boolean := false;
  v_doc_id uuid := NULL;
  v_doc_count integer := 0;
  v_doc_pages integer := 1;
  v_doc_index integer := COALESCE(p_doc_index, 1);
  v_page_number integer := COALESCE(p_page_number, 1);
  v_clean_body text;
  v_clean_quote text;
  v_signer_count integer := 0;
  v_env_count integer := 0;
  v_signer_identity_hash text;
  v_author_email_hash text;
  v_ip_hash text;
  v_ua text := pg_catalog.left(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_user_agent, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 500);
  v_author_label text;
  v_actor_label text;
  v_comment_id uuid;
  v_created_at timestamptz;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT tok.id AS token_id, tok.org_id, tok.envelope_id, tok.signer_id
  INTO v_lookup
  FROM ludy_sign.signing_token tok
  WHERE tok.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  -- Canonical lock order: envelope -> signer -> signing_token.
  SELECT e.*
  INTO v_env
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_lookup.org_id
    AND e.id = v_lookup.envelope_id
  FOR UPDATE;

  SELECT s.*
  INTO v_signer
  FROM ludy_sign.signer s
  WHERE s.org_id = v_lookup.org_id
    AND s.envelope_id = v_lookup.envelope_id
    AND s.id = v_lookup.signer_id
  FOR UPDATE;

  SELECT tok.*
  INTO v_tok
  FROM ludy_sign.signing_token tok
  WHERE tok.org_id = v_lookup.org_id
    AND tok.id = v_lookup.token_id
  FOR UPDATE;

  SELECT t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_lookup.org_id;

  v_now := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());

  IF v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign')
     OR v_tok.revoked_at IS NOT NULL
     OR v_tok.expires_at <= v_now
     OR v_tok.in_person_host_user_id IS NOT NULL
     OR v_signer.signer_role = 'cc'
     OR v_env.status NOT IN ('sent', 'in_progress')
     OR (v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now)
     OR v_env.source_kind IN ('hr_contract', 'meeting_minutes') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_tok.used_at IS NOT NULL OR v_signer.status NOT IN ('pending', 'viewed') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'already_used');
  END IF;

  v_otp_verified := ludy_sign.public_otp_verified_at_for_token(v_lookup.org_id, v_signer.id, v_tok.id) IS NOT NULL;
  IF NOT v_signer.require_email_otp OR NOT v_otp_verified THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_OTP_REQUIRED',
      'httpStatus', 403,
      'message', 'Email OTP verification is required before commenting'
    );
  END IF;

  v_clean_body := pg_catalog.btrim(
    pg_catalog.regexp_replace(
      pg_catalog.replace(pg_catalog.replace(COALESCE(p_body, ''), E'\r\n', E'\n'), E'\r', E'\n'),
      E'[\\x00-\\x09\\x0B-\\x1F\\x7F]+',
      ' ',
      'g'
    )
  );
  IF v_clean_body IS NULL OR pg_catalog.char_length(v_clean_body) < 1 OR pg_catalog.char_length(v_clean_body) > 1000 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Comment body must be 1 to 1000 characters'
    );
  END IF;

  IF p_quote_excerpt IS NOT NULL THEN
    v_clean_quote := NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(p_quote_excerpt, '[[:cntrl:]]+', ' ', 'g')), '');
    IF v_clean_quote IS NOT NULL AND pg_catalog.char_length(v_clean_quote) > 500 THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'VALIDATION',
        'httpStatus', 422,
        'message', 'Quote excerpt must not exceed 500 characters'
      );
    END IF;
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_doc_count
  FROM ludy_sign.envelope_document ed
  WHERE ed.org_id = v_lookup.org_id
    AND ed.envelope_id = v_env.id;

  IF v_doc_count > 0 THEN
    SELECT ed.id, COALESCE(ed.page_count, 1)
    INTO v_doc_id, v_doc_pages
    FROM ludy_sign.envelope_document ed
    WHERE ed.org_id = v_lookup.org_id
      AND ed.envelope_id = v_env.id
      AND ed.doc_index = v_doc_index;

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'VALIDATION',
        'httpStatus', 422,
        'message', 'Invalid document index'
      );
    END IF;
  ELSE
    IF v_doc_index <> 1 THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'VALIDATION',
        'httpStatus', 422,
        'message', 'Invalid document index'
      );
    END IF;
    v_doc_pages := COALESCE(v_env.page_count, 1);
  END IF;

  IF v_page_number < 1 OR v_page_number > v_doc_pages OR v_page_number > 200 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Page number is out of range for this document'
    );
  END IF;

  v_signer_identity_hash := pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to(
        v_lookup.org_id::text
          || '|' || v_signer.id::text
          || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(v_signer.name, '')))
          || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(v_signer.email, '')))
          || '|' || v_signer.delegation_count::text,
        'UTF8'
      )
    ),
    'hex'
  );

  SELECT
    pg_catalog.count(*) FILTER (WHERE c.signer_id = v_signer.id AND c.signer_identity_hash = v_signer_identity_hash)::integer,
    pg_catalog.count(*)::integer
  INTO v_signer_count, v_env_count
  FROM ludy_sign.envelope_comment c
  WHERE c.org_id = v_lookup.org_id
    AND c.envelope_id = v_env.id
    AND c.author_type = 'signer';

  IF v_signer_count >= 10 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_COMMENT_LIMIT_REACHED',
      'httpStatus', 429,
      'message', 'Maximum 10 clause questions per signer reached'
    );
  END IF;

  IF v_env_count >= 20 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_COMMENT_LIMIT_REACHED',
      'httpStatus', 429,
      'message', 'Maximum 20 clause questions per envelope reached'
    );
  END IF;

  v_ip_hash := ludy_sign.public_keyed_ip_hash(v_lookup.org_id, p_ip_hash);
  v_author_email_hash := CASE
    WHEN NULLIF(pg_catalog.btrim(COALESCE(v_signer.email, '')), '') IS NOT NULL THEN
      pg_catalog.encode(
        pg_catalog.sha256(
          pg_catalog.convert_to(
            v_lookup.org_id::text || '|' || pg_catalog.lower(pg_catalog.btrim(v_signer.email)),
            'UTF8'
          )
        ),
        'hex'
      )
    ELSE NULL
  END;
  v_author_label := pg_catalog.left(
    COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_signer.name, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 'Signer'),
    200
  );

  INSERT INTO ludy_sign.envelope_comment (
    org_id,
    envelope_id,
    signer_id,
    parent_comment_id,
    document_id,
    doc_index,
    page_number,
    quote_excerpt,
    author_type,
    author_user_id,
    author_label,
    body,
    tainted,
    status,
    signer_identity_hash,
    author_email_hash,
    ip_hash,
    user_agent,
    created_at,
    updated_at
  )
  VALUES (
    v_lookup.org_id,
    v_env.id,
    v_signer.id,
    NULL,
    v_doc_id,
    v_doc_index,
    v_page_number,
    v_clean_quote,
    'signer',
    NULL,
    v_author_label,
    v_clean_body,
    true,
    'open',
    v_signer_identity_hash,
    v_author_email_hash,
    v_ip_hash,
    v_ua,
    v_now,
    v_now
  )
  RETURNING id, created_at
  INTO v_comment_id, v_created_at;

  v_actor_label := COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_signer.email, v_signer.name), '[[:cntrl:]]+', ' ', 'g')), ''), 'Signer');
  v_actor_label := pg_catalog.left(v_actor_label, 254);

  PERFORM ludy_sign.public_append_event(
    v_lookup.org_id,
    v_env.id,
    v_signer.id,
    'comment_added',
    'signer',
    v_actor_label,
    v_env.source_sha256,
    pg_catalog.jsonb_build_object(
      'commentId', v_comment_id,
      'docIndex', v_doc_index,
      'pageNumber', v_page_number
    ),
    v_ip_hash,
    v_ua,
    v_now
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_lookup.org_id,
    'comment', pg_catalog.jsonb_build_object(
      'id', v_comment_id,
      'parentCommentId', NULL,
      'documentId', v_doc_id,
      'docIndex', v_doc_index,
      'pageNumber', v_page_number,
      'quoteExcerpt', v_clean_quote,
      'authorType', 'signer',
      'authorLabel', v_author_label,
      'body', v_clean_body,
      'status', 'open',
      'tainted', true,
      'createdAt', pg_catalog.to_char(v_created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'resolvedAt', NULL
    )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_sign.public_add_comment(text, integer, integer, text, text, text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_sign.public_add_comment(text, integer, integer, text, text, text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 4. Update ludy_sign.public_record_view to return gated signer comments
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.public_record_view(
  p_token_sha256 text,
  p_ip_hash text DEFAULT NULL,
  p_user_agent text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_lookup record;
  v_env record;
  v_signer record;
  v_tok record;
  v_tenant record;
  v_otp_verified boolean := false;
  v_in_person boolean := false;
  v_comments_enabled boolean := false;
  v_signer_identity_hash text;
  v_author_email_hash text;
  v_ip_hash text;
  v_ua text := pg_catalog.left(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_user_agent, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 500);
  v_actor_label text;
  v_fields jsonb := '[]'::jsonb;
  v_documents jsonb := '[]'::jsonb;
  v_comments jsonb := '[]'::jsonb;
  v_deposit jsonb;
  v_dep_values jsonb := '{}'::jsonb;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT tok.id AS token_id, tok.org_id, tok.envelope_id, tok.signer_id
  INTO v_lookup
  FROM ludy_sign.signing_token tok
  WHERE tok.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- Canonical lock order: envelope -> signer -> signing_token.
  SELECT e.*
  INTO v_env
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_lookup.org_id
    AND e.id = v_lookup.envelope_id
  FOR UPDATE;

  SELECT s.*
  INTO v_signer
  FROM ludy_sign.signer s
  WHERE s.org_id = v_lookup.org_id
    AND s.envelope_id = v_lookup.envelope_id
    AND s.id = v_lookup.signer_id
  FOR UPDATE;

  SELECT tok.*
  INTO v_tok
  FROM ludy_sign.signing_token tok
  WHERE tok.org_id = v_lookup.org_id
    AND tok.id = v_lookup.token_id
  FOR UPDATE;

  SELECT t.name, t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_lookup.org_id;

  v_now := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());

  IF v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign')
     OR v_tok.revoked_at IS NOT NULL
     OR v_tok.expires_at <= v_now
     OR v_signer.signer_role = 'cc' THEN
    RETURN NULL;
  END IF;

  v_in_person := v_tok.in_person_host_user_id IS NOT NULL;
  v_otp_verified := ludy_sign.public_otp_verified_at_for_token(v_lookup.org_id, v_signer.id, v_tok.id) IS NOT NULL;

  IF v_tok.used_at IS NOT NULL
     AND v_signer.status = 'signed'
     AND NOT v_in_person
     AND v_env.status IN ('sent', 'in_progress', 'completed')
     AND v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes') THEN
    v_deposit := ludy_sign.deposit_public_summary_json(v_lookup.org_id, v_env.id);
    IF v_deposit IS NULL THEN
      RETURN NULL;
    END IF;
    IF v_signer.require_email_otp AND NOT v_otp_verified THEN
      RETURN pg_catalog.jsonb_build_object(
        'state', 'otp_required',
        'orgName', v_tenant.name,
        'title', v_env.title,
        'maskedEmail', ludy_sign.mask_email(v_signer.email),
        'inPerson', false
      );
    END IF;
    RETURN pg_catalog.jsonb_build_object(
      'state', 'already_completed',
      'title', v_env.title,
      'status', v_env.status,
      'signerRole', CASE WHEN v_signer.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
      'deposit', v_deposit
    );
  END IF;

  IF v_tok.used_at IS NOT NULL
     OR v_signer.status NOT IN ('pending', 'viewed')
     OR v_env.status NOT IN ('sent', 'in_progress')
     OR (v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now) THEN
    RETURN NULL;
  END IF;

  UPDATE ludy_sign.signing_token
  SET last_viewed_at = v_now
  WHERE org_id = v_lookup.org_id
    AND id = v_tok.id;

  IF v_signer.status = 'pending' THEN
    v_ip_hash := ludy_sign.public_keyed_ip_hash(v_lookup.org_id, p_ip_hash);
    v_actor_label := COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_signer.email, v_signer.name), '[[:cntrl:]]+', ' ', 'g')), ''), 'Signer');
    v_actor_label := pg_catalog.left(v_actor_label, 254);

    UPDATE ludy_sign.signer
    SET status = 'viewed',
        viewed_at = COALESCE(v_signer.viewed_at, v_now),
        signer_ip_hash = COALESCE(v_ip_hash, v_signer.signer_ip_hash),
        signer_user_agent = COALESCE(v_ua, v_signer.signer_user_agent),
        updated_at = v_now
    WHERE org_id = v_lookup.org_id
      AND id = v_signer.id;

    IF v_tok.in_person_host_user_id IS NOT NULL THEN
      PERFORM ludy_sign.public_append_event_with_host(
        v_lookup.org_id,
        v_env.id,
        v_signer.id,
        'signer_viewed',
        'signer',
        v_actor_label,
        v_env.source_sha256,
        pg_catalog.jsonb_build_object(
          'routingOrder', v_signer.routing_order,
          'hostUserId', v_tok.in_person_host_user_id::text
        ),
        v_ip_hash,
        v_ua,
        v_now,
        v_tok.in_person_host_user_id
      );
    ELSE
      PERFORM ludy_sign.public_append_event(
        v_lookup.org_id,
        v_env.id,
        v_signer.id,
        'signer_viewed',
        'signer',
        v_actor_label,
        v_env.source_sha256,
        pg_catalog.jsonb_build_object('routingOrder', v_signer.routing_order),
        v_ip_hash,
        v_ua,
        v_now
      );
    END IF;
  END IF;

  IF v_signer.require_email_otp AND NOT v_otp_verified THEN
    RETURN pg_catalog.jsonb_build_object(
      'state', 'otp_required',
      'orgName', v_tenant.name,
      'title', v_env.title,
      'maskedEmail', ludy_sign.mask_email(v_signer.email),
      'inPerson', v_in_person
    );
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', d.id,
        'docIndex', d.doc_index,
        'title', d.title,
        'pageCount', COALESCE(d.page_count, 1),
        'pageDimensions', COALESCE(d.page_dimensions_json, '[]'::jsonb),
        'sourceSha256', d.source_sha256
      )
      ORDER BY d.doc_index ASC, d.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_documents
  FROM ludy_sign.envelope_document d
  WHERE d.org_id = v_lookup.org_id
    AND d.envelope_id = v_env.id;

  IF pg_catalog.jsonb_array_length(v_documents) = 0 THEN
    v_documents := pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'id', NULL,
        'docIndex', 1,
        'title', v_env.title,
        'pageCount', COALESCE(v_env.page_count, 1),
        'pageDimensions', COALESCE(v_env.page_dimensions_json, '[]'::jsonb),
        'sourceSha256', v_env.source_sha256
      )
    );
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', f.id,
        'documentId', f.document_id,
        'fieldKey', f.field_key,
        'fieldType', f.field_type,
        'pageNumber', f.page_number,
        'xNorm', f.x_norm::text,
        'yNorm', f.y_norm::text,
        'wNorm', f.w_norm::text,
        'hNorm', f.h_norm::text,
        'label', f.label,
        'required', f.required,
        'fontSizePt', f.font_size_pt,
        'valueText', f.value_text,
        'options', f.options_json,
        'condition', f.condition_json,
        'formula', f.formula_json,
        'attachment', CASE WHEN f.attachment_file_id IS NOT NULL THEN pg_catalog.jsonb_build_object(
          'fileId', f.attachment_file_id,
          'filename', f.attachment_filename,
          'contentType', f.attachment_content_type,
          'sizeBytes', f.attachment_size_bytes,
          'sha256', f.attachment_sha256,
          'uploadedAt', CASE WHEN f.filled_at IS NOT NULL
            THEN pg_catalog.to_char(f.filled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        ) ELSE NULL END
      )
      ORDER BY COALESCE(d.doc_index, 1) ASC, f.page_number, f.y_norm, f.x_norm, f.id
    ),
    '[]'::jsonb
  )
  INTO v_fields
  FROM ludy_sign.field f
  LEFT JOIN ludy_sign.envelope_document d
    ON d.org_id = f.org_id
   AND d.id = f.document_id
  WHERE f.org_id = v_lookup.org_id
    AND f.envelope_id = v_env.id
    AND f.signer_id = v_signer.id;

  SELECT dc.dependency_values
  INTO v_dep_values
  FROM ludy_sign.public_dependency_context(v_lookup.org_id, v_env.id, v_signer.id) AS dc;

  v_comments_enabled :=
    (NOT v_in_person)
    AND (v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes'))
    AND v_signer.require_email_otp
    AND v_otp_verified;

  IF v_comments_enabled THEN
    v_signer_identity_hash := pg_catalog.encode(
      pg_catalog.sha256(
        pg_catalog.convert_to(
          v_lookup.org_id::text
            || '|' || v_signer.id::text
            || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(v_signer.name, '')))
            || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(v_signer.email, '')))
            || '|' || v_signer.delegation_count::text,
          'UTF8'
        )
      ),
      'hex'
    );
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', sub.id,
          'parentCommentId', sub.parent_comment_id,
          'documentId', sub.document_id,
          'docIndex', sub.doc_index,
          'pageNumber', sub.page_number,
          'quoteExcerpt', sub.quote_excerpt,
          'authorType', sub.author_type,
          'authorLabel', sub.author_label,
          'body', sub.body,
          'status', sub.status,
          'tainted', sub.tainted,
          'createdAt', pg_catalog.to_char(sub.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'resolvedAt', CASE WHEN sub.resolved_at IS NOT NULL
            THEN pg_catalog.to_char(sub.resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        )
        ORDER BY sub.created_at ASC, sub.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_comments
    FROM (
      SELECT c.*
      FROM ludy_sign.envelope_comment c
      WHERE c.org_id = v_lookup.org_id
        AND c.envelope_id = v_env.id
        AND c.signer_id = v_signer.id
        AND c.signer_identity_hash = v_signer_identity_hash
      ORDER BY c.created_at ASC, c.id ASC
      LIMIT 200
    ) sub;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'state', 'ready',
    'orgName', v_tenant.name,
    'title', v_env.title,
    'message', v_env.message,
    'signerName', v_signer.name,
    'roleLabel', v_signer.role_label,
    'signerRole', CASE WHEN v_signer.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
    'expiresAt', pg_catalog.to_char(v_tok.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'pageCount', COALESCE(v_env.page_count, 1),
    'pageDimensions', COALESCE(v_env.page_dimensions_json, '[]'::jsonb),
    'documents', v_documents,
    'requireEmailOtp', v_signer.require_email_otp,
    'otpVerified', v_otp_verified,
    'allowDelegation', (v_env.allow_delegation AND v_tok.in_person_host_user_id IS NULL AND v_signer.signer_role IN ('signer', 'approver') AND v_signer.delegation_count < 2),
    'delegationCount', v_signer.delegation_count,
    'delegatedFromName', v_signer.delegated_from_name,
    'inPerson', v_in_person,
    'fields', v_fields,
    'dependencyValues', COALESCE(v_dep_values, '{}'::jsonb),
    'commentsEnabled', v_comments_enabled,
    'comments', v_comments,
    'sharedSummary', CASE
      WHEN v_env.share_summary_with_signers AND v_env.shared_summary_json IS NOT NULL THEN v_env.shared_summary_json
      ELSE NULL
    END
  );
END $$;

REVOKE ALL ON FUNCTION ludy_sign.public_record_view(text, text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_sign.public_record_view(text, text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 6. Extend preserve_draft_field_text_defaults to match by fieldId (with label fallback)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.preserve_draft_field_text_defaults(
  p_envelope_id uuid,
  p_defaults jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_role text;
  v_env record;
  v_item jsonb;
  v_field_id uuid;
  v_signer_id uuid;
  v_label text;
  v_val text;
BEGIN
  IF v_org IS NULL OR p_envelope_id IS NULL OR v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_agent_id() IS NOT NULL OR v_user IS NULL THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT ludy_kernel.org_app_on(v_org, 'sign') THEN
    RAISE EXCEPTION 'SIGN_APP_DISABLED' USING ERRCODE = '42501';
  END IF;
  SELECT m.role INTO v_role
  FROM ludy_kernel.tenant_member m
  WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin', 'member');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT e.id, e.status, e.source_kind, e.source_id, e.created_by
  INTO v_env
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_org AND e.id = p_envelope_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SIGN_ENVELOPE_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_env.source_kind = 'hr_contract' AND v_role NOT IN ('owner', 'admin') AND v_env.created_by IS DISTINCT FROM v_user THEN
    RAISE EXCEPTION 'SIGN_ENVELOPE_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_env.source_kind = 'meeting_minutes'
     AND (v_env.source_id IS NULL OR NOT ludy_sign.is_meeting_minutes_reader(v_org, v_env.source_id)) THEN
    RAISE EXCEPTION 'SIGN_ENVELOPE_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_env.source_kind = 'meeting_minutes'
     AND v_role NOT IN ('owner', 'admin')
     AND v_env.created_by IS DISTINCT FROM v_user THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_env.status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501';
  END IF;
  IF p_defaults IS NULL OR pg_catalog.jsonb_typeof(p_defaults) <> 'array' THEN
    RETURN;
  END IF;

  PERFORM pg_catalog.set_config('ludy.sign_preserve_text_defaults', p_envelope_id::text, true);

  FOR v_item IN SELECT elem FROM pg_catalog.jsonb_array_elements(p_defaults) elem
  LOOP
    IF pg_catalog.jsonb_typeof(v_item) <> 'object' THEN
      CONTINUE;
    END IF;
    IF COALESCE(v_item->>'signerId', '') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
      CONTINUE;
    END IF;
    v_signer_id := (v_item->>'signerId')::uuid;
    v_val := NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_item->>'valueText', ''), '[[:cntrl:]]+', ' ', 'g')), '');
    IF v_val IS NULL OR pg_catalog.length(v_val) > 2000 THEN
      CONTINUE;
    END IF;

    IF COALESCE(v_item->>'fieldId', '') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
      v_field_id := (v_item->>'fieldId')::uuid;
      UPDATE ludy_sign.field
      SET value_text = v_val,
          updated_at = pg_catalog.now()
      WHERE org_id = v_org
        AND envelope_id = p_envelope_id
        AND id = v_field_id
        AND signer_id = v_signer_id
        AND field_type = 'text'
        AND filled_at IS NULL;
    ELSE
      v_label := NULLIF(pg_catalog.btrim(COALESCE(v_item->>'label', '')), '');
      IF v_label IS NULL THEN
        CONTINUE;
      END IF;
      UPDATE ludy_sign.field
      SET value_text = v_val,
          updated_at = pg_catalog.now()
      WHERE org_id = v_org
        AND envelope_id = p_envelope_id
        AND signer_id = v_signer_id
        AND field_type = 'text'
        AND label = v_label
        AND filled_at IS NULL;
    END IF;
  END LOOP;

  PERFORM pg_catalog.set_config('ludy.sign_preserve_text_defaults', '', true);
END $$;

REVOKE ALL ON FUNCTION ludy_sign.preserve_draft_field_text_defaults(uuid, jsonb)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_sign.preserve_draft_field_text_defaults(uuid, jsonb) TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 7. Scrub delegator-authored Q&A comments in personal_erase_unsealed_signers
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.signer_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_env_id uuid := COALESCE(OLD.envelope_id, NEW.envelope_id);
  v_org uuid := COALESCE(OLD.org_id, NEW.org_id);
  v_env_status text;
  v_env_sealed_file_id uuid;
  v_erase_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.personal_erase_unsealed_signers(text,text)'::pg_catalog.regprocedure);
  v_correct_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.correct_signer_recipient(uuid,uuid,text,text,text,text,boolean,timestamptz)'::pg_catalog.regprocedure);
  v_cleanup_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.cleanup_meeting_minutes_envelopes(uuid,uuid,boolean,uuid[])'::pg_catalog.regprocedure);
  v_cur_role oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER);
BEGIN
  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;
  SELECT e.status, e.sealed_file_id INTO v_env_status, v_env_sealed_file_id
  FROM ludy_sign.envelope e WHERE e.org_id = v_org AND e.id = v_env_id FOR SHARE;
  IF TG_OP = 'DELETE' THEN
    IF v_env_status = 'draft' THEN
      RETURN OLD;
    END IF;
    IF v_env_status IS DISTINCT FROM 'completed'
       AND v_env_sealed_file_id IS NULL
       AND v_cleanup_owner IS NOT NULL
       AND v_cur_role = v_cleanup_owner
       AND pg_catalog.current_setting('ludy.sign_meeting_cleanup', true) = OLD.org_id::text THEN
      RETURN OLD;
    END IF;
    IF v_env_status IN ('voided', 'expired', 'declined')
       AND v_env_sealed_file_id IS NULL
       AND v_cur_role = v_erase_owner
       AND pg_catalog.current_setting('ludy.sign_personal_erase', true) = OLD.org_id::text
       AND v_actor = 'user'
       AND ludy_kernel.ctx_agent_id() IS NULL
       AND ludy_kernel.ctx_org_id() = OLD.org_id
       AND EXISTS (
         SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = OLD.org_id AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
       ) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'signers can only be added or removed while envelope is draft';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF v_env_status IS DISTINCT FROM 'draft' THEN
      RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'signers can only be added or removed while envelope is draft';
    END IF;
    IF NEW.status <> 'waiting' THEN
      RAISE EXCEPTION 'SIGNER_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'new signers on a draft envelope must start in waiting status';
    END IF;
    IF NEW.token_last_reminded_at IS NOT NULL OR NEW.pre_expiry_reminded_at IS NOT NULL
       OR NEW.viewed_at IS NOT NULL OR NEW.signed_at IS NOT NULL
       OR NEW.declined_at IS NOT NULL OR NEW.decline_reason IS NOT NULL OR NEW.otp_verified_at IS NOT NULL
       OR NEW.signature_kind IS NOT NULL OR NEW.signature_typed_text IS NOT NULL
       OR NEW.signer_user_agent IS NOT NULL OR NEW.signer_ip_hash IS NOT NULL
       OR NEW.consent_accepted_at IS NOT NULL
       OR NEW.delegated_from_name IS NOT NULL OR NEW.delegated_from_email IS NOT NULL
       OR NEW.delegation_reason IS NOT NULL OR NEW.delegation_count <> 0 THEN
      RAISE EXCEPTION 'SIGNER_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'signing evidence and delegation provenance columns are system-managed';
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE by tenant user
  IF (pg_catalog.to_jsonb(OLD) - ARRAY['updated_at']) IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['updated_at']) THEN
    RETURN NEW;
  END IF;
  IF (NEW.org_id, NEW.id, NEW.envelope_id, NEW.created_at) IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.envelope_id, OLD.created_at) THEN
    RAISE EXCEPTION 'SIGNER_IMMUTABLE' USING ERRCODE = '42501';
  END IF;
  IF v_env_status IN ('draft', 'voided', 'expired', 'declined')
     AND v_env_sealed_file_id IS NULL
     AND v_erase_owner IS NOT NULL
     AND v_cur_role = v_erase_owner
     AND pg_catalog.current_setting('ludy.sign_personal_erase', true) = OLD.org_id::text
     AND v_actor = 'user'
     AND ludy_kernel.ctx_agent_id() IS NULL
     AND ludy_kernel.ctx_org_id() = OLD.org_id
     AND EXISTS (
       SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = OLD.org_id AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
     )
     AND NEW.delegated_from_name IS NULL
     AND NEW.delegated_from_email IS NULL
     AND NEW.delegation_reason IS NULL
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['delegated_from_name', 'delegated_from_email', 'delegation_reason', 'updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['delegated_from_name', 'delegated_from_email', 'delegation_reason', 'updated_at']) THEN
    RETURN NEW;
  END IF;
  IF v_env_status IN ('draft', 'voided', 'expired', 'declined')
     AND v_env_sealed_file_id IS NULL
     AND v_erase_owner IS NOT NULL
     AND v_cur_role = v_erase_owner
     AND pg_catalog.current_setting('ludy.sign_personal_erase', true) = OLD.org_id::text
     AND v_actor = 'user'
     AND ludy_kernel.ctx_agent_id() IS NULL
     AND ludy_kernel.ctx_org_id() = OLD.org_id
     AND EXISTS (
       SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = OLD.org_id AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
     )
     AND NEW.name = 'Erased signer'
     AND NEW.email IS NULL
     AND NEW.phone IS NULL
     AND NEW.delivery_mode = 'link'
     AND NEW.require_email_otp = false
     AND NEW.token_last_reminded_at IS NULL
     AND NEW.pre_expiry_reminded_at IS NULL
     AND NEW.viewed_at IS NULL
     AND NEW.signed_at IS NULL
     AND NEW.declined_at IS NULL
     AND NEW.decline_reason IS NULL
     AND NEW.otp_verified_at IS NULL
     AND NEW.signature_kind IS NULL
     AND NEW.signature_typed_text IS NULL
     AND NEW.signer_user_agent IS NULL
     AND NEW.signer_ip_hash IS NULL
     AND NEW.consent_accepted_at IS NULL
     AND NEW.delegated_from_name IS NULL
     AND NEW.delegated_from_email IS NULL
     AND NEW.delegation_reason IS NULL
     AND (pg_catalog.to_jsonb(OLD) - ARRAY[
       'name', 'email', 'phone', 'delivery_mode', 'require_email_otp',
       'token_last_reminded_at', 'pre_expiry_reminded_at', 'viewed_at', 'signed_at',
       'declined_at', 'decline_reason', 'otp_verified_at',
       'signature_kind', 'signature_typed_text', 'signer_user_agent', 'signer_ip_hash', 'consent_accepted_at',
       'delegated_from_name', 'delegated_from_email', 'delegation_reason', 'updated_at'
     ])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY[
       'name', 'email', 'phone', 'delivery_mode', 'require_email_otp',
       'token_last_reminded_at', 'pre_expiry_reminded_at', 'viewed_at', 'signed_at',
       'declined_at', 'decline_reason', 'otp_verified_at',
       'signature_kind', 'signature_typed_text', 'signer_user_agent', 'signer_ip_hash', 'consent_accepted_at',
       'delegated_from_name', 'delegated_from_email', 'delegation_reason', 'updated_at'
     ]) THEN
    RETURN NEW;
  END IF;
  IF v_env_status IN ('sent', 'in_progress')
     AND v_correct_owner IS NOT NULL
     AND v_cur_role = v_correct_owner
     AND pg_catalog.current_setting('ludy.sign_correct_signer', true) = OLD.id::text
     AND v_actor = 'user'
     AND ludy_kernel.ctx_agent_id() IS NULL
     AND ludy_kernel.ctx_org_id() = OLD.org_id
     AND OLD.status IN ('waiting', 'pending', 'viewed')
     AND NEW.status = (CASE WHEN OLD.status = 'viewed' THEN 'pending' ELSE OLD.status END)
     AND NEW.viewed_at IS NULL
     AND NEW.otp_verified_at IS NULL
     AND NEW.token_last_reminded_at IS NULL
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['name', 'email', 'phone', 'delivery_mode', 'require_email_otp', 'status', 'viewed_at', 'otp_verified_at', 'token_last_reminded_at', 'updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['name', 'email', 'phone', 'delivery_mode', 'require_email_otp', 'status', 'viewed_at', 'otp_verified_at', 'token_last_reminded_at', 'updated_at']) THEN
    RETURN NEW;
  END IF;
  IF (NEW.pre_expiry_reminded_at, NEW.viewed_at, NEW.signed_at, NEW.declined_at, NEW.decline_reason, NEW.otp_verified_at,
      NEW.signature_kind, NEW.signature_typed_text, NEW.signer_user_agent, NEW.signer_ip_hash, NEW.consent_accepted_at,
      NEW.delegated_from_name, NEW.delegated_from_email, NEW.delegation_reason, NEW.delegation_count)
     IS DISTINCT FROM (OLD.pre_expiry_reminded_at, OLD.viewed_at, OLD.signed_at, OLD.declined_at, OLD.decline_reason, OLD.otp_verified_at,
      OLD.signature_kind, OLD.signature_typed_text, OLD.signer_user_agent, OLD.signer_ip_hash, OLD.consent_accepted_at,
      OLD.delegated_from_name, OLD.delegated_from_email, OLD.delegation_reason, OLD.delegation_count) THEN
    RAISE EXCEPTION 'SIGNER_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'signing evidence and delegation provenance columns are system-managed';
  END IF;
  IF v_env_status = 'draft' THEN
    IF NEW.token_last_reminded_at IS DISTINCT FROM OLD.token_last_reminded_at THEN
      RAISE EXCEPTION 'SIGNER_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'reminder timestamp cannot be set while envelope is draft';
    END IF;
    IF (NEW.routing_order, NEW.role_label, NEW.name, NEW.email, NEW.phone, NEW.delivery_mode, NEW.require_email_otp, NEW.status)
       IS DISTINCT FROM (OLD.routing_order, OLD.role_label, OLD.name, OLD.email, OLD.phone, OLD.delivery_mode, OLD.require_email_otp, OLD.status) THEN
      IF NEW.status <> 'waiting' THEN
        RAISE EXCEPTION 'SIGNER_INVALID_TRANSITION' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF v_env_status IN ('sent', 'in_progress', 'voided') THEN
    IF (pg_catalog.to_jsonb(OLD) - ARRAY['status', 'token_last_reminded_at', 'updated_at'])
       IS DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['status', 'token_last_reminded_at', 'updated_at']) THEN
      RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'signer identity and delivery cannot change after send';
    END IF;
    IF v_env_status = 'voided' THEN
      IF NEW.token_last_reminded_at IS DISTINCT FROM OLD.token_last_reminded_at
         OR NOT (OLD.status IN ('waiting', 'pending', 'viewed') AND NEW.status = 'voided') THEN
        RAISE EXCEPTION 'SIGNER_INVALID_TRANSITION' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      IF NOT ((OLD.status = 'waiting' AND NEW.status = 'pending')
              OR (OLD.status IN ('waiting', 'pending', 'viewed') AND NEW.status = 'voided')) THEN
        RAISE EXCEPTION 'SIGNER_INVALID_TRANSITION' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'signers are frozen after envelope leaves active state';
END $$;

REVOKE ALL ON FUNCTION ludy_sign.signer_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_sign.personal_erase_unsealed_signers(
  p_kind text,
  p_value text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_email text;
  v_erase_email_hash text;
  v_digits text;
  v_local_phone text;
  v_intl_phone text;
  v_env_ids uuid[];
  v_signer_ids uuid[];
  v_preserve_signer_ids uuid[];
  v_delete_signer_ids uuid[];
  v_delegator_only_ids uuid[];
  v_target_comment_ids uuid[];
  v_touched_env_ids uuid[];
  v_pres_env_ids uuid[];
  v_delegator_env_ids uuid[];
  v_comment_env_ids uuid[];
  v_otps integer := 0;
  v_signers integer := 0;
  v_emails integer := 0;
  v_phones integer := 0;
  v_typed integer := 0;
  v_uas integer := 0;
  v_field_sigs integer := 0;
  v_del_names integer := 0;
  v_del_emails integer := 0;
  v_del_reasons integer := 0;
  v_pres_signers integer := 0;
  v_pres_emails integer := 0;
  v_pres_phones integer := 0;
  v_pres_typed integer := 0;
  v_pres_uas integer := 0;
  v_pres_del_names integer := 0;
  v_pres_del_emails integer := 0;
  v_pres_del_reasons integer := 0;
  v_del_only_names integer := 0;
  v_del_only_emails integer := 0;
  v_del_only_reasons integer := 0;
  v_erased_comments integer := 0;
  v_row_cnt integer := 0;
BEGIN
  IF v_org IS NULL
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
     OR ludy_kernel.ctx_agent_id() IS NOT NULL
     OR ludy_kernel.ctx_user_id() IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = v_org AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
     ) THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF p_kind = 'email' THEN
    v_email := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_value, '')));
    IF v_email = '' THEN
      RETURN pg_catalog.jsonb_build_object(
        'signers', 0, 'emails', 0, 'phones', 0,
        'typedSignatures', 0, 'userAgents', 0, 'fieldSignatures', 0, 'otps', 0,
        'delegatedNames', 0, 'delegatedEmails', 0, 'delegationReasons', 0,
        'comments', 0
      );
    END IF;
    v_erase_email_hash := pg_catalog.encode(
      pg_catalog.sha256(pg_catalog.convert_to(v_org::text || '|' || v_email, 'UTF8')),
      'hex'
    );
  ELSIF p_kind = 'digits' THEN
    v_digits := pg_catalog.regexp_replace(COALESCE(p_value, ''), '[^0-9]', '', 'g');
    IF v_digits !~ '^[0-9]{8,20}$' THEN
      RAISE EXCEPTION 'SIGN_INVALID_ERASE_PROBE' USING ERRCODE = '22023';
    END IF;
    v_local_phone := CASE WHEN v_digits LIKE '84%' THEN '0' || pg_catalog.substr(v_digits, 3) ELSE v_digits END;
    v_intl_phone := CASE WHEN v_local_phone LIKE '0%' THEN '84' || pg_catalog.substr(v_local_phone, 2) ELSE v_local_phone END;
  ELSE
    RAISE EXCEPTION 'SIGN_INVALID_ERASE_PROBE' USING ERRCODE = '22023';
  END IF;

  -- Canonical lock order: envelope -> signer -> signing_token -> field -> signing_otp -> envelope_comment.
  v_env_ids := ARRAY(
    SELECT e.id
    FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND e.status IN ('draft', 'voided', 'expired', 'declined')
      AND e.sealed_file_id IS NULL
      AND (
        EXISTS (
          SELECT 1
          FROM ludy_sign.signer s
          WHERE s.org_id = e.org_id
            AND s.envelope_id = e.id
            AND (
              (p_kind = 'email' AND (
                (s.email IS NOT NULL AND pg_catalog.lower(s.email) = v_email)
                OR (s.delegated_from_email IS NOT NULL AND pg_catalog.lower(s.delegated_from_email) = v_email)
              ))
              OR (p_kind = 'digits' AND s.phone IS NOT NULL AND pg_catalog.regexp_replace(s.phone, '[^0-9]', '', 'g') IN (v_local_phone, v_intl_phone))
            )
        )
        OR (
          p_kind = 'email'
          AND EXISTS (
            SELECT 1
            FROM ludy_sign.envelope_comment c
            WHERE c.org_id = e.org_id
              AND c.envelope_id = e.id
              AND c.author_type = 'signer'
              AND c.author_email_hash = v_erase_email_hash
          )
        )
      )
    ORDER BY e.id
    FOR UPDATE OF e
  );

  IF COALESCE(pg_catalog.array_length(v_env_ids, 1), 0) = 0 THEN
    RETURN pg_catalog.jsonb_build_object(
      'signers', 0, 'emails', 0, 'phones', 0,
      'typedSignatures', 0, 'userAgents', 0, 'fieldSignatures', 0, 'otps', 0,
      'delegatedNames', 0, 'delegatedEmails', 0, 'delegationReasons', 0,
      'comments', 0
    );
  END IF;

  PERFORM 1
  FROM ludy_sign.signer s
  WHERE s.org_id = v_org
    AND s.envelope_id = ANY (v_env_ids)
  ORDER BY s.id
  FOR UPDATE OF s;

  v_signer_ids := ARRAY(
    SELECT s.id
    FROM ludy_sign.signer s
    WHERE s.org_id = v_org
      AND s.envelope_id = ANY (v_env_ids)
      AND (
        (p_kind = 'email' AND s.email IS NOT NULL AND pg_catalog.lower(s.email) = v_email)
        OR (p_kind = 'digits' AND s.phone IS NOT NULL AND pg_catalog.regexp_replace(s.phone, '[^0-9]', '', 'g') IN (v_local_phone, v_intl_phone))
      )
    ORDER BY s.id
  );

  v_delegator_only_ids := ARRAY(
    SELECT s.id
    FROM ludy_sign.signer s
    WHERE s.org_id = v_org
      AND s.envelope_id = ANY (v_env_ids)
      AND p_kind = 'email'
      AND s.delegated_from_email IS NOT NULL
      AND pg_catalog.lower(s.delegated_from_email) = v_email
      AND NOT (s.id = ANY (COALESCE(v_signer_ids, '{}'::uuid[])))
    ORDER BY s.id
  );

  PERFORM pg_catalog.set_config('ludy.sign_personal_erase', v_org::text, true);

  IF COALESCE(pg_catalog.array_length(v_signer_ids, 1), 0) > 0 THEN
    PERFORM 1 FROM ludy_sign.signing_token t WHERE t.org_id = v_org AND t.signer_id = ANY (v_signer_ids) ORDER BY t.id FOR UPDATE;
    PERFORM 1 FROM ludy_sign.field f WHERE f.org_id = v_org AND f.signer_id = ANY (v_signer_ids) ORDER BY f.id FOR UPDATE;
    PERFORM 1 FROM ludy_sign.signing_otp o WHERE o.org_id = v_org AND o.signer_id = ANY (v_signer_ids) ORDER BY o.id FOR UPDATE;
  END IF;

  PERFORM 1
  FROM ludy_sign.envelope_comment c
  WHERE c.org_id = v_org
    AND c.envelope_id = ANY (v_env_ids)
  ORDER BY c.id
  FOR UPDATE;

  IF COALESCE(pg_catalog.array_length(v_signer_ids, 1), 0) > 0 THEN
    -- Preserve signer row (with scrubbed PII) when another identity (prior delegator) owns Q&A comments on s.id.
    v_preserve_signer_ids := ARRAY(
      SELECT s.id
      FROM ludy_sign.signer s
      WHERE s.org_id = v_org
        AND s.id = ANY (v_signer_ids)
        AND EXISTS (
          SELECT 1
          FROM ludy_sign.envelope_comment c
          WHERE c.org_id = s.org_id
            AND c.signer_id = s.id
            AND c.signer_identity_hash IS DISTINCT FROM pg_catalog.encode(
              pg_catalog.sha256(
                pg_catalog.convert_to(
                  s.org_id::text
                    || '|' || s.id::text
                    || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.name, '')))
                    || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.email, '')))
                    || '|' || s.delegation_count::text,
                  'UTF8'
                )
              ),
              'hex'
            )
        )
      ORDER BY s.id
    );

    v_delete_signer_ids := ARRAY(
      SELECT x
      FROM pg_catalog.unnest(v_signer_ids) AS x
      WHERE NOT (x = ANY (COALESCE(v_preserve_signer_ids, '{}'::uuid[])))
      ORDER BY x
    );

    DELETE FROM ludy_sign.signing_otp o
    WHERE o.org_id = v_org
      AND o.signer_id = ANY (v_signer_ids);
    GET DIAGNOSTICS v_otps = ROW_COUNT;

    DELETE FROM ludy_sign.signing_token t
    WHERE t.org_id = v_org
      AND t.signer_id = ANY (v_signer_ids);

    WITH removed_fields AS (
      DELETE FROM ludy_sign.field f
      WHERE f.org_id = v_org
        AND f.signer_id = ANY (v_signer_ids)
      RETURNING (f.signature_png_base64 IS NOT NULL) AS has_sig
    )
    SELECT COALESCE(pg_catalog.count(*) FILTER (WHERE has_sig), 0)::integer
    INTO v_field_sigs
    FROM removed_fields;

    IF COALESCE(pg_catalog.array_length(v_delete_signer_ids, 1), 0) > 0 THEN
      DELETE FROM ludy_sign.envelope_comment c
      WHERE c.org_id = v_org
        AND c.signer_id = ANY (v_delete_signer_ids)
        AND c.parent_comment_id IS NOT NULL;
      GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
      v_erased_comments := v_erased_comments + v_row_cnt;

      DELETE FROM ludy_sign.envelope_comment c
      WHERE c.org_id = v_org
        AND c.signer_id = ANY (v_delete_signer_ids);
      GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
      v_erased_comments := v_erased_comments + v_row_cnt;

      WITH removed_signers AS (
        DELETE FROM ludy_sign.signer s
        WHERE s.org_id = v_org
          AND s.id = ANY (v_delete_signer_ids)
        RETURNING
          s.envelope_id,
          (s.email IS NOT NULL) AS has_email,
          (s.phone IS NOT NULL) AS has_phone,
          (s.signature_typed_text IS NOT NULL) AS has_typed,
          (s.signer_user_agent IS NOT NULL) AS has_ua,
          (s.delegated_from_name IS NOT NULL) AS has_del_name,
          (s.delegated_from_email IS NOT NULL) AS has_del_email,
          (s.delegation_reason IS NOT NULL) AS has_del_reason
      )
      SELECT
        pg_catalog.count(*)::integer,
        COALESCE(pg_catalog.count(*) FILTER (WHERE has_email), 0)::integer,
        COALESCE(pg_catalog.count(*) FILTER (WHERE has_phone), 0)::integer,
        COALESCE(pg_catalog.count(*) FILTER (WHERE has_typed), 0)::integer,
        COALESCE(pg_catalog.count(*) FILTER (WHERE has_ua), 0)::integer,
        COALESCE(pg_catalog.count(*) FILTER (WHERE has_del_name), 0)::integer,
        COALESCE(pg_catalog.count(*) FILTER (WHERE has_del_email), 0)::integer,
        COALESCE(pg_catalog.count(*) FILTER (WHERE has_del_reason), 0)::integer,
        ARRAY(SELECT DISTINCT r.envelope_id FROM removed_signers r ORDER BY r.envelope_id)
      INTO v_signers, v_emails, v_phones, v_typed, v_uas, v_del_names, v_del_emails, v_del_reasons, v_touched_env_ids
      FROM removed_signers;
    END IF;

    IF COALESCE(pg_catalog.array_length(v_preserve_signer_ids, 1), 0) > 0 THEN
      v_target_comment_ids := ARRAY(
        SELECT c.id
        FROM ludy_sign.envelope_comment c
        JOIN ludy_sign.signer s
          ON s.org_id = c.org_id
         AND s.id = c.signer_id
        WHERE c.org_id = v_org
          AND s.id = ANY (v_preserve_signer_ids)
          AND c.parent_comment_id IS NULL
          AND (
            c.signer_identity_hash IS NOT DISTINCT FROM pg_catalog.encode(
              pg_catalog.sha256(
                pg_catalog.convert_to(
                  s.org_id::text
                    || '|' || s.id::text
                    || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.name, '')))
                    || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.email, '')))
                    || '|' || s.delegation_count::text,
                  'UTF8'
                )
              ),
              'hex'
            )
            OR (p_kind = 'email' AND c.author_type = 'signer' AND c.author_email_hash = v_erase_email_hash)
          )
        ORDER BY c.id
      );

      IF COALESCE(pg_catalog.array_length(v_target_comment_ids, 1), 0) > 0 THEN
        DELETE FROM ludy_sign.envelope_comment c
        WHERE c.org_id = v_org
          AND c.parent_comment_id = ANY (v_target_comment_ids);
        GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
        v_erased_comments := v_erased_comments + v_row_cnt;

        DELETE FROM ludy_sign.envelope_comment c
        WHERE c.org_id = v_org
          AND c.id = ANY (v_target_comment_ids);
        GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
        v_erased_comments := v_erased_comments + v_row_cnt;
      END IF;

      WITH scrubbed_pres AS (
        UPDATE ludy_sign.signer s
        SET name = 'Erased signer',
            email = NULL,
            phone = NULL,
            delivery_mode = 'link',
            require_email_otp = false,
            token_last_reminded_at = NULL,
            pre_expiry_reminded_at = NULL,
            viewed_at = NULL,
            signed_at = NULL,
            declined_at = NULL,
            decline_reason = NULL,
            otp_verified_at = NULL,
            signature_kind = NULL,
            signature_typed_text = NULL,
            signer_user_agent = NULL,
            signer_ip_hash = NULL,
            consent_accepted_at = NULL,
            delegated_from_name = NULL,
            delegated_from_email = NULL,
            delegation_reason = NULL,
            updated_at = pg_catalog.now()
        FROM ludy_sign.signer prev
        WHERE prev.org_id = s.org_id
          AND prev.id = s.id
          AND s.org_id = v_org
          AND s.id = ANY (v_preserve_signer_ids)
        RETURNING
          s.envelope_id,
          (prev.name IS DISTINCT FROM 'Erased signer') AS had_name,
          (prev.email IS NOT NULL) AS had_email,
          (prev.phone IS NOT NULL) AS had_phone,
          (prev.signature_typed_text IS NOT NULL) AS had_typed,
          (prev.signer_user_agent IS NOT NULL) AS had_ua,
          (prev.delegated_from_name IS NOT NULL) AS had_del_name,
          (prev.delegated_from_email IS NOT NULL) AS had_del_email,
          (prev.delegation_reason IS NOT NULL) AS had_del_reason
      )
      SELECT
        COALESCE(pg_catalog.count(*) FILTER (WHERE had_name), 0)::integer,
        COALESCE(pg_catalog.count(*) FILTER (WHERE had_email), 0)::integer,
        COALESCE(pg_catalog.count(*) FILTER (WHERE had_phone), 0)::integer,
        COALESCE(pg_catalog.count(*) FILTER (WHERE had_typed), 0)::integer,
        COALESCE(pg_catalog.count(*) FILTER (WHERE had_ua), 0)::integer,
        COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_name), 0)::integer,
        COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_email), 0)::integer,
        COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_reason), 0)::integer,
        ARRAY(SELECT DISTINCT r.envelope_id FROM scrubbed_pres r ORDER BY r.envelope_id)
      INTO v_pres_signers, v_pres_emails, v_pres_phones, v_pres_typed, v_pres_uas, v_pres_del_names, v_pres_del_emails, v_pres_del_reasons, v_pres_env_ids
      FROM scrubbed_pres;
    END IF;
  END IF;

  IF COALESCE(pg_catalog.array_length(v_delegator_only_ids, 1), 0) > 0 THEN
    v_target_comment_ids := ARRAY(
      SELECT c.id
      FROM ludy_sign.envelope_comment c
      JOIN ludy_sign.signer s
        ON s.org_id = c.org_id
       AND s.id = c.signer_id
      WHERE c.org_id = v_org
        AND s.id = ANY (v_delegator_only_ids)
        AND c.parent_comment_id IS NULL
        AND c.author_type = 'signer'
        AND c.signer_identity_hash IS DISTINCT FROM pg_catalog.encode(
          pg_catalog.sha256(
            pg_catalog.convert_to(
              s.org_id::text
                || '|' || s.id::text
                || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.name, '')))
                || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.email, '')))
                || '|' || s.delegation_count::text,
              'UTF8'
            )
          ),
          'hex'
        )
        AND c.signer_identity_hash IN (
          pg_catalog.encode(
            pg_catalog.sha256(
              pg_catalog.convert_to(
                s.org_id::text
                  || '|' || s.id::text
                  || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.delegated_from_name, '')))
                  || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.delegated_from_email, '')))
                  || '|0',
                'UTF8'
              )
            ),
            'hex'
          ),
          pg_catalog.encode(
            pg_catalog.sha256(
              pg_catalog.convert_to(
                s.org_id::text
                  || '|' || s.id::text
                  || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.delegated_from_name, '')))
                  || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.delegated_from_email, '')))
                  || '|1',
                'UTF8'
              )
            ),
            'hex'
          )
        )
      ORDER BY c.id
    );

    IF COALESCE(pg_catalog.array_length(v_target_comment_ids, 1), 0) > 0 THEN
      DELETE FROM ludy_sign.envelope_comment c
      WHERE c.org_id = v_org
        AND c.parent_comment_id = ANY (v_target_comment_ids);
      GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
      v_erased_comments := v_erased_comments + v_row_cnt;

      DELETE FROM ludy_sign.envelope_comment c
      WHERE c.org_id = v_org
        AND c.id = ANY (v_target_comment_ids);
      GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
      v_erased_comments := v_erased_comments + v_row_cnt;
    END IF;

    WITH scrubbed AS (
      UPDATE ludy_sign.signer s
      SET delegated_from_name = NULL,
          delegated_from_email = NULL,
          delegation_reason = NULL,
          updated_at = pg_catalog.now()
      FROM ludy_sign.signer prev
      WHERE prev.org_id = s.org_id
        AND prev.id = s.id
        AND s.org_id = v_org
        AND s.id = ANY (v_delegator_only_ids)
      RETURNING
        s.envelope_id,
        (prev.delegated_from_name IS NOT NULL) AS had_del_name,
        (prev.delegated_from_email IS NOT NULL) AS had_del_email,
        (prev.delegation_reason IS NOT NULL) AS had_del_reason
    )
    SELECT
      COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_name), 0)::integer,
      COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_email), 0)::integer,
      COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_reason), 0)::integer,
      ARRAY(SELECT DISTINCT r.envelope_id FROM scrubbed r ORDER BY r.envelope_id)
    INTO v_del_only_names, v_del_only_emails, v_del_only_reasons, v_delegator_env_ids
    FROM scrubbed;
  END IF;

  IF p_kind = 'email' THEN
    v_target_comment_ids := ARRAY(
      SELECT c.id
      FROM ludy_sign.envelope_comment c
      WHERE c.org_id = v_org
        AND c.envelope_id = ANY (v_env_ids)
        AND c.parent_comment_id IS NULL
        AND c.author_type = 'signer'
        AND c.author_email_hash = v_erase_email_hash
      ORDER BY c.id
    );

    IF COALESCE(pg_catalog.array_length(v_target_comment_ids, 1), 0) > 0 THEN
      WITH erased_replies AS (
        DELETE FROM ludy_sign.envelope_comment c
        WHERE c.org_id = v_org
          AND c.parent_comment_id = ANY (v_target_comment_ids)
        RETURNING c.envelope_id
      ),
      erased_roots AS (
        DELETE FROM ludy_sign.envelope_comment c
        WHERE c.org_id = v_org
          AND c.id = ANY (v_target_comment_ids)
        RETURNING c.envelope_id
      ),
      all_erased AS (
        SELECT envelope_id FROM erased_replies
        UNION ALL
        SELECT envelope_id FROM erased_roots
      )
      SELECT
        pg_catalog.count(*)::integer,
        ARRAY(SELECT DISTINCT ae.envelope_id FROM all_erased ae ORDER BY ae.envelope_id)
      INTO v_row_cnt, v_comment_env_ids
      FROM all_erased;
      v_erased_comments := v_erased_comments + v_row_cnt;
    END IF;
  END IF;

  PERFORM pg_catalog.set_config('ludy.sign_personal_erase', '', true);

  v_touched_env_ids := ARRAY(
    SELECT DISTINCT x
    FROM pg_catalog.unnest(
      COALESCE(v_touched_env_ids, '{}'::uuid[])
      || COALESCE(v_pres_env_ids, '{}'::uuid[])
      || COALESCE(v_delegator_env_ids, '{}'::uuid[])
      || COALESCE(v_comment_env_ids, '{}'::uuid[])
    ) AS x
    ORDER BY x
  );

  IF COALESCE(pg_catalog.array_length(v_touched_env_ids, 1), 0) > 0 THEN
    UPDATE ludy_sign.envelope e
    SET version = e.version + 1,
        updated_at = pg_catalog.now()
    WHERE e.org_id = v_org
      AND e.id = ANY (v_touched_env_ids)
      AND e.status IN ('draft', 'voided', 'expired', 'declined')
      AND e.sealed_file_id IS NULL;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'signers', v_signers + v_pres_signers,
    'emails', v_emails + v_pres_emails,
    'phones', v_phones + v_pres_phones,
    'typedSignatures', v_typed + v_pres_typed,
    'userAgents', v_uas + v_pres_uas,
    'fieldSignatures', v_field_sigs,
    'otps', v_otps,
    'delegatedNames', v_del_names + v_pres_del_names + v_del_only_names,
    'delegatedEmails', v_del_emails + v_pres_del_emails + v_del_only_emails,
    'delegationReasons', v_del_reasons + v_pres_del_reasons + v_del_only_reasons,
    'comments', v_erased_comments
  );
END $$;

REVOKE ALL ON FUNCTION ludy_sign.personal_erase_unsealed_signers(text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_sign.personal_erase_unsealed_signers(text, text) TO ludy_app;
