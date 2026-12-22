-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 37D Slice 2 (Refs #11751): tamper-evident SOP revision sign-off stamp
-- (`verified_revision`, `verified_content_sha256`, `verified_signoff_note`) on `ludy_notes.note`,
-- trigger hardening (`ludy_notes.note_sop_guard`), and private-note PDPL erasure support.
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
        AND ((verified_revision IS NULL) = (verified_content_sha256 IS NULL))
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
  -- Tamper-evidence at DB trigger level (#11751): any change to title or body of a verified SOP
  -- atomically clears all 5 verification columns so verified content can never drift from its SHA-256 stamp.
  IF OLD.doc_kind = 'sop'
     AND (NEW.title IS DISTINCT FROM OLD.title OR NEW.body IS DISTINCT FROM OLD.body)
     AND (
       NEW.verified_by IS NOT NULL
       OR NEW.verified_at IS NOT NULL
       OR NEW.verified_revision IS NOT NULL
       OR NEW.verified_content_sha256 IS NOT NULL
       OR NEW.verified_signoff_note IS NOT NULL
     ) THEN
    NEW.verified_by := NULL;
    NEW.verified_at := NULL;
    NEW.verified_revision := NULL;
    NEW.verified_content_sha256 := NULL;
    NEW.verified_signoff_note := NULL;
  END IF;

  -- Backwards-compatible cascade for legacy 2-column clears (deploy overlap or SQL clearing only verified_at):
  -- when an existing verified_at transitions to NULL and none of the 3 new stamp columns was explicitly modified,
  -- atomically clear all 3 stamp columns so the row stays consistent and satisfies note_sop_signoff_ck.
  IF OLD.verified_at IS NOT NULL
     AND NEW.verified_at IS NULL
     AND NEW.verified_revision IS NOT DISTINCT FROM OLD.verified_revision
     AND NEW.verified_content_sha256 IS NOT DISTINCT FROM OLD.verified_content_sha256
     AND NEW.verified_signoff_note IS NOT DISTINCT FROM OLD.verified_signoff_note THEN
    NEW.verified_revision := NULL;
    NEW.verified_content_sha256 := NULL;
    NEW.verified_signoff_note := NULL;
  END IF;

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

  IF ludy_kernel.ctx_agent_id() IS NOT NULL THEN
    RAISE EXCEPTION 'NOTES_SOP_AUTHOR_OR_MANAGER_ONLY' USING ERRCODE = '42501';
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
    verified_revision, verified_content_sha256, verified_signoff_note, title, body
  ON ludy_notes.note
  FOR EACH ROW EXECUTE FUNCTION ludy_notes.note_sop_guard();

-- ---------------------------------------------------------------------------
-- 3. Private-note PDPL find, notify, and erase functions: cover verified_signoff_note
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_notes.private_matches(p_kind text, p_value text)
RETURNS TABLE (author_user_id uuid, notes bigint, todos bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
  ) THEN
    RAISE EXCEPTION 'NOTES_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  PERFORM ludy_kernel.text_mention_pattern(p_kind, p_value);
  RETURN QUERY
    WITH found AS (
      SELECT n.author_user_id AS author, 1 AS note, 0 AS todo
        FROM ludy_notes.note n
       WHERE n.org_id = v_org AND n.visibility = 'private'
         AND (ludy_kernel.text_mentions(n.title, p_kind, p_value)
              OR ludy_kernel.text_mentions(n.body, p_kind, p_value)
              OR ludy_kernel.text_mentions(pg_catalog.array_to_string(n.tags, ' '), p_kind, p_value)
              OR (n.verified_signoff_note IS NOT NULL AND ludy_kernel.text_mentions(n.verified_signoff_note, p_kind, p_value))
              OR EXISTS (
                SELECT 1 FROM ludy_notes.note_version v
                 WHERE v.org_id = n.org_id AND v.note_id = n.id
                   AND (ludy_kernel.text_mentions(v.title, p_kind, p_value)
                        OR ludy_kernel.text_mentions(v.body, p_kind, p_value)
                        OR ludy_kernel.text_mentions(pg_catalog.array_to_string(v.tags, ' '), p_kind, p_value))
              ))
      UNION ALL
      SELECT n.author_user_id, 1, 0
        FROM ludy_notes.attachment a
        JOIN ludy_notes.note n ON n.org_id = a.org_id AND n.id = a.note_id
       WHERE a.org_id = v_org AND n.visibility = 'private'
         AND (ludy_kernel.text_mentions(a.filename, p_kind, p_value)
              OR ludy_kernel.text_mentions(a.extracted_text, p_kind, p_value))
      UNION ALL
      SELECT b.author_user_id, 1, 0
        FROM ludy_notes.notebook b
       WHERE b.org_id = v_org AND b.visibility = 'private'
         AND (ludy_kernel.text_mentions(b.name, p_kind, p_value)
              OR ludy_kernel.text_mentions(b.stack_name, p_kind, p_value))
      UNION ALL
      SELECT tpl.author_user_id, 1, 0
        FROM ludy_notes.note_template tpl
       WHERE tpl.org_id = v_org AND tpl.visibility = 'private'
         AND (ludy_kernel.text_mentions(tpl.name, p_kind, p_value)
              OR ludy_kernel.text_mentions(tpl.title, p_kind, p_value)
              OR ludy_kernel.text_mentions(tpl.body, p_kind, p_value)
              OR ludy_kernel.text_mentions(pg_catalog.array_to_string(tpl.tags, ' '), p_kind, p_value))
      UNION ALL
      SELECT t.owner_user_id, 0, 1
        FROM ludy_notes.todo t
       WHERE t.org_id = v_org
         AND (ludy_kernel.text_mentions(t.title, p_kind, p_value)
              OR ludy_kernel.text_mentions(t.details, p_kind, p_value)
              OR ludy_kernel.text_mentions(t.checklist::text, p_kind, p_value)
              OR ludy_kernel.text_mentions(pg_catalog.array_to_string(t.tags, ' '), p_kind, p_value))
      UNION ALL
      SELECT l.owner_user_id, 0, 1
        FROM ludy_notes.todo_list l
       WHERE l.org_id = v_org
         AND (ludy_kernel.text_mentions(l.name, p_kind, p_value)
              OR EXISTS (
                SELECT 1 FROM pg_catalog.jsonb_array_elements(l.sections) AS s(sec)
                WHERE ludy_kernel.text_mentions(s.sec ->> 'name', p_kind, p_value)
              ))
      UNION ALL
      SELECT flt.owner_user_id, 0, 1
        FROM ludy_notes.todo_filter flt
       WHERE flt.org_id = v_org
         AND (ludy_kernel.text_mentions(flt.name, p_kind, p_value)
              OR ludy_kernel.text_mentions(flt.criteria ->> 'query', p_kind, p_value)
              OR EXISTS (
                SELECT 1
                  FROM pg_catalog.jsonb_array_elements_text(
                    CASE WHEN pg_catalog.jsonb_typeof(flt.criteria -> 'tags') = 'array'
                         THEN flt.criteria -> 'tags'
                         ELSE '[]'::jsonb
                    END
                  ) AS tg(val)
                 WHERE ludy_kernel.text_mentions(tg.val, p_kind, p_value)
              ))
    )
    SELECT f.author, pg_catalog.sum(f.note)::bigint, pg_catalog.sum(f.todo)::bigint
      FROM found f
     GROUP BY f.author
     ORDER BY f.author;
END $$;
REVOKE ALL ON FUNCTION ludy_notes.private_matches(text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_notes.private_matches(text, text) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_notes.private_notice_items(p_kind text, p_value text)
RETURNS TABLE (item_type text, item_id uuid, author_user_id uuid, revision integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
  ) THEN
    RAISE EXCEPTION 'NOTES_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  PERFORM ludy_kernel.text_mention_pattern(p_kind, p_value);
  RETURN QUERY
    SELECT 'note'::text, n.id, n.author_user_id, n.revision
      FROM ludy_notes.note n
     WHERE n.org_id = v_org AND n.visibility = 'private'
       AND (ludy_kernel.text_mentions(n.title, p_kind, p_value)
            OR ludy_kernel.text_mentions(n.body, p_kind, p_value)
            OR ludy_kernel.text_mentions(pg_catalog.array_to_string(n.tags, ' '), p_kind, p_value)
            OR (n.verified_signoff_note IS NOT NULL AND ludy_kernel.text_mentions(n.verified_signoff_note, p_kind, p_value))
            OR EXISTS (
              SELECT 1 FROM ludy_notes.note_version v
               WHERE v.org_id = n.org_id AND v.note_id = n.id
                 AND (ludy_kernel.text_mentions(v.title, p_kind, p_value)
                      OR ludy_kernel.text_mentions(v.body, p_kind, p_value)
                      OR ludy_kernel.text_mentions(pg_catalog.array_to_string(v.tags, ' '), p_kind, p_value))
            ))
    UNION ALL
    SELECT 'note_attachment'::text, a.id, n.author_user_id, CASE WHEN a.extract_status = 'done' THEN 2 ELSE 1 END
      FROM ludy_notes.attachment a
      JOIN ludy_notes.note n ON n.org_id = a.org_id AND n.id = a.note_id
     WHERE a.org_id = v_org AND n.visibility = 'private'
       AND (ludy_kernel.text_mentions(a.filename, p_kind, p_value)
            OR ludy_kernel.text_mentions(a.extracted_text, p_kind, p_value))
    UNION ALL
    SELECT 'notebook'::text, b.id, b.author_user_id, b.revision
      FROM ludy_notes.notebook b
     WHERE b.org_id = v_org AND b.visibility = 'private'
       AND (ludy_kernel.text_mentions(b.name, p_kind, p_value)
            OR ludy_kernel.text_mentions(b.stack_name, p_kind, p_value))
    UNION ALL
    SELECT 'note_template'::text, tpl.id, tpl.author_user_id, tpl.revision
      FROM ludy_notes.note_template tpl
     WHERE tpl.org_id = v_org AND tpl.visibility = 'private'
       AND (ludy_kernel.text_mentions(tpl.name, p_kind, p_value)
            OR ludy_kernel.text_mentions(tpl.title, p_kind, p_value)
            OR ludy_kernel.text_mentions(tpl.body, p_kind, p_value)
            OR ludy_kernel.text_mentions(pg_catalog.array_to_string(tpl.tags, ' '), p_kind, p_value))
    UNION ALL
    SELECT 'todo'::text, t.id, t.owner_user_id, t.revision
      FROM ludy_notes.todo t
     WHERE t.org_id = v_org
       AND (ludy_kernel.text_mentions(t.title, p_kind, p_value)
            OR ludy_kernel.text_mentions(t.details, p_kind, p_value)
            OR ludy_kernel.text_mentions(t.checklist::text, p_kind, p_value)
            OR ludy_kernel.text_mentions(pg_catalog.array_to_string(t.tags, ' '), p_kind, p_value))
    UNION ALL
    SELECT 'todo_list'::text, l.id, l.owner_user_id, l.revision
      FROM ludy_notes.todo_list l
     WHERE l.org_id = v_org
       AND (ludy_kernel.text_mentions(l.name, p_kind, p_value)
            OR EXISTS (
              SELECT 1 FROM pg_catalog.jsonb_array_elements(l.sections) AS s(sec)
              WHERE ludy_kernel.text_mentions(s.sec ->> 'name', p_kind, p_value)
            ))
    UNION ALL
    SELECT 'todo_filter'::text, flt.id, flt.owner_user_id, flt.revision
      FROM ludy_notes.todo_filter flt
     WHERE flt.org_id = v_org
       AND (ludy_kernel.text_mentions(flt.name, p_kind, p_value)
            OR ludy_kernel.text_mentions(flt.criteria ->> 'query', p_kind, p_value)
            OR EXISTS (
              SELECT 1
                FROM pg_catalog.jsonb_array_elements_text(
                  CASE WHEN pg_catalog.jsonb_typeof(flt.criteria -> 'tags') = 'array'
                       THEN flt.criteria -> 'tags'
                       ELSE '[]'::jsonb
                  END
                ) AS tg(val)
               WHERE ludy_kernel.text_mentions(tg.val, p_kind, p_value)
            ))
    ORDER BY 1, 2;
END $$;
REVOKE ALL ON FUNCTION ludy_notes.private_notice_items(text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_notes.private_notice_items(text, text) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_notes.private_erase(p_kind text, p_value text)
RETURNS TABLE (author_user_id uuid, notes bigint, todos bigint, untold_notes bigint, untold_todos bigint, note_ids uuid[], todo_ids uuid[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_key text;
  v_items jsonb := '[]'::jsonb;
  v_attachments jsonb := '[]'::jsonb;
  v_touched_notes uuid[] := '{}'::uuid[];
  v_templates jsonb := '[]'::jsonb;
  v_lists jsonb := '[]'::jsonb;
  v_filters jsonb := '[]'::jsonb;
  v_notebooks jsonb := '[]'::jsonb;
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
  ) THEN
    RAISE EXCEPTION 'NOTES_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  PERFORM ludy_kernel.text_mention_pattern(p_kind, p_value);
  v_key := ludy_notes.private_notice_key_of(v_org, p_kind, p_value);

  -- Global lock DAG: single bounded org barrier ('notes.erase:<org>') -> notebook[id ASC] -> note[id ASC] ->
  -- note_template[id ASC] -> todo_list[id ASC] -> todo[id ASC] -> todo_filter[id ASC].
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('notes.erase:' || v_org::text, 0)
  );

  PERFORM b.id
    FROM ludy_notes.notebook b
   WHERE b.org_id = v_org AND b.visibility = 'private'
     AND (
       ludy_kernel.text_mentions(b.name, p_kind, p_value)
       OR ludy_kernel.text_mentions(b.stack_name, p_kind, p_value)
       OR EXISTS (
         SELECT 1 FROM ludy_notes.note n
          WHERE n.org_id = v_org AND n.notebook_id = b.id AND n.visibility = 'private'
            AND (ludy_kernel.text_mentions(n.title, p_kind, p_value)
                 OR ludy_kernel.text_mentions(n.body, p_kind, p_value)
                 OR ludy_kernel.text_mentions(pg_catalog.array_to_string(n.tags, ' '), p_kind, p_value)
                 OR (n.verified_signoff_note IS NOT NULL AND ludy_kernel.text_mentions(n.verified_signoff_note, p_kind, p_value))
                 OR EXISTS (
                   SELECT 1 FROM ludy_notes.note_version v
                    WHERE v.org_id = n.org_id AND v.note_id = n.id
                      AND (ludy_kernel.text_mentions(v.title, p_kind, p_value)
                           OR ludy_kernel.text_mentions(v.body, p_kind, p_value)
                           OR ludy_kernel.text_mentions(pg_catalog.array_to_string(v.tags, ' '), p_kind, p_value))
                 ))
       )
     )
   ORDER BY b.id
   FOR UPDATE;

  PERFORM n.id
    FROM ludy_notes.note n
   WHERE n.org_id = v_org AND n.visibility = 'private'
     AND (
       ludy_kernel.text_mentions(n.title, p_kind, p_value)
       OR ludy_kernel.text_mentions(n.body, p_kind, p_value)
       OR ludy_kernel.text_mentions(pg_catalog.array_to_string(n.tags, ' '), p_kind, p_value)
       OR (n.verified_signoff_note IS NOT NULL AND ludy_kernel.text_mentions(n.verified_signoff_note, p_kind, p_value))
       OR EXISTS (
         SELECT 1 FROM ludy_notes.note_version v
          WHERE v.org_id = n.org_id AND v.note_id = n.id
            AND (ludy_kernel.text_mentions(v.title, p_kind, p_value)
                 OR ludy_kernel.text_mentions(v.body, p_kind, p_value)
                 OR ludy_kernel.text_mentions(pg_catalog.array_to_string(v.tags, ' '), p_kind, p_value))
       )
       OR EXISTS (
         SELECT 1 FROM ludy_notes.notebook b
          WHERE b.org_id = v_org AND b.id = n.notebook_id AND b.visibility = 'private'
            AND (ludy_kernel.text_mentions(b.name, p_kind, p_value)
                 OR ludy_kernel.text_mentions(b.stack_name, p_kind, p_value))
       )
       OR EXISTS (
         SELECT 1 FROM ludy_notes.attachment a
          WHERE a.org_id = n.org_id AND a.note_id = n.id
            AND (ludy_kernel.text_mentions(a.filename, p_kind, p_value)
                 OR ludy_kernel.text_mentions(a.extracted_text, p_kind, p_value))
       )
     )
   ORDER BY n.id
   FOR NO KEY UPDATE;

  PERFORM tpl.id
    FROM ludy_notes.note_template tpl
   WHERE tpl.org_id = v_org AND tpl.visibility = 'private'
     AND (
       ludy_kernel.text_mentions(tpl.name, p_kind, p_value)
       OR ludy_kernel.text_mentions(tpl.title, p_kind, p_value)
       OR ludy_kernel.text_mentions(tpl.body, p_kind, p_value)
       OR ludy_kernel.text_mentions(pg_catalog.array_to_string(tpl.tags, ' '), p_kind, p_value)
     )
   ORDER BY tpl.id
   FOR UPDATE;

  PERFORM l.id
    FROM ludy_notes.todo_list l
   WHERE l.org_id = v_org
     AND (
       ludy_kernel.text_mentions(l.name, p_kind, p_value)
       OR EXISTS (
         SELECT 1 FROM pg_catalog.jsonb_array_elements(l.sections) AS s(sec)
         WHERE ludy_kernel.text_mentions(s.sec ->> 'name', p_kind, p_value)
       )
       OR EXISTS (
         SELECT 1 FROM ludy_notes.todo t
          WHERE t.org_id = v_org AND t.list_id = l.id
            AND (ludy_kernel.text_mentions(t.title, p_kind, p_value)
                 OR ludy_kernel.text_mentions(t.details, p_kind, p_value)
                 OR ludy_kernel.text_mentions(t.checklist::text, p_kind, p_value)
                 OR ludy_kernel.text_mentions(pg_catalog.array_to_string(t.tags, ' '), p_kind, p_value))
       )
     )
   ORDER BY l.id
   FOR UPDATE;

  PERFORM t.id
    FROM ludy_notes.todo t
   WHERE t.org_id = v_org
     AND (
       ludy_kernel.text_mentions(t.title, p_kind, p_value)
       OR ludy_kernel.text_mentions(t.details, p_kind, p_value)
       OR ludy_kernel.text_mentions(t.checklist::text, p_kind, p_value)
       OR ludy_kernel.text_mentions(pg_catalog.array_to_string(t.tags, ' '), p_kind, p_value)
       OR EXISTS (
         SELECT 1 FROM ludy_notes.todo_list l
          WHERE l.org_id = v_org AND l.id = t.list_id
            AND (ludy_kernel.text_mentions(l.name, p_kind, p_value)
                 OR EXISTS (
                   SELECT 1 FROM pg_catalog.jsonb_array_elements(l.sections) AS s(sec)
                   WHERE ludy_kernel.text_mentions(s.sec ->> 'name', p_kind, p_value)
                 ))
       )
     )
   ORDER BY t.id
   FOR UPDATE;

  PERFORM flt.id
    FROM ludy_notes.todo_filter flt
   WHERE flt.org_id = v_org
     AND (
       ludy_kernel.text_mentions(flt.name, p_kind, p_value)
       OR ludy_kernel.text_mentions(flt.criteria ->> 'query', p_kind, p_value)
       OR EXISTS (
         SELECT 1
           FROM pg_catalog.jsonb_array_elements_text(
             CASE WHEN pg_catalog.jsonb_typeof(flt.criteria -> 'tags') = 'array'
                  THEN flt.criteria -> 'tags'
                  ELSE '[]'::jsonb
             END
           ) AS tg(val)
          WHERE ludy_kernel.text_mentions(tg.val, p_kind, p_value)
       )
     )
   ORDER BY flt.id
   FOR UPDATE;

  WITH told AS (
    SELECT a.detail, a.actor_id FROM ludy_kernel.audit_event a
     WHERE a.org_id = v_org AND a.command = 'kernel.personal_data.notify' AND a.outcome = 'ok'
       AND a.occurred_at <= pg_catalog.now() - interval '24 hours'
       AND pg_catalog.jsonb_typeof(a.detail) = 'object' AND a.detail ->> 'key' = v_key
  ),
  note_found AS (
    SELECT n.id, n.revision, n.author_user_id AS author,
           (ludy_kernel.text_mentions(n.title, p_kind, p_value)
            OR ludy_kernel.text_mentions(n.body, p_kind, p_value)
            OR ludy_kernel.text_mentions(pg_catalog.array_to_string(n.tags, ' '), p_kind, p_value)
            OR (n.verified_signoff_note IS NOT NULL AND ludy_kernel.text_mentions(n.verified_signoff_note, p_kind, p_value))) AS live_mentions,
           EXISTS (SELECT 1 FROM told
                    WHERE pg_catalog.jsonb_typeof(told.detail -> 'notes') = 'array' AND (told.detail -> 'notes') ? (n.id::text || ':' || n.revision::text)
                      AND ludy_notes.private_notice_told(v_org, n.author_user_id, told.actor_id, told.detail ->> 'event')) AS named
      FROM ludy_notes.note n
     WHERE n.org_id = v_org AND n.visibility = 'private'
       AND (ludy_kernel.text_mentions(n.title, p_kind, p_value)
            OR ludy_kernel.text_mentions(n.body, p_kind, p_value)
            OR ludy_kernel.text_mentions(pg_catalog.array_to_string(n.tags, ' '), p_kind, p_value)
            OR (n.verified_signoff_note IS NOT NULL AND ludy_kernel.text_mentions(n.verified_signoff_note, p_kind, p_value))
            OR EXISTS (
              SELECT 1 FROM ludy_notes.note_version v
               WHERE v.org_id = n.org_id AND v.note_id = n.id
                 AND (ludy_kernel.text_mentions(v.title, p_kind, p_value)
                      OR ludy_kernel.text_mentions(v.body, p_kind, p_value)
                      OR ludy_kernel.text_mentions(pg_catalog.array_to_string(v.tags, ' '), p_kind, p_value))
            ))
  ),
  todo_found AS (
    SELECT t.id, t.revision, t.owner_user_id AS author,
           EXISTS (SELECT 1 FROM told
                    WHERE pg_catalog.jsonb_typeof(told.detail -> 'todos') = 'array' AND (told.detail -> 'todos') ? (t.id::text || ':' || t.revision::text)
                      AND ludy_notes.private_notice_told(v_org, t.owner_user_id, told.actor_id, told.detail ->> 'event')) AS named
      FROM ludy_notes.todo t
     WHERE t.org_id = v_org
       AND (ludy_kernel.text_mentions(t.title, p_kind, p_value)
            OR ludy_kernel.text_mentions(t.details, p_kind, p_value)
            OR ludy_kernel.text_mentions(t.checklist::text, p_kind, p_value)
            OR ludy_kernel.text_mentions(pg_catalog.array_to_string(t.tags, ' '), p_kind, p_value))
  ),
  note_gone AS (
    DELETE FROM ludy_notes.note n USING note_found f
     WHERE n.org_id = v_org AND n.id = f.id AND n.revision = f.revision AND f.named AND f.live_mentions
    RETURNING n.id, f.author
  ),
  version_only_gone AS (
    DELETE FROM ludy_notes.note_version v USING note_found f
     WHERE v.org_id = v_org AND v.note_id = f.id AND f.named AND NOT f.live_mentions
       AND EXISTS (SELECT 1 FROM ludy_notes.note n WHERE n.org_id = v_org AND n.id = f.id AND n.revision = f.revision)
       AND (ludy_kernel.text_mentions(v.title, p_kind, p_value)
            OR ludy_kernel.text_mentions(v.body, p_kind, p_value)
            OR ludy_kernel.text_mentions(pg_catalog.array_to_string(v.tags, ' '), p_kind, p_value))
    RETURNING f.id, f.author
  ),
  note_erased AS (
    SELECT g.id, g.author FROM note_gone g
    UNION
    SELECT vg.id, vg.author FROM version_only_gone vg
  ),
  todo_gone AS (
    DELETE FROM ludy_notes.todo t USING todo_found f
     WHERE t.org_id = v_org AND t.id = f.id AND t.revision = f.revision AND f.named
    RETURNING t.id, f.author
  ),
  counted AS (
    SELECT g.author, g.id, 'note'::text AS kind, true AS gone FROM note_erased g
    UNION ALL SELECT g.author, g.id, 'todo', true FROM todo_gone g
    UNION ALL SELECT f.author, f.id, 'note', false FROM note_found f WHERE NOT EXISTS (SELECT 1 FROM note_erased g WHERE g.id = f.id)
    UNION ALL SELECT f.author, f.id, 'todo', false FROM todo_found f WHERE NOT EXISTS (SELECT 1 FROM todo_gone g WHERE g.id = f.id)
  )
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'author', c.author, 'id', c.id, 'kind', c.kind, 'gone', c.gone
  )), '[]'::jsonb)
    INTO v_items
    FROM counted c;

  WITH told AS (
    SELECT a.detail, a.actor_id FROM ludy_kernel.audit_event a
     WHERE a.org_id = v_org AND a.command = 'kernel.personal_data.notify' AND a.outcome = 'ok'
       AND a.occurred_at <= pg_catalog.now() - interval '24 hours'
       AND pg_catalog.jsonb_typeof(a.detail) = 'object' AND a.detail ->> 'key' = v_key
  ),
  att_found AS (
    SELECT a.id, a.note_id, (CASE WHEN a.extract_status = 'done' THEN 2 ELSE 1 END) AS rev, n.author_user_id AS author,
           EXISTS (SELECT 1 FROM told
                    WHERE pg_catalog.jsonb_typeof(told.detail -> 'note_attachments') = 'array'
                      AND (told.detail -> 'note_attachments') ? (a.id::text || ':' || (CASE WHEN a.extract_status = 'done' THEN 2 ELSE 1 END)::text)
                      AND ludy_notes.private_notice_told(v_org, n.author_user_id, told.actor_id, told.detail ->> 'event')) AS named
      FROM ludy_notes.attachment a
      JOIN ludy_notes.note n ON n.org_id = a.org_id AND n.id = a.note_id
     WHERE a.org_id = v_org AND n.visibility = 'private'
       AND (ludy_kernel.text_mentions(a.filename, p_kind, p_value)
            OR ludy_kernel.text_mentions(a.extracted_text, p_kind, p_value))
  ),
  att_gone AS (
    DELETE FROM ludy_notes.attachment a USING att_found f
     WHERE a.org_id = v_org AND a.id = f.id
       AND (CASE WHEN a.extract_status = 'done' THEN 2 ELSE 1 END) = f.rev
       AND f.named
    RETURNING a.id, a.note_id, f.author
  ),
  att_counted AS (
    SELECT g.author, g.id, 'note'::text AS kind, true AS gone FROM att_gone g
    UNION ALL SELECT f.author, f.id, 'note', false FROM att_found f WHERE NOT EXISTS (SELECT 1 FROM att_gone g WHERE g.id = f.id)
  )
  SELECT COALESCE((
           SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
             'author', c.author, 'id', c.id, 'kind', c.kind, 'gone', c.gone
           ))
             FROM att_counted c
         ), '[]'::jsonb),
         COALESCE((
           SELECT pg_catalog.array_agg(DISTINCT g.note_id ORDER BY g.note_id)
             FROM att_gone g
         ), '{}'::uuid[])
    INTO v_attachments, v_touched_notes;

  IF COALESCE(pg_catalog.array_length(v_touched_notes, 1), 0) > 0 THEN
    UPDATE ludy_notes.note n
       SET updated_at = GREATEST(n.updated_at, pg_catalog.clock_timestamp())
     WHERE n.org_id = v_org AND n.id = ANY (v_touched_notes);
  END IF;

  WITH told AS (
    SELECT a.detail, a.actor_id FROM ludy_kernel.audit_event a
     WHERE a.org_id = v_org AND a.command = 'kernel.personal_data.notify' AND a.outcome = 'ok'
       AND a.occurred_at <= pg_catalog.now() - interval '24 hours'
       AND pg_catalog.jsonb_typeof(a.detail) = 'object' AND a.detail ->> 'key' = v_key
  ),
  tpl_found AS (
    SELECT tpl.id, tpl.revision, tpl.author_user_id AS author,
           EXISTS (SELECT 1 FROM told
                    WHERE pg_catalog.jsonb_typeof(told.detail -> 'note_templates') = 'array'
                      AND (told.detail -> 'note_templates') ? (tpl.id::text || ':' || tpl.revision::text)
                      AND ludy_notes.private_notice_told(v_org, tpl.author_user_id, told.actor_id, told.detail ->> 'event')) AS named
      FROM ludy_notes.note_template tpl
     WHERE tpl.org_id = v_org AND tpl.visibility = 'private'
       AND (ludy_kernel.text_mentions(tpl.name, p_kind, p_value)
            OR ludy_kernel.text_mentions(tpl.title, p_kind, p_value)
            OR ludy_kernel.text_mentions(tpl.body, p_kind, p_value)
            OR ludy_kernel.text_mentions(pg_catalog.array_to_string(tpl.tags, ' '), p_kind, p_value))
  ),
  tpl_gone AS (
    DELETE FROM ludy_notes.note_template tpl USING tpl_found f
     WHERE tpl.org_id = v_org AND tpl.id = f.id AND tpl.revision = f.revision AND f.named
    RETURNING tpl.id, f.author
  ),
  tpl_counted AS (
    SELECT g.author, g.id, 'note'::text AS kind, true AS gone FROM tpl_gone g
    UNION ALL SELECT f.author, f.id, 'note', false FROM tpl_found f WHERE NOT EXISTS (SELECT 1 FROM tpl_gone g WHERE g.id = f.id)
  )
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'author', c.author, 'id', c.id, 'kind', c.kind, 'gone', c.gone
  )), '[]'::jsonb)
    INTO v_templates
    FROM tpl_counted c;

  WITH told AS (
    SELECT a.detail, a.actor_id FROM ludy_kernel.audit_event a
     WHERE a.org_id = v_org AND a.command = 'kernel.personal_data.notify' AND a.outcome = 'ok'
       AND a.occurred_at <= pg_catalog.now() - interval '24 hours'
       AND pg_catalog.jsonb_typeof(a.detail) = 'object' AND a.detail ->> 'key' = v_key
  ),
  list_found AS (
    SELECT l.id, l.revision, l.owner_user_id AS author,
           EXISTS (SELECT 1 FROM told
                    WHERE pg_catalog.jsonb_typeof(told.detail -> 'todo_lists') = 'array'
                      AND (told.detail -> 'todo_lists') ? (l.id::text || ':' || l.revision::text)
                      AND ludy_notes.private_notice_told(v_org, l.owner_user_id, told.actor_id, told.detail ->> 'event')) AS named
      FROM ludy_notes.todo_list l
     WHERE l.org_id = v_org
       AND (ludy_kernel.text_mentions(l.name, p_kind, p_value)
            OR EXISTS (
              SELECT 1 FROM pg_catalog.jsonb_array_elements(l.sections) AS s(sec)
              WHERE ludy_kernel.text_mentions(s.sec ->> 'name', p_kind, p_value)
            ))
  ),
  list_gone AS (
    DELETE FROM ludy_notes.todo_list l USING list_found f
     WHERE l.org_id = v_org AND l.id = f.id AND l.revision = f.revision AND f.named
    RETURNING l.id, f.author
  ),
  list_counted AS (
    SELECT g.author, g.id, 'todo'::text AS kind, true AS gone FROM list_gone g
    UNION ALL SELECT f.author, f.id, 'todo', false FROM list_found f WHERE NOT EXISTS (SELECT 1 FROM list_gone g WHERE g.id = f.id)
  )
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'author', c.author, 'id', c.id, 'kind', c.kind, 'gone', c.gone
  )), '[]'::jsonb)
    INTO v_lists
    FROM list_counted c;

  WITH told AS (
    SELECT a.detail, a.actor_id FROM ludy_kernel.audit_event a
     WHERE a.org_id = v_org AND a.command = 'kernel.personal_data.notify' AND a.outcome = 'ok'
       AND a.occurred_at <= pg_catalog.now() - interval '24 hours'
       AND pg_catalog.jsonb_typeof(a.detail) = 'object' AND a.detail ->> 'key' = v_key
  ),
  filter_found AS (
    SELECT flt.id, flt.revision, flt.owner_user_id AS author,
           EXISTS (SELECT 1 FROM told
                    WHERE pg_catalog.jsonb_typeof(told.detail -> 'todo_filters') = 'array'
                      AND (told.detail -> 'todo_filters') ? (flt.id::text || ':' || flt.revision::text)
                      AND ludy_notes.private_notice_told(v_org, flt.owner_user_id, told.actor_id, told.detail ->> 'event')) AS named
      FROM ludy_notes.todo_filter flt
     WHERE flt.org_id = v_org
       AND (ludy_kernel.text_mentions(flt.name, p_kind, p_value)
            OR ludy_kernel.text_mentions(flt.criteria ->> 'query', p_kind, p_value)
            OR EXISTS (
              SELECT 1
                FROM pg_catalog.jsonb_array_elements_text(
                  CASE WHEN pg_catalog.jsonb_typeof(flt.criteria -> 'tags') = 'array'
                       THEN flt.criteria -> 'tags'
                       ELSE '[]'::jsonb
                  END
                ) AS tg(val)
               WHERE ludy_kernel.text_mentions(tg.val, p_kind, p_value)
            ))
  ),
  filter_gone AS (
    DELETE FROM ludy_notes.todo_filter flt USING filter_found f
     WHERE flt.org_id = v_org AND flt.id = f.id AND flt.revision = f.revision AND f.named
    RETURNING flt.id, f.author
  ),
  filter_counted AS (
    SELECT g.author, g.id, 'todo'::text AS kind, true AS gone FROM filter_gone g
    UNION ALL SELECT f.author, f.id, 'todo', false FROM filter_found f WHERE NOT EXISTS (SELECT 1 FROM filter_gone g WHERE g.id = f.id)
  )
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'author', c.author, 'id', c.id, 'kind', c.kind, 'gone', c.gone
  )), '[]'::jsonb)
    INTO v_filters
    FROM filter_counted c;

  WITH told AS (
    SELECT a.detail, a.actor_id FROM ludy_kernel.audit_event a
     WHERE a.org_id = v_org AND a.command = 'kernel.personal_data.notify' AND a.outcome = 'ok'
       AND a.occurred_at <= pg_catalog.now() - interval '24 hours'
       AND pg_catalog.jsonb_typeof(a.detail) = 'object' AND a.detail ->> 'key' = v_key
  ),
  notebook_found AS (
    SELECT b.id, b.revision, b.author_user_id AS author,
           EXISTS (SELECT 1 FROM told
                    WHERE pg_catalog.jsonb_typeof(told.detail -> 'notebooks') = 'array'
                      AND (told.detail -> 'notebooks') ? (b.id::text || ':' || b.revision::text)
                      AND ludy_notes.private_notice_told(v_org, b.author_user_id, told.actor_id, told.detail ->> 'event')) AS named
      FROM ludy_notes.notebook b
     WHERE b.org_id = v_org AND b.visibility = 'private'
       AND (ludy_kernel.text_mentions(b.name, p_kind, p_value)
            OR ludy_kernel.text_mentions(b.stack_name, p_kind, p_value))
  ),
  notebook_gone AS (
    DELETE FROM ludy_notes.notebook b USING notebook_found f
     WHERE b.org_id = v_org AND b.id = f.id AND b.revision = f.revision AND f.named
    RETURNING b.id, f.author
  ),
  notebook_counted AS (
    SELECT g.author, g.id, 'note'::text AS kind, true AS gone FROM notebook_gone g
    UNION ALL SELECT f.author, f.id, 'note', false FROM notebook_found f WHERE NOT EXISTS (SELECT 1 FROM notebook_gone g WHERE g.id = f.id)
  )
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'author', c.author, 'id', c.id, 'kind', c.kind, 'gone', c.gone
  )), '[]'::jsonb)
    INTO v_notebooks
    FROM notebook_counted c;

  v_items := v_items || v_attachments || v_templates || v_lists || v_filters || v_notebooks;

  RETURN QUERY
    SELECT c.author,
           pg_catalog.count(*) FILTER (WHERE c.kind = 'note' AND c.gone),
           pg_catalog.count(*) FILTER (WHERE c.kind = 'todo' AND c.gone),
           pg_catalog.count(*) FILTER (WHERE c.kind = 'note' AND NOT c.gone),
           pg_catalog.count(*) FILTER (WHERE c.kind = 'todo' AND NOT c.gone),
           COALESCE(pg_catalog.array_agg(c.id ORDER BY c.id) FILTER (WHERE c.kind = 'note' AND c.gone), '{}'::uuid[]),
           COALESCE(pg_catalog.array_agg(c.id ORDER BY c.id) FILTER (WHERE c.kind = 'todo' AND c.gone), '{}'::uuid[])
      FROM pg_catalog.jsonb_to_recordset(v_items) AS c(author uuid, id uuid, kind text, gone boolean)
     GROUP BY c.author
     ORDER BY c.author;
END $$;
REVOKE ALL ON FUNCTION ludy_notes.private_erase(text, text) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.private_erase(text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.private_erase(text, text) TO ludy_tenant;
