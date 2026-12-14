-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 19B Slice 1 (Refs #8776, Refs #8774): Multi-level nested Wiki sub-pages (up to 5 levels).
-- Replaces ludy_notes.note_wiki_integrity() in place (keeping trigger b_note_wiki_integrity order so
-- ludy_kernel.agent_write_guard still fires first). Notes-schema changes only; zero ludy_kernel edits.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_notes.note_wiki_integrity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_parent_vis text;
  v_parent_editable boolean;
  v_parent_author uuid;
  v_parent_deleted timestamptz;
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ctx_user uuid := ludy_kernel.ctx_user_id();
  v_ctx_agent uuid := ludy_kernel.ctx_agent_id();
  v_readable boolean;
  v_ancestor_depth integer := 0;
  v_has_cycle boolean := false;
  v_ancestor_loop boolean := false;
  v_ancestor_capped boolean := false;
  v_subtree_height integer := 0;
BEGIN
  IF NEW.parent_note_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- When restoring a trashed sub-page, detach it cleanly if its parent was deleted,
  -- became incompatible, would form a cycle, or would exceed the 5-level depth cap.
  IF TG_OP = 'UPDATE'
     AND OLD.deleted_at IS NOT NULL
     AND NEW.deleted_at IS NULL
     AND NEW.parent_note_id IS NOT DISTINCT FROM OLD.parent_note_id THEN
    SELECT n.visibility, n.author_user_id, n.deleted_at
      INTO v_parent_vis, v_parent_author, v_parent_deleted
      FROM ludy_notes.note n
     WHERE n.org_id = NEW.org_id
       AND n.id = NEW.parent_note_id
       FOR SHARE;

    IF NOT FOUND
       OR v_parent_deleted IS NOT NULL
       OR NEW.parent_note_id = NEW.id
       OR (v_parent_vis = 'private' AND NEW.visibility = 'org')
       OR (NEW.visibility = 'private' AND v_parent_author IS DISTINCT FROM NEW.author_user_id) THEN
      NEW.parent_note_id := NULL;
      RETURN NEW;
    END IF;

    WITH RECURSIVE ancestors(id, parent_note_id, depth, path) AS (
      SELECT n.id, n.parent_note_id, 1, ARRAY[n.id]
        FROM ludy_notes.note n
       WHERE n.org_id = NEW.org_id
         AND n.id = NEW.parent_note_id
      UNION ALL
      SELECT p.id, p.parent_note_id, a.depth + 1, a.path || p.id
        FROM ancestors a
        JOIN ludy_notes.note p
          ON p.org_id = NEW.org_id
         AND p.id = a.parent_note_id
       WHERE a.parent_note_id IS NOT NULL
         AND a.depth < 10
         AND NOT (p.id = ANY(a.path))
    )
    SELECT COALESCE(MAX(a.depth), 0),
           COALESCE(BOOL_OR(a.id = NEW.id), false),
           COALESCE(BOOL_OR(a.parent_note_id = ANY(a.path)), false),
           COALESCE(BOOL_OR(a.depth >= 10 AND a.parent_note_id IS NOT NULL), false)
      INTO v_ancestor_depth, v_has_cycle, v_ancestor_loop, v_ancestor_capped
      FROM ancestors a;

    WITH RECURSIVE descendants(id, depth, path) AS (
      SELECT c.id, 1, ARRAY[NEW.id, c.id]
        FROM ludy_notes.note c
       WHERE c.org_id = NEW.org_id
         AND c.parent_note_id = NEW.id
         AND c.deleted_at IS NULL
      UNION ALL
      SELECT c.id, d.depth + 1, d.path || c.id
        FROM descendants d
        JOIN ludy_notes.note c
          ON c.org_id = NEW.org_id
         AND c.parent_note_id = d.id
         AND c.deleted_at IS NULL
       WHERE d.depth < 10
         AND NOT (c.id = ANY(d.path))
    )
    SELECT COALESCE(MAX(d.depth), 0)
      INTO v_subtree_height
      FROM descendants d;

    IF v_has_cycle
       OR v_ancestor_loop
       OR v_ancestor_capped
       OR v_ancestor_depth = 0
       OR (v_ancestor_depth + 1 + v_subtree_height) > 5 THEN
      NEW.parent_note_id := NULL;
      RETURN NEW;
    END IF;
  END IF;

  IF TG_OP = 'INSERT'
     OR NEW.parent_note_id IS DISTINCT FROM OLD.parent_note_id
     OR NEW.visibility IS DISTINCT FROM OLD.visibility
     OR NEW.author_user_id IS DISTINCT FROM OLD.author_user_id THEN
    SELECT n.visibility, n.editable_by_org, n.author_user_id, n.deleted_at
      INTO v_parent_vis, v_parent_editable, v_parent_author, v_parent_deleted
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

    IF v_parent_vis = 'private' AND NEW.visibility = 'org' THEN
      RAISE EXCEPTION 'NOTES_SHARED_UNDER_PRIVATE_PARENT' USING ERRCODE = '23514';
    END IF;

    -- Bounded recursive ancestor walk (max 10 hops) for cycle guard and ancestor depth (root = 1).
    WITH RECURSIVE ancestors(id, parent_note_id, depth, path) AS (
      SELECT n.id, n.parent_note_id, 1, ARRAY[n.id]
        FROM ludy_notes.note n
       WHERE n.org_id = NEW.org_id
         AND n.id = NEW.parent_note_id
      UNION ALL
      SELECT p.id, p.parent_note_id, a.depth + 1, a.path || p.id
        FROM ancestors a
        JOIN ludy_notes.note p
          ON p.org_id = NEW.org_id
         AND p.id = a.parent_note_id
       WHERE a.parent_note_id IS NOT NULL
         AND a.depth < 10
         AND NOT (p.id = ANY(a.path))
    )
    SELECT COALESCE(MAX(a.depth), 0),
           COALESCE(BOOL_OR(a.id = NEW.id), false),
           COALESCE(BOOL_OR(a.parent_note_id = ANY(a.path)), false),
           COALESCE(BOOL_OR(a.depth >= 10 AND a.parent_note_id IS NOT NULL), false)
      INTO v_ancestor_depth, v_has_cycle, v_ancestor_loop, v_ancestor_capped
      FROM ancestors a;

    IF v_has_cycle OR v_ancestor_loop THEN
      RAISE EXCEPTION 'NOTES_PARENT_CYCLE' USING ERRCODE = '22023';
    END IF;

    IF TG_OP = 'UPDATE' THEN
      WITH RECURSIVE descendants(id, depth, path) AS (
        SELECT c.id, 1, ARRAY[NEW.id, c.id]
          FROM ludy_notes.note c
         WHERE c.org_id = NEW.org_id
           AND c.parent_note_id = NEW.id
           AND c.deleted_at IS NULL
        UNION ALL
        SELECT c.id, d.depth + 1, d.path || c.id
          FROM descendants d
          JOIN ludy_notes.note c
            ON c.org_id = NEW.org_id
           AND c.parent_note_id = d.id
           AND c.deleted_at IS NULL
         WHERE d.depth < 10
           AND NOT (c.id = ANY(d.path))
      )
      SELECT COALESCE(MAX(d.depth), 0)
        INTO v_subtree_height
        FROM descendants d;
    END IF;

    IF v_ancestor_capped OR (v_ancestor_depth + 1 + v_subtree_height) > 5 THEN
      RAISE EXCEPTION 'NOTES_PARENT_MAX_DEPTH' USING ERRCODE = '22023';
    END IF;
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_notes.note_wiki_integrity() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
