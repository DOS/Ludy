-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #541 (Email E4): block templates and immutable published template versions
-- for transactional overrides (per slot and locale) and marketing campaigns.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_email.template (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  kind text NOT NULL CHECK (kind IN ('transactional', 'campaign')),
  slot text,
  locale text NOT NULL DEFAULT 'vi' CHECK (locale IN ('vi', 'en')),
  name text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 1 AND 120),
  subject text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(subject)) BETWEEN 1 AND 240),
  preheader text NOT NULL DEFAULT '' CHECK (pg_catalog.char_length(preheader) <= 240),
  blocks jsonb NOT NULL CHECK (
    pg_catalog.jsonb_typeof(blocks) = 'array'
    AND pg_catalog.jsonb_array_length(blocks) BETWEEN 1 AND 100
    AND pg_catalog.pg_column_size(blocks) <= 262144
  ),
  published_version integer CHECK (published_version IS NULL OR published_version >= 1),
  archived_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT template_kind_slot_ck CHECK (
    (kind = 'transactional' AND slot IS NOT NULL AND pg_catalog.char_length(pg_catalog.btrim(slot)) BETWEEN 1 AND 80)
    OR (kind = 'campaign' AND slot IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS template_active_slot_uq
  ON ludy_email.template (org_id, slot, locale)
  WHERE kind = 'transactional' AND archived_at IS NULL;

CREATE INDEX IF NOT EXISTS template_org_idx
  ON ludy_email.template (org_id, kind, updated_at DESC);

SELECT ludy_kernel.apply_tenant_rls('ludy_email.template');
REVOKE UPDATE ON ludy_email.template FROM ludy_tenant;
GRANT UPDATE (name, subject, preheader, blocks, published_version, archived_at, updated_at)
  ON ludy_email.template TO ludy_tenant;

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
     OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'TEMPLATE_IMMUTABLE_FIELDS' USING ERRCODE = '42501';
  END IF;
  IF OLD.published_version IS NOT NULL AND (NEW.published_version IS NULL OR NEW.published_version < OLD.published_version) THEN
    RAISE EXCEPTION 'TEMPLATE_VERSION_REGRESSION' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_email.template_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS b_template_guard ON ludy_email.template;
CREATE TRIGGER b_template_guard BEFORE INSERT OR UPDATE ON ludy_email.template
  FOR EACH ROW EXECUTE FUNCTION ludy_email.template_guard();
ALTER TABLE ludy_email.template ENABLE ALWAYS TRIGGER b_template_guard;

CREATE TABLE IF NOT EXISTS ludy_email.template_version (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  template_id uuid NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  subject text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(subject)) BETWEEN 1 AND 240),
  preheader text NOT NULL DEFAULT '' CHECK (pg_catalog.char_length(preheader) <= 240),
  blocks jsonb NOT NULL CHECK (
    pg_catalog.jsonb_typeof(blocks) = 'array'
    AND pg_catalog.jsonb_array_length(blocks) BETWEEN 1 AND 100
    AND pg_catalog.pg_column_size(blocks) <= 262144
  ),
  text_body text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(text_body)) BETWEEN 1 AND 200000),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  published_by uuid NOT NULL,
  published_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT template_version_template_fk FOREIGN KEY (org_id, template_id) REFERENCES ludy_email.template (org_id, id) ON DELETE RESTRICT,
  CONSTRAINT template_version_num_uq UNIQUE (org_id, template_id, version)
);

CREATE INDEX IF NOT EXISTS template_version_template_idx
  ON ludy_email.template_version (org_id, template_id, version DESC);

SELECT ludy_kernel.apply_tenant_rls('ludy_email.template_version', true);
REVOKE UPDATE, DELETE ON ludy_email.template_version FROM ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_email.template_version_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'TEMPLATE_VERSION_IMMUTABLE' USING ERRCODE = '42501';
  END IF;
  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'TEMPLATE_VERSION_IMMUTABLE' USING ERRCODE = '42501';
  END IF;
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION ludy_email.template_version_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS b_template_version_guard ON ludy_email.template_version;
CREATE TRIGGER b_template_version_guard BEFORE UPDATE OR DELETE ON ludy_email.template_version
  FOR EACH ROW EXECUTE FUNCTION ludy_email.template_version_guard();
ALTER TABLE ludy_email.template_version ENABLE ALWAYS TRIGGER b_template_version_guard;
