-- SPDX-License-Identifier: AGPL-3.0-only
-- A content edit of a verified SOP drops it to needs-review (#8870, follow-up of #8860).
-- The SOP guard (`ludy_notes.note_sop_guard`) stops anyone but the author, or a whole-org owner/admin on a shared note, from changing the
-- SOP governance columns. A collaborator on a shared wiki note may edit the text, so when the edit must also clear the verification the guard
-- has to let that one change through. It lets through only a move that LOWERS trust and touches nothing else: an SOP stays an SOP, `active`
-- becomes `draft` (or the status is unchanged), `verified_by` and `verified_at` become null, and `review_due_on` is unchanged. Promoting,
-- verifying, archiving, changing the kind or the review date still need the author or an owner/admin, exactly as before.
SET LOCAL lock_timeout = '2s';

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

  -- A verified SOP whose text changed goes back to needs-review: lowering trust is open to whoever may edit the text (the note_update policy decides that).
  IF OLD.doc_kind = 'sop'
     AND NEW.doc_kind = 'sop'
     AND NEW.review_due_on IS NOT DISTINCT FROM OLD.review_due_on
     AND NEW.verified_by IS NULL
     AND NEW.verified_at IS NULL
     AND (NEW.sop_status IS NOT DISTINCT FROM OLD.sop_status OR (OLD.sop_status = 'active' AND NEW.sop_status = 'draft')) THEN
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
