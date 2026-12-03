-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Projects (issue #6107): the Client Portal's public view never shows a meeting-derived task under the meeting's own title. Idempotent; applied files stay untouched.
--
-- ludy_projects.portal_link_view (20270411130000) showed COALESCE(portal_task.client_title, task.title). A task made from a meeting action item or from a meeting source has a meetings.* source_ref and
-- a title written from what was said in a meeting whose audience is not the client's; a member who added it to a portal without a client title therefore showed it to the external client, and nothing
-- re-checked the meeting's visibility or its redaction. The function is restated with two changes and nothing else:
--   * for a task whose source_ref type starts with 'meetings.' (or whose `via`, kept by an occurrence of a recurring series that copied such a task, does) the title is the client title only, never the task's own;
--   * such a task with no client title is left out of the page (no placeholder, no leak). The projects.portal.task.add and update commands now ask for a client title for such a task, so a row without one
--     is only one added before this rule or one whose title the owner cleared through the table.
-- The signature, the owner (definer), the search_path, the revokes and the grant are those of the original; the rest of the body is copied verbatim.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_projects.portal_link_view(p_token_hash text)
RETURNS TABLE (page jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_link ludy_projects.portal_link;
  v_org_name text;
  v_project_visibility text;
  v_project_owner uuid;
  v_creator_role text;
  v_creator_whole_org boolean;
  v_tasks jsonb;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_projects.portal_link l
  WHERE l.token_hash = p_token_hash;

  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= pg_catalog.now() THEN
    RETURN;
  END IF;

  SELECT t.name INTO v_org_name
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT p.visibility, p.owner_user_id
  INTO v_project_visibility, v_project_owner
  FROM ludy_projects.project p
  WHERE p.org_id = v_link.org_id
    AND p.id = v_link.project_id
    AND p.is_template = false;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  WHERE tm.org_id = v_link.org_id
    AND tm.user_id = v_link.created_by;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  v_creator_whole_org := (
    v_creator_role IN ('owner', 'admin')
    OR NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.role_assignment ra
      WHERE ra.org_id = v_link.org_id
        AND ra.user_id = v_link.created_by
    )
    OR EXISTS (
      SELECT 1
      FROM ludy_kernel.role_assignment ra
      WHERE ra.org_id = v_link.org_id
        AND ra.user_id = v_link.created_by
        AND ra.legal_entity_id IS NULL
    )
  );

  IF v_project_visibility <> 'org'
     AND v_creator_role NOT IN ('owner', 'admin')
     AND v_project_owner IS DISTINCT FROM v_link.created_by
     AND NOT EXISTS (
       SELECT 1
       FROM ludy_projects.project_member pm
       WHERE pm.org_id = v_link.org_id
         AND pm.project_id = v_link.project_id
         AND pm.user_id = v_link.created_by
     ) THEN
    RETURN;
  END IF;

  IF v_link.allowed_emails IS NOT NULL AND pg_catalog.cardinality(v_link.allowed_emails) > 0 THEN
    RETURN QUERY SELECT pg_catalog.jsonb_build_object(
      'requiresEmailOtp', true,
      'org', pg_catalog.left(v_org_name, 200),
      'brand', NULL::jsonb,
      'expiresAt', pg_catalog.to_char(v_link.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    );
    RETURN;
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', r.id,
        'title', r.title,
        'summary', r.summary,
        'status', r.status,
        'due', r.due
      )
      ORDER BY r.sort_order ASC, r.created_at ASC, r.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_tasks
  FROM (
    SELECT
      pt.id,
      -- A task made from a meeting (a meetings.* source_ref) is shown only under the title the member wrote for the client; the meeting's own wording never reaches the public page (#6107).
      CASE
        WHEN pg_catalog.jsonb_typeof(t.source_ref) = 'object'
         AND (pg_catalog.left(t.source_ref ->> 'type', 9) = 'meetings.' OR pg_catalog.left(t.source_ref ->> 'via', 9) = 'meetings.')
          THEN pt.client_title
        ELSE COALESCE(pt.client_title, t.title)
      END AS title,
      pt.client_summary AS summary,
      t.status,
      CASE
        WHEN v_link.show_due_date AND t.due IS NOT NULL
          THEN pg_catalog.to_char(t.due AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL
      END AS due,
      pt.sort_order,
      pt.created_at
    FROM ludy_projects.portal_task pt
    JOIN ludy_projects.project_task pjt
      ON pjt.org_id = pt.org_id
     AND pjt.project_id = pt.project_id
     AND pjt.task_id = pt.task_id
    JOIN ludy_kernel.task t
      ON t.org_id = pt.org_id
     AND t.id = pt.task_id
    WHERE pt.org_id = v_link.org_id
      AND pt.portal_link_id = v_link.id
      AND pt.project_id = v_link.project_id
      -- A meeting-derived task with no client title (added before this rule, or its title cleared) is left out rather than shown under a title it must not have.
      AND (
        pt.client_title IS NOT NULL
        OR pg_catalog.jsonb_typeof(t.source_ref) IS DISTINCT FROM 'object'
        OR (pg_catalog.left(t.source_ref ->> 'type', 9) IS DISTINCT FROM 'meetings.' AND pg_catalog.left(t.source_ref ->> 'via', 9) IS DISTINCT FROM 'meetings.')
      )
      AND (
        t.legal_entity_id IS NULL
        OR v_creator_whole_org
        OR EXISTS (
          SELECT 1
          FROM ludy_kernel.role_assignment ra
          WHERE ra.org_id = v_link.org_id
            AND ra.user_id = v_link.created_by
            AND ra.legal_entity_id = t.legal_entity_id
        )
      )
    ORDER BY pt.sort_order ASC, pt.created_at ASC, pt.id ASC
    LIMIT 200
  ) r;

  RETURN QUERY SELECT pg_catalog.jsonb_build_object(
    'requiresEmailOtp', false,
    'org', pg_catalog.left(v_org_name, 200),
    'brand', NULL::jsonb,
    'portalLabel', v_link.label,
    'expiresAt', pg_catalog.to_char(v_link.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'showDueDate', v_link.show_due_date,
    'allowClientFeedback', v_link.allow_client_feedback,
    'tasks', v_tasks
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.portal_link_view(text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.portal_link_view(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.portal_link_view(text) TO ludy_app;
