-- SPDX-License-Identifier: AGPL-3.0-only
-- Narrow null-fill of a contact's email or phone from an Inbox thread (issue #6626, epic #3857; ADR-0051 decisions 2, 10 and 11, owner decision 2026-12-05):
-- a company MCP grant that holds `ludy.engage.write` may now also run `kernel.mcp.party_fill_contact`, which fills missing `email` and/or `phone` on an
-- unmerged, non-erased `ludy_kernel.party` with a mandatory `version` bump (`version = old.version + 1`). No new scope, kind or context: `enter_mcp_company_write_context`
-- and `agent_write_guard` are unchanged; this file only restates `mcp_write_row_ok` whole from 20270425160000_ludy_kernel_mcp_email_template_draft.sql and extends
-- `WHEN p_table = 'ludy_kernel.party'` with the narrow null-fill UPDATE branch. Overwriting any existing non-null email/phone, clearing fields, touching any other
-- column, skipping the version bump, updating a merged duplicate (`duplicate_of IS NOT NULL`), or updating an erased party (`erased_at IS NOT NULL` or `name = 'Đã xóa theo yêu cầu'`) is refused.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.party ADD COLUMN IF NOT EXISTS erased_at timestamptz;

-- Whether one statement of a sealed Engage (and Email campaign and template draft, and contact null-fill) or ads write context is in the narrow shape of the command it is for.
-- `p_kind` is the kind of the context (the guard has checked it), `p_table` is schema.table, `p_op` the statement, `p_old` and `p_new` the row as jsonb (null for the side that does not exist),
-- `p_grantor` the person who connected the app. It names no kind of its own policy: the caller picks it.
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
      -- A thread: take it, resolve it, reopen it, link its contact. Nothing else of it changes, and never its kind, channel, sender or text.
      WHEN p_table = 'ludy_kernel.conversation' THEN
        p_op = 'UPDATE' AND v_changed <@ ARRAY['assignee_user_id', 'status', 'resolved_at', 'resolved_by', 'party_id', 'updated_at']::text[]
        AND p_new ->> 'status' IN ('new', 'pending', 'resolved')
        -- Who resolved a thread is the grantor when the resolution changes; a thread someone else resolved keeps them when only its assignee or contact changes.
        AND (p_new ->> 'resolved_by' IS NULL OR p_new ->> 'resolved_by' IS NOT DISTINCT FROM p_old ->> 'resolved_by' OR p_new ->> 'resolved_by' = p_grantor::text)
      -- An internal note, by the grantor, never edited or deleted.
      WHEN p_table = 'ludy_kernel.conversation_note' THEN
        p_op = 'INSERT' AND p_new ->> 'author_user_id' = p_grantor::text
      -- A contact the agent adds is an outside value (`external`, never one a person vouched for, never already erased); or a narrow null-fill of missing email/phone with a version bump, never overwriting existing values or touching merged/erased contacts.
      WHEN p_table = 'ludy_kernel.party' THEN
        (p_op = 'INSERT' AND p_new ->> 'source_trust' = 'external' AND p_new ->> 'erased_at' IS NULL)
        OR (p_op = 'UPDATE'
            AND v_changed <@ ARRAY['email', 'phone', 'version', 'updated_at', 'search']::text[]
            -- Postgres sets STORED generated `search` to NULL on NEW inside BEFORE UPDATE triggers (recomputed after BEFORE triggers, matching `search_text` on `ludy_social.post` in 20270429110000); direct `SET search = ...` is refused by Postgres and `name`/`tax_code` cannot change.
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
      -- The default stages of a first use, exactly as DEFAULT_PIPELINE_STAGES names them (name, kind, position): never a stage of the agent's own invention (the table keeps one row per position and one won and
      -- one lost stage, so they can be made once). A change of those defaults in the code is a change of this list.
      WHEN p_table = 'ludy_crm.pipeline_stage' THEN
        p_op = 'INSERT' AND (p_new ->> 'name') || '|' || (p_new ->> 'kind') || '|' || (p_new ->> 'position') = ANY (ARRAY[
          'Mới|open|1', 'Đã liên hệ|open|2', 'Báo giá|open|3', 'Thương lượng|open|4', 'Thắng|won|5', 'Thua|lost|6']::text[])
      WHEN p_table = 'ludy_crm.deal' THEN
        (p_op = 'INSERT' AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'updated_by' = p_grantor::text)
        -- A move changes the stage, order, close, version and who changed it (the grantor); the rebalance of a crowded stage changes the order of the OTHER deals in it and nothing else.
        OR (p_op = 'UPDATE' AND v_changed <@ ARRAY['stage_id', 'sort_key', 'closed_at', 'lost_reason', 'version', 'updated_by', 'updated_at']::text[]
            AND p_new ->> 'updated_by' = p_grantor::text)
        OR (p_op = 'UPDATE' AND v_changed = ARRAY['sort_key']::text[])
      WHEN p_table = 'ludy_crm.deal_next_step' THEN
        p_op = 'UPDATE' AND v_changed <@ ARRAY['status', 'closed_reason', 'resolved_at', 'resolved_by', 'snoozed_until']::text[]
        AND p_new ->> 'status' IN ('open', 'done', 'closed') AND (p_new ->> 'resolved_by' IS NULL OR p_new ->> 'resolved_by' = p_grantor::text)
      WHEN p_table = 'ludy_crm.quote' THEN
        (p_op = 'INSERT' AND p_new ->> 'status' = 'draft' AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'updated_by' = p_grantor::text)
        OR (p_op = 'UPDATE' AND p_old ->> 'status' = 'draft' AND p_new ->> 'status' = 'draft'
            AND v_changed <@ ARRAY['valid_until', 'remarks', 'terms', 'subtotal', 'vat_amount', 'total', 'version', 'updated_by', 'updated_at']::text[]
            AND p_new ->> 'updated_by' = p_grantor::text)
      -- A NEW Email campaign draft an AI app made (#6441): by the grantor, a draft at revision 1 marked AI drafted, with nothing scheduled, started, sent, paused, cancelled, snapshotted or counted, and no editor
      -- yet. It edits no campaign, a person's or its own, and never moves one on (the campaign guard lets a person submit and decide, and scheduling is a proposal run as the approver): insert only.
      WHEN p_table = 'ludy_email.campaign' THEN
        p_op = 'INSERT' AND p_new ->> 'status' = 'draft' AND p_new ->> 'ai_drafted' = 'true' AND p_new ->> 'revision' = '1'
        AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'updated_by' IS NULL
        AND p_new ->> 'scheduled_at' IS NULL AND p_new ->> 'started_at' IS NULL AND p_new ->> 'sent_at' IS NULL AND p_new ->> 'paused_at' IS NULL
        AND p_new ->> 'pause_reason' IS NULL AND p_new ->> 'cancelled_at' IS NULL AND p_new ->> 'recipient_snapshot_done' = 'false'
        AND p_new ->> 'total_recipients' = '0' AND p_new ->> 'queued_count' = '0' AND p_new ->> 'skipped_count' = '0'
      -- A NEW Email template draft an AI app made (#6441): a marketing (campaign) template by the grantor, unpublished and unarchived, marked AI drafted. It edits no template, a person's or its own, and never publishes
      -- or archives one (a person publishes it in Ludy; the version rows are another table this kind never writes): insert only.
      WHEN p_table = 'ludy_email.template' THEN
        p_op = 'INSERT' AND p_new ->> 'kind' = 'campaign' AND p_new ->> 'slot' IS NULL AND p_new ->> 'ai_drafted' = 'true'
        AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'published_version' IS NULL AND p_new ->> 'archived_at' IS NULL
      -- The lines of a draft quote: written whole, and replaced by the draft's own save.
      WHEN p_table = 'ludy_crm.quote_line' THEN
        p_op IN ('INSERT', 'DELETE')
      ELSE false
    END;
  ELSIF p_kind = 'mcp_ads_draft' THEN
    RETURN CASE
      -- A NEW ads campaign draft an AI app made: origin ai, by the grantor, still a draft, with no request waiting, never approved. It edits no draft, a person's or its own.
      WHEN p_table = 'ludy_ads.ad_campaign_draft' THEN
        p_op = 'INSERT' AND p_new ->> 'origin' = 'ai' AND p_new ->> 'status' = 'draft' AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'proposal_id' IS NULL AND p_new ->> 'approved_at' IS NULL
      ELSE false
    END;
  END IF;
  RETURN false;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.mcp_write_row_ok(text, text, text, jsonb, jsonb, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- A contact whose email or phone a connected coworker fills in the engage context becomes tainted (ADR-0051 decision 8) while keeping its original actor_origin.
DROP TRIGGER IF EXISTS mcp_origin_stamp_update ON ludy_kernel.party;
CREATE TRIGGER mcp_origin_stamp_update BEFORE UPDATE ON ludy_kernel.party FOR EACH ROW EXECUTE FUNCTION ludy_kernel.mcp_origin_stamp_update();
ALTER TABLE ludy_kernel.party ENABLE ALWAYS TRIGGER mcp_origin_stamp_update;
