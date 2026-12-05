-- SPDX-License-Identifier: AGPL-3.0-only
-- The Email template draft an AI app saves (issue #6441, epic #3857; ADR-0051 decisions 2, 10 and 11): a template made by a connected AI app is marked `ai_drafted`, as a campaign draft is (20270419010000), so a
-- person sees whose draft it is before publishing it. The mark is set when the row is made and never changes (a person's later edit keeps it: it records who started the template, not who touched it last).
-- A person's own template stays `false`. Nothing else of the table changes: a new template still starts unpublished and unarchived, and publishing stays a person's own command.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_email.template ADD COLUMN IF NOT EXISTS ai_drafted boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION ludy_email.template_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.published_version IS NOT NULL OR NEW.archived_at IS NOT NULL THEN
      RAISE EXCEPTION 'TEMPLATE_INITIAL_STATE' USING ERRCODE = '42501', DETAIL = 'a new template starts unpublished and unarchived';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.id IS DISTINCT FROM OLD.id OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.slot IS DISTINCT FROM OLD.slot OR NEW.locale IS DISTINCT FROM OLD.locale
     OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.ai_drafted IS DISTINCT FROM OLD.ai_drafted THEN
    RAISE EXCEPTION 'TEMPLATE_IMMUTABLE_FIELDS' USING ERRCODE = '42501';
  END IF;
  IF OLD.published_version IS NOT NULL AND (NEW.published_version IS NULL OR NEW.published_version < OLD.published_version) THEN
    RAISE EXCEPTION 'TEMPLATE_VERSION_REGRESSION' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_email.template_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
