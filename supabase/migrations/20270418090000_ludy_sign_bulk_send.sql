-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Slice 8a (#6296): Bulk Send from One Template.
-- Adds ludy_sign.bulk_send, ludy_sign.bulk_send_recipient, ludy_sign.envelope.bulk_send_id,
-- guard triggers, strict RLS (no agent access), pg-boss queue 'sign-bulk-dispatch',
-- PDPL erasure support in ludy_sign.personal_erase_unsealed_signers, and worker-only
-- recovery and 30-day staging cleanup definers.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_sign.bulk_send table and indexes
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ludy_sign.bulk_send (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  template_id uuid NOT NULL,
  template_version integer NOT NULL DEFAULT 1 CHECK (template_version >= 1),
  template_snapshot_json jsonb NULL CHECK (template_snapshot_json IS NULL OR pg_catalog.jsonb_typeof(template_snapshot_json) = 'object'),
  title text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(title)) BETWEEN 1 AND 300),
  subject text NULL CHECK (subject IS NULL OR pg_catalog.char_length(subject) <= 300),
  message text NULL CHECK (message IS NULL OR pg_catalog.char_length(message) <= 5000),
  target_role_key text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(target_role_key)) BETWEEN 1 AND 64),
  delivery_mode text NOT NULL CHECK (delivery_mode IN ('email', 'link')),
  require_email_otp boolean NOT NULL DEFAULT false,
  allow_delegation boolean NOT NULL DEFAULT false,
  expires_at timestamptz NULL,
  source_kind text NOT NULL DEFAULT 'manual' CHECK (source_kind IN ('csv', 'xlsx', 'crm', 'manual')),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'completed', 'partial_failure', 'failed', 'cancelled')),
  recipient_count integer NOT NULL CHECK (recipient_count BETWEEN 1 AND 200),
  sent_count integer NOT NULL DEFAULT 0 CHECK (sent_count >= 0),
  failed_count integer NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  cancelled_count integer NOT NULL DEFAULT 0 CHECK (cancelled_count >= 0),
  ai_checked boolean NOT NULL DEFAULT false,
  created_by uuid NOT NULL REFERENCES ludy_kernel.user_account (id),
  started_at timestamptz NULL,
  finished_at timestamptz NULL,
  cancelled_at timestamptz NULL,
  cancelled_by uuid NULL REFERENCES ludy_kernel.user_account (id),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT bulk_send_template_fk
    FOREIGN KEY (org_id, template_id) REFERENCES ludy_sign.template (org_id, id),
  CONSTRAINT bulk_send_counters_ck
    CHECK (sent_count + failed_count + cancelled_count <= recipient_count)
);

CREATE INDEX IF NOT EXISTS bulk_send_org_created_idx
  ON ludy_sign.bulk_send (org_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS bulk_send_active_idx
  ON ludy_sign.bulk_send (org_id, status, updated_at)
  WHERE status IN ('queued', 'processing');
CREATE INDEX IF NOT EXISTS bulk_send_recovery_idx
  ON ludy_sign.bulk_send (updated_at, org_id, id)
  WHERE status IN ('queued', 'processing', 'cancelled');
CREATE INDEX IF NOT EXISTS bulk_send_template_idx
  ON ludy_sign.bulk_send (org_id, template_id);
CREATE INDEX IF NOT EXISTS bulk_send_created_by_idx
  ON ludy_sign.bulk_send (created_by);
CREATE INDEX IF NOT EXISTS bulk_send_cancelled_by_idx
  ON ludy_sign.bulk_send (cancelled_by)
  WHERE cancelled_by IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. ludy_sign.bulk_send_recipient table and indexes
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ludy_sign.bulk_send_recipient (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  bulk_send_id uuid NOT NULL,
  row_index integer NOT NULL CHECK (row_index BETWEEN 1 AND 200),
  recipient_name text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(recipient_name)) BETWEEN 1 AND 200),
  recipient_email text NULL CHECK (recipient_email IS NULL OR pg_catalog.char_length(recipient_email) <= 320),
  recipient_phone text NULL CHECK (recipient_phone IS NULL OR pg_catalog.char_length(recipient_phone) <= 40),
  crm_party_id uuid NULL,
  merge_values_json jsonb NULL CHECK (merge_values_json IS NULL OR pg_catalog.jsonb_typeof(merge_values_json) = 'object'),
  envelope_id uuid NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'merging', 'sent', 'failed', 'cancelled')),
  error_code text NULL CHECK (error_code IS NULL OR pg_catalog.char_length(error_code) <= 64),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 10),
  processed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT bulk_send_recipient_batch_fk
    FOREIGN KEY (org_id, bulk_send_id) REFERENCES ludy_sign.bulk_send (org_id, id) ON DELETE CASCADE,
  CONSTRAINT bulk_send_recipient_envelope_fk
    FOREIGN KEY (org_id, envelope_id) REFERENCES ludy_sign.envelope (org_id, id) ON DELETE SET NULL (envelope_id),
  CONSTRAINT bulk_send_recipient_row_uq
    UNIQUE (org_id, bulk_send_id, row_index)
);

CREATE UNIQUE INDEX IF NOT EXISTS bulk_send_recipient_envelope_uidx
  ON ludy_sign.bulk_send_recipient (org_id, envelope_id)
  WHERE envelope_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS bulk_send_recipient_status_idx
  ON ludy_sign.bulk_send_recipient (org_id, bulk_send_id, status, row_index);
CREATE INDEX IF NOT EXISTS bulk_send_recipient_cleanup_idx
  ON ludy_sign.bulk_send_recipient (updated_at, org_id)
  WHERE merge_values_json IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 3. ludy_sign.envelope.bulk_send_id + restated ludy_sign.envelope_guard()
-- ---------------------------------------------------------------------------

ALTER TABLE ludy_sign.envelope
  ADD COLUMN IF NOT EXISTS bulk_send_id uuid NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_sign.envelope'::regclass
      AND conname = 'envelope_bulk_send_fk'
  ) THEN
    ALTER TABLE ludy_sign.envelope
      ADD CONSTRAINT envelope_bulk_send_fk
      FOREIGN KEY (org_id, bulk_send_id)
      REFERENCES ludy_sign.bulk_send (org_id, id) ON DELETE SET NULL (bulk_send_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_sign.envelope'::regclass
      AND conname = 'envelope_bulk_send_source_ck'
  ) THEN
    ALTER TABLE ludy_sign.envelope
      ADD CONSTRAINT envelope_bulk_send_source_ck
      CHECK (bulk_send_id IS NULL OR source_kind = 'standalone');
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS envelope_bulk_send_idx
  ON ludy_sign.envelope (org_id, bulk_send_id)
  WHERE bulk_send_id IS NOT NULL;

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
    IF NEW.bulk_send_id IS NOT NULL AND NEW.source_kind <> 'standalone' THEN
      RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'bulk_send_id requires standalone source_kind';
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
-- 4. Guard triggers for bulk_send and bulk_send_recipient
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.bulk_send_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_old jsonb;
  v_new jsonb;
  v_tpl_status text;
  v_tpl_inspect text;
  v_has_target_role boolean := false;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF v_actor IS NULL OR v_actor = 'system' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'SIGN_BULK_SEND_IMMUTABLE'
      USING ERRCODE = '42501',
            DETAIL = 'bulk send batches cannot be deleted directly';
  END IF;

  IF v_actor IS NULL OR v_actor = 'system' THEN
    RETURN NEW;
  END IF;

  IF v_actor <> 'user' OR ludy_kernel.ctx_agent_id() IS NOT NULL THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN'
      USING ERRCODE = '42501',
            DETAIL = 'agents cannot write bulk send batches';
  END IF;

  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'queued'
       OR NEW.sent_count <> 0
       OR NEW.failed_count <> 0
       OR NEW.cancelled_count <> 0
       OR NEW.started_at IS NOT NULL
       OR NEW.finished_at IS NOT NULL
       OR NEW.cancelled_at IS NOT NULL
       OR NEW.cancelled_by IS NOT NULL THEN
      RAISE EXCEPTION 'SIGN_BULK_SEND_FORBIDDEN'
        USING ERRCODE = '42501',
              DETAIL = 'a bulk send batch must start queued with zero processed counters';
    END IF;

    SELECT t.status, t.inspect_status
    INTO v_tpl_status, v_tpl_inspect
    FROM ludy_sign.template t
    WHERE t.org_id = NEW.org_id
      AND t.id = NEW.template_id;

    IF NOT FOUND OR v_tpl_status <> 'active' OR v_tpl_inspect <> 'passed' THEN
      RAISE EXCEPTION 'SIGN_TEMPLATE_NOT_ELIGIBLE'
        USING ERRCODE = '42501',
              DETAIL = 'bulk send requires an active, inspected template in the same organization';
    END IF;

    SELECT EXISTS (
      SELECT 1
      FROM ludy_sign.template_role r
      WHERE r.org_id = NEW.org_id
        AND r.template_id = NEW.template_id
        AND r.role_key = NEW.target_role_key
        AND r.fixed_user_id IS NULL
        AND r.signer_role IN ('signer', 'approver')
    )
    INTO v_has_target_role;

    IF NOT v_has_target_role THEN
      RAISE EXCEPTION 'SIGN_TEMPLATE_ROLE_NOT_ELIGIBLE'
        USING ERRCODE = '42501',
              DETAIL = 'bulk send target_role_key must reference a non-fixed signer or approver role';
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = NEW.org_id
        AND m.user_id = NEW.created_by
        AND m.role IN ('owner', 'admin', 'member')
    ) THEN
      RAISE EXCEPTION 'SIGN_FORBIDDEN'
        USING ERRCODE = '42501',
              DETAIL = 'bulk send created_by must be an organization writer';
    END IF;

    RETURN NEW;
  END IF;

  -- UPDATE by tenant user
  v_old := pg_catalog.to_jsonb(OLD) - ARRAY['version', 'updated_at'];
  v_new := pg_catalog.to_jsonb(NEW) - ARRAY['version', 'updated_at'];
  IF v_old IS NOT DISTINCT FROM v_new THEN
    RETURN NEW;
  END IF;

  IF (NEW.org_id, NEW.id, NEW.template_id, NEW.template_version, NEW.template_snapshot_json,
      NEW.title, NEW.subject, NEW.message,
      NEW.target_role_key, NEW.delivery_mode, NEW.require_email_otp, NEW.allow_delegation,
      NEW.expires_at, NEW.source_kind, NEW.recipient_count, NEW.ai_checked,
      NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.org_id, OLD.id, OLD.template_id, OLD.template_version, OLD.template_snapshot_json,
      OLD.title, OLD.subject, OLD.message,
      OLD.target_role_key, OLD.delivery_mode, OLD.require_email_otp, OLD.allow_delegation,
      OLD.expires_at, OLD.source_kind, OLD.recipient_count, OLD.ai_checked,
      OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'SIGN_BULK_SEND_IMMUTABLE'
      USING ERRCODE = '42501',
            DETAIL = 'bulk send configuration and identity columns are immutable';
  END IF;

  IF OLD.status IN ('queued', 'processing')
     AND NEW.status = 'cancelled'
     AND NEW.cancelled_at IS NOT NULL
     AND NEW.cancelled_by IS NOT DISTINCT FROM ludy_kernel.ctx_user_id()
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['status', 'cancelled_at', 'cancelled_by', 'finished_at', 'cancelled_count', 'version', 'updated_at'])
         IS NOT DISTINCT FROM
         (pg_catalog.to_jsonb(NEW) - ARRAY['status', 'cancelled_at', 'cancelled_by', 'finished_at', 'cancelled_count', 'version', 'updated_at']) THEN
    RETURN NEW;
  END IF;

  IF OLD.status IN ('partial_failure', 'failed')
     AND NEW.status IN ('queued', 'processing')
     AND NEW.finished_at IS NULL
     AND NEW.failed_count <= OLD.failed_count
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['status', 'failed_count', 'finished_at', 'version', 'updated_at'])
         IS NOT DISTINCT FROM
         (pg_catalog.to_jsonb(NEW) - ARRAY['status', 'failed_count', 'finished_at', 'version', 'updated_at']) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'SIGN_BULK_SEND_IMMUTABLE'
    USING ERRCODE = '42501',
          DETAIL = 'bulk send status transitions and counters are system-managed';
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.bulk_send_recipient_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_old jsonb;
  v_new jsonb;
  v_batch_status text;
  v_erase_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.personal_erase_unsealed_signers(text,text)'::pg_catalog.regprocedure);
  v_cur_role oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER);
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF v_actor IS NULL OR v_actor = 'system' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'SIGN_BULK_RECIPIENT_IMMUTABLE'
      USING ERRCODE = '42501',
            DETAIL = 'bulk send recipients cannot be deleted directly';
  END IF;

  IF v_actor IS NULL OR v_actor = 'system' THEN
    RETURN NEW;
  END IF;

  IF v_actor <> 'user' OR ludy_kernel.ctx_agent_id() IS NOT NULL THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN'
      USING ERRCODE = '42501',
            DETAIL = 'agents cannot write bulk send recipients';
  END IF;

  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'queued'
       OR NEW.envelope_id IS NOT NULL
       OR NEW.error_code IS NOT NULL
       OR NEW.attempts <> 0
       OR NEW.processed_at IS NOT NULL THEN
      RAISE EXCEPTION 'SIGN_BULK_RECIPIENT_FORBIDDEN'
        USING ERRCODE = '42501',
              DETAIL = 'bulk send recipient must start queued without envelope or error metadata';
    END IF;

    SELECT b.status
    INTO v_batch_status
    FROM ludy_sign.bulk_send b
    WHERE b.org_id = NEW.org_id
      AND b.id = NEW.bulk_send_id;

    IF NOT FOUND OR v_batch_status <> 'queued' THEN
      RAISE EXCEPTION 'SIGN_BULK_SEND_NOT_QUEUED'
        USING ERRCODE = '42501',
              DETAIL = 'recipients can only be added to a queued bulk send batch';
    END IF;

    RETURN NEW;
  END IF;

  -- UPDATE by tenant user
  v_old := pg_catalog.to_jsonb(OLD) - ARRAY['updated_at'];
  v_new := pg_catalog.to_jsonb(NEW) - ARRAY['updated_at'];
  IF v_old IS NOT DISTINCT FROM v_new THEN
    RETURN NEW;
  END IF;

  IF v_erase_owner IS NOT NULL
     AND v_cur_role = v_erase_owner
     AND pg_catalog.current_setting('ludy.sign_personal_erase', true) = NEW.org_id::text
     AND NEW.recipient_name = '[erased]'
     AND NEW.recipient_email IS NULL
     AND NEW.recipient_phone IS NULL
     AND NEW.merge_values_json IS NULL
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['recipient_name', 'recipient_email', 'recipient_phone', 'merge_values_json', 'updated_at'])
         IS NOT DISTINCT FROM
         (pg_catalog.to_jsonb(NEW) - ARRAY['recipient_name', 'recipient_email', 'recipient_phone', 'merge_values_json', 'updated_at']) THEN
    RETURN NEW;
  END IF;

  IF (NEW.org_id, NEW.id, NEW.bulk_send_id, NEW.row_index, NEW.recipient_name, NEW.recipient_email,
      NEW.recipient_phone, NEW.crm_party_id, NEW.merge_values_json, NEW.envelope_id, NEW.attempts,
      NEW.processed_at, NEW.created_at)
     IS DISTINCT FROM
     (OLD.org_id, OLD.id, OLD.bulk_send_id, OLD.row_index, OLD.recipient_name, OLD.recipient_email,
      OLD.recipient_phone, OLD.crm_party_id, OLD.merge_values_json, OLD.envelope_id, OLD.attempts,
      OLD.processed_at, OLD.created_at) THEN
    RAISE EXCEPTION 'SIGN_BULK_RECIPIENT_IMMUTABLE'
      USING ERRCODE = '42501',
            DETAIL = 'recipient identity, payload, and dispatch metadata are immutable';
  END IF;

  IF OLD.status = 'queued' AND NEW.status = 'cancelled' AND NEW.error_code IS NOT DISTINCT FROM OLD.error_code THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'failed' AND NEW.status = 'queued' AND NEW.error_code IS NULL AND OLD.attempts < 5 THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'SIGN_BULK_RECIPIENT_IMMUTABLE'
    USING ERRCODE = '42501',
          DETAIL = 'recipient status transitions are system-managed';
END $$;

DROP TRIGGER IF EXISTS bulk_send_guard ON ludy_sign.bulk_send;
CREATE TRIGGER bulk_send_guard
  BEFORE INSERT OR UPDATE OR DELETE ON ludy_sign.bulk_send
  FOR EACH ROW
  EXECUTE FUNCTION ludy_sign.bulk_send_guard();

DROP TRIGGER IF EXISTS bulk_send_recipient_guard ON ludy_sign.bulk_send_recipient;
CREATE TRIGGER bulk_send_recipient_guard
  BEFORE INSERT OR UPDATE OR DELETE ON ludy_sign.bulk_send_recipient
  FOR EACH ROW
  EXECUTE FUNCTION ludy_sign.bulk_send_recipient_guard();

-- ---------------------------------------------------------------------------
-- 5. RLS and restrictive policies (user & system only, zero agent access)
-- ---------------------------------------------------------------------------

-- migration-lint: cross-module apply tenant RLS helper from ludy_kernel (#6296).
SELECT ludy_kernel.apply_tenant_rls('ludy_sign.bulk_send');
-- migration-lint: cross-module apply tenant RLS helper from ludy_kernel (#6296).
SELECT ludy_kernel.apply_tenant_rls('ludy_sign.bulk_send_recipient');

DROP POLICY IF EXISTS bulk_send_select ON ludy_sign.bulk_send;
CREATE POLICY bulk_send_select ON ludy_sign.bulk_send
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = bulk_send.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member', 'viewer')
      )
    )
  );

DROP POLICY IF EXISTS bulk_send_writer_insert ON ludy_sign.bulk_send;
CREATE POLICY bulk_send_writer_insert ON ludy_sign.bulk_send
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = bulk_send.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS bulk_send_writer_update ON ludy_sign.bulk_send;
CREATE POLICY bulk_send_writer_update ON ludy_sign.bulk_send
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = bulk_send.org_id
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
        WHERE m.org_id = bulk_send.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS bulk_send_writer_delete ON ludy_sign.bulk_send;
CREATE POLICY bulk_send_writer_delete ON ludy_sign.bulk_send
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) = 'system');

DROP POLICY IF EXISTS bulk_send_recipient_select ON ludy_sign.bulk_send_recipient;
CREATE POLICY bulk_send_recipient_select ON ludy_sign.bulk_send_recipient
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = bulk_send_recipient.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member', 'viewer')
      )
    )
  );

DROP POLICY IF EXISTS bulk_send_recipient_writer_insert ON ludy_sign.bulk_send_recipient;
CREATE POLICY bulk_send_recipient_writer_insert ON ludy_sign.bulk_send_recipient
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = bulk_send_recipient.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS bulk_send_recipient_writer_update ON ludy_sign.bulk_send_recipient;
CREATE POLICY bulk_send_recipient_writer_update ON ludy_sign.bulk_send_recipient
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = bulk_send_recipient.org_id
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
        WHERE m.org_id = bulk_send_recipient.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS bulk_send_recipient_writer_delete ON ludy_sign.bulk_send_recipient;
CREATE POLICY bulk_send_recipient_writer_delete ON ludy_sign.bulk_send_recipient
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) = 'system');

-- ---------------------------------------------------------------------------
-- 6. pg-boss queue 'sign-bulk-dispatch'
-- ---------------------------------------------------------------------------

-- migration-lint: cross-module register sign-bulk-dispatch queue in ludy_jobs (#6296).
SELECT ludy_jobs.create_queue('sign-bulk-dispatch', '{"policy":"exclusive","deadLetter":"kernel-job.dlq"}'::jsonb);

-- ---------------------------------------------------------------------------
-- 7. Restate ludy_sign.personal_erase_unsealed_signers(text, text)
-- ---------------------------------------------------------------------------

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
  v_bulk_recipient_ids uuid[];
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
  v_fixed_roles integer := 0;
  v_bulk_names integer := 0;
  v_bulk_emails integer := 0;
  v_bulk_phones integer := 0;
  v_bulk_merge_values integer := 0;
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
        'comments', 0, 'fixedRoles', 0,
        'bulkRecipientNames', 0, 'bulkRecipientEmails', 0, 'bulkRecipientPhones', 0, 'bulkRecipientMergeValues', 0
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

  PERFORM pg_catalog.set_config('ludy.sign_personal_erase', v_org::text, true);

  IF p_kind = 'email' THEN
    PERFORM 1
    FROM ludy_sign.template_role r
    WHERE r.org_id = v_org
      AND r.fixed_user_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.user_account u
        WHERE u.id = r.fixed_user_id
          AND pg_catalog.lower(pg_catalog.btrim(COALESCE(u.email, ''))) = v_email
      )
    ORDER BY r.id
    FOR UPDATE OF r;

    UPDATE ludy_sign.template_role r
    SET fixed_user_id = NULL,
        updated_at = pg_catalog.now()
    WHERE r.org_id = v_org
      AND r.fixed_user_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.user_account u
        WHERE u.id = r.fixed_user_id
          AND pg_catalog.lower(pg_catalog.btrim(COALESCE(u.email, ''))) = v_email
      );
    GET DIAGNOSTICS v_fixed_roles = ROW_COUNT;
  END IF;

  -- Canonical lock order: envelope -> signer -> signing_token -> field -> signing_otp -> envelope_comment -> bulk_send_recipient.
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

  IF COALESCE(pg_catalog.array_length(v_env_ids, 1), 0) > 0 THEN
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
  END IF;

  -- Redact matching bulk_send_recipient staging rows (executed legal signer evidence remains on ludy_sign.signer).
  v_bulk_recipient_ids := ARRAY(
    SELECT r.id
    FROM ludy_sign.bulk_send_recipient r
    WHERE r.org_id = v_org
      AND (
        r.recipient_name IS DISTINCT FROM '[erased]'
        OR r.recipient_email IS NOT NULL
        OR r.recipient_phone IS NOT NULL
        OR r.merge_values_json IS NOT NULL
      )
      AND (
        (p_kind = 'email' AND r.recipient_email IS NOT NULL AND pg_catalog.lower(r.recipient_email) = v_email)
        OR (p_kind = 'digits' AND r.recipient_phone IS NOT NULL AND pg_catalog.regexp_replace(r.recipient_phone, '[^0-9]', '', 'g') IN (v_local_phone, v_intl_phone))
        OR (r.merge_values_json IS NOT NULL AND ludy_kernel.text_mentions(r.merge_values_json::text, p_kind, CASE WHEN p_kind = 'email' THEN v_email ELSE v_digits END))
      )
    ORDER BY r.id
    FOR UPDATE OF r
  );

  IF COALESCE(pg_catalog.array_length(v_bulk_recipient_ids, 1), 0) > 0 THEN
    WITH scrubbed_bulk AS (
      UPDATE ludy_sign.bulk_send_recipient r
      SET recipient_name = '[erased]',
          recipient_email = NULL,
          recipient_phone = NULL,
          merge_values_json = NULL,
          updated_at = pg_catalog.now()
      FROM ludy_sign.bulk_send_recipient prev
      WHERE prev.org_id = r.org_id
        AND prev.id = r.id
        AND r.org_id = v_org
        AND r.id = ANY (v_bulk_recipient_ids)
      RETURNING
        (prev.recipient_name IS DISTINCT FROM '[erased]') AS had_name,
        (prev.recipient_email IS NOT NULL) AS had_email,
        (prev.recipient_phone IS NOT NULL) AS had_phone,
        (prev.merge_values_json IS NOT NULL) AS had_merge
    )
    SELECT
      COALESCE(pg_catalog.count(*) FILTER (WHERE had_name), 0)::integer,
      COALESCE(pg_catalog.count(*) FILTER (WHERE had_email), 0)::integer,
      COALESCE(pg_catalog.count(*) FILTER (WHERE had_phone), 0)::integer,
      COALESCE(pg_catalog.count(*) FILTER (WHERE had_merge), 0)::integer
    INTO v_bulk_names, v_bulk_emails, v_bulk_phones, v_bulk_merge_values
    FROM scrubbed_bulk;
  END IF;

  PERFORM pg_catalog.set_config('ludy.sign_personal_erase', '', true);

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
    'comments', v_erased_comments,
    'fixedRoles', v_fixed_roles,
    'bulkRecipientNames', v_bulk_names,
    'bulkRecipientEmails', v_bulk_emails,
    'bulkRecipientPhones', v_bulk_phones,
    'bulkRecipientMergeValues', v_bulk_merge_values
  );
END $$;

-- ---------------------------------------------------------------------------
-- 8. Worker-only recovery & 30-day staging cleanup definers
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.bulk_send_recovery_candidates(
  p_older_than timestamptz,
  p_limit integer DEFAULT 100,
  p_org_id uuid DEFAULT NULL,
  p_after_updated_at timestamptz DEFAULT NULL,
  p_after_org_id uuid DEFAULT NULL,
  p_after_bulk_send_id uuid DEFAULT NULL
)
RETURNS TABLE(org_id uuid, bulk_send_id uuid, updated_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
  v_has_cursor boolean := p_after_updated_at IS NOT NULL
    AND p_after_org_id IS NOT NULL
    AND p_after_bulk_send_id IS NOT NULL;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'SIGN_RECOVERY_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF (p_after_updated_at IS NULL) <> (p_after_org_id IS NULL)
     OR (p_after_updated_at IS NULL) <> (p_after_bulk_send_id IS NULL) THEN
    RAISE EXCEPTION 'SIGN_RECOVERY_INVALID_CURSOR' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT b.org_id, b.id AS bulk_send_id, b.updated_at
  FROM ludy_sign.bulk_send b
  JOIN ludy_kernel.tenant t ON t.org_id = b.org_id
  WHERE t.status = 'active'
    AND (p_org_id IS NULL OR b.org_id = p_org_id)
    AND ludy_kernel.org_app_on(b.org_id, 'sign')
    AND b.status IN ('queued', 'processing', 'cancelled')
    AND b.updated_at <= p_older_than
    AND EXISTS (
      SELECT 1
      FROM ludy_sign.bulk_send_recipient r
      LEFT JOIN ludy_sign.envelope e
        ON e.org_id = r.org_id AND e.id = r.envelope_id
      WHERE r.org_id = b.org_id
        AND r.bulk_send_id = b.id
        AND (
          (b.status IN ('queued', 'processing') AND r.status = 'queued')
          OR (r.status = 'merging' AND (e.id IS NULL OR e.status <> 'draft' OR e.inspect_status <> 'pending'))
        )
    )
    AND (NOT v_has_cursor OR (b.updated_at, b.org_id, b.id) > (p_after_updated_at, p_after_org_id, p_after_bulk_send_id))
  ORDER BY b.updated_at ASC, b.org_id ASC, b.id ASC
  LIMIT v_limit;
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.cleanup_due_orgs_bulk_sends(
  p_cutoff timestamptz,
  p_limit integer DEFAULT 100
) RETURNS TABLE(org_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'SIGN_CLEANUP_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_cutoff IS NULL THEN
    RAISE EXCEPTION 'SIGN_CLEANUP_CUTOFF_REQUIRED' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT DISTINCT r.org_id
  FROM ludy_sign.bulk_send_recipient r
  JOIN ludy_sign.bulk_send b
    ON b.org_id = r.org_id AND b.id = r.bulk_send_id
  WHERE r.merge_values_json IS NOT NULL
    AND r.updated_at < p_cutoff
    AND (
      r.status IN ('failed', 'cancelled', 'sent')
      OR b.status IN ('completed', 'partial_failure', 'failed', 'cancelled')
      OR r.status IN ('queued', 'merging')
    )
  ORDER BY r.org_id ASC
  LIMIT v_limit;
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.cleanup_org_bulk_sends(
  p_cutoff timestamptz
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_cleared integer := 0;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'SIGN_CLEANUP_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'SIGN_CLEANUP_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF p_cutoff IS NULL THEN
    RAISE EXCEPTION 'SIGN_CLEANUP_CUTOFF_REQUIRED' USING ERRCODE = '22023';
  END IF;

  WITH target_rows AS (
    SELECT r.org_id, r.id
    FROM ludy_sign.bulk_send_recipient r
    JOIN ludy_sign.bulk_send b
      ON b.org_id = r.org_id AND b.id = r.bulk_send_id
    WHERE r.org_id = v_org
      AND r.merge_values_json IS NOT NULL
      AND r.updated_at < p_cutoff
      AND (
        r.status IN ('failed', 'cancelled', 'sent')
        OR b.status IN ('completed', 'partial_failure', 'failed', 'cancelled')
        OR r.status IN ('queued', 'merging')
      )
    ORDER BY r.id
    FOR UPDATE OF r
  )
  UPDATE ludy_sign.bulk_send_recipient r
  SET merge_values_json = NULL,
      updated_at = pg_catalog.now()
  FROM target_rows t
  WHERE r.org_id = t.org_id
    AND r.id = t.id;

  GET DIAGNOSTICS v_cleared = ROW_COUNT;
  RETURN v_cleared;
END $$;

-- ---------------------------------------------------------------------------
-- 9. Least-privilege routine grants
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  ludy_sign.bulk_send_guard(),
  ludy_sign.bulk_send_recipient_guard(),
  ludy_sign.bulk_send_recovery_candidates(timestamptz, integer, uuid, timestamptz, uuid, uuid),
  ludy_sign.cleanup_due_orgs_bulk_sends(timestamptz, integer),
  ludy_sign.cleanup_org_bulk_sends(timestamptz)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION '
      || 'ludy_sign.bulk_send_guard(), '
      || 'ludy_sign.bulk_send_recipient_guard(), '
      || 'ludy_sign.bulk_send_recovery_candidates(timestamptz, integer, uuid, timestamptz, uuid, uuid), '
      || 'ludy_sign.cleanup_due_orgs_bulk_sends(timestamptz, integer), '
      || 'ludy_sign.cleanup_org_bulk_sends(timestamptz) '
      || 'FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_sign.bulk_send_recovery_candidates(timestamptz, integer, uuid, timestamptz, uuid, uuid),
  ludy_sign.cleanup_due_orgs_bulk_sends(timestamptz, integer),
  ludy_sign.cleanup_org_bulk_sends(timestamptz)
TO ludy_worker;
