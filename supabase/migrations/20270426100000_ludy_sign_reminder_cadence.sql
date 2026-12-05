-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Slice 11a (#6519, Refs #3318): custom auto-reminder cadence settings, per-envelope schedule,
-- per-signer auto-reminder tracking, worker due-org sweep lookup, and restated envelope/signer guards.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Org-level default auto-reminder cadence settings
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ludy_sign.reminder_settings (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  auto_remind_enabled boolean NOT NULL DEFAULT false,
  first_reminder_days integer NOT NULL DEFAULT 3 CHECK (first_reminder_days BETWEEN 1 AND 30),
  repeat_every_days integer NOT NULL DEFAULT 3 CHECK (repeat_every_days BETWEEN 1 AND 30),
  max_reminders integer NOT NULL DEFAULT 3 CHECK (max_reminders BETWEEN 1 AND 10),
  default_reminder_note text CHECK (default_reminder_note IS NULL OR pg_catalog.length(default_reminder_note) <= 1000),
  version integer NOT NULL DEFAULT 1,
  updated_by uuid REFERENCES ludy_kernel.user_account (id),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id)
);

-- migration-lint: cross-module apply tenant RLS helper from ludy_kernel (#6519).
SELECT ludy_kernel.apply_tenant_rls('ludy_sign.reminder_settings');

DROP POLICY IF EXISTS reminder_settings_select ON ludy_sign.reminder_settings;
CREATE POLICY reminder_settings_select ON ludy_sign.reminder_settings
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = reminder_settings.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member', 'viewer')
      )
    )
  );

DROP POLICY IF EXISTS reminder_settings_insert ON ludy_sign.reminder_settings;
CREATE POLICY reminder_settings_insert ON ludy_sign.reminder_settings
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = reminder_settings.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  );

DROP POLICY IF EXISTS reminder_settings_update ON ludy_sign.reminder_settings;
CREATE POLICY reminder_settings_update ON ludy_sign.reminder_settings
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = reminder_settings.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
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
        WHERE m.org_id = reminder_settings.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  );

DROP POLICY IF EXISTS reminder_settings_delete ON ludy_sign.reminder_settings;
CREATE POLICY reminder_settings_delete ON ludy_sign.reminder_settings
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = reminder_settings.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 2. Per-envelope cadence schedule & per-signer auto-reminder counters
-- ---------------------------------------------------------------------------

ALTER TABLE ludy_sign.envelope
  ADD COLUMN IF NOT EXISTS auto_remind_cadence_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS reminder_first_days integer NOT NULL DEFAULT 3 CHECK (reminder_first_days BETWEEN 1 AND 30),
  ADD COLUMN IF NOT EXISTS reminder_repeat_days integer NOT NULL DEFAULT 3 CHECK (reminder_repeat_days BETWEEN 1 AND 30),
  ADD COLUMN IF NOT EXISTS reminder_max_count integer NOT NULL DEFAULT 3 CHECK (reminder_max_count BETWEEN 1 AND 10),
  ADD COLUMN IF NOT EXISTS reminder_custom_note text CHECK (reminder_custom_note IS NULL OR pg_catalog.length(reminder_custom_note) <= 1000);

CREATE INDEX IF NOT EXISTS envelope_cadence_remind_idx
  ON ludy_sign.envelope (org_id, sent_at, id)
  WHERE auto_remind_cadence_enabled = true AND status IN ('sent', 'in_progress');

ALTER TABLE ludy_sign.signer
  ADD COLUMN IF NOT EXISTS auto_reminder_count integer NOT NULL DEFAULT 0 CHECK (auto_reminder_count BETWEEN 0 AND 20),
  ADD COLUMN IF NOT EXISTS last_auto_reminded_at timestamptz;

-- ---------------------------------------------------------------------------
-- 3. Restate ludy_sign.envelope_guard() (preserving 20270421010000 checks)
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
    IF (pg_catalog.to_jsonb(OLD) - ARRAY[
          'share_summary_with_signers', 'shared_summary_json',
          'auto_remind_cadence_enabled', 'reminder_first_days', 'reminder_repeat_days',
          'reminder_max_count', 'reminder_custom_note',
          'version', 'updated_at'
        ])
       IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY[
          'share_summary_with_signers', 'shared_summary_json',
          'auto_remind_cadence_enabled', 'reminder_first_days', 'reminder_repeat_days',
          'reminder_max_count', 'reminder_custom_note',
          'version', 'updated_at'
        ]) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'envelope is frozen after leaving draft';
END $$;

-- ---------------------------------------------------------------------------
-- 4. Restate ludy_sign.signer_guard() (preserving 20270420010000 checks)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.signer_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_env_id uuid := COALESCE(OLD.envelope_id, NEW.envelope_id);
  v_org uuid := COALESCE(OLD.org_id, NEW.org_id);
  v_env_status text;
  v_env_approval_status text;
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
  SELECT e.status, e.approval_status, e.sealed_file_id
  INTO v_env_status, v_env_approval_status, v_env_sealed_file_id
  FROM ludy_sign.envelope e WHERE e.org_id = v_org AND e.id = v_env_id FOR SHARE;
  IF TG_OP = 'DELETE' THEN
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
       ) THEN
      RETURN OLD;
    END IF;
    IF v_env_status IS DISTINCT FROM 'completed'
       AND v_env_sealed_file_id IS NULL
       AND v_cleanup_owner IS NOT NULL
       AND v_cur_role = v_cleanup_owner
       AND pg_catalog.current_setting('ludy.sign_meeting_cleanup', true) = OLD.org_id::text THEN
      RETURN OLD;
    END IF;
    IF v_env_status = 'draft' THEN
      IF v_env_approval_status IN ('pending', 'approved') THEN
        RAISE EXCEPTION 'ENVELOPE_APPROVAL_LOCKED' USING ERRCODE = '42501', DETAIL = 'signers cannot be removed while internal approval is pending or approved';
      END IF;
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'signers can only be added or removed while envelope is draft';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF v_env_status IS DISTINCT FROM 'draft' THEN
      RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'signers can only be added or removed while envelope is draft';
    END IF;
    IF v_env_approval_status IN ('pending', 'approved') THEN
      RAISE EXCEPTION 'ENVELOPE_APPROVAL_LOCKED' USING ERRCODE = '42501', DETAIL = 'signers cannot be added while internal approval is pending or approved';
    END IF;
    IF NEW.status <> 'waiting' THEN
      RAISE EXCEPTION 'SIGNER_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'new signers on a draft envelope must start in waiting status';
    END IF;
    IF NEW.token_last_reminded_at IS NOT NULL OR NEW.pre_expiry_reminded_at IS NOT NULL
       OR NEW.auto_reminder_count <> 0 OR NEW.last_auto_reminded_at IS NOT NULL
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
  IF (NEW.pre_expiry_reminded_at, NEW.auto_reminder_count, NEW.last_auto_reminded_at,
      NEW.viewed_at, NEW.signed_at, NEW.declined_at, NEW.decline_reason, NEW.otp_verified_at,
      NEW.signature_kind, NEW.signature_typed_text, NEW.signer_user_agent, NEW.signer_ip_hash, NEW.consent_accepted_at,
      NEW.delegated_from_name, NEW.delegated_from_email, NEW.delegation_reason, NEW.delegation_count)
     IS DISTINCT FROM (OLD.pre_expiry_reminded_at, OLD.auto_reminder_count, OLD.last_auto_reminded_at,
      OLD.viewed_at, OLD.signed_at, OLD.declined_at, OLD.decline_reason, OLD.otp_verified_at,
      OLD.signature_kind, OLD.signature_typed_text, OLD.signer_user_agent, OLD.signer_ip_hash, OLD.consent_accepted_at,
      OLD.delegated_from_name, OLD.delegated_from_email, OLD.delegation_reason, OLD.delegation_count) THEN
    RAISE EXCEPTION 'SIGNER_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'signing evidence and delegation provenance columns are system-managed';
  END IF;
  IF v_env_status = 'draft' THEN
    IF v_env_approval_status IN ('pending', 'approved') THEN
      RAISE EXCEPTION 'ENVELOPE_APPROVAL_LOCKED' USING ERRCODE = '42501', DETAIL = 'signers cannot be updated while internal approval is pending or approved';
    END IF;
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

-- ---------------------------------------------------------------------------
-- 5. Restate public_mail_token_issue so cadence_remind_sweep reuses active token
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.public_mail_token_issue(
  p_envelope_id uuid,
  p_signer_id uuid,
  p_message_id uuid,
  p_expires_at timestamptz,
  p_now timestamptz
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_ipad bytea;
  v_opad bytea;
  v_env record;
  v_signer record;
  v_mail record;
  v_existing record;
  v_active record;
  v_prev_mail record;
  v_prev_msg text;
  v_prev_mac bytea;
  v_prev_raw text;
  v_prev_hash text;
  v_msg text;
  v_mac bytea;
  v_raw_token text;
  v_token_hash text;
  v_final_exp timestamptz;
  v_token_id uuid;
BEGIN
  IF v_org IS NULL
     OR v_actor IS DISTINCT FROM 'system'
     OR NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR p_envelope_id IS NULL
     OR p_signer_id IS NULL
     OR p_message_id IS NULL
     OR p_now IS NULL
     OR p_expires_at IS NULL THEN
    RAISE EXCEPTION 'SIGN_SYSTEM_CONTEXT_REQUIRED' USING ERRCODE = '42501';
  END IF;
  IF p_expires_at <= p_now THEN
    RAISE EXCEPTION 'SIGN_INVALID_EXPIRY' USING ERRCODE = '22023';
  END IF;

  -- Canonical lock order: envelope -> signer -> signing_token -> signing_otp.
  SELECT e.id, e.status, e.message, e.expires_at, e.created_by
  INTO v_env
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_org
    AND e.id = p_envelope_id
  FOR SHARE;

  IF NOT FOUND
     OR v_env.status NOT IN ('sent', 'in_progress')
     OR (v_env.expires_at IS NOT NULL AND v_env.expires_at <= p_now) THEN
    RETURN NULL;
  END IF;

  SELECT s.id, s.name, s.signer_role, s.status, s.delivery_mode, s.email, s.user_id
  INTO v_signer
  FROM ludy_sign.signer s
  WHERE s.org_id = v_org
    AND s.envelope_id = v_env.id
    AND s.id = p_signer_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_signer.signer_role = 'cc'
     OR NOT ludy_sign.signer_token_writer_allowed(v_org, v_signer.user_id)
     OR v_signer.status NOT IN ('pending', 'viewed')
     OR v_signer.delivery_mode IS DISTINCT FROM 'email'
     OR v_signer.email IS NULL THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM ludy_sign.signing_token st
    WHERE st.org_id = v_org
      AND st.signer_id = v_signer.id
      AND st.in_person_host_user_id IS NOT NULL
      AND st.revoked_at IS NULL
      AND st.used_at IS NULL
      AND st.expires_at > p_now
  ) THEN
    RETURN NULL;
  END IF;

  SELECT m.id, m.source, m.to_address, m.created_at
  INTO v_mail
  FROM ludy_kernel.mail_message m
  WHERE m.org_id = v_org
    AND m.id = p_message_id;

  IF NOT FOUND
     OR v_mail.to_address IS NULL
     OR pg_catalog.lower(pg_catalog.btrim(v_mail.to_address)) <> pg_catalog.lower(pg_catalog.btrim(v_signer.email))
     OR EXISTS (
       SELECT 1
       FROM ludy_kernel.mail_message m2
       WHERE m2.org_id = v_org
         AND m2.source_id = v_signer.id
         AND m2.template_key = 'sign.invite'
         AND m2.source IN ('sign.signer.correct_recipient', 'sign.public.delegate')
         AND (m2.created_at, m2.id) > (v_mail.created_at, v_mail.id)
     ) THEN
    RETURN NULL;
  END IF;

  SELECT k.k_ipad, k.k_opad
  INTO v_ipad, v_opad
  FROM ludy_kernel.mail_hash_key k
  WHERE k.id = 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'MAIL_HASH_KEY_MISSING' USING ERRCODE = '55000';
  END IF;

  IF v_mail.source IN ('sign.envelope.pre_expiry_remind_sweep', 'sign.envelope.cadence_remind_sweep') THEN
    SELECT t.id, t.token_sha256, t.expires_at, t.last_viewed_at
    INTO v_active
    FROM ludy_sign.signing_token t
    WHERE t.org_id = v_org
      AND t.signer_id = v_signer.id
      AND t.revoked_at IS NULL
      AND t.used_at IS NULL
    FOR UPDATE;

    IF FOUND AND v_active.expires_at > p_now THEN
      FOR v_prev_mail IN
        SELECT m.id
        FROM ludy_kernel.mail_message m
        WHERE m.org_id = v_org
          AND m.source_id = v_signer.id
          AND m.template_key IN ('sign.invite', 'sign.remind')
          AND m.id <> p_message_id
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT 10
      LOOP
        v_prev_msg := 'crove:sign:mail-token:v1:' || v_org::text || ':' || v_env.id::text || ':' || v_signer.id::text || ':' || v_prev_mail.id::text;
        v_prev_mac := pg_catalog.sha256(v_opad OPERATOR(pg_catalog.||) pg_catalog.sha256(v_ipad OPERATOR(pg_catalog.||) pg_catalog.convert_to(v_prev_msg, 'UTF8')));
        v_prev_raw := pg_catalog.rtrim(pg_catalog.translate(pg_catalog.encode(v_prev_mac, 'base64'), '+/', '-_'), '=');
        v_prev_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_prev_raw, 'UTF8')), 'hex');
        IF v_prev_hash = v_active.token_sha256 THEN
          RETURN pg_catalog.jsonb_build_object(
            'tokenId', v_active.id,
            'token', v_prev_raw,
            'signerName', v_signer.name,
            'message', v_env.message,
            'expiresAt', pg_catalog.to_char(v_active.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'minted', false
          );
        END IF;
      END LOOP;

      IF v_active.last_viewed_at IS NOT NULL AND v_active.last_viewed_at > p_now - interval '15 minutes' THEN
        RETURN NULL;
      END IF;
    END IF;
  END IF;

  v_msg := 'crove:sign:mail-token:v1:' || v_org::text || ':' || v_env.id::text || ':' || v_signer.id::text || ':' || p_message_id::text;
  v_mac := pg_catalog.sha256(v_opad OPERATOR(pg_catalog.||) pg_catalog.sha256(v_ipad OPERATOR(pg_catalog.||) pg_catalog.convert_to(v_msg, 'UTF8')));
  v_raw_token := pg_catalog.rtrim(pg_catalog.translate(pg_catalog.encode(v_mac, 'base64'), '+/', '-_'), '=');
  v_token_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_raw_token, 'UTF8')), 'hex');

  SELECT t.id, t.expires_at, t.revoked_at, t.used_at
  INTO v_existing
  FROM ludy_sign.signing_token t
  WHERE t.org_id = v_org
    AND t.signer_id = v_signer.id
    AND t.token_sha256 = v_token_hash
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.revoked_at IS NOT NULL OR v_existing.used_at IS NOT NULL OR v_existing.expires_at <= p_now THEN
      RETURN NULL;
    END IF;
    RETURN pg_catalog.jsonb_build_object(
      'tokenId', v_existing.id,
      'token', v_raw_token,
      'signerName', v_signer.name,
      'message', v_env.message,
      'expiresAt', pg_catalog.to_char(v_existing.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'minted', false
    );
  END IF;

  UPDATE ludy_sign.signing_token t
  SET revoked_at = p_now,
      revoked_by = v_env.created_by
  WHERE t.org_id = v_org
    AND t.signer_id = v_signer.id
    AND t.revoked_at IS NULL
    AND t.used_at IS NULL;

  UPDATE ludy_sign.signing_otp o
  SET invalidated_at = p_now
  WHERE o.org_id = v_org
    AND o.signer_id = v_signer.id
    AND o.invalidated_at IS NULL
    AND o.verified_at IS NULL;

  v_final_exp := LEAST(
    CASE
      WHEN v_env.expires_at IS NOT NULL AND v_env.expires_at > p_now THEN v_env.expires_at
      ELSE p_expires_at
    END,
    p_now + interval '720 hours'
  );

  INSERT INTO ludy_sign.signing_token (org_id, envelope_id, signer_id, token_sha256, expires_at, created_by)
  VALUES (v_org, v_env.id, v_signer.id, v_token_hash, v_final_exp, v_env.created_by)
  RETURNING id INTO v_token_id;

  RETURN pg_catalog.jsonb_build_object(
    'tokenId', v_token_id,
    'token', v_raw_token,
    'signerName', v_signer.name,
    'message', v_env.message,
    'expiresAt', pg_catalog.to_char(v_final_exp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'minted', true
  );
END $$;

-- ---------------------------------------------------------------------------
-- 6. Worker due-org lookup for cadence auto-reminder sweep (ADR-0053 'work')
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.cadence_remind_due_orgs(
  p_limit integer DEFAULT 100,
  p_now timestamptz DEFAULT NULL
)
RETURNS TABLE(org_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
  v_now timestamptz := COALESCE(p_now, pg_catalog.now());
  v_active_view_cutoff timestamptz := v_now - pg_catalog.make_interval(mins => 15);
  v_cooldown_cutoff timestamptz := v_now - pg_catalog.make_interval(hours => 12);
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'SIGN_SWEEP_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT DISTINCT e.org_id
  FROM ludy_sign.envelope e
  JOIN ludy_kernel.tenant t ON t.org_id = e.org_id
  WHERE t.status = 'active'
    AND ludy_kernel.org_app_on(e.org_id, 'sign')
    AND e.status IN ('sent', 'in_progress')
    AND e.auto_remind_cadence_enabled = true
    AND (e.expires_at IS NULL OR e.expires_at > v_now)
    AND EXISTS (
      SELECT 1
      FROM ludy_sign.signer s
      WHERE s.org_id = e.org_id
        AND s.envelope_id = e.id
        AND s.signer_role <> 'cc'
        AND s.delivery_mode = 'email'
        AND s.email IS NOT NULL
        AND s.status IN ('pending', 'viewed')
        AND (s.viewed_at IS NULL OR s.viewed_at <= v_active_view_cutoff)
        AND s.auto_reminder_count < e.reminder_max_count
        AND (
          e.routing_mode <> 'sequential'
          OR NOT EXISTS (
            SELECT 1
            FROM ludy_sign.signer earlier
            WHERE earlier.org_id = e.org_id
              AND earlier.envelope_id = e.id
              AND earlier.signer_role <> 'cc'
              AND earlier.status IN ('waiting', 'pending', 'viewed')
              AND earlier.routing_order < s.routing_order
          )
        )
        AND (
          s.otp_verified_at IS NOT NULL
          OR (
            e.direct_link_id IS NULL
            AND NOT EXISTS (
              SELECT 1
              FROM ludy_sign.signing_event ge
              WHERE ge.org_id = e.org_id
                AND ge.envelope_id = e.id
                AND ge.seq = 1
                AND ge.actor_label = 'system:sign-direct-link'
            )
          )
        )
        AND pg_catalog.greatest(
          COALESCE(e.sent_at, e.created_at),
          s.token_last_reminded_at,
          s.pre_expiry_reminded_at,
          s.last_auto_reminded_at
        ) <= v_cooldown_cutoff
        AND (
          (
            s.auto_reminder_count = 0
            AND COALESCE(e.sent_at, e.created_at) <= v_now - pg_catalog.make_interval(days => e.reminder_first_days)
          )
          OR (
            s.auto_reminder_count > 0
            AND s.last_auto_reminded_at IS NOT NULL
            AND s.last_auto_reminded_at <= v_now - pg_catalog.make_interval(days => e.reminder_repeat_days)
          )
        )
    )
  ORDER BY e.org_id ASC
  LIMIT v_limit;
END $$;

REVOKE ALL ON FUNCTION
  ludy_sign.envelope_guard(),
  ludy_sign.signer_guard(),
  ludy_sign.public_mail_token_issue(uuid, uuid, uuid, timestamp with time zone, timestamp with time zone),
  ludy_sign.cadence_remind_due_orgs(integer, timestamptz)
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
      || 'ludy_sign.envelope_guard(), '
      || 'ludy_sign.signer_guard(), '
      || 'ludy_sign.public_mail_token_issue(uuid, uuid, uuid, timestamp with time zone, timestamp with time zone), '
      || 'ludy_sign.cadence_remind_due_orgs(integer, timestamptz) '
      || 'FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_sign.public_mail_token_issue(uuid, uuid, uuid, timestamp with time zone, timestamp with time zone)
TO ludy_tenant;

GRANT EXECUTE ON FUNCTION
  ludy_sign.cadence_remind_due_orgs(integer, timestamptz)
TO ludy_worker;
