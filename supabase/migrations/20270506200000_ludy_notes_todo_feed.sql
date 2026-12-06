-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 14A Slice 3 (#6752, Refs #6748, ADR-0067): per-member revocable RFC 5545 (.ics / webcal://)
-- subscription feed for personal to-dos, privacy-by-default (include_titles = false), author-only RLS,
-- public_page_org + todo_feed_events definers, worker-only revocation definer, member_items_purge / former_members_due
-- cleanup, and notes-todo-feed-revoke queue.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_notes.todo_feed (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  owner_user_id uuid NOT NULL,
  token_sha256 text NOT NULL CONSTRAINT todo_feed_token_format CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  include_titles boolean NOT NULL DEFAULT false,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT todo_feed_token_uq UNIQUE (token_sha256)
);

CREATE INDEX IF NOT EXISTS todo_feed_owner_idx
  ON ludy_notes.todo_feed (org_id, owner_user_id)
  WHERE revoked_at IS NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_notes.todo_feed');
REVOKE UPDATE, DELETE ON ludy_notes.todo_feed FROM ludy_tenant;
GRANT UPDATE (include_titles, revoked_at, updated_at) ON ludy_notes.todo_feed TO ludy_tenant;

DROP POLICY IF EXISTS todo_feed_read ON ludy_notes.todo_feed;
CREATE POLICY todo_feed_read ON ludy_notes.todo_feed AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (owner_user_id = (SELECT ludy_kernel.ctx_user_id()));

DROP POLICY IF EXISTS todo_feed_insert ON ludy_notes.todo_feed;
CREATE POLICY todo_feed_insert ON ludy_notes.todo_feed AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (owner_user_id = (SELECT ludy_kernel.ctx_user_id()));

DROP POLICY IF EXISTS todo_feed_update ON ludy_notes.todo_feed;
CREATE POLICY todo_feed_update ON ludy_notes.todo_feed AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (owner_user_id = (SELECT ludy_kernel.ctx_user_id()))
  WITH CHECK (owner_user_id = (SELECT ludy_kernel.ctx_user_id()));

-- Public page org resolver for Notes public feeds on GET /cal/:file (ADR-0053 + ADR-0067).
CREATE OR REPLACE FUNCTION ludy_notes.public_page_org(p_kind text, p_key text)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid;
BEGIN
  IF p_kind = 'todo_feed' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) <> 43 OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_notes.todo_feed f
    JOIN ludy_kernel.tenant t
      ON t.org_id = f.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'notes')
    WHERE f.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex')
      AND f.revoked_at IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        JOIN ludy_kernel.user_account u ON u.id = m.user_id
        WHERE m.org_id = f.org_id
          AND m.user_id = f.owner_user_id
          AND m.role IN ('owner', 'admin', 'member')
          AND u.disabled_at IS NULL
      );
    RETURN v_org;
  ELSE
    RAISE EXCEPTION 'unknown notes public page kind' USING ERRCODE = '22023';
  END IF;
END $$;

REVOKE ALL ON FUNCTION ludy_notes.public_page_org(text, text) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.public_page_org(text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.public_page_org(text, text) TO ludy_app;

-- Per-member personal to-do ICS feed events (ADR-0037 + ADR-0067 D-3):
-- - Gates on active tenant, ludy_kernel.org_app_on(t.org_id, 'notes'), non-revoked token, active writer role, and non-disabled account.
-- - Returns only open, non-deleted to-dos with due_on within [-31 days, +91 days] (up to 1000).
-- - Returns title = NULL when include_titles is false so private task text never leaves PostgreSQL.
CREATE OR REPLACE FUNCTION ludy_notes.todo_feed_events(p_token text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_feed ludy_notes.todo_feed;
  v_tenant ludy_kernel.tenant;
BEGIN
  IF p_token IS NULL OR pg_catalog.length(p_token) <> 43 OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;
  SELECT f.* INTO v_feed
  FROM ludy_notes.todo_feed f
  WHERE f.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex');
  IF v_feed.id IS NULL OR v_feed.revoked_at IS NOT NULL THEN
    RETURN NULL;
  END IF;
  SELECT t.* INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_feed.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'notes');
  IF v_tenant.org_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant_member m
    JOIN ludy_kernel.user_account u ON u.id = m.user_id
    WHERE m.org_id = v_feed.org_id
      AND m.user_id = v_feed.owner_user_id
      AND m.role IN ('owner', 'admin', 'member')
      AND u.disabled_at IS NULL
  ) THEN
    RETURN NULL;
  END IF;
  RETURN (
    WITH e AS (
      SELECT
        t.id,
        pg_catalog.to_char(t.due_on, 'YYYY-MM-DD') AS due_on_str,
        t.due_at,
        t.duration_minutes,
        t.revision,
        CASE WHEN v_feed.include_titles THEN t.title ELSE NULL END AS title
      FROM ludy_notes.todo t
      WHERE t.org_id = v_feed.org_id
        AND t.owner_user_id = v_feed.owner_user_id
        AND t.status = 'open'
        AND t.deleted_at IS NULL
        AND t.due_on IS NOT NULL
        AND t.due_on >= ((pg_catalog.now() AT TIME ZONE 'UTC')::date - 31)
        AND t.due_on <= ((pg_catalog.now() AT TIME ZONE 'UTC')::date + 91)
      ORDER BY t.due_on, t.due_at NULLS FIRST, t.id
      LIMIT 1000
    )
    SELECT pg_catalog.jsonb_build_object(
      'slug', v_tenant.slug,
      'name', v_tenant.name,
      'includeTitles', v_feed.include_titles,
      'events', coalesce((
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'id', e.id,
          'dueOn', e.due_on_str,
          'dueAt', e.due_at,
          'durationMinutes', e.duration_minutes,
          'revision', e.revision,
          'title', e.title
        ) ORDER BY e.due_on_str, e.due_at NULLS FIRST, e.id)
        FROM e
      ), '[]'::jsonb)
    )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_notes.todo_feed_events(text) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.todo_feed_events(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.todo_feed_events(text) TO ludy_app;

-- Worker-only immediate revocation definer for member removal / viewer downgrade, preserving AUTHOR_ONLY RLS.
CREATE OR REPLACE FUNCTION ludy_notes.todo_feed_revoke_for_member(
  p_user uuid,
  p_before timestamptz,
  p_revoked_at timestamptz DEFAULT pg_catalog.now()
)
RETURNS uuid[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_ids uuid[];
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'NOTES_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'NOTES_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  WITH revoked AS (
    UPDATE ludy_notes.todo_feed f
       SET revoked_at = COALESCE(p_revoked_at, pg_catalog.now()),
           updated_at = COALESCE(p_revoked_at, pg_catalog.now())
     WHERE f.org_id = v_org
       AND f.owner_user_id = p_user
       AND f.revoked_at IS NULL
       AND f.created_at < p_before
    RETURNING f.id
  )
  SELECT COALESCE(pg_catalog.array_agg(r.id ORDER BY r.id), ARRAY[]::uuid[]) INTO v_ids FROM revoked r;
  RETURN v_ids;
END $$;

REVOKE ALL ON FUNCTION ludy_notes.todo_feed_revoke_for_member(uuid, timestamptz, timestamptz) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.todo_feed_revoke_for_member(uuid, timestamptz, timestamptz) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.todo_feed_revoke_for_member(uuid, timestamptz, timestamptz) TO ludy_worker;

-- Extend former_members_due and member_items_purge from 20270126210000_crove_notes_templates_versions.sql to include todo_feed.
CREATE OR REPLACE FUNCTION ludy_notes.former_members_due(p_limit integer)
RETURNS TABLE (org_id uuid, user_id uuid, recorded boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'NOTES_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT f.org_id, f.user_id, f.recorded FROM (
      SELECT d.org_id, d.user_id, EXISTS (
          SELECT 1 FROM ludy_kernel.audit_event a
          WHERE a.org_id = d.org_id AND a.command = 'kernel.member.remove' AND a.outcome = 'ok' AND a.target_id = d.user_id
        ) AS recorded
      FROM (
          SELECT n.org_id, n.author_user_id AS user_id FROM ludy_notes.note n WHERE n.visibility = 'private'
          UNION
          SELECT b.org_id, b.author_user_id FROM ludy_notes.notebook b WHERE b.visibility = 'private'
          UNION
          SELECT tpl.org_id, tpl.author_user_id FROM ludy_notes.note_template tpl WHERE tpl.visibility = 'private'
          UNION
          SELECT t.org_id, t.owner_user_id FROM ludy_notes.todo t
          UNION
          SELECT l.org_id, l.owner_user_id FROM ludy_notes.todo_list l
          UNION
          SELECT tf.org_id, tf.owner_user_id FROM ludy_notes.todo_feed tf
        ) AS d
      WHERE NOT EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = d.org_id AND m.user_id = d.user_id)
        AND NOT EXISTS (
          SELECT 1 FROM ludy_kernel.audit_event a
          WHERE a.org_id = d.org_id AND a.occurred_at > pg_catalog.now() - interval '30 days'
            AND a.command = 'kernel.member.remove' AND a.outcome = 'ok' AND a.target_id = d.user_id)) AS f
    ORDER BY f.recorded DESC, f.org_id, f.user_id LIMIT LEAST(GREATEST(p_limit, 1), 1000);
END $$;
REVOKE ALL ON FUNCTION ludy_notes.former_members_due(integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_notes.former_members_due(integer) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_notes.member_items_purge(p_user uuid)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_n bigint;
  v_b bigint;
  v_tpl bigint;
  v_t bigint;
  v_l bigint;
  v_f bigint;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'NOTES_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'NOTES_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  PERFORM ludy_kernel.membership_lock(v_org, p_user);
  IF EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org AND m.user_id = p_user) THEN
    RETURN 0;
  END IF;
  IF EXISTS (
    SELECT 1 FROM ludy_kernel.audit_event a
    WHERE a.org_id = v_org AND a.occurred_at > pg_catalog.now() - interval '30 days'
      AND a.command = 'kernel.member.remove' AND a.outcome = 'ok' AND a.target_id = p_user
  ) THEN
    RETURN 0;
  END IF;
  DELETE FROM ludy_notes.todo_feed tf WHERE tf.org_id = v_org AND tf.owner_user_id = p_user;
  GET DIAGNOSTICS v_f = ROW_COUNT;
  DELETE FROM ludy_notes.todo t WHERE t.org_id = v_org AND t.owner_user_id = p_user;
  GET DIAGNOSTICS v_t = ROW_COUNT;
  DELETE FROM ludy_notes.todo_list l WHERE l.org_id = v_org AND l.owner_user_id = p_user;
  GET DIAGNOSTICS v_l = ROW_COUNT;
  DELETE FROM ludy_notes.note n WHERE n.org_id = v_org AND n.author_user_id = p_user AND n.visibility = 'private';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  DELETE FROM ludy_notes.notebook b WHERE b.org_id = v_org AND b.author_user_id = p_user AND b.visibility = 'private';
  GET DIAGNOSTICS v_b = ROW_COUNT;
  DELETE FROM ludy_notes.note_template tpl WHERE tpl.org_id = v_org AND tpl.author_user_id = p_user AND tpl.visibility = 'private';
  GET DIAGNOSTICS v_tpl = ROW_COUNT;
  RETURN v_n + v_b + v_tpl + v_t + v_l + v_f;
END $$;
REVOKE ALL ON FUNCTION ludy_notes.member_items_purge(uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_notes.member_items_purge(uuid) TO ludy_worker;

-- Immediate worker revocation queue for personal to-do ICS feeds on member exit or viewer downgrade.
SELECT ludy_jobs.create_queue('notes-todo-feed-revoke', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
