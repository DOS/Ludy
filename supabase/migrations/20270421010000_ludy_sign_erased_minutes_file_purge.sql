-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign (issue #6129, items 1 and 2, plus #6175 multi-document cleanup):
--   1. Allow source_file_id, source_storage_key, and source_generation on ludy_sign.envelope to be NULL
--      only on erased unsigned meeting_minutes envelopes (title '[Erased meeting minutes]', status in
--      ('voided', 'declined', 'expired'), sealed_file_id IS NULL), keeping source_sha256 NOT NULL.
--   2. Add ludy_sign.blob_doomed, worker-only blob_claim/blob_done, and ungranted
--      ludy_kernel.sign_purge_unreferenced_files so erasing an unsigned meeting_minutes envelope deletes
--      its unreferenced ludy_kernel.file rows (source, packet documents, attachments, KYC, CA PAdES,
--      deposit QR/proof) and enqueues their storage keys for background BlobStore deletion.
--   3. Restate envelope_guard(), envelope_document_sync(), ca_signing_request_guard(),
--      cleanup_meeting_minutes_envelopes(), and void_meeting_minutes_unsigned(), plus a one-time
--      idempotent backfill for already-erased rows.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Nullable erased source columns on ludy_sign.envelope (Item 1)
-- ---------------------------------------------------------------------------

ALTER TABLE ludy_sign.envelope
  ALTER COLUMN source_file_id DROP NOT NULL,
  ALTER COLUMN source_storage_key DROP NOT NULL,
  ALTER COLUMN source_generation DROP NOT NULL;

ALTER TABLE ludy_sign.envelope
  DROP CONSTRAINT IF EXISTS envelope_erased_source_null_ck;
ALTER TABLE ludy_sign.envelope
  ADD CONSTRAINT envelope_erased_source_null_ck CHECK (
    (source_file_id IS NULL) = (
      source_storage_key IS NULL
      AND source_generation IS NULL
      AND source_kind = 'meeting_minutes'
      AND title = '[Erased meeting minutes]'
      AND status IN ('voided', 'declined', 'expired')
      AND sealed_file_id IS NULL
    )
  );

ALTER TABLE ludy_sign.envelope
  DROP CONSTRAINT IF EXISTS envelope_source_tuple_ck;
ALTER TABLE ludy_sign.envelope
  ADD CONSTRAINT envelope_source_tuple_ck CHECK (
    (source_file_id IS NULL AND source_storage_key IS NULL AND source_generation IS NULL)
    OR (source_file_id IS NOT NULL AND source_storage_key IS NOT NULL AND source_generation IS NOT NULL)
  );

-- ---------------------------------------------------------------------------
-- 2. Doomed blob queue + worker claim/done (Item 2)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ludy_sign.blob_doomed (
  storage_key   text PRIMARY KEY CHECK (storage_key ~ '^org/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{64}$'),
  queued_at     timestamptz NOT NULL DEFAULT pg_catalog.now(),
  not_before    timestamptz NOT NULL DEFAULT pg_catalog.now(),
  claimed_until timestamptz,
  attempts      integer NOT NULL DEFAULT 0 CHECK (attempts >= 0)
);

CREATE INDEX IF NOT EXISTS blob_doomed_due_idx
  ON ludy_sign.blob_doomed (not_before, queued_at);

REVOKE ALL ON ludy_sign.blob_doomed FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON ludy_sign.blob_doomed FROM %I', v_role);
  END LOOP;
END $$;
ALTER TABLE ludy_sign.blob_doomed ENABLE ROW LEVEL SECURITY;
SELECT ludy_kernel.agent_write_guard_install('ludy_sign.blob_doomed');

CREATE OR REPLACE FUNCTION ludy_sign.blob_claim(p_limit integer)
RETURNS TABLE (blob_key text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER'))
     OR ludy_kernel.ctx_org_id() IS NOT NULL THEN
    RAISE EXCEPTION 'SIGN_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH due AS (
    SELECT d.storage_key
    FROM ludy_sign.blob_doomed d
    WHERE d.not_before <= pg_catalog.now()
      AND (d.claimed_until IS NULL OR d.claimed_until < pg_catalog.now())
    ORDER BY d.queued_at, d.storage_key
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 1), 1), 1000)
    FOR UPDATE SKIP LOCKED
  )
  UPDATE ludy_sign.blob_doomed d
     SET claimed_until = pg_catalog.now() + pg_catalog.make_interval(mins => 5),
         attempts = d.attempts + 1
    FROM due
   WHERE d.storage_key = due.storage_key
  RETURNING d.storage_key;
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.blob_done(p_keys text[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER'))
     OR ludy_kernel.ctx_org_id() IS NOT NULL THEN
    RAISE EXCEPTION 'SIGN_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_keys IS NULL OR pg_catalog.cardinality(p_keys) = 0 THEN
    RETURN;
  END IF;
  DELETE FROM ludy_sign.blob_doomed d WHERE d.storage_key = ANY (p_keys);
END $$;

REVOKE ALL ON FUNCTION ludy_sign.blob_claim(integer), ludy_sign.blob_done(text[]) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_sign.blob_claim(integer), ludy_sign.blob_done(text[]) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_sign.blob_claim(integer), ludy_sign.blob_done(text[]) TO ludy_worker;

-- ---------------------------------------------------------------------------
-- 3. Ungranted kernel purge helper: ludy_kernel.sign_purge_unreferenced_files
-- ---------------------------------------------------------------------------

-- migration-lint: cross-module defines ungranted ludy_kernel.sign_purge_unreferenced_files helper for ludy_sign erased minutes cleanup.
CREATE OR REPLACE FUNCTION ludy_kernel.sign_purge_unreferenced_files(p_org_id uuid, p_file_ids uuid[])
RETURNS SETOF text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_fid uuid;
  v_file record;
  v_fk record;
  v_referenced boolean;
BEGIN
  IF p_org_id IS NULL OR p_file_ids IS NULL OR pg_catalog.cardinality(p_file_ids) = 0 THEN
    RETURN;
  END IF;
  IF v_ctx_org IS NOT NULL AND v_ctx_org IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  FOR v_fid IN
    SELECT DISTINCT x.fid
    FROM pg_catalog.unnest(p_file_ids) AS x(fid)
    WHERE x.fid IS NOT NULL
    ORDER BY x.fid
  LOOP
    SELECT f.id, f.storage_key, f.held_until
    INTO v_file
    FROM ludy_kernel.file f
    WHERE f.org_id = p_org_id
      AND f.id = v_fid
    FOR UPDATE OF f;

    IF NOT FOUND THEN
      CONTINUE;
    END IF;
    IF v_file.held_until IS NOT NULL THEN
      CONTINUE;
    END IF;

    v_referenced := false;

    FOR v_fk IN
      SELECT c.conrelid::pg_catalog.regclass::text AS rel,
             CASE WHEN p1.attname = 'org_id' THEN r1.attname::text ELSE r2.attname::text END AS org_col,
             CASE WHEN p1.attname = 'id' THEN r1.attname::text ELSE r2.attname::text END AS file_col
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_attribute p1 ON p1.attrelid = c.confrelid AND p1.attnum = c.confkey[1]
      JOIN pg_catalog.pg_attribute p2 ON p2.attrelid = c.confrelid AND p2.attnum = c.confkey[2]
      JOIN pg_catalog.pg_attribute r1 ON r1.attrelid = c.conrelid AND r1.attnum = c.conkey[1]
      JOIN pg_catalog.pg_attribute r2 ON r2.attrelid = c.conrelid AND r2.attnum = c.conkey[2]
      WHERE c.contype = 'f'
        AND c.confrelid = 'ludy_kernel.file'::pg_catalog.regclass
        AND c.confdeltype IN ('a', 'r', 'n', 'c')
        AND pg_catalog.array_length(c.conkey, 1) = 2
        AND ((p1.attname = 'org_id' AND p2.attname = 'id') OR (p1.attname = 'id' AND p2.attname = 'org_id'))
      ORDER BY 1, 2, 3
    LOOP
      IF v_fk.rel = 'ludy_kernel.file' AND v_fk.file_col = 'id' THEN
        CONTINUE;
      END IF;
      EXECUTE pg_catalog.format(
        'SELECT EXISTS (SELECT 1 FROM %s t WHERE t.%I = $1 AND t.%I = $2)',
        v_fk.rel,
        v_fk.org_col,
        v_fk.file_col
      )
      INTO v_referenced
      USING p_org_id, v_fid;

      IF v_referenced THEN
        EXIT;
      END IF;
    END LOOP;

    IF v_referenced THEN
      CONTINUE;
    END IF;

    IF EXISTS (
      SELECT 1 FROM ludy_sign.envelope_deposit ed
      WHERE ed.org_id = p_org_id
        AND (ed.snapshot_vietqr_file_id = v_fid OR ed.signer_proof_file_id = v_fid)
    ) OR EXISTS (
      SELECT 1 FROM ludy_finance.purchase_document pd
      WHERE pd.org_id = p_org_id
        AND pd.source_file_id = v_fid
    ) OR EXISTS (
      SELECT 1 FROM ludy_finance.einvoice_draft edr
      WHERE edr.org_id = p_org_id
        AND edr.agreement_file_id = v_fid
    ) OR EXISTS (
      SELECT 1 FROM ludy_kernel.proposal pr
      WHERE pr.org_id = p_org_id
        AND pr.source_file_id = v_fid
    ) OR EXISTS (
      SELECT 1 FROM ludy_kernel.meeting_platform_recording mpr
      WHERE mpr.org_id = p_org_id
        AND mpr.picked_file_id = v_fid::text
    ) OR EXISTS (
      SELECT 1 FROM ludy_social.idea si
      WHERE si.org_id = p_org_id
        AND v_fid = ANY (si.file_ids)
    ) OR EXISTS (
      SELECT 1 FROM ludy_social.bio_page bp
      WHERE bp.org_id = p_org_id
        AND bp.avatar_file_id = v_fid
    ) THEN
      CONTINUE;
    END IF;

    DELETE FROM ludy_kernel.file f
    WHERE f.org_id = p_org_id
      AND f.id = v_fid;

    IF v_file.storage_key ~ '^org/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{64}$'
       AND NOT EXISTS (
         SELECT 1 FROM ludy_kernel.file s
         WHERE s.storage_key = v_file.storage_key
       ) THEN
      RETURN NEXT v_file.storage_key;
    END IF;
  END LOOP;
END $$;

-- migration-lint: cross-module revokes ludy_kernel.sign_purge_unreferenced_files from PUBLIC.
REVOKE ALL ON FUNCTION ludy_kernel.sign_purge_unreferenced_files(uuid, uuid[]) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module revokes ludy_kernel.sign_purge_unreferenced_files from runtime roles.
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.sign_purge_unreferenced_files(uuid, uuid[]) FROM %I', v_role);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Restate ludy_sign.envelope_guard() and ludy_sign.envelope_document_sync()
-- ---------------------------------------------------------------------------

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
    IF OLD.approval_status IN ('pending', 'approved') THEN
      RAISE EXCEPTION 'ENVELOPE_APPROVAL_LOCKED' USING ERRCODE = '42501', DETAIL = 'draft envelope cannot be deleted while internal approval is pending or approved';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
      RETURN NEW;
    END IF;
    IF NEW.source_file_id IS NULL OR NEW.source_storage_key IS NULL OR NEW.source_generation IS NULL THEN
      RAISE EXCEPTION 'ENVELOPE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'envelope requires a source file on insert';
    END IF;
    IF NEW.bulk_send_id IS NOT NULL AND NEW.source_kind <> 'standalone' THEN
      RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'bulk_send_id requires standalone source_kind';
    END IF;
    IF NEW.approval_status <> 'none' OR NEW.approval_round <> 0
       OR NEW.approval_content_hash IS NOT NULL
       OR NEW.approval_requested_at IS NOT NULL
       OR NEW.approval_requested_by IS NOT NULL
       OR NEW.approval_decided_at IS NOT NULL THEN
      RAISE EXCEPTION 'ENVELOPE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a new envelope starts without an active pre-send approval round';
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
             AND (NEW.void_reason IS NULL
                  OR (OLD.void_reason = 'meeting_deleted' AND NEW.void_reason = 'meeting_deleted')))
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
       AND NEW.source_file_id IS NULL
       AND NEW.source_storage_key IS NULL
       AND NEW.source_generation IS NULL
       AND (pg_catalog.to_jsonb(OLD) - ARRAY[
             'status', 'voided_at', 'void_reason', 'title', 'subject', 'message',
             'inspect_error', 'detected_tags_json', 'share_summary_with_signers',
             'shared_summary_json', 'source_file_id', 'source_storage_key', 'source_generation',
             'version', 'updated_at'
           ])
           IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY[
             'status', 'voided_at', 'void_reason', 'title', 'subject', 'message',
             'inspect_error', 'detected_tags_json', 'share_summary_with_signers',
             'shared_summary_json', 'source_file_id', 'source_storage_key', 'source_generation',
             'version', 'updated_at'
           ]) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF (NEW.org_id, NEW.id, NEW.created_by, NEW.created_at,
      NEW.source_kind, NEW.source_id, NEW.source_revision, NEW.direct_link_id, NEW.bulk_send_id,
      NEW.source_file_id, NEW.source_storage_key, NEW.source_generation, NEW.source_sha256,
      NEW.parent_envelope_id, NEW.relationship_kind)
     IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.created_by, OLD.created_at,
      OLD.source_kind, OLD.source_id, OLD.source_revision, OLD.direct_link_id, OLD.bulk_send_id,
      OLD.source_file_id, OLD.source_storage_key, OLD.source_generation, OLD.source_sha256,
      OLD.parent_envelope_id, OLD.relationship_kind) THEN
    RAISE EXCEPTION 'ENVELOPE_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'envelope identity, lineage, bulk_send_id, and source document columns are immutable';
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
      IF OLD.approval_status IN ('pending', 'approved') THEN
        IF (NEW.title, NEW.subject, NEW.message, NEW.routing_mode, NEW.allow_delegation,
            NEW.expires_at, NEW.auto_remind_before_expiry,
            NEW.share_summary_with_signers, NEW.shared_summary_json, NEW.approval_mode)
           IS DISTINCT FROM (OLD.title, OLD.subject, OLD.message, OLD.routing_mode, OLD.allow_delegation,
            OLD.expires_at, OLD.auto_remind_before_expiry,
            OLD.share_summary_with_signers, OLD.shared_summary_json, OLD.approval_mode) THEN
          RAISE EXCEPTION 'ENVELOPE_APPROVAL_LOCKED' USING ERRCODE = '42501', DETAIL = 'draft envelope content is locked while internal approval is pending or approved';
        END IF;
      END IF;
      IF (NEW.approval_status, NEW.approval_round, NEW.approval_content_hash,
          NEW.approval_requested_at, NEW.approval_requested_by, NEW.approval_decided_at)
         IS DISTINCT FROM (OLD.approval_status, OLD.approval_round, OLD.approval_content_hash,
          OLD.approval_requested_at, OLD.approval_requested_by, OLD.approval_decided_at) THEN
        IF OLD.approval_status IN ('none', 'changes_requested') AND NEW.approval_status = 'pending' THEN
          IF NEW.approval_round IS DISTINCT FROM (OLD.approval_round + 1)
             OR NEW.approval_content_hash IS NULL
             OR NEW.approval_requested_at IS NULL
             OR NEW.approval_requested_by IS DISTINCT FROM ludy_kernel.ctx_user_id()
             OR NEW.approval_decided_at IS NOT NULL THEN
            RAISE EXCEPTION 'SIGN_APPROVAL_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'starting an approval round must advance approval_round and record content hash and requester';
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM ludy_sign.envelope_approval_step st
            WHERE st.org_id = NEW.org_id
              AND st.envelope_id = NEW.id
              AND st.round = NEW.approval_round
              AND st.status = 'pending'
          ) THEN
            RAISE EXCEPTION 'SIGN_APPROVAL_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'approval round requires at least one pending approver step';
          END IF;
          IF EXISTS (
            SELECT 1 FROM ludy_sign.envelope_approval_step st
            WHERE st.org_id = NEW.org_id
              AND st.envelope_id = NEW.id
              AND st.round = NEW.approval_round
              AND st.approver_user_id = NEW.approval_requested_by
          ) THEN
            RAISE EXCEPTION 'SIGN_APPROVAL_SELF_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'requester cannot be an approver in the requested round';
          END IF;
        ELSIF OLD.approval_status = 'pending' AND NEW.approval_status IN ('approved', 'changes_requested') THEN
          IF NEW.approval_round IS DISTINCT FROM OLD.approval_round
             OR NEW.approval_content_hash IS DISTINCT FROM OLD.approval_content_hash
             OR NEW.approval_requested_at IS DISTINCT FROM OLD.approval_requested_at
             OR NEW.approval_requested_by IS DISTINCT FROM OLD.approval_requested_by
             OR NEW.approval_decided_at IS NULL THEN
            RAISE EXCEPTION 'SIGN_APPROVAL_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'completing approval cannot mutate round metadata';
          END IF;
          IF NEW.approval_status = 'approved' THEN
            IF NOT EXISTS (
              SELECT 1 FROM ludy_sign.envelope_approval_step st
              WHERE st.org_id = NEW.org_id
                AND st.envelope_id = NEW.id
                AND st.round = NEW.approval_round
                AND st.status = 'approved'
            ) OR EXISTS (
              SELECT 1 FROM ludy_sign.envelope_approval_step st
              WHERE st.org_id = NEW.org_id
                AND st.envelope_id = NEW.id
                AND st.round = NEW.approval_round
                AND st.status IN ('waiting', 'pending', 'changes_requested')
            ) OR (
              NEW.approval_mode IN ('all', 'sequential')
              AND EXISTS (
                SELECT 1 FROM ludy_sign.envelope_approval_step st
                WHERE st.org_id = NEW.org_id
                  AND st.envelope_id = NEW.id
                  AND st.round = NEW.approval_round
                  AND st.status <> 'approved'
              )
            ) THEN
              RAISE EXCEPTION 'SIGN_APPROVAL_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'envelope approval status requires all required round steps approved';
            END IF;
          ELSIF NOT EXISTS (
            SELECT 1 FROM ludy_sign.envelope_approval_step st
            WHERE st.org_id = NEW.org_id
              AND st.envelope_id = NEW.id
              AND st.round = NEW.approval_round
              AND st.status = 'changes_requested'
          ) THEN
            RAISE EXCEPTION 'SIGN_APPROVAL_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'envelope approval status requires matching step outcome';
          END IF;
        ELSIF OLD.approval_status = 'pending' AND NEW.approval_status = 'none' THEN
          IF NEW.approval_round IS DISTINCT FROM OLD.approval_round
             OR NEW.approval_content_hash IS NOT NULL
             OR NEW.approval_decided_at IS NULL THEN
            RAISE EXCEPTION 'SIGN_APPROVAL_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'withdrawing approval must clear content hash and record timestamp';
          END IF;
        ELSIF OLD.approval_status = 'approved' AND NEW.approval_status = 'none' THEN
          IF NEW.approval_round IS DISTINCT FROM OLD.approval_round
             OR NEW.approval_content_hash IS NOT NULL
             OR NEW.approval_decided_at IS NOT NULL THEN
            RAISE EXCEPTION 'SIGN_APPROVAL_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'reopening an approved draft must clear approval content hash and decision timestamp';
          END IF;
        ELSE
          RAISE EXCEPTION 'SIGN_APPROVAL_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'invalid pre-send approval status transition';
        END IF;
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.status = 'sent' THEN
      IF OLD.approval_status IN ('pending', 'changes_requested') THEN
        RAISE EXCEPTION 'SIGN_APPROVAL_NOT_APPROVED' USING ERRCODE = '42501', DETAIL = 'envelope requires completed internal approval before sending';
      END IF;
      IF OLD.approval_status = 'none' AND EXISTS (
        SELECT 1 FROM ludy_sign.envelope_approval_step st
        WHERE st.org_id = NEW.org_id
          AND st.envelope_id = NEW.id
          AND st.round = 0
          AND st.status = 'configured'
      ) THEN
        RAISE EXCEPTION 'SIGN_APPROVAL_NOT_APPROVED' USING ERRCODE = '42501', DETAIL = 'configured pre-send approvers must approve before sending';
      END IF;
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

REVOKE ALL ON FUNCTION ludy_sign.envelope_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_sign.envelope_guard() FROM %I', v_role);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.envelope_document_sync()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := COALESCE(NEW.org_id, OLD.org_id);
  v_env_id uuid := COALESCE(NEW.envelope_id, OLD.envelope_id);
  v_env_status text;
  v_doc_count integer := 0;
  v_failed_error text;
  v_has_pending boolean := false;
  v_has_unpaged boolean := false;
  v_sum_pages integer := 0;
  v_dims jsonb := '[]'::jsonb;
  v_doc1_tags jsonb;
  v_next_status text;
  v_next_error text;
  v_next_pages integer;
  v_next_dims jsonb;
BEGIN
  IF v_org IS NULL OR v_env_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF pg_catalog.current_setting('ludy.sign_meeting_cleanup', true) = v_org::text THEN
    RETURN NEW;
  END IF;

  SELECT e.status
  INTO v_env_status
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_org
    AND e.id = v_env_id
  FOR UPDATE;

  IF NOT FOUND OR v_env_status IS DISTINCT FROM 'draft' THEN
    RETURN NULL;
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_doc_count
  FROM ludy_sign.envelope_document ed
  WHERE ed.org_id = v_org
    AND ed.envelope_id = v_env_id;

  IF v_doc_count = 0 THEN
    RETURN NULL;
  END IF;

  SELECT ed.inspect_error
  INTO v_failed_error
  FROM ludy_sign.envelope_document ed
  WHERE ed.org_id = v_org
    AND ed.envelope_id = v_env_id
    AND ed.inspect_status = 'failed'
  ORDER BY ed.doc_index ASC, ed.id ASC
  LIMIT 1;

  SELECT
    EXISTS (
      SELECT 1 FROM ludy_sign.envelope_document ed
      WHERE ed.org_id = v_org AND ed.envelope_id = v_env_id AND ed.inspect_status = 'pending'
    ),
    EXISTS (
      SELECT 1 FROM ludy_sign.envelope_document ed
      WHERE ed.org_id = v_org AND ed.envelope_id = v_env_id AND ed.page_count IS NULL
    ),
    COALESCE((
      SELECT pg_catalog.sum(ed.page_count)::integer
      FROM ludy_sign.envelope_document ed
      WHERE ed.org_id = v_org AND ed.envelope_id = v_env_id
    ), 0)
  INTO v_has_pending, v_has_unpaged, v_sum_pages;

  SELECT ed.detected_tags_json
  INTO v_doc1_tags
  FROM ludy_sign.envelope_document ed
  WHERE ed.org_id = v_org
    AND ed.envelope_id = v_env_id
  ORDER BY ed.doc_index ASC, ed.id ASC
  LIMIT 1;

  IF v_failed_error IS NOT NULL THEN
    v_next_status := 'failed';
    v_next_error := v_failed_error;
    v_next_pages := NULL;
    v_next_dims := NULL;
  ELSIF EXISTS (
    SELECT 1 FROM ludy_sign.envelope_document ed
    WHERE ed.org_id = v_org AND ed.envelope_id = v_env_id AND ed.inspect_status = 'failed'
  ) THEN
    v_next_status := 'failed';
    v_next_error := 'Tài liệu PDF không vượt qua kiểm tra';
    v_next_pages := NULL;
    v_next_dims := NULL;
  ELSIF v_has_pending OR v_has_unpaged THEN
    v_next_status := 'pending';
    v_next_error := NULL;
    v_next_pages := NULL;
    v_next_dims := NULL;
  ELSIF v_sum_pages < 1 OR v_sum_pages > 200 THEN
    v_next_status := 'failed';
    v_next_error := 'Tổng số trang của bộ tài liệu vượt quá giới hạn 200 trang';
    v_next_pages := NULL;
    v_next_dims := NULL;
  ELSE
    SELECT COALESCE(pg_catalog.jsonb_agg(elem ORDER BY ed.doc_index ASC, ord ASC), '[]'::jsonb)
    INTO v_dims
    FROM ludy_sign.envelope_document ed
    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(COALESCE(ed.page_dimensions_json, '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
    WHERE ed.org_id = v_org
      AND ed.envelope_id = v_env_id;

    v_next_status := 'passed';
    v_next_error := NULL;
    v_next_pages := v_sum_pages;
    v_next_dims := v_dims;
  END IF;

  PERFORM pg_catalog.set_config('ludy.sign_doc_sync', v_env_id::text, true);
  BEGIN
    UPDATE ludy_sign.envelope e
    SET inspect_status = v_next_status,
        inspect_error = v_next_error,
        page_count = v_next_pages,
        page_dimensions_json = v_next_dims,
        detected_tags_json = v_doc1_tags,
        updated_at = pg_catalog.now()
    WHERE e.org_id = v_org
      AND e.id = v_env_id
      AND e.status = 'draft';
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('ludy.sign_doc_sync', '', true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('ludy.sign_doc_sync', '', true);

  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION ludy_sign.envelope_document_sync() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_sign.envelope_document_sync() FROM %I', v_role);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.ca_signing_request_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_cleanup_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.cleanup_meeting_minutes_envelopes(uuid,uuid,boolean,uuid[])'::pg_catalog.regprocedure);
  v_cur_role oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER);
BEGIN
  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF v_cleanup_owner IS NOT NULL
       AND v_cur_role = v_cleanup_owner
       AND pg_catalog.current_setting('ludy.sign_meeting_cleanup', true) = OLD.org_id::text
       AND EXISTS (
         SELECT 1
         FROM ludy_sign.envelope e
         WHERE e.org_id = OLD.org_id
           AND e.id = OLD.envelope_id
           AND e.source_kind = 'meeting_minutes'
           AND e.status <> 'completed'
           AND e.sealed_file_id IS NULL
       ) THEN
      RETURN OLD;
    END IF;
    IF OLD.status <> 'pending' OR OLD.external_tx_id IS NOT NULL OR OLD.poll_attempts <> 0 OR OLD.signed_at IS NOT NULL THEN
      RAISE EXCEPTION 'CA_SIGNING_REQUEST_FROZEN'
        USING ERRCODE = '42501', DETAIL = 'submitted or completed CA signing requests cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
      RETURN NEW;
    END IF;
    IF NEW.status <> 'pending'
       OR NEW.retry_safety <> 'reconcile_only'
       OR NEW.external_tx_id IS NOT NULL
       OR NEW.challenge_code IS NOT NULL
       OR NEW.error_code IS NOT NULL
       OR NEW.sub_filter IS NOT NULL
       OR NEW.pades_file_id IS NOT NULL
       OR NEW.pades_storage_key IS NOT NULL
       OR NEW.pades_generation IS NOT NULL
       OR NEW.pades_sha256 IS NOT NULL
       OR NEW.poll_attempts <> 0
       OR NEW.signed_at IS NOT NULL THEN
      RAISE EXCEPTION 'CA_SIGNING_REQUEST_FORBIDDEN'
        USING ERRCODE = '42501', DETAIL = 'a CA signing request starts as pending reconcile_only without provider output';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE by tenant user: allow no-op updates only; reconciliation fields are system-managed.
  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;
  IF (pg_catalog.to_jsonb(OLD) - ARRAY['updated_at']) IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['updated_at']) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'CA_SIGNING_REQUEST_SYSTEM_ONLY'
    USING ERRCODE = '42501', DETAIL = 'CA signing request reconciliation state is system-managed';
END $$;

REVOKE ALL ON FUNCTION ludy_sign.ca_signing_request_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_sign.ca_signing_request_guard() FROM %I', v_role);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 5. Restate cleanup_meeting_minutes_envelopes and void_meeting_minutes_unsigned
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.cleanup_meeting_minutes_envelopes(
  p_org_id uuid,
  p_meeting_id uuid,
  p_org_visible boolean,
  p_reader_ids uuid[]
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_occurred_iso text := pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_completed_ids uuid[] := '{}'::uuid[];
  v_unsigned_ids uuid[] := '{}'::uuid[];
  v_candidate_file_ids uuid[] := '{}'::uuid[];
  v_env record;
  v_next_seq integer;
  v_prev_hash text;
  v_prev_json text;
  v_canonical text;
  v_event_hash text;
BEGIN
  IF p_org_id IS NULL OR p_meeting_id IS NULL THEN
    RETURN;
  END IF;
  IF v_ctx_org IS NOT NULL AND v_ctx_org IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF pg_catalog.current_setting('ludy.org_purge', true) = p_org_id::text THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = p_org_id
      AND e.source_kind = 'meeting_minutes'
      AND e.source_id = p_meeting_id
  ) THEN
    RETURN;
  END IF;

  FOR v_env IN
    SELECT e.id, e.status, e.title, e.sealed_file_id, e.source_file_id, e.source_sha256, e.retained_reader_ids
    FROM ludy_sign.envelope e
    WHERE e.org_id = p_org_id
      AND e.source_kind = 'meeting_minutes'
      AND e.source_id = p_meeting_id
    ORDER BY e.id
    FOR UPDATE OF e
  LOOP
    IF v_env.status = 'completed' THEN
      v_completed_ids := pg_catalog.array_append(v_completed_ids, v_env.id);
    ELSIF NOT (
      v_env.status IN ('voided', 'declined', 'expired')
      AND v_env.title = '[Erased meeting minutes]'
      AND v_env.sealed_file_id IS NULL
      AND v_env.source_file_id IS NULL
    ) THEN
      v_unsigned_ids := pg_catalog.array_append(v_unsigned_ids, v_env.id);
    END IF;
  END LOOP;

  IF pg_catalog.array_length(v_completed_ids, 1) IS NULL
     AND pg_catalog.array_length(v_unsigned_ids, 1) IS NULL THEN
    RETURN;
  END IF;

  PERFORM pg_catalog.set_config('ludy.sign_meeting_cleanup', p_org_id::text, true);
  BEGIN
    IF COALESCE(pg_catalog.array_length(v_completed_ids, 1), 0) > 0 THEN
      UPDATE ludy_sign.envelope e
      SET retained_org_visible = COALESCE(e.retained_org_visible, COALESCE(p_org_visible, false)),
          retained_reader_ids = COALESCE(e.retained_reader_ids, COALESCE(p_reader_ids, ARRAY[]::uuid[])),
          updated_at = v_now
      WHERE e.org_id = p_org_id
        AND e.id = ANY (v_completed_ids)
        AND e.status = 'completed'
        AND e.retained_reader_ids IS NULL;
    END IF;

    IF COALESCE(pg_catalog.array_length(v_unsigned_ids, 1), 0) > 0 THEN
      -- Canonical lock order: envelope -> signer -> signing_token -> field -> signing_otp -> remaining children.
      PERFORM 1 FROM ludy_sign.signer s WHERE s.org_id = p_org_id AND s.envelope_id = ANY (v_unsigned_ids) ORDER BY s.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.signing_token t WHERE t.org_id = p_org_id AND t.envelope_id = ANY (v_unsigned_ids) ORDER BY t.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.field f WHERE f.org_id = p_org_id AND f.envelope_id = ANY (v_unsigned_ids) ORDER BY f.id FOR UPDATE;
      PERFORM 1
      FROM ludy_sign.signing_otp o
      JOIN ludy_sign.signer s ON s.org_id = o.org_id AND s.id = o.signer_id
      WHERE o.org_id = p_org_id AND s.envelope_id = ANY (v_unsigned_ids)
      ORDER BY o.id
      FOR UPDATE OF o;
      PERFORM 1 FROM ludy_sign.ai_analysis a WHERE a.org_id = p_org_id AND a.envelope_id = ANY (v_unsigned_ids) ORDER BY a.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.playbook_check p WHERE p.org_id = p_org_id AND p.envelope_id = ANY (v_unsigned_ids) ORDER BY p.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.kyc_check k WHERE k.org_id = p_org_id AND k.envelope_id = ANY (v_unsigned_ids) ORDER BY k.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.ca_signing_request c WHERE c.org_id = p_org_id AND c.envelope_id = ANY (v_unsigned_ids) ORDER BY c.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.envelope_obligation eo WHERE eo.org_id = p_org_id AND eo.envelope_id = ANY (v_unsigned_ids) ORDER BY eo.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.envelope_page_text pt WHERE pt.org_id = p_org_id AND pt.envelope_id = ANY (v_unsigned_ids) ORDER BY pt.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.envelope_document ed WHERE ed.org_id = p_org_id AND ed.envelope_id = ANY (v_unsigned_ids) ORDER BY ed.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.envelope_deposit ed WHERE ed.org_id = p_org_id AND ed.envelope_id = ANY (v_unsigned_ids) ORDER BY ed.id FOR UPDATE;

      SELECT COALESCE(pg_catalog.array_agg(DISTINCT c.fid ORDER BY c.fid), ARRAY[]::uuid[])
      INTO v_candidate_file_ids
      FROM (
        SELECT e.source_file_id AS fid FROM ludy_sign.envelope e WHERE e.org_id = p_org_id AND e.id = ANY (v_unsigned_ids)
        UNION ALL
        SELECT e.sealed_file_id FROM ludy_sign.envelope e WHERE e.org_id = p_org_id AND e.id = ANY (v_unsigned_ids)
        UNION ALL
        SELECT e.certificate_file_id FROM ludy_sign.envelope e WHERE e.org_id = p_org_id AND e.id = ANY (v_unsigned_ids)
        UNION ALL
        SELECT ed.file_id FROM ludy_sign.envelope_document ed WHERE ed.org_id = p_org_id AND ed.envelope_id = ANY (v_unsigned_ids)
        UNION ALL
        SELECT f.attachment_file_id FROM ludy_sign.field f WHERE f.org_id = p_org_id AND f.envelope_id = ANY (v_unsigned_ids)
        UNION ALL
        SELECT k.file_id FROM ludy_sign.kyc_check k WHERE k.org_id = p_org_id AND k.envelope_id = ANY (v_unsigned_ids)
        UNION ALL
        SELECT c.pades_file_id FROM ludy_sign.ca_signing_request c WHERE c.org_id = p_org_id AND c.envelope_id = ANY (v_unsigned_ids)
        UNION ALL
        SELECT d.snapshot_vietqr_file_id FROM ludy_sign.envelope_deposit d WHERE d.org_id = p_org_id AND d.envelope_id = ANY (v_unsigned_ids)
        UNION ALL
        SELECT d.signer_proof_file_id FROM ludy_sign.envelope_deposit d WHERE d.org_id = p_org_id AND d.envelope_id = ANY (v_unsigned_ids)
      ) AS c(fid)
      WHERE c.fid IS NOT NULL;

      FOR v_env IN
        SELECT e.id, e.status, e.source_sha256
        FROM ludy_sign.envelope e
        WHERE e.org_id = p_org_id
          AND e.id = ANY (v_unsigned_ids)
          AND e.status IN ('draft', 'sent', 'in_progress')
        ORDER BY e.id
      LOOP
        SELECT COALESCE(se.seq, 0) + 1, se.event_hash
        INTO v_next_seq, v_prev_hash
        FROM ludy_sign.signing_event se
        WHERE se.org_id = p_org_id
          AND se.envelope_id = v_env.id
        ORDER BY se.seq DESC
        LIMIT 1;
        IF NOT FOUND THEN
          v_next_seq := 1;
          v_prev_hash := NULL;
        END IF;

        v_prev_json := CASE WHEN v_prev_hash IS NULL THEN 'null' ELSE '"' || v_prev_hash || '"' END;
        v_canonical :=
          '{"actorId":null,"actorLabel":"system:meetings_cleanup","actorType":"system"'
          || ',"documentSha256":"' || v_env.source_sha256 || '"'
          || ',"envelopeId":"' || v_env.id::text || '"'
          || ',"eventType":"envelope_voided"'
          || ',"ipHash":null'
          || ',"occurredAt":"' || v_occurred_iso || '"'
          || ',"orgId":"' || p_org_id::text || '"'
          || ',"payloadJson":{"reason":"meeting_deleted"}'
          || ',"prevEventHash":' || v_prev_json
          || ',"seq":' || v_next_seq::text
          || ',"signerId":null,"userAgent":null}';
        v_event_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_canonical, 'UTF8')), 'hex');

        INSERT INTO ludy_sign.signing_event (
          org_id, envelope_id, signer_id, host_user_id, seq, event_type,
          actor_type, actor_id, actor_label, document_sha256,
          prev_event_hash, event_hash, payload_json, ip_hash, user_agent, occurred_at
        )
        VALUES (
          p_org_id, v_env.id, NULL, NULL, v_next_seq, 'envelope_voided',
          'system', NULL, 'system:meetings_cleanup', v_env.source_sha256,
          v_prev_hash, v_event_hash, '{"reason":"meeting_deleted"}'::jsonb, NULL, NULL, v_now
        );
      END LOOP;

      DELETE FROM ludy_sign.signing_otp o
      USING ludy_sign.signer s
      WHERE o.org_id = p_org_id
        AND s.org_id = o.org_id
        AND s.id = o.signer_id
        AND s.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.signing_token t
      WHERE t.org_id = p_org_id
        AND t.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.kyc_check k
      WHERE k.org_id = p_org_id
        AND k.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.ca_signing_request c
      WHERE c.org_id = p_org_id
        AND c.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.playbook_check p
      WHERE p.org_id = p_org_id
        AND p.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.ai_analysis a
      WHERE a.org_id = p_org_id
        AND a.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.envelope_obligation eo
      WHERE eo.org_id = p_org_id
        AND eo.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.envelope_deposit ed
      WHERE ed.org_id = p_org_id
        AND ed.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.field f
      WHERE f.org_id = p_org_id
        AND f.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.envelope_page_text pt
      WHERE pt.org_id = p_org_id
        AND pt.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.envelope_document ed
      WHERE ed.org_id = p_org_id
        AND ed.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.signer s
      WHERE s.org_id = p_org_id
        AND s.envelope_id = ANY (v_unsigned_ids);

      UPDATE ludy_sign.envelope e
      SET status = CASE WHEN e.status IN ('draft', 'sent', 'in_progress') THEN 'voided' ELSE e.status END,
          voided_at = CASE WHEN e.status IN ('draft', 'sent', 'in_progress') THEN COALESCE(e.voided_at, v_now) ELSE e.voided_at END,
          void_reason = CASE WHEN e.status IN ('draft', 'sent', 'in_progress') THEN 'meeting_deleted' ELSE NULL END,
          title = '[Erased meeting minutes]',
          subject = NULL,
          message = NULL,
          inspect_error = NULL,
          detected_tags_json = NULL,
          share_summary_with_signers = false,
          shared_summary_json = NULL,
          source_file_id = NULL,
          source_storage_key = NULL,
          source_generation = NULL,
          version = e.version + 1,
          updated_at = v_now
      WHERE e.org_id = p_org_id
        AND e.id = ANY (v_unsigned_ids)
        AND e.status <> 'completed';

      IF pg_catalog.cardinality(v_candidate_file_ids) > 0 THEN
        INSERT INTO ludy_sign.blob_doomed (storage_key, not_before)
        SELECT k, v_now
        FROM ludy_kernel.sign_purge_unreferenced_files(p_org_id, v_candidate_file_ids) AS k
        ON CONFLICT (storage_key) DO NOTHING;
      END IF;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('ludy.sign_meeting_cleanup', '', true);
    RAISE;
  END;

  PERFORM pg_catalog.set_config('ludy.sign_meeting_cleanup', '', true);
END $$;

REVOKE ALL ON FUNCTION ludy_sign.cleanup_meeting_minutes_envelopes(uuid, uuid, boolean, uuid[]) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_sign.cleanup_meeting_minutes_envelopes(uuid, uuid, boolean, uuid[]) FROM %I', v_role);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.void_meeting_minutes_unsigned(p_org_id uuid, p_meeting_id uuid)
RETURNS TABLE (voided integer, envelope_ids uuid[], signer_ids uuid[])
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_occurred_iso text := pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_candidate_ids uuid[] := '{}'::uuid[];
  v_unsigned_ids uuid[] := '{}'::uuid[];
  v_signer_ids uuid[] := '{}'::uuid[];
  v_candidate_file_ids uuid[] := '{}'::uuid[];
  v_voided integer := 0;
  v_env record;
  v_next_seq integer;
  v_prev_hash text;
  v_prev_json text;
  v_canonical text;
  v_event_hash text;
BEGIN
  voided := 0;
  envelope_ids := '{}'::uuid[];
  signer_ids := '{}'::uuid[];
  IF p_org_id IS NULL OR p_meeting_id IS NULL THEN
    RETURN NEXT;
    RETURN;
  END IF;
  IF v_ctx_org IS NOT NULL AND v_ctx_org IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF pg_catalog.current_setting('ludy.org_purge', true) = p_org_id::text THEN
    RETURN NEXT;
    RETURN;
  END IF;

  FOR v_env IN
    SELECT e.id, e.status, e.title, e.sealed_file_id, e.source_file_id
    FROM ludy_sign.envelope e
    WHERE e.org_id = p_org_id
      AND e.source_kind = 'meeting_minutes'
      AND e.source_id = p_meeting_id
    ORDER BY e.id
    FOR UPDATE OF e
  LOOP
    IF v_env.status <> 'completed'
       AND NOT (
         v_env.status IN ('voided', 'declined', 'expired')
         AND v_env.title = '[Erased meeting minutes]'
         AND v_env.sealed_file_id IS NULL
         AND v_env.source_file_id IS NULL
       ) THEN
      v_candidate_ids := pg_catalog.array_append(v_candidate_ids, v_env.id);
    END IF;
  END LOOP;

  IF pg_catalog.array_length(v_candidate_ids, 1) IS NULL THEN
    RETURN NEXT;
    RETURN;
  END IF;

  -- Canonical lock order starts here: envelope (above), then signer. With the signers held, the envelopes on which someone has signed are set aside (kept, whatever their status).
  PERFORM 1 FROM ludy_sign.signer s WHERE s.org_id = p_org_id AND s.envelope_id = ANY (v_candidate_ids) ORDER BY s.id FOR UPDATE;
  v_unsigned_ids := ARRAY(
    SELECT c.id
    FROM pg_catalog.unnest(v_candidate_ids) AS c(id)
    WHERE NOT EXISTS (
      SELECT 1 FROM ludy_sign.signer s
      WHERE s.org_id = p_org_id AND s.envelope_id = c.id AND s.status = 'signed'
    )
    ORDER BY c.id
  );
  IF pg_catalog.array_length(v_unsigned_ids, 1) IS NULL THEN
    RETURN NEXT;
    RETURN;
  END IF;
  SELECT COALESCE(pg_catalog.array_agg(s.id ORDER BY s.id), '{}'::uuid[]) INTO v_signer_ids
  FROM ludy_sign.signer s WHERE s.org_id = p_org_id AND s.envelope_id = ANY (v_unsigned_ids);
  SELECT pg_catalog.count(*)::integer INTO v_voided
  FROM ludy_sign.envelope e
  WHERE e.org_id = p_org_id AND e.id = ANY (v_unsigned_ids) AND e.status IN ('draft', 'sent', 'in_progress');

  PERFORM pg_catalog.set_config('ludy.sign_meeting_cleanup', p_org_id::text, true);
  BEGIN
    -- Canonical lock order: envelope -> signer -> signing_token -> field -> signing_otp -> remaining children.
    PERFORM 1 FROM ludy_sign.signing_token t WHERE t.org_id = p_org_id AND t.envelope_id = ANY (v_unsigned_ids) ORDER BY t.id FOR UPDATE;
    PERFORM 1 FROM ludy_sign.field f WHERE f.org_id = p_org_id AND f.envelope_id = ANY (v_unsigned_ids) ORDER BY f.id FOR UPDATE;
    PERFORM 1
    FROM ludy_sign.signing_otp o
    JOIN ludy_sign.signer s ON s.org_id = o.org_id AND s.id = o.signer_id
    WHERE o.org_id = p_org_id AND s.envelope_id = ANY (v_unsigned_ids)
    ORDER BY o.id
    FOR UPDATE OF o;
    PERFORM 1 FROM ludy_sign.ai_analysis a WHERE a.org_id = p_org_id AND a.envelope_id = ANY (v_unsigned_ids) ORDER BY a.id FOR UPDATE;
    PERFORM 1 FROM ludy_sign.playbook_check p WHERE p.org_id = p_org_id AND p.envelope_id = ANY (v_unsigned_ids) ORDER BY p.id FOR UPDATE;
    PERFORM 1 FROM ludy_sign.kyc_check k WHERE k.org_id = p_org_id AND k.envelope_id = ANY (v_unsigned_ids) ORDER BY k.id FOR UPDATE;
    PERFORM 1 FROM ludy_sign.ca_signing_request c WHERE c.org_id = p_org_id AND c.envelope_id = ANY (v_unsigned_ids) ORDER BY c.id FOR UPDATE;
    PERFORM 1 FROM ludy_sign.envelope_obligation eo WHERE eo.org_id = p_org_id AND eo.envelope_id = ANY (v_unsigned_ids) ORDER BY eo.id FOR UPDATE;
    PERFORM 1 FROM ludy_sign.envelope_page_text pt WHERE pt.org_id = p_org_id AND pt.envelope_id = ANY (v_unsigned_ids) ORDER BY pt.id FOR UPDATE;
    PERFORM 1 FROM ludy_sign.envelope_document ed WHERE ed.org_id = p_org_id AND ed.envelope_id = ANY (v_unsigned_ids) ORDER BY ed.id FOR UPDATE;
    PERFORM 1 FROM ludy_sign.envelope_deposit ed WHERE ed.org_id = p_org_id AND ed.envelope_id = ANY (v_unsigned_ids) ORDER BY ed.id FOR UPDATE;

    SELECT COALESCE(pg_catalog.array_agg(DISTINCT c.fid ORDER BY c.fid), ARRAY[]::uuid[])
    INTO v_candidate_file_ids
    FROM (
      SELECT e.source_file_id AS fid FROM ludy_sign.envelope e WHERE e.org_id = p_org_id AND e.id = ANY (v_unsigned_ids)
      UNION ALL
      SELECT e.sealed_file_id FROM ludy_sign.envelope e WHERE e.org_id = p_org_id AND e.id = ANY (v_unsigned_ids)
      UNION ALL
      SELECT e.certificate_file_id FROM ludy_sign.envelope e WHERE e.org_id = p_org_id AND e.id = ANY (v_unsigned_ids)
      UNION ALL
      SELECT ed.file_id FROM ludy_sign.envelope_document ed WHERE ed.org_id = p_org_id AND ed.envelope_id = ANY (v_unsigned_ids)
      UNION ALL
      SELECT f.attachment_file_id FROM ludy_sign.field f WHERE f.org_id = p_org_id AND f.envelope_id = ANY (v_unsigned_ids)
      UNION ALL
      SELECT k.file_id FROM ludy_sign.kyc_check k WHERE k.org_id = p_org_id AND k.envelope_id = ANY (v_unsigned_ids)
      UNION ALL
      SELECT c.pades_file_id FROM ludy_sign.ca_signing_request c WHERE c.org_id = p_org_id AND c.envelope_id = ANY (v_unsigned_ids)
      UNION ALL
      SELECT d.snapshot_vietqr_file_id FROM ludy_sign.envelope_deposit d WHERE d.org_id = p_org_id AND d.envelope_id = ANY (v_unsigned_ids)
      UNION ALL
      SELECT d.signer_proof_file_id FROM ludy_sign.envelope_deposit d WHERE d.org_id = p_org_id AND d.envelope_id = ANY (v_unsigned_ids)
    ) AS c(fid)
    WHERE c.fid IS NOT NULL;

    FOR v_env IN
      SELECT e.id, e.status, e.source_sha256
      FROM ludy_sign.envelope e
      WHERE e.org_id = p_org_id
        AND e.id = ANY (v_unsigned_ids)
        AND e.status IN ('draft', 'sent', 'in_progress')
      ORDER BY e.id
    LOOP
      SELECT COALESCE(se.seq, 0) + 1, se.event_hash
      INTO v_next_seq, v_prev_hash
      FROM ludy_sign.signing_event se
      WHERE se.org_id = p_org_id
        AND se.envelope_id = v_env.id
      ORDER BY se.seq DESC
      LIMIT 1;
      IF NOT FOUND THEN
        v_next_seq := 1;
        v_prev_hash := NULL;
      END IF;

      v_prev_json := CASE WHEN v_prev_hash IS NULL THEN 'null' ELSE '"' || v_prev_hash || '"' END;
      v_canonical :=
        '{"actorId":null,"actorLabel":"system:meetings_cleanup","actorType":"system"'
        || ',"documentSha256":"' || v_env.source_sha256 || '"'
        || ',"envelopeId":"' || v_env.id::text || '"'
        || ',"eventType":"envelope_voided"'
        || ',"ipHash":null'
        || ',"occurredAt":"' || v_occurred_iso || '"'
        || ',"orgId":"' || p_org_id::text || '"'
        || ',"payloadJson":{"reason":"personal_data_erased"}'
        || ',"prevEventHash":' || v_prev_json
        || ',"seq":' || v_next_seq::text
        || ',"signerId":null,"userAgent":null}';
      v_event_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_canonical, 'UTF8')), 'hex');

      INSERT INTO ludy_sign.signing_event (
        org_id, envelope_id, signer_id, host_user_id, seq, event_type,
        actor_type, actor_id, actor_label, document_sha256,
        prev_event_hash, event_hash, payload_json, ip_hash, user_agent, occurred_at
      )
      VALUES (
        p_org_id, v_env.id, NULL, NULL, v_next_seq, 'envelope_voided',
        'system', NULL, 'system:meetings_cleanup', v_env.source_sha256,
        v_prev_hash, v_event_hash, '{"reason":"personal_data_erased"}'::jsonb, NULL, NULL, v_now
      );
    END LOOP;

    DELETE FROM ludy_sign.signing_otp o
    USING ludy_sign.signer s
    WHERE o.org_id = p_org_id
      AND s.org_id = o.org_id
      AND s.id = o.signer_id
      AND s.envelope_id = ANY (v_unsigned_ids);

    DELETE FROM ludy_sign.signing_token t
    WHERE t.org_id = p_org_id
      AND t.envelope_id = ANY (v_unsigned_ids);

    DELETE FROM ludy_sign.kyc_check k
    WHERE k.org_id = p_org_id
      AND k.envelope_id = ANY (v_unsigned_ids);

    DELETE FROM ludy_sign.ca_signing_request c
    WHERE c.org_id = p_org_id
      AND c.envelope_id = ANY (v_unsigned_ids);

    DELETE FROM ludy_sign.playbook_check p
    WHERE p.org_id = p_org_id
      AND p.envelope_id = ANY (v_unsigned_ids);

    DELETE FROM ludy_sign.ai_analysis a
    WHERE a.org_id = p_org_id
      AND a.envelope_id = ANY (v_unsigned_ids);

    DELETE FROM ludy_sign.envelope_obligation eo
    WHERE eo.org_id = p_org_id
      AND eo.envelope_id = ANY (v_unsigned_ids);

    DELETE FROM ludy_sign.envelope_deposit ed
    WHERE ed.org_id = p_org_id
      AND ed.envelope_id = ANY (v_unsigned_ids);

    DELETE FROM ludy_sign.field f
    WHERE f.org_id = p_org_id
      AND f.envelope_id = ANY (v_unsigned_ids);

    DELETE FROM ludy_sign.envelope_page_text pt
    WHERE pt.org_id = p_org_id
      AND pt.envelope_id = ANY (v_unsigned_ids);

    DELETE FROM ludy_sign.envelope_document ed
    WHERE ed.org_id = p_org_id
      AND ed.envelope_id = ANY (v_unsigned_ids);

    DELETE FROM ludy_sign.signer s
    WHERE s.org_id = p_org_id
      AND s.envelope_id = ANY (v_unsigned_ids);

    UPDATE ludy_sign.envelope e
    SET status = CASE WHEN e.status IN ('draft', 'sent', 'in_progress') THEN 'voided' ELSE e.status END,
        voided_at = CASE WHEN e.status IN ('draft', 'sent', 'in_progress') THEN COALESCE(e.voided_at, v_now) ELSE e.voided_at END,
        void_reason = CASE WHEN e.status IN ('draft', 'sent', 'in_progress') THEN 'meeting_deleted' ELSE NULL END,
        title = '[Erased meeting minutes]',
        subject = NULL,
        message = NULL,
        inspect_error = NULL,
        detected_tags_json = NULL,
        share_summary_with_signers = false,
        shared_summary_json = NULL,
        source_file_id = NULL,
        source_storage_key = NULL,
        source_generation = NULL,
        version = e.version + 1,
        updated_at = v_now
    WHERE e.org_id = p_org_id
      AND e.id = ANY (v_unsigned_ids)
      AND e.status <> 'completed';

    IF pg_catalog.cardinality(v_candidate_file_ids) > 0 THEN
      INSERT INTO ludy_sign.blob_doomed (storage_key, not_before)
      SELECT k, v_now
      FROM ludy_kernel.sign_purge_unreferenced_files(p_org_id, v_candidate_file_ids) AS k
      ON CONFLICT (storage_key) DO NOTHING;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('ludy.sign_meeting_cleanup', '', true);
    RAISE;
  END;

  PERFORM pg_catalog.set_config('ludy.sign_meeting_cleanup', '', true);
  voided := v_voided;
  envelope_ids := v_unsigned_ids;
  signer_ids := v_signer_ids;
  RETURN NEXT;
END $$;

REVOKE ALL ON FUNCTION ludy_sign.void_meeting_minutes_unsigned(uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_sign.void_meeting_minutes_unsigned(uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 6. Idempotent one-time backfill for already-erased unsigned minutes envelopes
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_org uuid;
  v_env_ids uuid[];
  v_candidate_file_ids uuid[];
BEGIN
  FOR v_org IN
    SELECT DISTINCT e.org_id
    FROM ludy_sign.envelope e
    WHERE e.source_kind = 'meeting_minutes'
      AND e.title = '[Erased meeting minutes]'
      AND e.status IN ('voided', 'declined', 'expired')
      AND e.sealed_file_id IS NULL
      AND e.source_file_id IS NOT NULL
    ORDER BY e.org_id
  LOOP
    SELECT COALESCE(pg_catalog.array_agg(e.id ORDER BY e.id), ARRAY[]::uuid[])
    INTO v_env_ids
    FROM (
      SELECT e2.id
      FROM ludy_sign.envelope e2
      WHERE e2.org_id = v_org
        AND e2.source_kind = 'meeting_minutes'
        AND e2.title = '[Erased meeting minutes]'
        AND e2.status IN ('voided', 'declined', 'expired')
        AND e2.sealed_file_id IS NULL
        AND e2.source_file_id IS NOT NULL
      ORDER BY e2.id
      FOR UPDATE OF e2
    ) AS e;

    IF pg_catalog.cardinality(v_env_ids) = 0 THEN
      CONTINUE;
    END IF;

    PERFORM pg_catalog.set_config('ludy.sign_meeting_cleanup', v_org::text, true);
    BEGIN
      PERFORM 1 FROM ludy_sign.signer s WHERE s.org_id = v_org AND s.envelope_id = ANY (v_env_ids) ORDER BY s.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.signing_token t WHERE t.org_id = v_org AND t.envelope_id = ANY (v_env_ids) ORDER BY t.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.field f WHERE f.org_id = v_org AND f.envelope_id = ANY (v_env_ids) ORDER BY f.id FOR UPDATE;
      PERFORM 1
      FROM ludy_sign.signing_otp o
      JOIN ludy_sign.signer s ON s.org_id = o.org_id AND s.id = o.signer_id
      WHERE o.org_id = v_org AND s.envelope_id = ANY (v_env_ids)
      ORDER BY o.id
      FOR UPDATE OF o;
      PERFORM 1 FROM ludy_sign.ai_analysis a WHERE a.org_id = v_org AND a.envelope_id = ANY (v_env_ids) ORDER BY a.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.playbook_check p WHERE p.org_id = v_org AND p.envelope_id = ANY (v_env_ids) ORDER BY p.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.kyc_check k WHERE k.org_id = v_org AND k.envelope_id = ANY (v_env_ids) ORDER BY k.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.ca_signing_request c WHERE c.org_id = v_org AND c.envelope_id = ANY (v_env_ids) ORDER BY c.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.envelope_obligation eo WHERE eo.org_id = v_org AND eo.envelope_id = ANY (v_env_ids) ORDER BY eo.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.envelope_page_text pt WHERE pt.org_id = v_org AND pt.envelope_id = ANY (v_env_ids) ORDER BY pt.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.envelope_document ed WHERE ed.org_id = v_org AND ed.envelope_id = ANY (v_env_ids) ORDER BY ed.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.envelope_deposit ed WHERE ed.org_id = v_org AND ed.envelope_id = ANY (v_env_ids) ORDER BY ed.id FOR UPDATE;

      SELECT COALESCE(pg_catalog.array_agg(DISTINCT c.fid ORDER BY c.fid), ARRAY[]::uuid[])
      INTO v_candidate_file_ids
      FROM (
        SELECT e.source_file_id AS fid FROM ludy_sign.envelope e WHERE e.org_id = v_org AND e.id = ANY (v_env_ids)
        UNION ALL
        SELECT e.sealed_file_id FROM ludy_sign.envelope e WHERE e.org_id = v_org AND e.id = ANY (v_env_ids)
        UNION ALL
        SELECT e.certificate_file_id FROM ludy_sign.envelope e WHERE e.org_id = v_org AND e.id = ANY (v_env_ids)
        UNION ALL
        SELECT ed.file_id FROM ludy_sign.envelope_document ed WHERE ed.org_id = v_org AND ed.envelope_id = ANY (v_env_ids)
        UNION ALL
        SELECT f.attachment_file_id FROM ludy_sign.field f WHERE f.org_id = v_org AND f.envelope_id = ANY (v_env_ids)
        UNION ALL
        SELECT k.file_id FROM ludy_sign.kyc_check k WHERE k.org_id = v_org AND k.envelope_id = ANY (v_env_ids)
        UNION ALL
        SELECT c.pades_file_id FROM ludy_sign.ca_signing_request c WHERE c.org_id = v_org AND c.envelope_id = ANY (v_env_ids)
        UNION ALL
        SELECT d.snapshot_vietqr_file_id FROM ludy_sign.envelope_deposit d WHERE d.org_id = v_org AND d.envelope_id = ANY (v_env_ids)
        UNION ALL
        SELECT d.signer_proof_file_id FROM ludy_sign.envelope_deposit d WHERE d.org_id = v_org AND d.envelope_id = ANY (v_env_ids)
      ) AS c(fid)
      WHERE c.fid IS NOT NULL;

      DELETE FROM ludy_sign.signing_otp o
      USING ludy_sign.signer s
      WHERE o.org_id = v_org AND s.org_id = o.org_id AND s.id = o.signer_id AND s.envelope_id = ANY (v_env_ids);
      DELETE FROM ludy_sign.signing_token t WHERE t.org_id = v_org AND t.envelope_id = ANY (v_env_ids);
      DELETE FROM ludy_sign.kyc_check k WHERE k.org_id = v_org AND k.envelope_id = ANY (v_env_ids);
      DELETE FROM ludy_sign.ca_signing_request c WHERE c.org_id = v_org AND c.envelope_id = ANY (v_env_ids);
      DELETE FROM ludy_sign.playbook_check p WHERE p.org_id = v_org AND p.envelope_id = ANY (v_env_ids);
      DELETE FROM ludy_sign.ai_analysis a WHERE a.org_id = v_org AND a.envelope_id = ANY (v_env_ids);
      DELETE FROM ludy_sign.envelope_obligation eo WHERE eo.org_id = v_org AND eo.envelope_id = ANY (v_env_ids);
      DELETE FROM ludy_sign.envelope_deposit ed WHERE ed.org_id = v_org AND ed.envelope_id = ANY (v_env_ids);
      DELETE FROM ludy_sign.field f WHERE f.org_id = v_org AND f.envelope_id = ANY (v_env_ids);
      DELETE FROM ludy_sign.envelope_page_text pt WHERE pt.org_id = v_org AND pt.envelope_id = ANY (v_env_ids);
      DELETE FROM ludy_sign.envelope_document ed WHERE ed.org_id = v_org AND ed.envelope_id = ANY (v_env_ids);
      DELETE FROM ludy_sign.signer s WHERE s.org_id = v_org AND s.envelope_id = ANY (v_env_ids);

      UPDATE ludy_sign.envelope e
      SET void_reason = CASE WHEN e.void_reason = 'meeting_deleted' THEN 'meeting_deleted' ELSE NULL END,
          source_file_id = NULL,
          source_storage_key = NULL,
          source_generation = NULL,
          updated_at = v_now
      WHERE e.org_id = v_org
        AND e.id = ANY (v_env_ids);

      IF pg_catalog.cardinality(v_candidate_file_ids) > 0 THEN
        INSERT INTO ludy_sign.blob_doomed (storage_key, not_before)
        SELECT k, v_now
        FROM ludy_kernel.sign_purge_unreferenced_files(v_org, v_candidate_file_ids) AS k
        ON CONFLICT (storage_key) DO NOTHING;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      PERFORM pg_catalog.set_config('ludy.sign_meeting_cleanup', '', true);
      RAISE;
    END;
    PERFORM pg_catalog.set_config('ludy.sign_meeting_cleanup', '', true);
  END LOOP;
END $$;
