-- SPDX-License-Identifier: AGPL-3.0-only
-- Narrow SECURITY DEFINER boolean helper so avatar reclamation preserves legacy note/to-do links
-- (including private notes, private to-dos, and shared notes invisible to viewers or limited-LE members)
-- before deleting a superseded user_avatar row from ludy_kernel.file (#14406 item 1).
-- link_file_fk uses ON DELETE CASCADE, which bypasses RLS on DELETE; this helper checks only whether
-- any ludy_notes.link row references the caller's own un-erased user_avatar row, returning boolean only.
-- Uses existing index link_file_idx (org_id, file_id). Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_notes.file_has_link(p_file_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_actor text := ludy_kernel.ctx_actor_type();
BEGIN
  IF v_org IS NULL OR v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RAISE EXCEPTION 'NOTES_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = v_org
       AND m.user_id = v_user
  ) THEN
    RAISE EXCEPTION 'NOTES_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  -- Fail closed (TRUE) on NULL so an accidental NULL never triggers deletion.
  IF p_file_id IS NULL THEN
    RETURN TRUE;
  END IF;

  -- Restrict probing strictly to the caller's own un-erased user_avatar file row.
  IF NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.file f
     WHERE f.org_id = v_org
       AND f.id = p_file_id
       AND f.source = 'user_avatar'
       AND f.created_by = v_user
       AND f.erased_at IS NULL
  ) THEN
    RAISE EXCEPTION 'NOTES_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  RETURN EXISTS (
    SELECT 1
      FROM ludy_notes.link l
     WHERE l.org_id = v_org
       AND l.file_id = p_file_id
  );
END $$;

REVOKE ALL ON FUNCTION ludy_notes.file_has_link(uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
      FROM pg_catalog.pg_roles
     WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
        OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_notes.file_has_link(uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION ludy_notes.file_has_link(uuid)
  TO ludy_tenant;
