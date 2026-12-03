-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Projects (issue #6173, follow-up of #6123): the meeting origin of a task made from a roadmap item. Idempotent; applied files stay untouched.
--
-- The Client Portal (ludy_projects.portal_link_view, 20270412180000) holds back the title of a task made from a roadmap item that a meeting signal supports (an org-scoped roadmap_signal row of source type
-- meetings.meeting). It read that from the signal rows, which can change after the conversion (an item merge moves them, a deleted signal or item removes them), and the task would then show under its own title.
-- The convert and triage-accept commands now stamp `source_ref.via` = 'meetings.meeting' on such a task when they make it, which the view already honours for every task. This statement stamps the tasks
-- that were made before: each task whose source_ref names a roadmap item (type projects.roadmap_item, no `via` yet) in the same organization as a meeting signal of that item or of an item it was merged into (the chain of merged_into_item_id, walked from the task's own item, a cycle cannot loop). A source_ref that is not an object
-- is never read, the uuid is read only when it is well formed, and only `source_ref.via` is added. The task trigger ludy_kernel.task_before_update sets updated_at := now() on the rows it stamps and normalizes
-- done_at and completed_by on a row that breaks its invariants; only rows that change are touched, and running it again changes nothing.
SET LOCAL lock_timeout = '2s';

-- migration-lint: cross-module #6173 stamps `via` on the source_ref of existing roadmap-converted tasks (the portal's meeting-title rule reads it); the data is the task row's own, no schema change
UPDATE ludy_kernel.task t
SET source_ref = t.source_ref || pg_catalog.jsonb_build_object('via', 'meetings.meeting')
WHERE pg_catalog.jsonb_typeof(t.source_ref) = 'object'
  AND t.source_ref ->> 'type' = 'projects.roadmap_item'
  AND NOT (t.source_ref ? 'via')
  AND t.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  AND EXISTS (
    -- The item itself or any item it was merged into (the merge moves a signal to the target, so a task made from a source item looks at the target's signals too). UNION stops a cycle.
    WITH RECURSIVE chain(item_id) AS (
      SELECT CASE
        WHEN t.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (t.source_ref ->> 'id')::uuid
      END
      UNION
      SELECT i.merged_into_item_id
      FROM chain c
      JOIN ludy_projects.roadmap_item i ON i.org_id = t.org_id AND i.id = c.item_id
      WHERE i.merged_into_item_id IS NOT NULL
    )
    SELECT 1 FROM chain c
    JOIN ludy_projects.roadmap_signal rs ON rs.org_id = t.org_id AND rs.roadmap_item_id = c.item_id
    WHERE rs.source_type = 'meetings.meeting'
  );
