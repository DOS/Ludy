-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Slice 29 (#7833, Refs #3318): Archive externally signed paper PDFs into Contract Vault
-- (`source_kind = 'external_archived'`). Extends envelope_source_kind_check, updates
-- ludy_sign.envelope_guard() to allow inserting completed external_archived envelopes pending
-- pdf_inspect (with seal_status IS NULL and all lifecycle/sealing columns empty), and updates
-- ludy_sign.work_recovery_candidates() so external_archived rows recover via 'inspect' only
-- and never via 'seal'.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Extend ludy_sign.envelope source_kind check constraint
-- ---------------------------------------------------------------------------

ALTER TABLE ludy_sign.envelope DROP CONSTRAINT IF EXISTS envelope_source_kind_check;
ALTER TABLE ludy_sign.envelope
  ADD CONSTRAINT envelope_source_kind_check
  CHECK (source_kind IN (
    'standalone',
    'crm_quote',
    'crm_order',
    'hr_contract',
    'project_acceptance',
    'meeting_minutes',
    'external_archived'
  ));

-- ---------------------------------------------------------------------------
-- 2. Restate ludy_sign.envelope_guard() (preserving 20270430160000 checks)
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
    IF NEW.source_kind = 'external_archived' THEN
      IF NEW.status <> 'completed'
         OR NEW.inspect_status <> 'pending'
         OR NEW.inspect_error IS NOT NULL
         OR NEW.completed_at IS NULL
         OR NEW.source_id IS NOT NULL
         OR NEW.parent_envelope_id IS NOT NULL
         OR NEW.relationship_kind IS NOT NULL
         OR NEW.direct_link_id IS NOT NULL
         OR NEW.bulk_send_id IS NOT NULL
         OR NEW.page_count IS NOT NULL OR NEW.page_dimensions_json IS NOT NULL OR NEW.detected_tags_json IS NOT NULL
         OR NEW.seal_status IS NOT NULL
         OR NEW.sealed_file_id IS NOT NULL OR NEW.sealed_storage_key IS NOT NULL
         OR NEW.sealed_generation IS NOT NULL OR NEW.sealed_sha256 IS NOT NULL
         OR NEW.certificate_file_id IS NOT NULL OR NEW.certificate_storage_key IS NOT NULL
         OR NEW.certificate_generation IS NOT NULL OR NEW.certificate_sha256 IS NOT NULL
         OR NEW.certificate_code IS NOT NULL
         OR NEW.sent_at IS NOT NULL
         OR NEW.declined_at IS NOT NULL OR NEW.decline_acknowledged_at IS NOT NULL OR NEW.decline_acknowledged_by IS NOT NULL
         OR NEW.voided_at IS NOT NULL OR NEW.voided_by IS NOT NULL
         OR NEW.void_reason IS NOT NULL OR NEW.expired_at IS NOT NULL
         OR NEW.retained_org_visible IS NOT NULL OR NEW.retained_reader_ids IS NOT NULL THEN
        RAISE EXCEPTION 'ENVELOPE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'an external_archived envelope starts as completed and pending inspection without sealing or signing workflow data';
      END IF;
    ELSIF NEW.status <> 'draft' OR NEW.inspect_status <> 'pending' OR NEW.inspect_error IS NOT NULL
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
     AND OLD.source_kind <> 'external_archived'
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
  IF (NEW.auto_remind_cadence_enabled, NEW.reminder_first_days, NEW.reminder_repeat_days,
      NEW.reminder_max_count, NEW.reminder_custom_note)
     IS DISTINCT FROM (OLD.auto_remind_cadence_enabled, OLD.reminder_first_days, OLD.reminder_repeat_days,
      OLD.reminder_max_count, OLD.reminder_custom_note) THEN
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
      RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'only the envelope creator, owner, or admin can update the reminder schedule';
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
    IF (NEW.expires_at, NEW.auto_remind_before_expiry)
       IS DISTINCT FROM (OLD.expires_at, OLD.auto_remind_before_expiry) THEN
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
        RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'only the envelope creator, owner, or admin can update envelope expiry';
      END IF;
      IF OLD.expires_at IS NOT NULL AND OLD.expires_at <= pg_catalog.now() THEN
        RAISE EXCEPTION 'SIGN_ENVELOPE_EXPIRED' USING ERRCODE = '42501', DETAIL = 'cannot extend expiry on an already-expired envelope';
      END IF;
      IF NEW.expires_at IS NOT NULL
         AND (NEW.expires_at <= pg_catalog.now()
              OR NEW.expires_at > pg_catalog.now() + pg_catalog.make_interval(days => 30, mins => 5)) THEN
        RAISE EXCEPTION 'SIGN_INVALID_EXPIRY' USING ERRCODE = '22023', DETAIL = 'envelope expiry must be in the future and within 30 days';
      END IF;
    END IF;
    IF (pg_catalog.to_jsonb(OLD) - ARRAY[
          'share_summary_with_signers', 'shared_summary_json',
          'auto_remind_cadence_enabled', 'reminder_first_days', 'reminder_repeat_days',
          'reminder_max_count', 'reminder_custom_note',
          'expires_at', 'auto_remind_before_expiry',
          'version', 'updated_at'
        ])
       IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY[
          'share_summary_with_signers', 'shared_summary_json',
          'auto_remind_cadence_enabled', 'reminder_first_days', 'reminder_repeat_days',
          'reminder_max_count', 'reminder_custom_note',
          'expires_at', 'auto_remind_before_expiry',
          'version', 'updated_at'
        ]) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'envelope is frozen after leaving draft';
END $$;

-- ---------------------------------------------------------------------------
-- 3. Update ludy_sign.work_recovery_candidates() for external_archived
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.work_recovery_candidates(
  p_older_than timestamptz,
  p_limit integer DEFAULT 100,
  p_org_id uuid DEFAULT NULL,
  p_after_updated_at timestamptz DEFAULT NULL,
  p_after_org_id uuid DEFAULT NULL,
  p_after_envelope_id uuid DEFAULT NULL
)
RETURNS TABLE(work_kind text, org_id uuid, envelope_id uuid, updated_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
  v_has_cursor boolean := p_after_updated_at IS NOT NULL
    AND p_after_org_id IS NOT NULL
    AND p_after_envelope_id IS NOT NULL;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'SIGN_RECOVERY_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF (p_after_updated_at IS NULL) <> (p_after_org_id IS NULL)
     OR (p_after_updated_at IS NULL) <> (p_after_envelope_id IS NULL) THEN
    RAISE EXCEPTION 'SIGN_RECOVERY_INVALID_CURSOR' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT q.work_kind, q.org_id, q.envelope_id, q.updated_at
  FROM (
    SELECT 'inspect'::text AS work_kind, u.org_id, u.envelope_id, u.updated_at
    FROM (
      SELECT DISTINCT ON (s.org_id, s.envelope_id)
        s.org_id, s.envelope_id, s.updated_at
      FROM (
        SELECT e.org_id, e.id AS envelope_id, e.updated_at
        FROM ludy_sign.envelope e
        JOIN ludy_kernel.tenant t ON t.org_id = e.org_id
        WHERE t.status = 'active'
          AND (p_org_id IS NULL OR e.org_id = p_org_id)
          AND ludy_kernel.org_app_on(e.org_id, 'sign')
          AND (
            e.status = 'draft'
            OR (e.status = 'completed' AND e.source_kind = 'external_archived')
          )
          AND e.inspect_status = 'pending'
          AND NOT EXISTS (
            SELECT 1
            FROM ludy_sign.signing_event se
            WHERE se.org_id = e.org_id
              AND se.envelope_id = e.id
              AND se.event_type = 'envelope_created'
              AND se.payload_json->>'pendingDocxMerge' = 'true'
              AND NOT EXISTS (
                SELECT 1
                FROM ludy_sign.envelope_document ed_plain
                WHERE ed_plain.org_id = e.org_id
                  AND ed_plain.envelope_id = e.id
                  AND ed_plain.inspect_status = 'pending'
                  AND NOT (
                    CASE
                      WHEN pg_catalog.jsonb_typeof(se.payload_json->'pendingDocxMergeDocIds') = 'array'
                        THEN (se.payload_json->'pendingDocxMergeDocIds') ? ed_plain.id::text
                      ELSE ed_plain.doc_index = 1
                    END
                  )
              )
          )
          AND e.updated_at <= p_older_than
          AND (NOT v_has_cursor OR (e.updated_at, e.org_id, e.id) > (p_after_updated_at, p_after_org_id, p_after_envelope_id))
        UNION ALL
        SELECT e.org_id, e.id AS envelope_id, e.updated_at
        FROM ludy_sign.envelope_document ed
        JOIN ludy_sign.envelope e
          ON e.org_id = ed.org_id AND e.id = ed.envelope_id
        JOIN ludy_kernel.tenant t ON t.org_id = e.org_id
        WHERE ed.inspect_status = 'pending'
          AND e.status = 'draft'
          AND t.status = 'active'
          AND (p_org_id IS NULL OR e.org_id = p_org_id)
          AND ludy_kernel.org_app_on(e.org_id, 'sign')
          AND NOT (
            e.inspect_status = 'pending'
            AND EXISTS (
              SELECT 1
              FROM ludy_sign.signing_event se
              WHERE se.org_id = e.org_id
                AND se.envelope_id = e.id
                AND se.event_type = 'envelope_created'
                AND se.payload_json->>'pendingDocxMerge' = 'true'
                AND (
                  CASE
                    WHEN pg_catalog.jsonb_typeof(se.payload_json->'pendingDocxMergeDocIds') = 'array'
                      THEN (se.payload_json->'pendingDocxMergeDocIds') ? ed.id::text
                    ELSE ed.doc_index = 1
                  END
                )
            )
          )
          AND e.updated_at <= p_older_than
          AND (NOT v_has_cursor OR (e.updated_at, e.org_id, e.id) > (p_after_updated_at, p_after_org_id, p_after_envelope_id))
      ) s
      ORDER BY s.org_id, s.envelope_id
    ) u
    UNION ALL
    SELECT 'seal'::text AS work_kind, e.org_id, e.id AS envelope_id, e.updated_at
    FROM ludy_sign.envelope e
    JOIN ludy_kernel.tenant t ON t.org_id = e.org_id
    WHERE t.status = 'active'
      AND (p_org_id IS NULL OR e.org_id = p_org_id)
      AND ludy_kernel.org_app_on(e.org_id, 'sign')
      AND e.status = 'completed'
      AND e.source_kind <> 'external_archived'
      AND e.seal_status IS NULL
      AND e.updated_at <= p_older_than
      AND (NOT v_has_cursor OR (e.updated_at, e.org_id, e.id) > (p_after_updated_at, p_after_org_id, p_after_envelope_id))
  ) q
  ORDER BY q.updated_at ASC, q.org_id ASC, q.envelope_id ASC
  LIMIT v_limit;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Least-privilege routine grants
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  ludy_sign.envelope_guard(),
  ludy_sign.work_recovery_candidates(timestamptz, integer, uuid, timestamptz, uuid, uuid)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION '
      || 'ludy_sign.envelope_guard(), '
      || 'ludy_sign.work_recovery_candidates(timestamptz, integer, uuid, timestamptz, uuid, uuid) '
      || 'FROM %I',
      r.rolname
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_sign.work_recovery_candidates(timestamptz, integer, uuid, timestamptz, uuid, uuid)
TO ludy_worker;
