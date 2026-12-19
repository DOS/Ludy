-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 31C Slice 1 (#10093): Client Handover Pack & Internal Project Retrospective table,
-- strict tenant + private-project visibility RLS, user/system-only read boundary,
-- briefing_sealed_closed policy, immutable/status-authority guards, and template guards.
-- Idempotent forward migration.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_projects.project_handover_pack (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  project_id uuid NOT NULL,
  kind text NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  snapshot_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  client_summary_md text NOT NULL DEFAULT '',
  retro_what_went_well text NOT NULL DEFAULT '',
  retro_what_to_improve text NOT NULL DEFAULT '',
  retro_action_items jsonb NOT NULL DEFAULT '[]'::jsonb,
  saved_wiki_note_id uuid,
  portal_update_id uuid,
  approved_by uuid,
  approved_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT project_handover_pack_kind_ck CHECK (
    kind IN ('completion', 'retainer_end')
  ),
  CONSTRAINT project_handover_pack_status_ck CHECK (
    status IN ('draft', 'approved', 'published_to_portal')
  ),
  CONSTRAINT project_handover_pack_snapshot_obj_ck CHECK (
    pg_catalog.jsonb_typeof(snapshot_json) = 'object'
  ),
  CONSTRAINT project_handover_pack_client_summary_len_ck CHECK (
    pg_catalog.char_length(client_summary_md) <= 20000
  ),
  CONSTRAINT project_handover_pack_retro_well_len_ck CHECK (
    pg_catalog.char_length(retro_what_went_well) <= 8000
  ),
  CONSTRAINT project_handover_pack_retro_improve_len_ck CHECK (
    pg_catalog.char_length(retro_what_to_improve) <= 8000
  ),
  CONSTRAINT project_handover_pack_retro_actions_arr_ck CHECK (
    pg_catalog.jsonb_typeof(retro_action_items) = 'array'
    AND pg_catalog.jsonb_array_length(retro_action_items) <= 50
  ),
  CONSTRAINT project_handover_pack_approval_state_ck CHECK (
    (status = 'draft' AND approved_at IS NULL AND approved_by IS NULL AND portal_update_id IS NULL)
    OR (status = 'approved' AND approved_at IS NOT NULL AND portal_update_id IS NULL)
    OR (status = 'published_to_portal' AND approved_at IS NOT NULL)
  ),
  CONSTRAINT project_handover_pack_project_fk
    FOREIGN KEY (org_id, project_id)
    REFERENCES ludy_projects.project (org_id, id)
    ON DELETE CASCADE,
  CONSTRAINT project_handover_pack_portal_update_fk
    FOREIGN KEY (org_id, portal_update_id)
    REFERENCES ludy_projects.portal_update (org_id, id)
    ON DELETE SET NULL (portal_update_id),
  CONSTRAINT project_handover_pack_approved_by_fk
    FOREIGN KEY (org_id, approved_by)
    REFERENCES ludy_kernel.tenant_member (org_id, user_id)
    ON DELETE SET NULL (approved_by),
  CONSTRAINT project_handover_pack_created_by_fk
    FOREIGN KEY (org_id, created_by)
    REFERENCES ludy_kernel.tenant_member (org_id, user_id)
    ON DELETE SET NULL (created_by)
);

-- Non-partial FK covering indexes for list queries and FK validation.
CREATE INDEX IF NOT EXISTS project_handover_pack_project_idx
  ON ludy_projects.project_handover_pack (org_id, project_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS project_handover_pack_portal_update_idx
  ON ludy_projects.project_handover_pack (org_id, portal_update_id);

CREATE INDEX IF NOT EXISTS project_handover_pack_approved_by_idx
  ON ludy_projects.project_handover_pack (org_id, approved_by);

CREATE INDEX IF NOT EXISTS project_handover_pack_created_by_idx
  ON ludy_projects.project_handover_pack (org_id, created_by);

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.project_handover_pack');

REVOKE ALL ON TABLE ludy_projects.project_handover_pack FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_handover_pack FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_handover_pack FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_projects.project_handover_pack TO ludy_tenant;

-- Guard immutable identity columns and require project manager/owner/admin/system authority for approval, snapshot mutation, portal publish, and deleting approved/published rows.
CREATE OR REPLACE FUNCTION ludy_projects.project_handover_pack_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF ludy_kernel.ctx_org_id() IS NOT NULL AND OLD.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
      RETURN OLD;
    END IF;
    IF OLD.status IN ('approved', 'published_to_portal')
       AND NOT ludy_projects.project_owner_write_allowed(OLD.org_id, OLD.project_id) THEN
      RAISE EXCEPTION 'PROJECT_HANDOVER_APPROVAL_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  IF ludy_kernel.ctx_org_id() IS NOT NULL AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' AND NOT ludy_projects.project_owner_write_allowed(NEW.org_id, NEW.project_id) THEN
      RAISE EXCEPTION 'PROJECT_HANDOVER_APPROVAL_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (NEW.created_by IS DISTINCT FROM OLD.created_by AND NEW.created_by IS NOT NULL) THEN
    RAISE EXCEPTION 'PROJECT_HANDOVER_IMMUTABLE_COLUMNS' USING ERRCODE = '42501';
  END IF;

  IF (NEW.status IS DISTINCT FROM OLD.status
      OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
      OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
      OR NEW.snapshot_json IS DISTINCT FROM OLD.snapshot_json
      OR (NEW.portal_update_id IS DISTINCT FROM OLD.portal_update_id
          AND (NEW.portal_update_id IS NOT NULL
               OR EXISTS (
                 SELECT 1
                   FROM ludy_projects.portal_update pu
                  WHERE pu.org_id = OLD.org_id
                    AND pu.id = OLD.portal_update_id
               )))
      OR (OLD.status IN ('approved', 'published_to_portal')
          AND NEW.client_summary_md IS DISTINCT FROM OLD.client_summary_md))
     AND NOT ludy_projects.project_owner_write_allowed(NEW.org_id, NEW.project_id) THEN
    RAISE EXCEPTION 'PROJECT_HANDOVER_APPROVAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_handover_pack_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS project_handover_pack_guard ON ludy_projects.project_handover_pack;
CREATE TRIGGER project_handover_pack_guard
  BEFORE INSERT OR UPDATE OR DELETE ON ludy_projects.project_handover_pack
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_handover_pack_guard();

-- Prevent attaching handover packs to template projects or converting a handover-pack-bearing project into a template.
CREATE OR REPLACE FUNCTION ludy_projects.project_handover_pack_not_on_template() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_is_template boolean;
BEGIN
  SELECT p.is_template INTO v_is_template
    FROM ludy_projects.project p
   WHERE p.org_id = NEW.org_id
     AND p.id = NEW.project_id
     FOR SHARE;
  IF v_is_template IS TRUE THEN
    RAISE EXCEPTION 'PROJECT_TEMPLATE_FORBIDDEN' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_handover_pack_not_on_template()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS project_handover_pack_not_on_template ON ludy_projects.project_handover_pack;
CREATE TRIGGER project_handover_pack_not_on_template
  AFTER INSERT OR UPDATE OF org_id, project_id ON ludy_projects.project_handover_pack
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_handover_pack_not_on_template();

CREATE OR REPLACE FUNCTION ludy_projects.project_template_no_handover_packs() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.is_template THEN
    PERFORM 1
      FROM ludy_projects.project_handover_pack php
     WHERE php.org_id = NEW.org_id
       AND php.project_id = NEW.id
     LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'PROJECT_TEMPLATE_FORBIDDEN' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_template_no_handover_packs()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS project_template_no_handover_packs ON ludy_projects.project;
CREATE TRIGGER project_template_no_handover_packs
  BEFORE INSERT OR UPDATE OF is_template ON ludy_projects.project
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_template_no_handover_packs();

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_projects.project_handover_pack;
CREATE POLICY briefing_sealed_closed ON ludy_projects.project_handover_pack
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS project_visibility ON ludy_projects.project_handover_pack;
CREATE POLICY project_visibility ON ludy_projects.project_handover_pack
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_projects.actor_bypasses_private_projects())
    OR ludy_projects.project_visible(org_id, project_id)
  )
  WITH CHECK (ludy_projects.project_visible(org_id, project_id));

DROP POLICY IF EXISTS project_handover_pack_user_or_system_read ON ludy_projects.project_handover_pack;
CREATE POLICY project_handover_pack_user_or_system_read ON ludy_projects.project_handover_pack
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));
