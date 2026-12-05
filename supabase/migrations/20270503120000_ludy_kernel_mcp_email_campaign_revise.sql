-- SPDX-License-Identifier: AGPL-3.0-only
-- Uy revises its own sent-back Email campaign draft over MCP (issue #6590, owner decision 2026-12-05, "Cho làm, phạm vi hẹp"; docs/plan/email.md; the same shape as the Social revision of #6510): the sealed write
-- context of kind `mcp_engage_write` (scope ludy.engage.write) could only INSERT a NEW campaign draft (`mcp_write_row_ok`, insert only). It may now also UPDATE the subject and the blocks of a campaign draft its own
-- person-grantor's grant made, while a person has sent it back (the person's latest decision on it is a rejection of the revision before the current one), through `email.mcp.campaign_revise`: the subject, the blocks,
-- the content hash that an approval binds to, the revision (one up) and who changed it (the grantor), and nothing else. Never the audience, topic, sender, reply-to, language, name, status, schedule or any count, an
-- approval, a person's draft or another grant's, never a delete or another table. The campaign guard (`b_campaign_guard`) still refuses any move of status from this context's statements: the statement here keeps `draft`.
-- Bound to the grant, not just its person: the insert branch writes the sealed grant's id into `campaign.ai_grant_id` (20270503110000), and the UPDATE block and the predicates require it, so another grant of the
-- same person, a person's own draft and an AI draft made before the column (NULL) cannot be rewritten. A rejection is a person's R2 decision (`email.campaign.decide`: a human user only), so the predicate trusts it.
-- Once revised, the revision is one past the last decision again, so the draft is no longer "sent back" until a person submits and rejects it again: one revision per round.
-- This file restates `ludy_kernel.agent_write_guard` whole from 20270429110000 with one new UPDATE block and one assignment in the insert path for the Email campaign, and adds the two read-only predicates the block
-- uses. `mcp_write_row_ok` is unchanged (its campaign branch stays insert-only, as test/invariant/mcp-email-draft.db.test.ts pins). The entry (enter_mcp_company_write_context) is unchanged, so a read-only transaction, a member-bound grant, a
-- grant without the scope, a revoked or expired grant and a demoted grantor are refused as before.
SET LOCAL lock_timeout = '2s';

-- Whether a campaign is an AI draft that this very grant made: AI drafted, by the grantor, made by this grant, still a draft. A person's draft, another grantor's, another grant's and an older AI draft (no grant) are not.
CREATE OR REPLACE FUNCTION ludy_kernel.mcp_email_own_ai_campaign(p_org uuid, p_campaign uuid, p_grantor uuid, p_grant uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM ludy_email.campaign c
    WHERE c.org_id = p_org AND c.id = p_campaign AND c.ai_drafted IS TRUE AND c.created_by = p_grantor
      AND c.ai_grant_id = p_grant AND c.status = 'draft')
$$;
REVOKE ALL ON FUNCTION ludy_kernel.mcp_email_own_ai_campaign(uuid, uuid, uuid, uuid) FROM PUBLIC;

-- Whether such a campaign is sent back: its latest decision is a rejection of the revision just before the current one (a person's edit or an earlier revision of this round moves the revision on and ends it).
CREATE OR REPLACE FUNCTION ludy_kernel.mcp_email_sent_back(p_org uuid, p_campaign uuid, p_grantor uuid, p_grant uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT ludy_kernel.mcp_email_own_ai_campaign(p_org, p_campaign, p_grantor, p_grant)
    AND EXISTS (
      SELECT 1 FROM ludy_email.campaign c
      JOIN ludy_email.campaign_approval ca ON ca.org_id = c.org_id AND ca.campaign_id = c.id
      WHERE c.org_id = p_org AND c.id = p_campaign AND ca.decision = 'rejected' AND ca.revision = c.revision - 1
        AND NOT EXISTS (
          SELECT 1 FROM ludy_email.campaign_approval later
          WHERE later.org_id = ca.org_id AND later.campaign_id = ca.campaign_id
            AND (later.revision > ca.revision OR (later.revision = ca.revision AND later.id > ca.id))))
$$;
REVOKE ALL ON FUNCTION ludy_kernel.mcp_email_sent_back(uuid, uuid, uuid, uuid) FROM PUBLIC;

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
    -- Only the sealed MCP insert below records a grant on a campaign: a person's or a worker's insert never carries one (#6590).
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
          -- The grant that made the draft, from the sealed context and never from the statement.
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
      END IF;
    END IF;
    -- The narrow revision of an AI draft a person sent back (#6510, owner decision 2026-12-04): the same sealed write context may UPDATE the text of a draft its own person-grantor's grant made, and nothing else.
    -- The post: an AI draft from MCP by the grantor, every live channel of it sent back for changes, only its text, its revision (one up) and the columns derived from the text. The channels are written
    -- after the post (while no live channel is in any state but sent back or already back in draft): each live channel sent back moves back to draft through the edit, with its own text, its new content hash and its revision one up, and nothing else
    -- (no schedule, setting, media, link, error or approval). Never a status other than that landing in draft, never a person's draft, an archived one or another grantor's, and still no delete and no other table.
    IF v_ctx ->> 'kind' = 'mcp_company_draft' AND v_ctx ->> 'grantor' IS NOT NULL AND TG_OP = 'UPDATE' THEN
      IF TG_TABLE_SCHEMA = 'ludy_social' AND TG_TABLE_NAME = 'post' THEN
        IF ludy_kernel.mcp_social_sent_back(OLD.org_id, OLD.id, (v_ctx ->> 'grantor')::uuid, v_agent)
           AND ludy_kernel.mcp_changed_columns(pg_catalog.to_jsonb(OLD), pg_catalog.to_jsonb(NEW)) <@ ARRAY['body', 'title', 'revision', 'updated_at', 'search_text']::text[]
           AND NEW.revision = OLD.revision + 1 AND NEW.id = OLD.id AND NEW.org_id = OLD.org_id THEN
          -- The stamp the channels' landing relies on: the transaction time, set here and never by the statement.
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
    -- A NEW Email campaign draft an Engage write grant made (#6441) records the sealed grant that made it (#6590): from the sealed context and never from the statement, so a revision can be bound to it.
    IF v_ctx ->> 'kind' = 'mcp_engage_write' AND v_ctx ->> 'grantor' IS NOT NULL AND TG_OP = 'INSERT' AND TG_TABLE_SCHEMA = 'ludy_email' AND TG_TABLE_NAME = 'campaign'
       AND ludy_kernel.mcp_write_row_ok('mcp_engage_write', 'ludy_email.campaign', 'INSERT', NULL, pg_catalog.to_jsonb(NEW), (v_ctx ->> 'grantor')::uuid) THEN
      NEW.ai_grant_id := v_agent;
      RETURN NEW;
    END IF;
    -- The narrow revision of an AI campaign draft a person sent back (#6590, owner decision 2026-12-05): the same sealed write context may UPDATE the subject and the blocks of a draft its own person-grantor's grant
    -- made, and nothing else: the hash an approval binds to, the revision (one up) and the grantor as the editor go with them. Never the audience, sender, language, name, status, schedule, a count or the grant itself.
    IF v_ctx ->> 'kind' = 'mcp_engage_write' AND v_ctx ->> 'grantor' IS NOT NULL AND TG_OP = 'UPDATE' AND TG_TABLE_SCHEMA = 'ludy_email' AND TG_TABLE_NAME = 'campaign' THEN
      IF ludy_kernel.mcp_email_sent_back(OLD.org_id, OLD.id, (v_ctx ->> 'grantor')::uuid, v_agent)
         AND ludy_kernel.mcp_changed_columns(pg_catalog.to_jsonb(OLD), pg_catalog.to_jsonb(NEW)) <@ ARRAY['subject', 'blocks', 'content_hash', 'revision', 'updated_by', 'updated_at']::text[]
         AND NEW.revision = OLD.revision + 1 AND NEW.status = 'draft' AND NEW.updated_by = (v_ctx ->> 'grantor')::uuid
         AND NEW.id = OLD.id AND NEW.org_id = OLD.org_id AND NEW.ai_grant_id IS NOT DISTINCT FROM OLD.ai_grant_id THEN
        RETURN NEW;
      END IF;
    END IF;
    IF v_ctx ->> 'kind' IN ('mcp_engage_write', 'mcp_ads_draft') AND v_ctx ->> 'grantor' IS NOT NULL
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
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.agent_write_guard() FROM %I', v_role);
  END LOOP;
END $$;
