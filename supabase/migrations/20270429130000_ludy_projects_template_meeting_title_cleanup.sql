-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Projects (issue #6163, follow-up of #6121 and #6123): clean up custom project templates saved before #6121 that still hold a meeting-derived task title, and stamp pre-cleanup tasks instantiated from them. Idempotent; applied files stay untouched.
--
-- Projects PO decisions recorded for #6163:
-- 1) Drop matching meeting-derived steps from existing pre-#6121 custom template snapshots (`ludy_projects.project.template_tasks`), rather than only flagging owners or keeping meeting wording in org-wide templates.
--    Project templates are readable across the entire organization (`projects.template.list`, including viewers who were not attendees of attendees-only meetings), so keeping meeting-derived task titles in `template_tasks`
--    would expose internal meeting wording even with a provenance flag. Keeping `#6121`'s exclusion at save time (extended in `modules/projects/src/templates.ts` to also exclude `projects.roadmap_item` tasks supported by
--    `meetings.meeting` signals) ensures no new template snapshot holds meeting-derived wording and `template_tasks` needs no provenance marker or schema change.
-- 2) Pre-cleanup tasks already instantiated before #6163 from an affected pre-#6121 template (`source_ref` `{type: 'projects.project', id: <template>}`) whose title matches a meeting-derived task in that template's source project
--    (resolved from `ludy_kernel.audit_event` for `projects.template.create`) receive `source_ref.via` (plus any unmarked `projects.recurring` occurrences descending from them), so `portal_link_view`, `portal_link_open`,
--    `projects.portal.task.add/update`, `projects.portal.link.list`, and `projects.portal.status_draft_source` require a `client_title` without deleting user project tasks.
-- 3) Accepted limits (documented in `docs/plan/projects-client-portal.md`):
--    - Custom templates have no dedicated `source_project_id` column; source projects are resolved via `ludy_kernel.audit_event` (`command = 'projects.template.create'`, `outcome = 'ok'`). If that audit row is missing, the source
--      project or meeting task was deleted before cleanup, or the template step was entered manually (`tasks: [...]`), no provenance link exists; the Client Portal share-time confirmation preview (#6123 Case 3) guards those cases.
--    - Multi-hop templates (`project -> template -> project -> template -> project`) stamp pre-cleanup tasks and their recurring descendants iteratively in a bounded loop first, then scrub matching template snapshots once after stamping finishes.
--    - Only rows that actually change are updated (`updated_at` moves only when `via` is added or at least one step is dropped); re-running this migration touches zero rows.
-- 4) Execution recording: emits a `RAISE NOTICE` summary with integer counts only (no PII or task titles).

SET LOCAL lock_timeout = '2s';

DO $$
DECLARE
  v_round integer := 0;
  v_round_stamped integer := 0;
  v_round_recurring integer := 0;
  v_total_stamped integer := 0;
  v_total_recurring integer := 0;
  v_total_cleaned integer := 0;
  v_total_removed integer := 0;
BEGIN
  LOOP
    v_round := v_round + 1;
    EXIT WHEN v_round > 20;

    -- 1) Before scrubbing template snapshots, stamp `source_ref.via` on existing tasks already instantiated from an affected pre-#6121 template whose title matches both a step still in that template's snapshot and a meeting-derived task in that template's source project.
    -- migration-lint: cross-module #6163 stamps `via` on pre-cleanup tasks instantiated from pre-#6121 templates matching meeting-derived tasks in the template's source project (no schema change)
    WITH template_sources AS (
      SELECT DISTINCT
             a.org_id,
             CASE
               WHEN pg_catalog.jsonb_typeof(a.detail) = 'object'
                AND pg_catalog.lower(a.detail ->> 'templateId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                 THEN (pg_catalog.lower(a.detail ->> 'templateId'))::uuid
             END AS template_id,
             CASE
               WHEN pg_catalog.jsonb_typeof(a.detail) = 'object'
                AND pg_catalog.lower(a.detail ->> 'sourceProjectId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                 THEN (pg_catalog.lower(a.detail ->> 'sourceProjectId'))::uuid
             END AS source_project_id
        FROM ludy_kernel.audit_event a
       WHERE a.command = 'projects.template.create'
         AND a.outcome = 'ok'
         AND pg_catalog.jsonb_typeof(a.detail) = 'object'
         AND pg_catalog.lower(a.detail ->> 'templateId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         AND pg_catalog.lower(a.detail ->> 'sourceProjectId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    ),
    meeting_titles AS (
      SELECT src_pt.org_id,
             src_pt.project_id,
             pg_catalog.left(pg_catalog.btrim(src_t.title), 300) AS normalized_title,
             pg_catalog.min(
               CASE
                 WHEN pg_catalog.left(src_t.source_ref ->> 'type', 9) = 'meetings.' THEN src_t.source_ref ->> 'type'
                 WHEN pg_catalog.left(src_t.source_ref ->> 'via', 9) = 'meetings.' THEN src_t.source_ref ->> 'via'
                 ELSE 'meetings.meeting'
               END
             ) AS meeting_type
        FROM (
          SELECT DISTINCT org_id, source_project_id
            FROM template_sources
        ) ts
        JOIN ludy_projects.project_task src_pt
          ON src_pt.org_id = ts.org_id
         AND src_pt.project_id = ts.source_project_id
        JOIN ludy_kernel.task src_t
          ON src_t.org_id = src_pt.org_id
         AND src_t.id = src_pt.task_id
       WHERE pg_catalog.btrim(src_t.title) <> ''
         AND pg_catalog.btrim(src_t.title) <> '[đã xóa]'
         AND pg_catalog.jsonb_typeof(src_t.source_ref) = 'object'
         AND (
           pg_catalog.left(src_t.source_ref ->> 'type', 9) = 'meetings.'
           OR pg_catalog.left(src_t.source_ref ->> 'via', 9) = 'meetings.'
           OR (
             src_t.source_ref ->> 'type' = 'projects.roadmap_item'
             AND EXISTS (
               WITH RECURSIVE chain(item_id) AS (
                 SELECT CASE
                   WHEN pg_catalog.lower(src_t.source_ref ->> 'id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                     THEN (pg_catalog.lower(src_t.source_ref ->> 'id'))::uuid
                 END
                 UNION
                 SELECT i.merged_into_item_id
                   FROM chain c
                   JOIN ludy_projects.roadmap_item i
                     ON i.org_id = src_t.org_id
                    AND i.id = c.item_id
                  WHERE i.merged_into_item_id IS NOT NULL
               )
               SELECT 1
                 FROM chain c
                 JOIN ludy_projects.roadmap_signal rs
                   ON rs.org_id = src_t.org_id
                  AND rs.roadmap_item_id = c.item_id
                WHERE rs.source_type = 'meetings.meeting'
             )
           )
         )
       GROUP BY src_pt.org_id, src_pt.project_id, pg_catalog.left(pg_catalog.btrim(src_t.title), 300)
    ),
    template_meeting_titles AS (
      SELECT tpl.org_id,
             tpl.id AS template_id,
             mt.normalized_title,
             pg_catalog.min(mt.meeting_type) AS meeting_type
        FROM ludy_projects.project tpl
        JOIN template_sources ts
          ON ts.org_id = tpl.org_id
         AND ts.template_id = tpl.id
        JOIN meeting_titles mt
          ON mt.org_id = tpl.org_id
         AND mt.project_id = ts.source_project_id
       WHERE tpl.is_template
         AND pg_catalog.jsonb_typeof(tpl.template_tasks) = 'array'
         AND pg_catalog.jsonb_array_length(tpl.template_tasks) > 0
         AND EXISTS (
           SELECT 1
             FROM pg_catalog.jsonb_array_elements(tpl.template_tasks) AS e(item)
            WHERE pg_catalog.jsonb_typeof(e.item -> 'title') = 'string'
              AND pg_catalog.left(pg_catalog.btrim(e.item ->> 'title'), 300) = mt.normalized_title
         )
       GROUP BY tpl.org_id, tpl.id, mt.normalized_title
    )
    UPDATE ludy_kernel.task t
       SET source_ref = t.source_ref || pg_catalog.jsonb_build_object('via', tmt.meeting_type)
      FROM template_meeting_titles tmt
     WHERE t.org_id = tmt.org_id
       AND pg_catalog.jsonb_typeof(t.source_ref) = 'object'
       AND t.source_ref ->> 'type' = 'projects.project'
       AND NOT (t.source_ref ? 'via')
       AND (
         CASE
           WHEN pg_catalog.lower(t.source_ref ->> 'id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
             THEN (pg_catalog.lower(t.source_ref ->> 'id'))::uuid
         END
       ) = tmt.template_id
       AND pg_catalog.left(pg_catalog.btrim(t.title), 300) = tmt.normalized_title;
    GET DIAGNOSTICS v_round_stamped = ROW_COUNT;
    v_total_stamped := v_total_stamped + v_round_stamped;

    -- 2) Propagate `via` to any unmarked recurring occurrences descending from newly stamped template tasks (matching 20270414030000).
    v_round_recurring := 0;
    IF v_round_stamped > 0 THEN
      -- migration-lint: cross-module #6163 propagates `via` to unmarked recurring occurrences of template-instantiated tasks stamped in step 1
      WITH RECURSIVE occurrence AS MATERIALIZED (
        SELECT t.org_id, t.id,
               CASE
                 WHEN pg_catalog.lower(t.source_ref ->> 'id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                   THEN (pg_catalog.lower(t.source_ref ->> 'id'))::uuid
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
        SELECT t.id AS tail_id, t.org_id, t.id AS cur_id
          FROM tail t
        UNION
        SELECT w.tail_id, w.org_id,
               CASE
                 WHEN pg_catalog.lower(c.source_ref ->> 'id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                   THEN (pg_catalog.lower(c.source_ref ->> 'id'))::uuid
               END
          FROM walk w
          JOIN ludy_kernel.task c ON c.org_id = w.org_id AND c.id = w.cur_id
         WHERE pg_catalog.jsonb_typeof(c.source_ref) = 'object'
           AND c.source_ref ->> 'type' = 'projects.recurring'
           AND NOT (c.source_ref ? 'via')
           AND pg_catalog.lower(c.source_ref ->> 'id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      ), top AS (
        SELECT w.tail_id, w.org_id,
               CASE
                 WHEN pg_catalog.left(e.source_ref ->> 'type', 9) = 'meetings.' THEN e.source_ref ->> 'type'
                 WHEN pg_catalog.left(e.source_ref ->> 'via', 9) = 'meetings.' THEN e.source_ref ->> 'via'
               END AS meeting_type
          FROM walk w
          JOIN ludy_kernel.task e ON e.org_id = w.org_id AND e.id = w.cur_id
         WHERE pg_catalog.jsonb_typeof(e.source_ref) = 'object'
           AND NOT (e.source_ref ->> 'type' = 'projects.recurring' AND NOT (e.source_ref ? 'via'))
           AND (
             pg_catalog.left(e.source_ref ->> 'type', 9) = 'meetings.'
             OR pg_catalog.left(e.source_ref ->> 'via', 9) = 'meetings.'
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
      GET DIAGNOSTICS v_round_recurring = ROW_COUNT;
      v_total_recurring := v_total_recurring + v_round_recurring;
    END IF;

    EXIT WHEN v_round_stamped = 0 AND v_round_recurring = 0;
  END LOOP;

  -- 3) After multi-hop task stamping finishes, scrub meeting-derived steps once from custom template snapshots whose step titles match meeting-derived tasks in the template's source project.
  WITH template_sources AS (
    SELECT DISTINCT
           a.org_id,
           CASE
             WHEN pg_catalog.jsonb_typeof(a.detail) = 'object'
              AND pg_catalog.lower(a.detail ->> 'templateId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
               THEN (pg_catalog.lower(a.detail ->> 'templateId'))::uuid
           END AS template_id,
           CASE
             WHEN pg_catalog.jsonb_typeof(a.detail) = 'object'
              AND pg_catalog.lower(a.detail ->> 'sourceProjectId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
               THEN (pg_catalog.lower(a.detail ->> 'sourceProjectId'))::uuid
           END AS source_project_id
      FROM ludy_kernel.audit_event a
     WHERE a.command = 'projects.template.create'
       AND a.outcome = 'ok'
       AND pg_catalog.jsonb_typeof(a.detail) = 'object'
       AND pg_catalog.lower(a.detail ->> 'templateId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       AND pg_catalog.lower(a.detail ->> 'sourceProjectId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ),
  meeting_titles AS (
    SELECT DISTINCT
           src_pt.org_id,
           src_pt.project_id,
           pg_catalog.left(pg_catalog.btrim(src_t.title), 300) AS normalized_title
      FROM (
        SELECT DISTINCT org_id, source_project_id
          FROM template_sources
      ) ts
      JOIN ludy_projects.project_task src_pt
        ON src_pt.org_id = ts.org_id
       AND src_pt.project_id = ts.source_project_id
      JOIN ludy_kernel.task src_t
        ON src_t.org_id = src_pt.org_id
       AND src_t.id = src_pt.task_id
       WHERE pg_catalog.btrim(src_t.title) <> ''
         AND pg_catalog.btrim(src_t.title) <> '[đã xóa]'
         AND pg_catalog.jsonb_typeof(src_t.source_ref) = 'object'
         AND (
           pg_catalog.left(src_t.source_ref ->> 'type', 9) = 'meetings.'
           OR pg_catalog.left(src_t.source_ref ->> 'via', 9) = 'meetings.'
           OR (
             src_t.source_ref ->> 'type' = 'projects.roadmap_item'
             AND EXISTS (
               WITH RECURSIVE chain(item_id) AS (
                 SELECT CASE
                   WHEN pg_catalog.lower(src_t.source_ref ->> 'id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                     THEN (pg_catalog.lower(src_t.source_ref ->> 'id'))::uuid
                 END
                 UNION
                 SELECT i.merged_into_item_id
                   FROM chain c
                   JOIN ludy_projects.roadmap_item i
                     ON i.org_id = src_t.org_id
                    AND i.id = c.item_id
                  WHERE i.merged_into_item_id IS NOT NULL
               )
               SELECT 1
                 FROM chain c
                 JOIN ludy_projects.roadmap_signal rs
                   ON rs.org_id = src_t.org_id
                  AND rs.roadmap_item_id = c.item_id
                WHERE rs.source_type = 'meetings.meeting'
             )
           )
         )
    ),
    cleaned AS (
      SELECT p.org_id,
             p.id,
             COALESCE(
               pg_catalog.jsonb_agg(e.item ORDER BY e.ord) FILTER (
                 WHERE NOT (
                   pg_catalog.jsonb_typeof(e.item -> 'title') = 'string'
                   AND pg_catalog.btrim(e.item ->> 'title') <> '[đã xóa]'
                   AND EXISTS (
                     SELECT 1
                       FROM template_sources ts
                       JOIN meeting_titles mt
                         ON mt.org_id = ts.org_id
                        AND mt.project_id = ts.source_project_id
                      WHERE ts.org_id = p.org_id
                        AND ts.template_id = p.id
                        AND mt.normalized_title = pg_catalog.left(pg_catalog.btrim(e.item ->> 'title'), 300)
                   )
                 )
               ),
               '[]'::jsonb
             ) AS new_tasks,
             pg_catalog.count(*) FILTER (
               WHERE pg_catalog.jsonb_typeof(e.item -> 'title') = 'string'
                 AND pg_catalog.btrim(e.item ->> 'title') <> '[đã xóa]'
                 AND EXISTS (
                   SELECT 1
                     FROM template_sources ts
                     JOIN meeting_titles mt
                       ON mt.org_id = ts.org_id
                      AND mt.project_id = ts.source_project_id
                    WHERE ts.org_id = p.org_id
                      AND ts.template_id = p.id
                      AND mt.normalized_title = pg_catalog.left(pg_catalog.btrim(e.item ->> 'title'), 300)
                 )
             )::integer AS removed_count
        FROM ludy_projects.project p
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(p.template_tasks) WITH ORDINALITY AS e(item, ord)
       WHERE p.is_template
         AND pg_catalog.jsonb_typeof(p.template_tasks) = 'array'
         AND pg_catalog.jsonb_array_length(p.template_tasks) > 0
         AND EXISTS (
           SELECT 1
             FROM template_sources ts
            WHERE ts.org_id = p.org_id
              AND ts.template_id = p.id
         )
       GROUP BY p.org_id, p.id
      HAVING pg_catalog.count(*) FILTER (
               WHERE pg_catalog.jsonb_typeof(e.item -> 'title') = 'string'
                 AND pg_catalog.btrim(e.item ->> 'title') <> '[đã xóa]'
                 AND EXISTS (
                   SELECT 1
                     FROM template_sources ts
                     JOIN meeting_titles mt
                       ON mt.org_id = ts.org_id
                      AND mt.project_id = ts.source_project_id
                    WHERE ts.org_id = p.org_id
                      AND ts.template_id = p.id
                      AND mt.normalized_title = pg_catalog.left(pg_catalog.btrim(e.item ->> 'title'), 300)
                 )
             ) > 0
    ),
    updated AS (
      UPDATE ludy_projects.project p
         SET template_tasks = c.new_tasks,
             updated_at = pg_catalog.now()
        FROM cleaned c
       WHERE p.org_id = c.org_id
         AND p.id = c.id
       RETURNING c.removed_count
    )
    SELECT pg_catalog.count(*)::integer, COALESCE(pg_catalog.sum(u.removed_count), 0)::integer
      INTO v_total_cleaned, v_total_removed
      FROM updated u;

  RAISE NOTICE 'ludy_projects.project template meeting-title cleanup (#6163): cleaned % template(s), removed % step(s), stamped % pre-cleanup template task(s) and % recurring occurrence(s)',
    v_total_cleaned, v_total_removed, v_total_stamped, v_total_recurring;
END $$;
