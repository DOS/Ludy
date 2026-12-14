-- SPDX-License-Identifier: AGPL-3.0-only
-- #8760: allow root org deep_link_path (/<slug>/hr/...) alongside legacy /o/<slug>/hr/... and /hr/...
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_hr'
      AND t.relname = 'chat_delivery'
      AND c.conname = 'chat_delivery_deep_link_path_check'
  ) THEN
    ALTER TABLE ludy_hr.chat_delivery
      DROP CONSTRAINT chat_delivery_deep_link_path_check;
  END IF;

  ALTER TABLE ludy_hr.chat_delivery
    ADD CONSTRAINT chat_delivery_deep_link_path_check CHECK (
      pg_catalog.char_length(deep_link_path) <= 256
      AND deep_link_path ~ '^((/o)?/[A-Za-z0-9._-]+)?/hr/[A-Za-z0-9._/?=&%-]*$'
      AND deep_link_path !~ '(^|/)\.\.(/|$)'
      AND deep_link_path !~* '%2e%2e'
    );
END $$;
