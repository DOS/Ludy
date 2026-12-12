-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 17A Slice 1 (Refs #8343, Refs #8337): Collaborative Shared Org Notes (`editable_by_org`),
-- 2-level Wiki Sub-Pages (`parent_note_id`), and Last-Edited Attribution (`last_edited_by`) on `ludy_notes.note`.
-- Notes-schema changes only (zero `ludy_kernel` / shared-core edits). Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Additive columns, column update grants, constraints, and partial index
-- ---------------------------------------------------------------------------

ALTER TABLE ludy_notes.note
  ADD COLUMN IF NOT EXISTS editable_by_org boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS parent_note_id uuid,
  ADD COLUMN IF NOT EXISTS last_edited_by uuid;

GRANT UPDATE (editable_by_org, parent_note_id, last_edited_by) ON ludy_notes.note TO ludy_tenant;

DO $$
BEGIN
  ALTER TABLE ludy_notes.note ADD CONSTRAINT note_parent_fk
    FOREIGN KEY (org_id, parent_note_id)
    REFERENCES ludy_notes.note (org_id, id)
    ON DELETE SET NULL (parent_note_id) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER TABLE ludy_notes.note VALIDATE CONSTRAINT note_parent_fk;

DO $$
BEGIN
  ALTER TABLE ludy_notes.note ADD CONSTRAINT note_wiki_org_only_ck
    CHECK (NOT editable_by_org OR visibility = 'org') NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER TABLE ludy_notes.note VALIDATE CONSTRAINT note_wiki_org_only_ck;

DO $$
BEGIN
  ALTER TABLE ludy_notes.note ADD CONSTRAINT note_parent_not_self_ck
    CHECK (parent_note_id IS NULL OR parent_note_id <> id) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER TABLE ludy_notes.note VALIDATE CONSTRAINT note_parent_not_self_ck;

CREATE INDEX IF NOT EXISTS note_parent_idx
  ON ludy_notes.note (org_id, parent_note_id)
  WHERE parent_note_id IS NOT NULL AND deleted_at IS NULL;

-- ---------------------------------------------------------------------------
-- 2. Sub-page 2-level depth, existence-oracle parity, and visibility integrity
-- ---------------------------------------------------------------------------

-- Named b_* so ludy_kernel's agent_write_guard fires first alphabetically on any agent write.
CREATE OR REPLACE FUNCTION ludy_notes.note_wiki_integrity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_parent_parent uuid;
  v_parent_vis text;
  v_parent_editable boolean;
  v_parent_author uuid;
  v_parent_deleted timestamptz;
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ctx_user uuid := ludy_kernel.ctx_user_id();
  v_ctx_agent uuid := ludy_kernel.ctx_agent_id();
  v_readable boolean;
BEGIN
  IF NEW.parent_note_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- When restoring a trashed sub-page, detach it cleanly if its parent was deleted, reparented, or made incompatible.
  IF TG_OP = 'UPDATE'
     AND OLD.deleted_at IS NOT NULL
     AND NEW.deleted_at IS NULL
     AND NEW.parent_note_id IS NOT DISTINCT FROM OLD.parent_note_id THEN
    SELECT n.parent_note_id, n.visibility, n.author_user_id, n.deleted_at
      INTO v_parent_parent, v_parent_vis, v_parent_author, v_parent_deleted
      FROM ludy_notes.note n
     WHERE n.org_id = NEW.org_id
       AND n.id = NEW.parent_note_id
       FOR SHARE;

    IF NOT FOUND
       OR v_parent_deleted IS NOT NULL
       OR v_parent_parent IS NOT NULL
       OR (v_parent_vis = 'private' AND NEW.visibility = 'org')
       OR (NEW.visibility = 'private' AND v_parent_author IS DISTINCT FROM NEW.author_user_id) THEN
      NEW.parent_note_id := NULL;
      RETURN NEW;
    END IF;
  END IF;

  IF TG_OP = 'INSERT'
     OR NEW.parent_note_id IS DISTINCT FROM OLD.parent_note_id
     OR NEW.visibility IS DISTINCT FROM OLD.visibility
     OR NEW.author_user_id IS DISTINCT FROM OLD.author_user_id THEN
    SELECT n.parent_note_id, n.visibility, n.editable_by_org, n.author_user_id, n.deleted_at
      INTO v_parent_parent, v_parent_vis, v_parent_editable, v_parent_author, v_parent_deleted
      FROM ludy_notes.note n
     WHERE n.org_id = NEW.org_id
       AND n.id = NEW.parent_note_id
       FOR SHARE;

    IF NOT FOUND OR v_parent_deleted IS NOT NULL THEN
      RAISE EXCEPTION 'NOTES_PARENT_NOT_ACCESSIBLE' USING ERRCODE = '42501';
    END IF;

    IF v_ctx_org IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.parent_note_id IS DISTINCT FROM OLD.parent_note_id) THEN
      v_readable := v_ctx_agent IS NULL AND (
        v_parent_author = v_ctx_user
        OR (
          v_parent_vis = 'org'
          AND (
            v_ctx_user IS NULL
            OR (
              '*' = ANY ((ludy_kernel.ctx_le_scope())::text[])
              AND EXISTS (
                SELECT 1 FROM ludy_kernel.tenant_member m
                 WHERE m.org_id = NEW.org_id
                   AND m.user_id = v_ctx_user
                   AND m.role IN ('owner', 'admin', 'member')
              )
            )
          )
        )
      );
      IF NOT v_readable THEN
        RAISE EXCEPTION 'NOTES_PARENT_NOT_ACCESSIBLE' USING ERRCODE = '42501';
      END IF;
    END IF;

    IF NEW.visibility = 'private' AND v_parent_author IS DISTINCT FROM NEW.author_user_id THEN
      RAISE EXCEPTION 'NOTES_PARENT_NOT_ACCESSIBLE' USING ERRCODE = '42501';
    END IF;

    -- Plain members may only attach sub-pages under their own notes or opt-in Wiki (`editable_by_org`) shared notes.
    IF v_ctx_org IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.parent_note_id IS DISTINCT FROM OLD.parent_note_id) THEN
      IF v_parent_author IS DISTINCT FROM v_ctx_user
         AND NOT (
           v_parent_vis = 'org'
           AND (
             v_parent_editable IS TRUE
             OR v_ctx_user IS NULL
             OR EXISTS (
               SELECT 1 FROM ludy_kernel.tenant_member m
                WHERE m.org_id = NEW.org_id
                  AND m.user_id = v_ctx_user
                  AND m.role IN ('owner', 'admin')
             )
           )
         ) THEN
        RAISE EXCEPTION 'NOTES_PARENT_AUTHOR_ONLY' USING ERRCODE = '42501';
      END IF;
    END IF;

    IF v_parent_parent IS NOT NULL THEN
      RAISE EXCEPTION 'NOTES_PARENT_MAX_DEPTH' USING ERRCODE = '23514';
    END IF;

    IF v_parent_vis = 'private' AND NEW.visibility = 'org' THEN
      RAISE EXCEPTION 'NOTES_SHARED_UNDER_PRIVATE_PARENT' USING ERRCODE = '23514';
    END IF;

    IF TG_OP = 'UPDATE' AND EXISTS (
      SELECT 1 FROM ludy_notes.note c
       WHERE c.org_id = NEW.org_id
         AND c.parent_note_id = NEW.id
         AND c.deleted_at IS NULL
    ) THEN
      RAISE EXCEPTION 'NOTES_PARENT_HAS_CHILDREN' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_notes.note_wiki_integrity() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS b_note_wiki_integrity ON ludy_notes.note;
CREATE TRIGGER b_note_wiki_integrity BEFORE INSERT OR UPDATE OF parent_note_id, visibility, author_user_id, deleted_at ON ludy_notes.note
  FOR EACH ROW EXECUTE FUNCTION ludy_notes.note_wiki_integrity();

-- Detach shared or foreign-authored child notes if a shared parent note is switched back to private,
-- so no shared note or another member's private note ever remains nested under a private parent.
CREATE OR REPLACE FUNCTION ludy_notes.note_parent_visibility_detach() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.visibility = 'org' AND NEW.visibility = 'private' THEN
    UPDATE ludy_notes.note
       SET parent_note_id = NULL
     WHERE org_id = NEW.org_id
       AND parent_note_id = NEW.id
       AND (visibility = 'org' OR author_user_id IS DISTINCT FROM NEW.author_user_id);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_notes.note_parent_visibility_detach() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_note_parent_visibility_detach ON ludy_notes.note;
CREATE TRIGGER z_note_parent_visibility_detach AFTER UPDATE OF visibility ON ludy_notes.note
  FOR EACH ROW EXECUTE FUNCTION ludy_notes.note_parent_visibility_detach();

-- ---------------------------------------------------------------------------
-- 3. Narrow RLS update for opt-in collaborative Wiki notes (`editable_by_org`)
-- ---------------------------------------------------------------------------

-- Preserves 100% of existing behavior when `editable_by_org IS FALSE`:
--   - Private notes stay strictly author-only.
--   - Shared notes with `editable_by_org IS FALSE` allow author + whole-org owners/admins only.
-- Adds one opt-in Wiki branch: when `visibility = 'org' AND editable_by_org IS TRUE`, whole-org
-- human writers (owner, admin, member with `*` le_scope, user context, no agent) may UPDATE while
-- keeping `visibility = 'org' AND editable_by_org IS TRUE` (non-authors cannot unshare or lock off).
DROP POLICY IF EXISTS note_update ON ludy_notes.note;
CREATE POLICY note_update ON ludy_notes.note AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    author_user_id = (SELECT ludy_kernel.ctx_user_id())
    OR (visibility = 'org' AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) AND EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = note.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin')))
    OR (
      visibility = 'org'
      AND editable_by_org IS TRUE
      AND (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = note.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  )
  WITH CHECK (
    (
      author_user_id = (SELECT ludy_kernel.ctx_user_id())
      OR (visibility = 'org' AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = note.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin')))
      OR (
        visibility = 'org'
        AND editable_by_org IS TRUE
        AND (SELECT ludy_kernel.ctx_actor_type()) = 'user'
        AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
        AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
        AND EXISTS (
          SELECT 1 FROM ludy_kernel.tenant_member m
          WHERE m.org_id = note.org_id
            AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
            AND m.role IN ('owner', 'admin', 'member')
        )
      )
    )
    AND (notebook_id IS NULL OR EXISTS (SELECT 1 FROM ludy_notes.notebook b WHERE b.org_id = note.org_id AND b.id = note.notebook_id))
  );

-- Allow collaborating whole-org members editing an `editable_by_org = true` Wiki note to record
-- rolling version snapshots in `ludy_notes.note_version` and prune beyond the 20-snapshot cap.
DROP POLICY IF EXISTS note_version_insert ON ludy_notes.note_version;
CREATE POLICY note_version_insert ON ludy_notes.note_version AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND author_user_id = (SELECT ludy_kernel.ctx_user_id())
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = note_version.org_id
         AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
         AND m.role IN ('owner', 'admin', 'member')
    )
    AND EXISTS (
      SELECT 1 FROM ludy_notes.note n
       WHERE n.org_id = note_version.org_id
         AND n.id = note_version.note_id
         AND (
           n.author_user_id = (SELECT ludy_kernel.ctx_user_id())
           OR (
             n.visibility = 'org'
             AND n.editable_by_org IS TRUE
             AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
           )
         )
    )
  );

DROP POLICY IF EXISTS note_version_delete ON ludy_notes.note_version;
CREATE POLICY note_version_delete ON ludy_notes.note_version AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND EXISTS (
      SELECT 1 FROM ludy_notes.note n
       WHERE n.org_id = note_version.org_id
         AND n.id = note_version.note_id
         AND (
           (
             n.author_user_id = (SELECT ludy_kernel.ctx_user_id())
             AND EXISTS (
               SELECT 1 FROM ludy_kernel.tenant_member m
                WHERE m.org_id = note_version.org_id
                  AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
                  AND m.role IN ('owner', 'admin', 'member')
             )
           )
           OR (
             n.visibility = 'org'
             AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
             AND EXISTS (
               SELECT 1 FROM ludy_kernel.tenant_member m
                WHERE m.org_id = note_version.org_id
                  AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
                  AND m.role IN ('owner', 'admin')
             )
           )
           OR (
             n.visibility = 'org'
             AND n.editable_by_org IS TRUE
             AND (SELECT ludy_kernel.ctx_actor_type()) = 'user'
             AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
             AND EXISTS (
               SELECT 1 FROM ludy_kernel.tenant_member m
                WHERE m.org_id = note_version.org_id
                  AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
                  AND m.role IN ('owner', 'admin', 'member')
             )
           )
         )
    )
  );
