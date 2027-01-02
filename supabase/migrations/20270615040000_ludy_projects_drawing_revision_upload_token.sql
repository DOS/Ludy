-- SPDX-License-Identifier: AGPL-3.0-only
-- Projects (#13152, follow-up to #13132 / PR #13144):
-- Add nullable client_upload_token to ludy_projects.project_drawing_revisions for
-- idempotent upload reconciliation after EXIF metadata stripping and mid-flight
-- approval or review_note edits, and pin client_upload_token in the immutability
-- trigger transition guard.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_projects.project_drawing_revisions
  ADD COLUMN IF NOT EXISTS client_upload_token uuid;

CREATE UNIQUE INDEX IF NOT EXISTS project_drawing_revisions_upload_token_uq
  ON ludy_projects.project_drawing_revisions (org_id, drawing_id, client_upload_token)
  WHERE client_upload_token IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_projects.project_drawing_revisions_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.status IN ('approved_ifc', 'superseded') THEN
    IF TG_OP = 'DELETE' THEN
      IF pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
         AND ludy_kernel.ctx_actor_type() = 'system'
         AND ludy_kernel.ctx_org_id() = OLD.org_id
         AND EXISTS (
           SELECT 1
           FROM ludy_kernel.tenant t
           WHERE t.org_id = OLD.org_id
             AND t.status = 'offboarding'
         )
      THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION 'PROJECT_DRAWING_REVISION_IMMUTABLE' USING ERRCODE = '42501';
    END IF;

    IF TG_OP = 'UPDATE'
       AND OLD.status = 'approved_ifc'
       AND NEW.status = 'superseded'
       AND NEW.is_current = false
       AND NEW.superseded_at IS NOT NULL
       AND NEW.org_id IS NOT DISTINCT FROM OLD.org_id
       AND NEW.id IS NOT DISTINCT FROM OLD.id
       AND NEW.project_id IS NOT DISTINCT FROM OLD.project_id
       AND NEW.drawing_id IS NOT DISTINCT FROM OLD.drawing_id
       AND NEW.revision_code IS NOT DISTINCT FROM OLD.revision_code
       AND NEW.storage_key IS NOT DISTINCT FROM OLD.storage_key
       AND NEW.filename IS NOT DISTINCT FROM OLD.filename
       AND NEW.mime_type IS NOT DISTINCT FROM OLD.mime_type
       AND NEW.byte_size IS NOT DISTINCT FROM OLD.byte_size
       AND NEW.sha256 IS NOT DISTINCT FROM OLD.sha256
       AND NEW.change_summary IS NOT DISTINCT FROM OLD.change_summary
       AND NEW.review_note IS NOT DISTINCT FROM OLD.review_note
       AND NEW.approved_by IS NOT DISTINCT FROM OLD.approved_by
       AND NEW.approved_at IS NOT DISTINCT FROM OLD.approved_at
       AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
       AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
       AND NEW.client_upload_token IS NOT DISTINCT FROM OLD.client_upload_token
    THEN
      RETURN NEW;
    END IF;

    RAISE EXCEPTION 'PROJECT_DRAWING_REVISION_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_drawing_revisions_immutable()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.project_drawing_revisions_immutable() FROM %I', r.rolname);
  END LOOP;
END $$;
