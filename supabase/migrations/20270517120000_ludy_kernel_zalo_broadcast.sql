-- SPDX-License-Identifier: AGPL-3.0-only
-- Zalo OA follower broadcast drafted by Uy and sent after owner/admin approval (#8182, owner decision 2026-12-12):
--   1. ludy_kernel.zalo_broadcast_config: per-OA unit cost (NUMERIC), monthly VND cap (default 0.00), 7-day cooldown, default recency.
--   2. ludy_kernel.zalo_broadcast_opt_out: keyed-hash follower unfollow / stop-request / manual opt-out ledger (no raw Zalo user IDs).
--   3. ludy_kernel.zalo_broadcast: draft, approval, monthly VND cap ledger, and delivery state per broadcast.
--   4. pg-boss queue kernel-zalo-broadcast-send for outbound Zalo OA broadcast delivery (fed solely via outbox relay from R2 external).
--   5. Restate ludy_kernel.agent_write_guard() adding the narrow mcp_company_draft INSERT branch for ludy_kernel.zalo_broadcast
--      directly inside agent_write_guard() (no separate helper referencing 'mcp_company_draft', per mcp-draft-context.db.test.ts).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_kernel.zalo_broadcast_config (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  channel_connection_id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  unit_cost_vnd numeric(18, 2) NOT NULL DEFAULT 0.00 CHECK (unit_cost_vnd >= 0),
  monthly_cap_vnd numeric(18, 2) NOT NULL DEFAULT 0.00 CHECK (monthly_cap_vnd >= 0),
  cooldown_days integer NOT NULL DEFAULT 7 CHECK (cooldown_days BETWEEN 1 AND 90),
  default_recency_days integer NOT NULL DEFAULT 90 CHECK (default_recency_days BETWEEN 1 AND 365),
  updated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, channel_connection_id),
  FOREIGN KEY (org_id, channel_connection_id) REFERENCES ludy_kernel.channel_connection (org_id, id) ON DELETE RESTRICT
);

SELECT ludy_kernel.apply_tenant_rls('ludy_kernel.zalo_broadcast_config');

CREATE TABLE IF NOT EXISTS ludy_kernel.zalo_broadcast_opt_out (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  channel_connection_id uuid NOT NULL,
  external_user_id_hash text NOT NULL CHECK (external_user_id_hash ~ '^[0-9a-f]{64}$'),
  identity_id uuid,
  reason text NOT NULL CHECK (reason IN ('unfollow', 'stop_request', 'manual')),
  recorded_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, channel_connection_id, external_user_id_hash),
  FOREIGN KEY (org_id, channel_connection_id) REFERENCES ludy_kernel.channel_connection (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, identity_id) REFERENCES ludy_kernel.conversation_identity (org_id, id) ON DELETE SET NULL (identity_id)
);

CREATE INDEX IF NOT EXISTS zalo_broadcast_opt_out_channel_idx
  ON ludy_kernel.zalo_broadcast_opt_out (org_id, channel_connection_id);

CREATE INDEX IF NOT EXISTS zalo_broadcast_opt_out_identity_idx
  ON ludy_kernel.zalo_broadcast_opt_out (org_id, identity_id)
  WHERE identity_id IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_kernel.zalo_broadcast_opt_out');

CREATE TABLE IF NOT EXISTS ludy_kernel.zalo_broadcast (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  channel_connection_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'queued', 'sending', 'sent', 'failed', 'unknown', 'cancelled')),
  body text NOT NULL CHECK (pg_catalog.char_length(body) BETWEEN 1 AND 2000),
  media_file_id uuid,
  button_label text CHECK (button_label IS NULL OR pg_catalog.char_length(button_label) BETWEEN 1 AND 100),
  button_url text CHECK (button_url IS NULL OR (pg_catalog.char_length(button_url) <= 2000 AND button_url ~ '^https://')),
  recency_days integer NOT NULL DEFAULT 90 CHECK (recency_days BETWEEN 1 AND 365),
  audience_count integer NOT NULL DEFAULT 0 CHECK (audience_count >= 0),
  unit_cost_vnd numeric(18, 2) NOT NULL DEFAULT 0.00 CHECK (unit_cost_vnd >= 0),
  estimated_cost_vnd numeric(18, 2) NOT NULL DEFAULT 0.00 CHECK (estimated_cost_vnd >= 0),
  approved_max_cost_vnd numeric(18, 2) CHECK (approved_max_cost_vnd IS NULL OR approved_max_cost_vnd >= 0),
  month_key text CHECK (month_key IS NULL OR month_key ~ '^\d{4}-\d{2}$'),
  origin text NOT NULL DEFAULT 'human' CHECK (origin IN ('human', 'ai')),
  actor_origin text NOT NULL DEFAULT 'ui' CHECK (actor_origin IN ('ui', 'mcp')),
  tainted boolean NOT NULL DEFAULT false,
  ai_grant_id uuid,
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  approved_by uuid,
  approved_at timestamptz,
  proposal_id uuid,
  external_broadcast_id text,
  sent_count integer NOT NULL DEFAULT 0 CHECK (sent_count >= 0),
  failed_count integer NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  error_code text,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, channel_connection_id) REFERENCES ludy_kernel.channel_connection (org_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (org_id, media_file_id) REFERENCES ludy_kernel.file (org_id, id) ON DELETE SET NULL (media_file_id),
  CONSTRAINT zalo_broadcast_mcp_ai_tainted_ck CHECK (actor_origin <> 'mcp' OR (origin = 'ai' AND tainted IS TRUE)),
  CONSTRAINT zalo_broadcast_button_pair_ck CHECK ((button_label IS NULL) = (button_url IS NULL))
);

CREATE INDEX IF NOT EXISTS zalo_broadcast_channel_created_idx
  ON ludy_kernel.zalo_broadcast (org_id, channel_connection_id, created_at DESC);

CREATE INDEX IF NOT EXISTS zalo_broadcast_month_status_idx
  ON ludy_kernel.zalo_broadcast (org_id, month_key, status)
  WHERE month_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS zalo_broadcast_media_idx
  ON ludy_kernel.zalo_broadcast (org_id, media_file_id)
  WHERE media_file_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS zalo_broadcast_sending_idx
  ON ludy_kernel.zalo_broadcast (updated_at)
  WHERE status = 'sending';

SELECT ludy_kernel.apply_tenant_rls('ludy_kernel.zalo_broadcast');

-- Broadcasts a worker began sending and never finished (process crashed or settle failed): >15 minutes in sending.
-- Worker-only definer (never executable by ludy_app); the worker sweep settles each to 'unknown' for reconciliation without auto-resending.
CREATE OR REPLACE FUNCTION ludy_kernel.zalo_broadcast_stale_sends(p_limit integer)
RETURNS TABLE (org_id uuid, broadcast_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT b.org_id, b.id
  FROM ludy_kernel.zalo_broadcast b
  JOIN ludy_kernel.tenant t ON t.org_id = b.org_id AND t.status = 'active'
  WHERE b.status = 'sending'
    AND b.updated_at < pg_catalog.now() - pg_catalog.make_interval(mins => 15)
  ORDER BY b.updated_at
  LIMIT pg_catalog.greatest(1, pg_catalog.least(COALESCE(p_limit, 25), 100))
$$;

REVOKE ALL ON FUNCTION ludy_kernel.zalo_broadcast_stale_sends(integer)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.zalo_broadcast_stale_sends(integer) TO ludy_worker;

-- Allow tenant-scoped kernel queries and commands to reuse the SECURITY INVOKER social media archive check.
GRANT EXECUTE ON FUNCTION ludy_kernel.mcp_social_library_media_ok(uuid, uuid) TO ludy_tenant;

SELECT ludy_jobs.create_queue('kernel-zalo-broadcast-send', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);

-- agent_write_guard, restated whole from 20270515230000 with the narrow mcp_company_draft INSERT branch for ludy_kernel.zalo_broadcast (#8182).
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
    IF TG_OP = 'INSERT' AND ((TG_TABLE_SCHEMA = 'ludy_email' AND TG_TABLE_NAME = 'campaign') OR (TG_TABLE_SCHEMA = 'ludy_kernel' AND TG_TABLE_NAME = 'zalo_broadcast')) THEN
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
      ELSIF TG_TABLE_SCHEMA = 'ludy_kernel' AND TG_TABLE_NAME = 'zalo_broadcast' THEN
        IF NEW.origin = 'ai' AND NEW.actor_origin = 'mcp' AND NEW.tainted IS TRUE
           AND NEW.status = 'draft' AND NEW.revision = 1
           AND NEW.created_by = (v_ctx ->> 'grantor')::uuid
           AND NEW.updated_by = (v_ctx ->> 'grantor')::uuid
           AND NEW.approved_by IS NULL AND NEW.approved_at IS NULL AND NEW.proposal_id IS NULL
           AND NEW.month_key IS NULL AND NEW.external_broadcast_id IS NULL
           AND NEW.sent_count = 0 AND NEW.failed_count = 0
           AND NEW.error_code IS NULL AND NEW.sent_at IS NULL
           AND (NEW.media_file_id IS NULL OR ludy_kernel.mcp_social_library_media_ok(NEW.org_id, NEW.media_file_id)) THEN
          NEW.ai_grant_id := v_agent;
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
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.agent_write_guard() FROM %I', v_role);
  END LOOP;
END $$;
