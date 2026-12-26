-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 53C (#12995): Zero-Word Starter Template -> Public Web Form A4 PDF Auto-Reflow.
-- Adds nullable starter_config_json on ludy_sign.template so built-in Vietnamese Starter Contracts
-- can be saved as active Dynamic Reflow Templates that synchronously render wrapped multi-page A4
-- Vietnamese PDFs without .docx upload or LibreOffice worker wait.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_sign.template
  ADD COLUMN IF NOT EXISTS starter_config_json jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_sign'
      AND t.relname = 'template'
      AND c.conname = 'ludy_sign_template_starter_config_json_object'
  ) THEN
    ALTER TABLE ludy_sign.template
      ADD CONSTRAINT ludy_sign_template_starter_config_json_object
      CHECK (
        starter_config_json IS NULL
        OR pg_catalog.jsonb_typeof(starter_config_json) = 'object'
      );
  END IF;
END $$;
