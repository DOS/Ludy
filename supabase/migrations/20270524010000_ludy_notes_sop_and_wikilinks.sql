-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 18A Slice 1 (Refs #8532, Refs #8531): SOP Status Lifecycle (`doc_kind`, `sop_status`,
-- `review_due_on`, `verified_by`, `verified_at`) and indexed 2-way [[Wikilinks]] (`linked_note_ids`)
-- on `ludy_notes.note`. Strictly `ludy_notes` schema only (zero `ludy_kernel` or `ludy_notes.link` edits).
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Additive columns, column update grants, multi-column CHECKs, and indexes
-- ---------------------------------------------------------------------------

ALTER TABLE ludy_notes.note
  ADD COLUMN IF NOT EXISTS doc_kind text NOT NULL DEFAULT 'note',
  ADD COLUMN IF NOT EXISTS sop_status text,
  ADD COLUMN IF NOT EXISTS review_due_on date,
  ADD COLUMN IF NOT EXISTS verified_by uuid,
  ADD COLUMN IF NOT EXISTS verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS linked_note_ids uuid[] NOT NULL DEFAULT '{}';

GRANT UPDATE (doc_kind, sop_status, review_due_on, verified_by, verified_at, linked_note_ids)
  ON ludy_notes.note TO ludy_tenant;

DO $$
BEGIN
  ALTER TABLE ludy_notes.note ADD CONSTRAINT note_sop_fields_ck
    CHECK (
      (doc_kind = 'note' AND sop_status IS NULL AND review_due_on IS NULL AND verified_by IS NULL AND verified_at IS NULL)
      OR (doc_kind = 'sop' AND sop_status IN ('draft', 'active', 'archived'))
    ) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER TABLE ludy_notes.note VALIDATE CONSTRAINT note_sop_fields_ck;

DO $$
BEGIN
  ALTER TABLE ludy_notes.note ADD CONSTRAINT note_linked_note_ids_ck
    CHECK (
      pg_catalog.cardinality(linked_note_ids) <= 50
      AND pg_catalog.array_position(linked_note_ids, NULL) IS NULL
      AND NOT (id = ANY (linked_note_ids))
    ) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER TABLE ludy_notes.note VALIDATE CONSTRAINT note_linked_note_ids_ck;

CREATE INDEX IF NOT EXISTS note_sop_review_idx
  ON ludy_notes.note (org_id, review_due_on)
  WHERE doc_kind = 'sop' AND deleted_at IS NULL AND archived_at IS NULL;

CREATE INDEX IF NOT EXISTS note_linked_note_ids_idx
  ON ludy_notes.note USING gin (linked_note_ids)
  WHERE deleted_at IS NULL;

-- ---------------------------------------------------------------------------
-- 2. Defense-in-depth trigger: restrict SOP lifecycle columns to author or org owner/admin
-- ---------------------------------------------------------------------------

-- Collaborative Wiki members (`editable_by_org = true`) can update note content and `linked_note_ids`
-- under `note_update` RLS, but only the note's author or a whole-org owner/admin on a shared note may
-- change SOP governance columns (`doc_kind`, `sop_status`, `review_due_on`, `verified_by`, `verified_at`).
-- Named b_* so ludy_kernel's agent_write_guard fires first alphabetically on any agent write.
CREATE OR REPLACE FUNCTION ludy_notes.note_sop_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ctx_user uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF v_ctx_org IS NULL OR (v_ctx_user IS NULL AND ludy_kernel.ctx_agent_id() IS NULL) THEN
    RETURN NEW;
  END IF;

  IF NEW.doc_kind IS NOT DISTINCT FROM OLD.doc_kind
     AND NEW.sop_status IS NOT DISTINCT FROM OLD.sop_status
     AND NEW.review_due_on IS NOT DISTINCT FROM OLD.review_due_on
     AND NEW.verified_by IS NOT DISTINCT FROM OLD.verified_by
     AND NEW.verified_at IS NOT DISTINCT FROM OLD.verified_at THEN
    RETURN NEW;
  END IF;

  IF OLD.author_user_id = v_ctx_user THEN
    RETURN NEW;
  END IF;

  IF OLD.visibility = 'org'
     AND '*' = ANY ((ludy_kernel.ctx_le_scope())::text[])
     AND EXISTS (
       SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = OLD.org_id
          AND m.user_id = v_ctx_user
          AND m.role IN ('owner', 'admin')
     ) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'NOTES_SOP_AUTHOR_OR_MANAGER_ONLY' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION ludy_notes.note_sop_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS b_note_sop_guard ON ludy_notes.note;
CREATE TRIGGER b_note_sop_guard
  BEFORE UPDATE OF doc_kind, sop_status, review_due_on, verified_by, verified_at
  ON ludy_notes.note
  FOR EACH ROW EXECUTE FUNCTION ludy_notes.note_sop_guard();
