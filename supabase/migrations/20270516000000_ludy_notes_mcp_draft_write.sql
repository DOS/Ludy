-- SPDX-License-Identifier: AGPL-3.0-only
-- Narrow create-only Notes MCP draft-write port (#6826; owner decision 2026-12-06; Projects & Notes PO cross-line approval).
-- Notes-schema changes only (zero cross-module DDL):
--   1. AI draft attribution and idempotency columns on `ludy_notes.note`: `actor_origin`, `ai_grant_id`, `ai_coworker`, `mcp_dedupe_key`.
--   2. Unique partial index `note_mcp_dedupe_uq` on `(org_id, mcp_dedupe_key)` where non-null and not deleted, so retried monthly wakes never duplicate drafts.
--   3. Trigger `b_mcp_stamp` (`ludy_notes.note_mcp_stamp()`): stamps `actor_origin = 'mcp'`, `ai_grant_id = ctx_agent_id()`, `tainted = true`, `visibility = 'private'` when `ctx_mcp_notes_draft_write()` is true; forces `actor_origin = 'ui'` and nulls the three AI-draft metadata columns on all other inserts; keeps all four immutable on update.
--   4. RESTRICTIVE `note_insert` (INSERT only, unpublished AI draft shape) and RESTRICTIVE `note_read` (SELECT strictly own-grant tainted MCP drafts for INSERT RETURNING / idempotency; never human or member-private notes). `note_update`, `todo`, `todo_list`, `notebook`, `link`, `note_template`, and `attachment` remain completely closed.
-- Idempotent; applied files untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_notes.note
  ADD COLUMN IF NOT EXISTS actor_origin text NOT NULL DEFAULT 'ui',
  ADD COLUMN IF NOT EXISTS ai_grant_id uuid,
  ADD COLUMN IF NOT EXISTS ai_coworker text,
  ADD COLUMN IF NOT EXISTS mcp_dedupe_key text;

DO $$
BEGIN
  ALTER TABLE ludy_notes.note ADD CONSTRAINT note_mcp_origin_ck
    CHECK (
      actor_origin IN ('ui', 'mcp')
      AND (ai_coworker IS NULL OR ai_coworker IN ('uy'))
      AND (mcp_dedupe_key IS NULL OR (pg_catalog.char_length(mcp_dedupe_key) BETWEEN 1 AND 128 AND mcp_dedupe_key ~ '^[a-z0-9._:-]+$'))
      AND (actor_origin <> 'mcp' OR (ai_grant_id IS NOT NULL AND ai_coworker IS NOT NULL AND mcp_dedupe_key IS NOT NULL))
      AND (actor_origin <> 'ui' OR (ai_grant_id IS NULL AND ai_coworker IS NULL AND mcp_dedupe_key IS NULL))
    ) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER TABLE ludy_notes.note VALIDATE CONSTRAINT note_mcp_origin_ck;

CREATE UNIQUE INDEX IF NOT EXISTS note_mcp_dedupe_uq
  ON ludy_notes.note (org_id, mcp_dedupe_key)
  WHERE mcp_dedupe_key IS NOT NULL AND deleted_at IS NULL;

-- Trigger firing after `agent_write_guard` (alphabetical: `b_mcp_stamp`): binds `ai_grant_id` from the sealed context
-- and prevents spoofing or mutating MCP draft attribution columns.
CREATE OR REPLACE FUNCTION ludy_notes.note_mcp_stamp() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF ludy_kernel.ctx_mcp_notes_draft_write() THEN
      NEW.actor_origin := 'mcp';
      NEW.ai_grant_id := ludy_kernel.ctx_agent_id();
      NEW.tainted := true;
      NEW.visibility := 'private';
    ELSE
      NEW.actor_origin := 'ui';
      NEW.ai_grant_id := NULL;
      NEW.ai_coworker := NULL;
      NEW.mcp_dedupe_key := NULL;
    END IF;
    RETURN NEW;
  END IF;
  NEW.actor_origin := OLD.actor_origin;
  NEW.ai_grant_id := OLD.ai_grant_id;
  NEW.ai_coworker := OLD.ai_coworker;
  NEW.mcp_dedupe_key := OLD.mcp_dedupe_key;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_notes.note_mcp_stamp() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS b_mcp_stamp ON ludy_notes.note;
CREATE TRIGGER b_mcp_stamp BEFORE INSERT OR UPDATE ON ludy_notes.note
  FOR EACH ROW EXECUTE FUNCTION ludy_notes.note_mcp_stamp();
ALTER TABLE ludy_notes.note ENABLE ALWAYS TRIGGER b_mcp_stamp;

-- Restrictive INSERT policy: author inserts as before, OR `ctx_mcp_notes_draft_write()` inserts a new unpublished AI draft note only.
DROP POLICY IF EXISTS note_insert ON ludy_notes.note;
CREATE POLICY note_insert ON ludy_notes.note AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (
      author_user_id = (SELECT ludy_kernel.ctx_user_id())
      AND (notebook_id IS NULL OR EXISTS (SELECT 1 FROM ludy_notes.notebook b WHERE b.org_id = note.org_id AND b.id = note.notebook_id))
    )
    OR (
      (SELECT ludy_kernel.ctx_mcp_notes_draft_write())
      AND visibility = 'private'
      AND tainted IS TRUE
      AND actor_origin = 'mcp'
      AND ai_coworker = 'uy'
      AND mcp_dedupe_key IS NOT NULL
      AND notebook_id IS NULL
      AND source_meeting_id IS NULL
      AND archived_at IS NULL
      AND deleted_at IS NULL
      AND pinned IS FALSE
      AND revision = 1
    )
  );

-- Restrictive SELECT policy: unchanged for users, system, and member Vy; `ctx_mcp_notes_draft_write()` sees strictly its own grant's
-- tainted AI draft notes (needed for INSERT RETURNING and same-grant idempotency), never human or member-private notes.
DROP POLICY IF EXISTS note_read ON ludy_notes.note;
CREATE POLICY note_read ON ludy_notes.note AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    author_user_id = (SELECT ludy_kernel.ctx_acting_user_id())
    OR (visibility = 'org' AND (
      ((SELECT ludy_kernel.ctx_user_id()) IS NULL AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL)
      OR ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = note.org_id AND m.user_id = (SELECT ludy_kernel.ctx_acting_user_id()) AND m.role IN ('owner', 'admin', 'member')))))
    OR (
      (SELECT ludy_kernel.ctx_mcp_notes_draft_write())
      AND actor_origin = 'mcp'
      AND tainted IS TRUE
      AND mcp_dedupe_key IS NOT NULL
      AND ai_grant_id = (SELECT ludy_kernel.ctx_agent_id())
    )
  );
