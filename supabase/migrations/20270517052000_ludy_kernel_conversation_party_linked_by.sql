-- SPDX-License-Identifier: AGPL-3.0-only
-- Record who linked a conversation to a CRM contact (`party_linked_by`: 'person' or 'grant', issue #8188):
--   1. Add `party_linked_by text` on `ludy_kernel.conversation` with CHECK (`'person'`, `'grant'`) and column-level UPDATE grant for `ludy_tenant`.
--   2. Backfill existing linked threads using a bounded scan on `ludy_kernel.audit_event` (`occurred_at >= 2026-10-01 UTC`, before MCP conversation links launched):
--      threads whose latest link audit row (directly or via verified same-identity/same-kind propagation) was `kernel.mcp.conversation_link_contact` become `'grant'`; all other existing links stay `'person'`.
--   3. Harden `ludy_kernel.mcp_write_row_ok` and `ludy_kernel.agent_write_guard` so `mcp_engage_write` can never set `party_linked_by = 'person'`, never alter a person-linked thread's contact link, and always stamps `'grant'` when linking a contact.
-- Idempotent; applied files untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.conversation
  ADD COLUMN IF NOT EXISTS party_linked_by text;

GRANT UPDATE (party_linked_by) ON ludy_kernel.conversation TO ludy_tenant;

DO $$
BEGIN
  ALTER TABLE ludy_kernel.conversation
    ADD CONSTRAINT conversation_party_linked_by_ck
    CHECK (party_linked_by IS NULL OR party_linked_by IN ('person', 'grant')) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Bounded backfill: scan only link audit events from 2026-10-01 UTC onward (audit_event is a hot table; MCP conversation link launched later).
WITH recent_links AS (
  SELECT a.org_id, a.target_id AS conversation_id, a.command, a.occurred_at, a.id
  FROM ludy_kernel.audit_event a
  WHERE a.occurred_at >= timestamptz '2026-10-01 00:00:00+00'
    AND a.command IN ('kernel.conversation.link_contact', 'kernel.mcp.conversation_link_contact')
    AND a.outcome = 'ok'
    AND a.target_id IS NOT NULL
),
direct_latest AS (
  SELECT DISTINCT ON (r.org_id, r.conversation_id)
    r.org_id, r.conversation_id, r.command, r.occurred_at, r.id
  FROM recent_links r
  ORDER BY r.org_id, r.conversation_id, r.occurred_at DESC, r.id DESC
),
group_latest AS (
  SELECT DISTINCT ON (src.org_id, src.identity_id, src.kind)
    src.org_id, src.identity_id, src.kind, r.command, r.occurred_at, r.id
  FROM recent_links r
  JOIN ludy_kernel.conversation src
    ON src.org_id = r.org_id
   AND src.id = r.conversation_id
  WHERE src.identity_id IS NOT NULL
  ORDER BY src.org_id, src.identity_id, src.kind, r.occurred_at DESC, r.id DESC
),
classified AS (
  SELECT c0.org_id, c0.id,
         CASE
           WHEN COALESCE(
             CASE
               WHEN d.command IS NOT NULL AND g.command IS NOT NULL THEN
                 CASE WHEN (d.occurred_at, d.id) >= (g.occurred_at, g.id) THEN d.command ELSE g.command END
               ELSE COALESCE(d.command, g.command)
             END,
             'kernel.conversation.link_contact'
           ) = 'kernel.mcp.conversation_link_contact' THEN 'grant'
           ELSE 'person'
         END AS linked_by
  FROM ludy_kernel.conversation c0
  LEFT JOIN direct_latest d
    ON d.org_id = c0.org_id
   AND d.conversation_id = c0.id
  LEFT JOIN group_latest g
    ON g.org_id = c0.org_id
   AND g.identity_id = c0.identity_id
   AND g.kind = c0.kind
   AND NOT c0.sender_unverified
  WHERE c0.party_id IS NOT NULL
    AND c0.party_linked_by IS NULL
)
UPDATE ludy_kernel.conversation c
SET party_linked_by = s.linked_by
FROM classified s
WHERE c.org_id = s.org_id
  AND c.id = s.id
  AND c.party_id IS NOT NULL
  AND c.party_linked_by IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.conversation
    WHERE party_linked_by IS NOT NULL
      AND party_linked_by NOT IN ('person', 'grant')
  ) THEN
    ALTER TABLE ludy_kernel.conversation VALIDATE CONSTRAINT conversation_party_linked_by_ck;
  END IF;
END $$;

-- Row shape helper, restated whole from 20270517040000 with `party_linked_by` enforced on `ludy_kernel.conversation` (#8188).
CREATE OR REPLACE FUNCTION ludy_kernel.mcp_write_row_ok(p_kind text, p_table text, p_op text, p_old jsonb, p_new jsonb, p_grantor uuid) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_changed text[];
BEGIN
  IF p_op NOT IN ('INSERT', 'UPDATE', 'DELETE') THEN
    RETURN false;
  END IF;
  v_changed := CASE WHEN p_op = 'UPDATE' THEN ludy_kernel.mcp_changed_columns(p_old, p_new) ELSE ARRAY[]::text[] END;
  IF p_kind = 'mcp_engage_write' THEN
    RETURN CASE
      WHEN p_table = 'ludy_kernel.conversation' THEN
        p_op = 'UPDATE' AND v_changed <@ ARRAY['assignee_user_id', 'status', 'resolved_at', 'resolved_by', 'party_id', 'party_linked_by', 'updated_at']::text[]
        AND p_new ->> 'status' IN ('new', 'pending', 'resolved')
        AND (p_new ->> 'resolved_by' IS NULL OR p_new ->> 'resolved_by' IS NOT DISTINCT FROM p_old ->> 'resolved_by' OR p_new ->> 'resolved_by' = p_grantor::text)
        AND (
          (p_new ->> 'party_id' IS NOT DISTINCT FROM p_old ->> 'party_id'
            AND p_new ->> 'party_linked_by' IS NOT DISTINCT FROM p_old ->> 'party_linked_by')
          OR ((p_old ->> 'party_id' IS NULL OR p_old ->> 'party_linked_by' IS DISTINCT FROM 'person')
              AND ((p_new ->> 'party_id' IS NULL AND p_new ->> 'party_linked_by' IS NULL)
                   OR (p_new ->> 'party_id' IS NOT NULL
                       AND (p_new ->> 'party_linked_by' = 'grant'
                            OR (p_new ->> 'party_linked_by' IS NULL AND p_old ->> 'party_linked_by' IS NULL)))))
        )
      WHEN p_table = 'ludy_kernel.conversation_note' THEN
        p_op = 'INSERT' AND p_new ->> 'author_user_id' = p_grantor::text
      WHEN p_table = 'ludy_kernel.party' THEN
        (p_op = 'INSERT' AND p_new ->> 'source_trust' = 'external' AND p_new ->> 'erased_at' IS NULL)
        OR (p_op = 'UPDATE'
            AND v_changed <@ ARRAY['email', 'phone', 'version', 'updated_at', 'search']::text[]
            AND (p_new ->> 'search' IS NULL OR p_new -> 'search' IS NOT DISTINCT FROM p_old -> 'search')
            AND (p_old ->> 'version') ~ '^[0-9]+$'
            AND (p_new ->> 'version') ~ '^[0-9]+$'
            AND (p_new ->> 'version')::int = (p_old ->> 'version')::int + 1
            AND p_old ->> 'duplicate_of' IS NULL
            AND p_old ->> 'erased_at' IS NULL
            AND p_old ->> 'name' IS DISTINCT FROM 'Đã xóa theo yêu cầu'
            AND (p_new ->> 'email' IS NOT DISTINCT FROM p_old ->> 'email' OR (p_old ->> 'email' IS NULL AND p_new ->> 'email' IS NOT NULL))
            AND (p_new ->> 'phone' IS NOT DISTINCT FROM p_old ->> 'phone' OR (p_old ->> 'phone' IS NULL AND p_new ->> 'phone' IS NOT NULL))
            AND (p_new ->> 'email' IS DISTINCT FROM p_old ->> 'email' OR p_new ->> 'phone' IS DISTINCT FROM p_old ->> 'phone'))
      WHEN p_table = 'ludy_crm.pipeline_stage' THEN
        p_op = 'INSERT' AND (p_new ->> 'name') || '|' || (p_new ->> 'kind') || '|' || (p_new ->> 'position') = ANY (ARRAY[
          'Mới|open|1', 'Đã liên hệ|open|2', 'Báo giá|open|3', 'Thương lượng|open|4', 'Thắng|won|5', 'Thua|lost|6']::text[])
      WHEN p_table = 'ludy_crm.deal' THEN
        (p_op = 'INSERT' AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'updated_by' = p_grantor::text)
        OR (p_op = 'UPDATE' AND v_changed <@ ARRAY['stage_id', 'sort_key', 'closed_at', 'lost_reason', 'version', 'updated_by', 'updated_at']::text[]
            AND p_new ->> 'updated_by' = p_grantor::text)
        OR (p_op = 'UPDATE' AND v_changed = ARRAY['sort_key']::text[])
        OR (p_op = 'UPDATE' AND p_old ->> 'actor_origin' = 'mcp' AND p_old ->> 'closed_at' IS NULL
            AND v_changed <@ ARRAY['title', 'amount', 'expected_close', 'version', 'updated_by', 'updated_at']::text[]
            AND v_changed && ARRAY['title', 'amount', 'expected_close']::text[]
            AND p_new ->> 'updated_by' = p_grantor::text AND (p_new ->> 'version')::integer = (p_old ->> 'version')::integer + 1)
      WHEN p_table = 'ludy_crm.deal_next_step' THEN
        p_op = 'UPDATE' AND v_changed <@ ARRAY['status', 'closed_reason', 'resolved_at', 'resolved_by', 'snoozed_until']::text[]
        AND p_new ->> 'status' IN ('open', 'done', 'closed') AND (p_new ->> 'resolved_by' IS NULL OR p_new ->> 'resolved_by' = p_grantor::text)
      WHEN p_table = 'ludy_crm.quote' THEN
        (p_op = 'INSERT' AND p_new ->> 'status' = 'draft' AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'updated_by' = p_grantor::text)
        OR (p_op = 'UPDATE' AND p_old ->> 'status' = 'draft' AND p_new ->> 'status' = 'draft'
            AND v_changed <@ ARRAY['valid_until', 'remarks', 'terms', 'subtotal', 'vat_amount', 'total', 'version', 'updated_by', 'updated_at']::text[]
            AND p_new ->> 'updated_by' = p_grantor::text)
      WHEN p_table = 'ludy_email.campaign' THEN
        p_op = 'INSERT' AND p_new ->> 'status' = 'draft' AND p_new ->> 'ai_drafted' = 'true' AND p_new ->> 'revision' = '1'
        AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'updated_by' IS NULL
        AND p_new ->> 'scheduled_at' IS NULL AND p_new ->> 'started_at' IS NULL AND p_new ->> 'sent_at' IS NULL AND p_new ->> 'paused_at' IS NULL
        AND p_new ->> 'pause_reason' IS NULL AND p_new ->> 'cancelled_at' IS NULL AND p_new ->> 'recipient_snapshot_done' = 'false'
        AND p_new ->> 'total_recipients' = '0' AND p_new ->> 'queued_count' = '0' AND p_new ->> 'skipped_count' = '0'
      WHEN p_table = 'ludy_email.template' THEN
        p_op = 'INSERT' AND p_new ->> 'kind' = 'campaign' AND p_new ->> 'slot' IS NULL AND p_new ->> 'ai_drafted' = 'true'
        AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'published_version' IS NULL AND p_new ->> 'archived_at' IS NULL
      WHEN p_table = 'ludy_crm.quote_line' THEN
        p_op IN ('INSERT', 'DELETE')
      WHEN p_table = 'ludy_crm.sales_order_shipment' THEN
        p_op = 'INSERT'
        AND p_new ->> 'carrier' = 'ghn'
        AND p_new ->> 'status' = 'quoting'
        AND p_new ->> 'quoted_fee_vnd' ~ '^0(?:\.0+)?$'
        AND p_new ->> 'actual_fee_vnd' IS NULL
        AND p_new ->> 'tracking_code' IS NULL
        AND p_new ->> 'carrier_order_id' IS NULL
        AND p_new ->> 'expected_delivery_at' IS NULL
        AND p_new ->> 'error_code' IS NULL
        AND p_new ->> 'proposal_id' IS NULL
        AND p_new ->> 'quoted_at' IS NULL
        AND p_new ->> 'settled_at' IS NULL
        AND p_new ->> 'pii_redacted_at' IS NULL
        AND p_new ->> 'status_at' IS NULL
        AND p_new -> 'status_history' = '[]'::jsonb
        AND p_new ->> 'cod_collected_vnd' IS NULL
        AND p_new ->> 'last_polled_at' IS NULL
        AND p_new ->> 'next_poll_after' IS NULL
        AND p_new ->> 'poll_backoff_count' = '0'
        AND p_new ->> 'created_by' = p_grantor::text
      ELSE false
    END;
  ELSIF p_kind = 'mcp_ads_draft' THEN
    RETURN CASE
      WHEN p_table = 'ludy_ads.ad_campaign_draft' THEN
        p_op = 'INSERT' AND p_new ->> 'origin' = 'ai' AND p_new ->> 'status' = 'draft' AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'proposal_id' IS NULL AND p_new ->> 'approved_at' IS NULL
      ELSE false
    END;
  ELSIF p_kind = 'mcp_notes_draft_write' THEN
    RETURN CASE
      -- Create-only unpublished AI draft note for the sealed grantor (#6826): INSERT only, never edit/overwrite/delete/publish, never notebooks/meetings/todos.
      WHEN p_table = 'ludy_notes.note' THEN
        p_op = 'INSERT'
        AND p_new ->> 'author_user_id' = p_grantor::text
        AND p_new ->> 'visibility' = 'private'
        AND p_new ->> 'tainted' = 'true'
        AND p_new ->> 'actor_origin' = 'mcp'
        AND p_new ->> 'ai_coworker' = 'uy'
        AND p_new ->> 'mcp_dedupe_key' IS NOT NULL
        AND p_new ->> 'notebook_id' IS NULL
        AND p_new ->> 'source_meeting_id' IS NULL
        AND p_new ->> 'pinned' = 'false'
        AND p_new ->> 'archived_at' IS NULL
        AND p_new ->> 'deleted_at' IS NULL
        AND p_new ->> 'revision' = '1'
      ELSE false
    END;
  END IF;
  RETURN false;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.mcp_write_row_ok(text, text, text, jsonb, jsonb, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- agent_write_guard, restated whole from 20270515230000 with `party_linked_by = 'grant'` stamped when `mcp_engage_write` links a conversation (#8188).
CREATE OR REPLACE FUNCTION ludy_kernel.agent_write_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_agent uuid;
  v_key text;
  v_run uuid;
  v_detail jsonb;
  v_found boolean;
  v_res_id uuid;
  v_res_subject uuid;
  v_res_type text;
  v_ids_ok boolean;
BEGIN
  IF v_ctx IS NULL OR v_ctx ->> 'actor' IS DISTINCT FROM 'agent' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    IF TG_OP = 'INSERT' AND TG_TABLE_SCHEMA = 'ludy_email' AND TG_TABLE_NAME = 'campaign' THEN
      NEW.ai_grant_id := NULL;
    END IF;
    RETURN NEW;
  END IF;
  IF v_ctx ->> 'kind' = 'member_briefing' THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME;
  END IF;
  v_agent := (v_ctx ->> 'agent')::uuid;
  IF (v_ctx ->> 'grantor' IS NOT NULL OR ludy_kernel.ctx_mcp_member_id() IS NOT NULL) THEN
    IF TG_TABLE_SCHEMA = 'ludy_kernel' AND TG_TABLE_NAME = 'audit_event' AND TG_OP = 'INSERT' THEN
      IF NEW.actor_type = 'user'
         AND NEW.actor_id = COALESCE(v_ctx ->> 'grantor', ludy_kernel.ctx_mcp_member_id()::text)::uuid
         AND NEW.detail ->> 'mcpGrant' = v_agent::text THEN
        NEW.occurred_at := pg_catalog.now();
        RETURN NEW;
      END IF;
    END IF;
    IF v_ctx ->> 'kind' = 'mcp_company_draft' AND v_ctx ->> 'grantor' IS NOT NULL AND TG_OP = 'INSERT' THEN
      IF TG_TABLE_SCHEMA = 'ludy_social' AND TG_TABLE_NAME = 'post' THEN
        IF NEW.origin = 'ai' AND NEW.actor_origin = 'mcp' AND NEW.tainted IS TRUE
           AND NEW.author_user_id = (v_ctx ->> 'grantor')::uuid
           AND NEW.status = 'draft' AND NEW.revision = 1 AND NEW.archived_at IS NULL AND NEW.archived_by IS NULL
           AND NEW.assignee_user_id IS NULL AND NEW.due_at IS NULL AND NEW.repost_of IS NULL AND NEW.evergreen_days IS NULL
           AND NEW.recurrence IS NULL AND NEW.recurrence_source_id IS NULL AND NEW.recurrence_count = 0 AND NEW.recurrence_next_at IS NULL AND NEW.recurrence_last_at IS NULL
           AND NEW.text_variations = '[]'::jsonb AND NEW.text_variation_next = 0 THEN
          NEW.ai_grant_id := v_agent;
          RETURN NEW;
        END IF;
      ELSIF TG_TABLE_SCHEMA = 'ludy_social' AND TG_TABLE_NAME = 'post_variant' THEN
        IF NEW.status = 'draft' AND NEW.revision = 1 AND NEW.scheduled_at IS NULL AND NEW.queue_slot_at IS NULL AND NEW.review_since IS NULL
           AND NEW.published_at IS NULL AND NEW.external_post_id IS NULL AND NEW.external_url IS NULL AND NEW.removed_at IS NULL
           AND NEW.attempt = 1 AND NEW.error_code IS NULL AND NEW.error_message IS NULL AND NEW.error_retry_at IS NULL AND NEW.next_check_at IS NULL
           AND NEW.paused_connection_version IS NULL AND NEW.edit_state IS NULL AND NEW.content_frozen IS NOT TRUE
           AND NEW.remove_requested_at IS NULL AND NEW.edit_body IS NULL AND NEW.edit_requested_at IS NULL AND NEW.edit_requested_by IS NULL AND NEW.published_revision IS NULL
           AND NEW.media IS NULL AND NEW.link_url IS NULL AND pg_catalog.jsonb_typeof(NEW.settings) = 'object' AND (NEW.settings - 'signature') = '{}'::jsonb
           AND (NEW.settings -> 'signature' IS NULL OR pg_catalog.jsonb_typeof(NEW.settings -> 'signature') = 'string')
           AND EXISTS (SELECT 1 FROM ludy_social.post p
                       WHERE p.org_id = NEW.org_id AND p.id = NEW.post_id AND p.origin = 'ai' AND p.actor_origin = 'mcp'
                         AND p.tainted IS TRUE AND p.author_user_id = (v_ctx ->> 'grantor')::uuid AND p.ai_grant_id = v_agent AND p.status = 'draft') THEN
          RETURN NEW;
        END IF;
      ELSIF TG_TABLE_SCHEMA = 'ludy_social' AND TG_TABLE_NAME = 'post_media' THEN
        IF NEW.position >= 1
           AND ludy_kernel.mcp_social_library_media_ok(NEW.org_id, NEW.file_id)
           AND EXISTS (
             SELECT 1 FROM ludy_social.post p
             WHERE p.org_id = NEW.org_id AND p.id = NEW.post_id
               AND p.origin = 'ai' AND p.actor_origin = 'mcp' AND p.tainted IS TRUE
               AND p.author_user_id = (v_ctx ->> 'grantor')::uuid
               AND p.ai_grant_id = v_agent AND p.archived_at IS NULL AND p.status = 'draft'
               AND (
                 (p.revision = 1 AND NOT EXISTS (
                   SELECT 1 FROM ludy_social.post_variant v
                   WHERE v.org_id = p.org_id AND v.post_id = p.id AND v.status NOT IN ('draft', 'cancelled')
                 ))
                 OR
                 (p.updated_at = pg_catalog.now() AND NOT EXISTS (
                   SELECT 1 FROM ludy_social.post_variant v
                   WHERE v.org_id = p.org_id AND v.post_id = p.id AND v.status NOT IN ('changes_requested', 'cancelled', 'draft')
                 ))
               )
           ) THEN
          RETURN NEW;
        END IF;
      END IF;
    END IF;
    IF v_ctx ->> 'kind' = 'mcp_company_draft' AND v_ctx ->> 'grantor' IS NOT NULL AND TG_OP = 'UPDATE' THEN
      IF TG_TABLE_SCHEMA = 'ludy_social' AND TG_TABLE_NAME = 'post' THEN
        IF ludy_kernel.mcp_social_sent_back(OLD.org_id, OLD.id, (v_ctx ->> 'grantor')::uuid, v_agent)
           AND ludy_kernel.mcp_changed_columns(pg_catalog.to_jsonb(OLD), pg_catalog.to_jsonb(NEW)) <@ ARRAY['body', 'title', 'revision', 'updated_at', 'search_text']::text[]
           AND NEW.revision = OLD.revision + 1 AND NEW.id = OLD.id AND NEW.org_id = OLD.org_id THEN
          NEW.updated_at := pg_catalog.now();
          RETURN NEW;
        END IF;
      ELSIF TG_TABLE_SCHEMA = 'ludy_social' AND TG_TABLE_NAME = 'post_variant' THEN
        IF OLD.status = 'changes_requested' AND NEW.status = 'draft'
           AND ludy_kernel.mcp_social_own_ai_post(OLD.org_id, OLD.post_id, (v_ctx ->> 'grantor')::uuid, v_agent)
           AND EXISTS (SELECT 1 FROM ludy_social.post q WHERE q.org_id = OLD.org_id AND q.id = OLD.post_id AND q.updated_at = pg_catalog.now())
           AND NOT EXISTS (SELECT 1 FROM ludy_social.post_variant s
                           WHERE s.org_id = OLD.org_id AND s.post_id = OLD.post_id AND s.status NOT IN ('changes_requested', 'cancelled', 'draft'))
           AND ludy_kernel.mcp_changed_columns(pg_catalog.to_jsonb(OLD), pg_catalog.to_jsonb(NEW)) <@ ARRAY['body', 'title', 'content_hash', 'revision', 'status', 'updated_at', 'search_text']::text[]
           AND NEW.revision = OLD.revision + 1 AND NEW.id = OLD.id AND NEW.org_id = OLD.org_id AND NEW.post_id = OLD.post_id THEN
          RETURN NEW;
        END IF;
      END IF;
    END IF;
    IF v_ctx ->> 'kind' = 'mcp_company_draft' AND v_ctx ->> 'grantor' IS NOT NULL AND TG_OP = 'DELETE' THEN
      IF TG_TABLE_SCHEMA = 'ludy_social' AND TG_TABLE_NAME = 'post_media' THEN
        IF ludy_kernel.mcp_social_own_ai_post(OLD.org_id, OLD.post_id, (v_ctx ->> 'grantor')::uuid, v_agent)
           AND EXISTS (SELECT 1 FROM ludy_social.post q WHERE q.org_id = OLD.org_id AND q.id = OLD.post_id AND q.status = 'draft' AND q.revision > 1 AND q.updated_at = pg_catalog.now())
           AND NOT EXISTS (SELECT 1 FROM ludy_social.post_variant s
                           WHERE s.org_id = OLD.org_id AND s.post_id = OLD.post_id AND s.status NOT IN ('changes_requested', 'cancelled', 'draft')) THEN
          RETURN OLD;
        END IF;
      END IF;
    END IF;
    IF v_ctx ->> 'kind' = 'mcp_company_proposal' AND v_ctx ->> 'grantor' IS NOT NULL AND TG_OP = 'INSERT'
       AND TG_TABLE_SCHEMA = 'ludy_kernel' AND TG_TABLE_NAME = 'proposal' THEN
      NEW.eligible_approvers := ludy_kernel.approval_eligible_now(NEW.org_id, NEW.command);
      IF NEW.requested_by_grant = v_agent AND NEW.status = 'pending' AND NEW.revision = 1 AND NEW.tainted IS TRUE
         AND NEW.requested_by_agent IS NULL AND NEW.requested_by_run IS NULL AND NEW.source_task_id IS NULL AND NEW.request_event_id IS NULL
         AND NEW.decided_by IS NULL AND NEW.decided_at IS NULL AND NEW.decided_by_agent IS NULL AND NEW.decision_note IS NULL
         AND NEW.executed_command_id IS NULL AND NEW.result IS NULL AND NEW.source_file_id IS NULL AND NEW.extraction_id IS NULL
         AND NEW.duplicate_of IS NULL AND NEW.resubmitted_from IS NULL AND NEW.policy_flags IS NULL AND NEW.co_authors IS NULL
         AND NEW.reminded_at IS NULL AND NEW.escalated_at IS NULL
         AND NEW.mcp_client_name IS NOT NULL AND NEW.mcp_client_host IS NOT NULL
         AND NEW.request_input IS NULL AND NEW.created_at BETWEEN pg_catalog.now() - interval '1 minute' AND pg_catalog.now() + interval '1 minute'
         AND NEW.eligible_approvers IS NOT NULL AND pg_catalog.cardinality(NEW.eligible_approvers) > 0
         AND pg_catalog.jsonb_typeof(NEW.authors) = 'array' AND pg_catalog.jsonb_array_length(NEW.authors) = 2
         AND NEW.authors -> 0 ->> 'type' = 'agent' AND NEW.authors -> 0 ->> 'id' = v_agent::text AND NEW.authors -> 0 ->> 'run' = v_agent::text
         AND NEW.authors -> 1 ->> 'type' = 'user' AND NEW.authors -> 1 ->> 'id' = v_ctx ->> 'grantor'
         AND pg_catalog.cardinality((ludy_kernel.approval_command_policy(NEW.command)).roles) > 0
         AND EXISTS (SELECT 1 FROM ludy_kernel.mcp_proposal_command mc WHERE mc.command = NEW.command AND mc.scope = v_ctx ->> 'scope' AND mc.kind = NEW.kind) THEN
        RETURN NEW;
      END IF;
    END IF;
    IF v_ctx ->> 'kind' = 'mcp_engage_write' AND v_ctx ->> 'grantor' IS NOT NULL AND TG_OP = 'INSERT' AND TG_TABLE_SCHEMA = 'ludy_email' AND TG_TABLE_NAME = 'campaign'
       AND ludy_kernel.mcp_write_row_ok('mcp_engage_write', 'ludy_email.campaign', 'INSERT', NULL, pg_catalog.to_jsonb(NEW), (v_ctx ->> 'grantor')::uuid) THEN
      NEW.ai_grant_id := v_agent;
      RETURN NEW;
    END IF;
    IF v_ctx ->> 'kind' = 'mcp_engage_write' AND v_ctx ->> 'grantor' IS NOT NULL AND TG_OP = 'UPDATE' AND TG_TABLE_SCHEMA = 'ludy_email' AND TG_TABLE_NAME = 'campaign' THEN
      IF ludy_kernel.mcp_email_sent_back(OLD.org_id, OLD.id, (v_ctx ->> 'grantor')::uuid, v_agent)
         AND ludy_kernel.mcp_changed_columns(pg_catalog.to_jsonb(OLD), pg_catalog.to_jsonb(NEW)) <@ ARRAY['subject', 'blocks', 'content_hash', 'revision', 'updated_by', 'updated_at']::text[]
         AND NEW.revision = OLD.revision + 1 AND NEW.status = 'draft' AND NEW.updated_by = (v_ctx ->> 'grantor')::uuid
         AND NEW.id = OLD.id AND NEW.org_id = OLD.org_id AND NEW.ai_grant_id IS NOT DISTINCT FROM OLD.ai_grant_id THEN
        RETURN NEW;
      END IF;
    END IF;
    IF v_ctx ->> 'kind' IN ('mcp_engage_write', 'mcp_ads_draft', 'mcp_notes_draft_write') AND v_ctx ->> 'grantor' IS NOT NULL
       AND ludy_kernel.mcp_write_row_ok(
         v_ctx ->> 'kind', TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, TG_OP,
         CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE pg_catalog.to_jsonb(OLD) END,
         CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE pg_catalog.to_jsonb(NEW) END,
         (v_ctx ->> 'grantor')::uuid) THEN
      IF TG_OP = 'DELETE' THEN
        RETURN OLD;
      END IF;
      IF v_ctx ->> 'kind' = 'mcp_engage_write' AND TG_OP = 'UPDATE'
         AND TG_TABLE_SCHEMA = 'ludy_kernel' AND TG_TABLE_NAME = 'conversation' THEN
        IF NEW.party_id IS NOT NULL AND NEW.party_id IS DISTINCT FROM OLD.party_id
           AND NEW.party_linked_by IS NULL THEN
          NEW.party_linked_by := 'grant';
        END IF;
      END IF;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME;
  END IF;
  IF v_ctx ->> 'kind' = 'member_vy' THEN
    IF EXISTS (SELECT 1 FROM ludy_kernel.member_vy_table c
               WHERE c.table_name = TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME AND c.mode = 'write') THEN
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME;
      END IF;
      IF TG_TABLE_NAME = 'member_vy_result' THEN
        IF TG_OP <> 'UPDATE' OR OLD.run_id IS DISTINCT FROM (v_ctx ->> 'run')::uuid OR NEW.run_id IS DISTINCT FROM OLD.run_id
           OR NEW.tainted IS NOT TRUE THEN
          RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME;
        END IF;
      END IF;
      RETURN NEW;
    END IF;
    IF TG_TABLE_SCHEMA = 'ludy_kernel' AND TG_OP <> 'DELETE' THEN
      v_run := (v_ctx ->> 'run')::uuid;
      IF TG_TABLE_NAME = 'audit_event' THEN
        v_detail := NEW.detail;
        SELECT r.id, r.subject_id, r.subject_type INTO v_res_id, v_res_subject, v_res_type
        FROM ludy_kernel.member_vy_result r WHERE r.org_id = NEW.org_id AND r.run_id = v_run;
        v_found := FOUND;
        v_ids_ok := v_detail IS NULL OR (
          (v_detail -> 'runId' IS NULL OR pg_catalog.jsonb_typeof(v_detail -> 'runId') = 'null' OR v_detail ->> 'runId' = v_run::text)
          AND (v_detail -> 'resultId' IS NULL OR pg_catalog.jsonb_typeof(v_detail -> 'resultId') = 'null' OR (v_found AND v_detail ->> 'resultId' = v_res_id::text))
          AND (v_detail -> 'subjectId' IS NULL OR pg_catalog.jsonb_typeof(v_detail -> 'subjectId') = 'null' OR (v_found AND v_detail ->> 'subjectId' = v_res_subject::text))
          AND (v_detail -> 'subjectType' IS NULL OR pg_catalog.jsonb_typeof(v_detail -> 'subjectType') = 'null' OR (v_found AND v_detail ->> 'subjectType' = v_res_type)));
        IF TG_OP = 'INSERT' AND NEW.actor_type = 'agent' AND NEW.actor_id = v_agent
           AND COALESCE(v_ids_ok, false)
           AND NEW.detail ->> 'agentRun' = (v_ctx ->> 'run')
           AND ((ludy_kernel.member_vy_audit_command_ok(NEW.command) AND ludy_kernel.member_vy_audit_target_ok(NEW.target_type)
                 AND (NEW.target_id IS NULL OR (NEW.target_type = 'kernel.ai_run' AND NEW.target_id = v_run)))
                OR (NEW.target_id IS NULL
                    AND ludy_kernel.member_vy_denied_audit_ok(NEW.org_id, v_agent, (v_ctx ->> 'run')::uuid, NEW.outcome, NEW.command, NEW.target_type, NEW.detail)))
           AND NEW.input_sha256 ~ '^(k1:)?[0-9a-f]{64}$'
           AND ludy_kernel.member_vy_audit_detail_ok(NEW.detail) THEN
          NEW.occurred_at := pg_catalog.now();
          RETURN NEW;
        END IF;
      ELSIF TG_TABLE_NAME = 'idempotency_key' THEN
        v_detail := NEW.response;
        SELECT r.id, r.subject_id, r.subject_type INTO v_res_id, v_res_subject, v_res_type
        FROM ludy_kernel.member_vy_result r WHERE r.org_id = NEW.org_id AND r.run_id = v_run;
        v_found := FOUND;
        v_ids_ok := v_detail IS NULL OR (
          (v_detail -> 'runId' IS NULL OR pg_catalog.jsonb_typeof(v_detail -> 'runId') = 'null' OR v_detail ->> 'runId' = v_run::text)
          AND (v_detail -> 'resultId' IS NULL OR pg_catalog.jsonb_typeof(v_detail -> 'resultId') = 'null' OR (v_found AND v_detail ->> 'resultId' = v_res_id::text))
          AND (v_detail -> 'subjectId' IS NULL OR pg_catalog.jsonb_typeof(v_detail -> 'subjectId') = 'null' OR (v_found AND v_detail ->> 'subjectId' = v_res_subject::text))
          AND (v_detail -> 'subjectType' IS NULL OR pg_catalog.jsonb_typeof(v_detail -> 'subjectType') = 'null' OR (v_found AND v_detail ->> 'subjectType' = v_res_type)));
        IF NEW.actor_key = 'agent:' || v_agent::text || ':' || (v_ctx ->> 'run')
           AND COALESCE(v_ids_ok, false)
           AND (TG_OP = 'INSERT' OR OLD.actor_key = NEW.actor_key)
           AND NEW.key ~ '^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{64})$'
           AND ludy_kernel.member_vy_audit_command_ok(NEW.command)
           AND NEW.request_sha256 ~ '^(k1:)?[0-9a-f]{64}$'
           AND (NEW.response IS NULL OR ludy_kernel.member_vy_audit_detail_ok(NEW.response)) THEN
          RETURN NEW;
        END IF;
      END IF;
    END IF;
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME;
  END IF;
  IF TG_TABLE_SCHEMA = 'ludy_kernel' AND TG_OP <> 'DELETE' THEN
    IF TG_TABLE_NAME = 'audit_event' THEN
      IF TG_OP = 'INSERT' AND NEW.actor_type = 'agent' AND NEW.actor_id = v_agent
         AND NEW.detail ->> 'agentRun' = (v_ctx ->> 'run') THEN
        NEW.occurred_at := pg_catalog.now();
        RETURN NEW;
      END IF;
    ELSIF TG_TABLE_NAME = 'outbox_pending' THEN
      IF TG_OP = 'INSERT' THEN
        RETURN NEW;
      END IF;
    ELSIF TG_TABLE_NAME = 'idempotency_key' THEN
      v_key := 'agent:' || v_agent::text || ':' || (v_ctx ->> 'run');
      IF NEW.actor_key = v_key THEN
        IF TG_OP = 'INSERT' THEN
          RETURN NEW;
        END IF;
        IF OLD.actor_key = v_key THEN
          RETURN NEW;
        END IF;
      END IF;
    ELSIF TG_TABLE_NAME = 'agent_wakeup' THEN
      IF NEW.status = 'pending' AND NEW.run_id IS NULL AND EXISTS (
           SELECT 1 FROM ludy_kernel.position p
           WHERE p.org_id = NEW.org_id AND p.holder_agent_id = NEW.agent_id
             AND ludy_kernel.position_in_subtree(NEW.org_id, (v_ctx ->> 'position')::uuid, p.id)) THEN
        IF TG_OP = 'INSERT' THEN
          NEW.request_count := 1;
          NEW.tainted := NEW.tainted OR ludy_kernel.ctx_run_tainted();
          RETURN NEW;
        END IF;
        IF OLD.status = 'pending' AND OLD.org_id = NEW.org_id AND OLD.id = NEW.id AND OLD.agent_id = NEW.agent_id
           AND OLD.created_at = NEW.created_at AND NEW.request_count >= OLD.request_count
           AND NEW.request_depth >= OLD.request_depth THEN
          NEW.tainted := NEW.tainted OR OLD.tainted OR ludy_kernel.ctx_run_tainted();
          RETURN NEW;
        END IF;
      END IF;
    END IF;
  END IF;
  RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.agent_write_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.agent_write_guard() FROM %I', v_role);
  END LOOP;
END $$;
