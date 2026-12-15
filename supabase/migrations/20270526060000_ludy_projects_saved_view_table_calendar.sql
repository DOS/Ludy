-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 19C Slice 1 (#8917, parent #8915): Widen ludy_projects.project_saved_view.view_mode
-- CHECK constraint idempotently to support 'table' and 'calendar' view modes alongside
-- 'board', 'list', 'timeline', and 'analytics'. Zero ludy_kernel edits.

SET LOCAL lock_timeout = '2s';

DO $$
DECLARE
  v_conname text;
BEGIN
  FOR v_conname IN
    SELECT c.conname
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'ludy_projects'
       AND t.relname = 'project_saved_view'
       AND c.contype = 'c'
       AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%view_mode%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE ludy_projects.project_saved_view DROP CONSTRAINT %I', v_conname);
  END LOOP;

  ALTER TABLE ludy_projects.project_saved_view
    ADD CONSTRAINT project_saved_view_view_mode_check
    CHECK (view_mode IN ('board', 'list', 'table', 'calendar', 'timeline', 'analytics'));
END $$;
