-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Projects (issue #6123, follow-up of #6107 and #6121): two gaps in the Client Portal's meeting-title rule. Idempotent; applied files stay untouched.
--
-- 1) Recurring occurrences made before #6121 carry no `via` (the meeting type of their series origin), so the portal still showed their own title. An occurrence's source_ref is
--    {type: 'projects.recurring', id: <the task it was copied from>}: recurring.ts copies from the series' root task, so a series is a star (every occurrence names the root) and the walk below is one hop; a chain (an
--    occurrence copied from an earlier occurrence) is followed to its origin as well. A read-time walk would have to run for every recurring task on every public page view (a non-meeting series is proven
--    non-meeting only by looking at its origin, for every recurring task, in a definer anyone with the link reaches), so the existing unmarked occurrences of a series with a meeting origin are stamped once here with the same `via` code now
--    writes. A meeting origin is a meetings.* task, an occurrence already marked with a meetings.* via, or a task made from a roadmap item that a meeting signal supports (an org-scoped roadmap_signal row of
--    source type meetings.meeting; recurring.ts stamps the same via on new occurrences of such a task). The task table has no index on source_ref ->> 'id', so a walk down from the origins would rescan the
--    occurrences once per level (depth times occurrences). The walk therefore goes UP from its tails (an unmarked occurrence that no other unmarked occurrence names as its predecessor), once per
--    series: every step is a primary-key lookup of one task, the path of each tail is visited once, and the cost is the number of occurrences times a log factor (a series that forks is walked once per tail). The
--    origin found at the top of a path decides the via of every unmarked occurrence on it. There is no depth cap: the walk is a recursive UNION, which drops a repeated row, so a loop terminates (and a loop with no
--    tail is never entered). Every hop joins on org_id, so a chain never leaves its organization; a source_ref that is not an object is never read. Only `source_ref.via` is added (the rest of source_ref is
--    kept). An occurrence whose predecessor was deleted cannot be traced and stays unmarked (an accepted limit, written in docs/plan/projects-client-portal.md). The task trigger
--    ludy_kernel.task_before_update runs on every UPDATE: it sets updated_at := now() on the rows the backfill stamps and normalizes done_at and completed_by on a row that breaks its invariants (a row that
--    does not is unchanged in those columns); revision only moves with title, description, checklist, assignee, due or status. Only rows that change are touched, and running it again changes nothing. This
--    migration should run after the #6121 code is live (so no new unmarked occurrence of a meeting task appears after it); it is idempotent, so it can be run again after the deploy.
-- 2) A task made from a roadmap item (source_ref type projects.roadmap_item) that a meeting signal supports (a roadmap_signal row of source_type meetings.meeting for that item) is treated like a meeting task: the portal
--    shows it only under a client title. portal_link_view is restated from 20270412060000 with that one more condition (computed once per row in a lateral subquery) and nothing else; the signature, owner (definer),
--    search_path, revokes and grant are those of the original.
SET LOCAL lock_timeout = '2s';

-- migration-lint: cross-module #6123 stamps `via` on the source_ref of existing recurring occurrences (the portal's meeting-title rule reads it); the data is the task row's own, no schema change
WITH RECURSIVE occurrence AS MATERIALIZED (
  -- Occurrences that carry no `via` yet, with the id of the task each was copied from.
  SELECT t.org_id, t.id,
    CASE
      WHEN t.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (t.source_ref ->> 'id')::uuid
    END AS predecessor_id
  FROM ludy_kernel.task t
  WHERE pg_catalog.jsonb_typeof(t.source_ref) = 'object'
    AND t.source_ref ->> 'type' = 'projects.recurring'
    AND NOT (t.source_ref ? 'via')
), tail AS (
  SELECT o.org_id, o.id
  FROM occurrence o
  WHERE NOT EXISTS (SELECT 1 FROM occurrence c WHERE c.org_id = o.org_id AND c.predecessor_id = o.id)
), walk AS (
  -- Up the chain from each tail: one row per task on the path (the tail, each predecessor, and the first task that is not an unmarked occurrence).
  SELECT t.id AS tail_id, t.org_id, t.id AS cur_id
  FROM tail t
  UNION
  SELECT w.tail_id, w.org_id, (c.source_ref ->> 'id')::uuid
  FROM walk w
  JOIN ludy_kernel.task c ON c.org_id = w.org_id AND c.id = w.cur_id
  WHERE pg_catalog.jsonb_typeof(c.source_ref) = 'object'
    AND c.source_ref ->> 'type' = 'projects.recurring'
    AND NOT (c.source_ref ? 'via')
    AND c.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
), top AS (
  -- The task at the top of each path, when it carries a meeting type: a meetings.* task, an occurrence already marked with a meetings.* via, or a task made from a roadmap item a meeting signal supports.
  SELECT w.tail_id, w.org_id,
    CASE
      WHEN pg_catalog.left(e.source_ref ->> 'type', 9) = 'meetings.' THEN e.source_ref ->> 'type'
      WHEN pg_catalog.left(e.source_ref ->> 'via', 9) = 'meetings.' THEN e.source_ref ->> 'via'
      ELSE 'meetings.meeting'
    END AS meeting_type
  FROM walk w
  JOIN ludy_kernel.task e ON e.org_id = w.org_id AND e.id = w.cur_id
  WHERE pg_catalog.jsonb_typeof(e.source_ref) = 'object'
    AND NOT (e.source_ref ->> 'type' = 'projects.recurring' AND NOT (e.source_ref ? 'via'))
    AND (
      pg_catalog.left(e.source_ref ->> 'type', 9) = 'meetings.'
      OR pg_catalog.left(e.source_ref ->> 'via', 9) = 'meetings.'
      OR (
        e.source_ref ->> 'type' = 'projects.roadmap_item'
        AND e.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND EXISTS (
          SELECT 1 FROM ludy_projects.roadmap_signal rs
          WHERE rs.org_id = e.org_id
            AND rs.roadmap_item_id = CASE
              WHEN e.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (e.source_ref ->> 'id')::uuid
            END
            AND rs.source_type = 'meetings.meeting'
        )
      )
    )
), stamped AS (
  SELECT DISTINCT o.org_id, o.id, p.meeting_type
  FROM walk w
  JOIN top p ON p.tail_id = w.tail_id AND p.org_id = w.org_id
  JOIN occurrence o ON o.org_id = w.org_id AND o.id = w.cur_id
)
UPDATE ludy_kernel.task t
SET source_ref = t.source_ref || pg_catalog.jsonb_build_object('via', s.meeting_type)
FROM stamped s
WHERE t.org_id = s.org_id
  AND t.id = s.id
  AND NOT (t.source_ref ? 'via');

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
        WHEN m.from_meeting THEN pt.client_title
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
    -- Whether the task came from a meeting (#6107, #6123): a meetings.* type, or `via` for an occurrence of a recurring series of one (the earlier occurrences are stamped by the backfill above), or a task made
    -- from a roadmap item that a meeting signal supports (its provenance is the item's signal rows).
    CROSS JOIN LATERAL (
      SELECT COALESCE((
        pg_catalog.jsonb_typeof(t.source_ref) = 'object'
        AND (
          pg_catalog.left(t.source_ref ->> 'type', 9) = 'meetings.'
          OR pg_catalog.left(t.source_ref ->> 'via', 9) = 'meetings.'
          OR (
            t.source_ref ->> 'type' = 'projects.roadmap_item'
            AND EXISTS (
              SELECT 1
              FROM ludy_projects.roadmap_signal rs
              WHERE rs.org_id = t.org_id
                AND rs.roadmap_item_id = CASE
                  WHEN t.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (t.source_ref ->> 'id')::uuid
                END
                AND rs.source_type = 'meetings.meeting'
            )
          )
        )
      ), false) AS from_meeting
    ) m
    WHERE pt.org_id = v_link.org_id
      AND pt.portal_link_id = v_link.id
      AND pt.project_id = v_link.project_id
      -- A meeting-derived task with no client title (added before this rule, or its title cleared) is left out rather than shown under a title it must not have.
      AND (pt.client_title IS NOT NULL OR NOT m.from_meeting)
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
