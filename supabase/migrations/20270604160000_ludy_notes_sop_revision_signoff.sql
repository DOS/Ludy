-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 37D Slice 2 (Refs #11751): tamper-evident SOP revision sign-off stamp
-- (`verified_revision`, `verified_content_sha256`, `verified_signoff_note`) on `ludy_notes.note`.
-- Strictly `ludy_notes` schema only (zero shared-core or `ludy_kernel` edits).
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Additive columns, column-level UPDATE grants, and backwards-compatible CHECK
-- ---------------------------------------------------------------------------

ALTER TABLE ludy_notes.note
  ADD COLUMN IF NOT EXISTS verified_revision integer,
  ADD COLUMN IF NOT EXISTS verified_content_sha256 text,
  ADD COLUMN IF NOT EXISTS verified_signoff_note text;

GRANT UPDATE (verified_revision, verified_content_sha256, verified_signoff_note)
  ON ludy_notes.note TO ludy_tenant;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'ludy_notes'
       AND t.relname = 'note'
       AND c.conname = 'note_sop_signoff_ck'
  ) THEN
    ALTER TABLE ludy_notes.note ADD CONSTRAINT note_sop_signoff_ck
      CHECK (
        (
          (doc_kind = 'note' AND verified_revision IS NULL AND verified_content_sha256 IS NULL AND verified_signoff_note IS NULL)
          OR doc_kind = 'sop'
        )
        AND (verified_revision IS NULL OR (verified_at IS NOT NULL AND verified_revision >= 1 AND verified_revision <= revision))
        AND (verified_content_sha256 IS NULL OR (verified_at IS NOT NULL AND verified_content_sha256 ~ '^[0-9a-f]{64}$'))
        AND (verified_signoff_note IS NULL OR (verified_at IS NOT NULL AND pg_catalog.char_length(verified_signoff_note) <= 300))
      ) NOT VALID;
  END IF;
END $$;
ALTER TABLE ludy_notes.note VALIDATE CONSTRAINT note_sop_signoff_ck;

-- ---------------------------------------------------------------------------
-- 2. Defense-in-depth trigger: cover new sign-off columns + #8870 collaborator downgrade
-- ---------------------------------------------------------------------------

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
     AND NEW.verified_at IS NOT DISTINCT FROM OLD.verified_at
     AND NEW.verified_revision IS NOT DISTINCT FROM OLD.verified_revision
     AND NEW.verified_content_sha256 IS NOT DISTINCT FROM OLD.verified_content_sha256
     AND NEW.verified_signoff_note IS NOT DISTINCT FROM OLD.verified_signoff_note THEN
    RETURN NEW;
  END IF;

  IF OLD.author_user_id = v_ctx_user THEN
    RETURN NEW;
  END IF;

  -- A verified SOP whose text changed loses its verification (#8870, #11751):
  -- clearing all 5 verification columns together to NULL is open to whoever may edit the text
  -- (the note_update RLS policy decides that), while touching no other SOP governance column.
  IF v_ctx_user IS NOT NULL
     AND OLD.doc_kind = 'sop'
     AND NEW.doc_kind = 'sop'
     AND NEW.review_due_on IS NOT DISTINCT FROM OLD.review_due_on
     AND NEW.verified_by IS NULL
     AND NEW.verified_at IS NULL
     AND NEW.verified_revision IS NULL
     AND NEW.verified_content_sha256 IS NULL
     AND NEW.verified_signoff_note IS NULL
     AND NEW.sop_status IS NOT DISTINCT FROM OLD.sop_status THEN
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
  BEFORE UPDATE OF doc_kind, sop_status, review_due_on, verified_by, verified_at,
    verified_revision, verified_content_sha256, verified_signoff_note
  ON ludy_notes.note
  FOR EACH ROW EXECUTE FUNCTION ludy_notes.note_sop_guard();
