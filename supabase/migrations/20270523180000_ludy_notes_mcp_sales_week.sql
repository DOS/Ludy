-- SPDX-License-Identifier: AGPL-3.0-only
-- Extend Notes MCP draft-write coworker allowlist to include Dy for weekly sales notes (#8181; extends #6826).
-- Notes-schema changes only (zero cross-module DDL):
--   1. Widen `note_mcp_origin_ck` on `ludy_notes.note` to allow `ai_coworker IN ('uy', 'dy')`.
--   2. Recreate RESTRICTIVE `note_insert` policy on `ludy_notes.note` allowing `ai_coworker IN ('uy', 'dy')`
--      while preserving every other unpublished AI draft guard verbatim.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_notes.note DROP CONSTRAINT IF EXISTS note_mcp_origin_ck;
DO $$
BEGIN
  ALTER TABLE ludy_notes.note ADD CONSTRAINT note_mcp_origin_ck
    CHECK (
      actor_origin IN ('ui', 'mcp')
      AND (ai_coworker IS NULL OR ai_coworker IN ('uy', 'dy'))
      AND (mcp_dedupe_key IS NULL OR (pg_catalog.char_length(mcp_dedupe_key) BETWEEN 1 AND 128 AND mcp_dedupe_key ~ '^[a-z0-9._:-]+$'))
      AND (actor_origin <> 'mcp' OR (ai_grant_id IS NOT NULL AND ai_coworker IS NOT NULL AND mcp_dedupe_key IS NOT NULL))
      AND (actor_origin <> 'ui' OR (ai_grant_id IS NULL AND ai_coworker IS NULL AND mcp_dedupe_key IS NULL))
    ) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER TABLE ludy_notes.note VALIDATE CONSTRAINT note_mcp_origin_ck;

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
      AND ai_coworker IN ('uy', 'dy')
      AND mcp_dedupe_key IS NOT NULL
      AND notebook_id IS NULL
      AND source_meeting_id IS NULL
      AND archived_at IS NULL
      AND deleted_at IS NULL
      AND pinned IS FALSE
      AND revision = 1
    )
  );
