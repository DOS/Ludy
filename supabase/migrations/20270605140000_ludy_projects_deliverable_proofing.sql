-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 38A Slice 1 (#12078): Visual Deliverable Proofing, Revision Versioning,
-- Pinned Markup Comments, and Client Portal Proofing Routes.
--   1. Creates ludy_projects.project_deliverable_proof,
--      ludy_projects.project_deliverable_proof_revision, and
--      ludy_projects.project_deliverable_proof_pin with PRIMARY KEY (org_id, id),
--      composite scope/seq/code uniqueness, strict CHECK constraints, composite FKs,
--      non-partial covering btree indexes, non-template guard triggers, blob cleanup
--      trigger, apply_tenant_rls, RESTRICTIVE briefing_sealed_closed, RESTRICTIVE
--      project_visibility, and RESTRICTIVE FOR SELECT user/system read policies.
--   2. Adds Client Portal SECURITY DEFINER RPCs (GRANT EXECUTE TO ludy_app only):
--      - ludy_projects.portal_proof_file(text,uuid,text)
--      - ludy_projects.portal_proof_pin_create(text,uuid,uuid,integer,numeric,numeric,text,text,text,text)
--      - ludy_projects.portal_proof_decide(text,uuid,uuid,text,text,text,text,text)
--   3. Updates ludy_projects.portal_link_open_v2(text, text) (leaving v1 untouched)
--      to project portal-visible deliverable proofs (portal_visible = true AND
--      archived_at IS NULL) with sanitized revisions and pins.
--   4. Restates ludy_kernel.org_purge(integer) from
--      20270605070000_ludy_sign_envelope_change_request.sql (carrying forward
--      ludy_sign.envelope_change_request), deleting all 3 proofing tables in FK-safe
--      order and unioning revision storage_keys into v_project_attachment_keys.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_projects.project_deliverable_proof
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_projects.project_deliverable_proof (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  project_id uuid NOT NULL,
  seq_no integer NOT NULL,
  code text NOT NULL,
  title text NOT NULL,
  description text,
  deliverable_kind text NOT NULL DEFAULT 'design',
  status text NOT NULL DEFAULT 'draft',
  portal_visible boolean NOT NULL DEFAULT false,
  current_revision_no integer NOT NULL DEFAULT 0,
  decision text,
  decision_revision_id uuid,
  decision_note text,
  decided_via text,
  decided_by_user_id uuid,
  decided_by_name text,
  decided_by_email_hash text,
  decided_at timestamptz,
  tainted boolean NOT NULL DEFAULT false,
  archived_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT project_deliverable_proof_scope_uq UNIQUE (org_id, project_id, id),
  CONSTRAINT project_deliverable_proof_seq_uq UNIQUE (org_id, project_id, seq_no),
  CONSTRAINT project_deliverable_proof_code_uq UNIQUE (org_id, project_id, code),
  CONSTRAINT project_deliverable_proof_seq_no_ck CHECK (seq_no > 0),
  CONSTRAINT project_deliverable_proof_code_ck CHECK (code ~ '^PRF-[0-9]{3,}$'),
  CONSTRAINT project_deliverable_proof_title_ck CHECK (
    pg_catalog.char_length(pg_catalog.btrim(title)) BETWEEN 1 AND 200
  ),
  CONSTRAINT project_deliverable_proof_description_ck CHECK (
    description IS NULL OR pg_catalog.char_length(description) <= 4000
  ),
  CONSTRAINT project_deliverable_proof_kind_ck CHECK (
    deliverable_kind IN ('design', 'document', 'video_frame', 'cad', 'other')
  ),
  CONSTRAINT project_deliverable_proof_status_ck CHECK (
    status IN ('draft', 'in_review', 'changes_requested', 'approved', 'archived')
  ),
  CONSTRAINT project_deliverable_proof_current_rev_ck CHECK (current_revision_no >= 0),
  CONSTRAINT project_deliverable_proof_decision_ck CHECK (
    decision IS NULL OR decision IN ('approved', 'changes_requested')
  ),
  CONSTRAINT project_deliverable_proof_decided_via_ck CHECK (
    decided_via IS NULL OR decided_via IN ('internal', 'portal')
  ),
  CONSTRAINT project_deliverable_proof_decision_pair_ck CHECK (
    (decision IS NULL AND decided_at IS NULL AND decided_via IS NULL)
    OR (decision IS NOT NULL AND decided_at IS NOT NULL AND decided_via IS NOT NULL)
  ),
  CONSTRAINT project_deliverable_proof_decision_note_ck CHECK (
    decision_note IS NULL OR pg_catalog.char_length(decision_note) <= 2000
  ),
  CONSTRAINT project_deliverable_proof_decided_by_name_ck CHECK (
    decided_by_name IS NULL OR pg_catalog.char_length(decided_by_name) <= 120
  ),
  CONSTRAINT project_deliverable_proof_decided_by_email_hash_ck CHECK (
    decided_by_email_hash IS NULL OR decided_by_email_hash ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT project_deliverable_proof_portal_tainted_ck CHECK (
    decided_via IS DISTINCT FROM 'portal' OR tainted = true
  ),
  CONSTRAINT project_deliverable_proof_project_fk
    FOREIGN KEY (org_id, project_id)
    REFERENCES ludy_projects.project (org_id, id)
    ON DELETE CASCADE,
  CONSTRAINT project_deliverable_proof_decided_by_fk
    FOREIGN KEY (org_id, decided_by_user_id)
    REFERENCES ludy_kernel.tenant_member (org_id, user_id)
    ON DELETE SET NULL (decided_by_user_id),
  CONSTRAINT project_deliverable_proof_created_by_fk
    FOREIGN KEY (org_id, created_by)
    REFERENCES ludy_kernel.tenant_member (org_id, user_id)
    ON DELETE SET NULL (created_by)
);

CREATE INDEX IF NOT EXISTS project_deliverable_proof_project_status_idx
  ON ludy_projects.project_deliverable_proof (org_id, project_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS project_deliverable_proof_portal_idx
  ON ludy_projects.project_deliverable_proof (org_id, project_id, portal_visible, archived_at, seq_no DESC);

CREATE INDEX IF NOT EXISTS project_deliverable_proof_decided_by_idx
  ON ludy_projects.project_deliverable_proof (org_id, decided_by_user_id);

CREATE INDEX IF NOT EXISTS project_deliverable_proof_created_by_idx
  ON ludy_projects.project_deliverable_proof (org_id, created_by);

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.project_deliverable_proof');

REVOKE ALL ON TABLE ludy_projects.project_deliverable_proof FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_deliverable_proof FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_deliverable_proof FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_projects.project_deliverable_proof TO ludy_tenant;

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_projects.project_deliverable_proof;
CREATE POLICY briefing_sealed_closed ON ludy_projects.project_deliverable_proof
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS project_visibility ON ludy_projects.project_deliverable_proof;
CREATE POLICY project_visibility ON ludy_projects.project_deliverable_proof
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_projects.actor_bypasses_private_projects())
    OR ludy_projects.project_visible(org_id, project_id)
  )
  WITH CHECK (ludy_projects.project_visible(org_id, project_id));

DROP POLICY IF EXISTS project_deliverable_proof_user_or_system_read ON ludy_projects.project_deliverable_proof;
CREATE POLICY project_deliverable_proof_user_or_system_read ON ludy_projects.project_deliverable_proof
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

-- Non-template guard triggers for ludy_projects.project_deliverable_proof
CREATE OR REPLACE FUNCTION ludy_projects.project_deliverable_proof_not_on_template() RETURNS trigger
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
REVOKE ALL ON FUNCTION ludy_projects.project_deliverable_proof_not_on_template()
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.project_deliverable_proof_not_on_template() FROM %I', r.rolname);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS project_deliverable_proof_not_on_template ON ludy_projects.project_deliverable_proof;
CREATE TRIGGER project_deliverable_proof_not_on_template
  AFTER INSERT OR UPDATE OF org_id, project_id ON ludy_projects.project_deliverable_proof
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_deliverable_proof_not_on_template();

CREATE OR REPLACE FUNCTION ludy_projects.project_template_no_deliverable_proofs() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.is_template THEN
    PERFORM 1
      FROM ludy_projects.project_deliverable_proof p
     WHERE p.org_id = NEW.org_id
       AND p.project_id = NEW.id
     LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'PROJECT_TEMPLATE_FORBIDDEN' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_template_no_deliverable_proofs()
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.project_template_no_deliverable_proofs() FROM %I', r.rolname);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS project_template_no_deliverable_proofs ON ludy_projects.project;
CREATE TRIGGER project_template_no_deliverable_proofs
  BEFORE INSERT OR UPDATE OF is_template ON ludy_projects.project
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_template_no_deliverable_proofs();

-- ---------------------------------------------------------------------------
-- 2. ludy_projects.project_deliverable_proof_revision
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_projects.project_deliverable_proof_revision (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  project_id uuid NOT NULL,
  proof_id uuid NOT NULL,
  revision_no integer NOT NULL,
  filename text NOT NULL,
  content_type text NOT NULL,
  size_bytes bigint NOT NULL,
  sha256 text NOT NULL,
  storage_key text NOT NULL,
  page_count integer NOT NULL DEFAULT 1,
  notes text,
  uploaded_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT project_deliverable_proof_revision_scope_uq UNIQUE (org_id, project_id, proof_id, id),
  CONSTRAINT project_deliverable_proof_revision_no_uq UNIQUE (org_id, project_id, proof_id, revision_no),
  CONSTRAINT project_deliverable_proof_revision_no_ck CHECK (revision_no > 0),
  CONSTRAINT project_deliverable_proof_revision_filename_ck CHECK (
    pg_catalog.char_length(pg_catalog.btrim(filename)) BETWEEN 1 AND 255
  ),
  CONSTRAINT project_deliverable_proof_revision_content_type_ck CHECK (
    content_type IN ('image/png', 'image/jpeg', 'image/webp', 'application/pdf')
  ),
  CONSTRAINT project_deliverable_proof_revision_size_bytes_ck CHECK (
    size_bytes BETWEEN 1 AND 26214400
  ),
  CONSTRAINT project_deliverable_proof_revision_sha256_ck CHECK (
    sha256 ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT project_deliverable_proof_revision_storage_key_ck CHECK (
    storage_key ~ '^projects/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ),
  CONSTRAINT project_deliverable_proof_revision_page_count_ck CHECK (
    page_count BETWEEN 1 AND 500
  ),
  CONSTRAINT project_deliverable_proof_revision_notes_ck CHECK (
    notes IS NULL OR pg_catalog.char_length(notes) <= 2000
  ),
  CONSTRAINT project_deliverable_proof_revision_proof_fk
    FOREIGN KEY (org_id, project_id, proof_id)
    REFERENCES ludy_projects.project_deliverable_proof (org_id, project_id, id)
    ON DELETE CASCADE,
  CONSTRAINT project_deliverable_proof_revision_uploaded_by_fk
    FOREIGN KEY (org_id, uploaded_by)
    REFERENCES ludy_kernel.tenant_member (org_id, user_id)
    ON DELETE SET NULL (uploaded_by)
);

CREATE INDEX IF NOT EXISTS project_deliverable_proof_revision_proof_idx
  ON ludy_projects.project_deliverable_proof_revision (org_id, project_id, proof_id, revision_no DESC);

CREATE INDEX IF NOT EXISTS project_deliverable_proof_revision_uploaded_by_idx
  ON ludy_projects.project_deliverable_proof_revision (org_id, uploaded_by);

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.project_deliverable_proof_revision');

REVOKE ALL ON TABLE ludy_projects.project_deliverable_proof_revision FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_deliverable_proof_revision FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_deliverable_proof_revision FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_projects.project_deliverable_proof_revision TO ludy_tenant;

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_projects.project_deliverable_proof_revision;
CREATE POLICY briefing_sealed_closed ON ludy_projects.project_deliverable_proof_revision
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS project_visibility ON ludy_projects.project_deliverable_proof_revision;
CREATE POLICY project_visibility ON ludy_projects.project_deliverable_proof_revision
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_projects.actor_bypasses_private_projects())
    OR ludy_projects.project_visible(org_id, project_id)
  )
  WITH CHECK (ludy_projects.project_visible(org_id, project_id));

DROP POLICY IF EXISTS project_deliverable_proof_revision_user_or_system_read ON ludy_projects.project_deliverable_proof_revision;
CREATE POLICY project_deliverable_proof_revision_user_or_system_read ON ludy_projects.project_deliverable_proof_revision
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

-- Blob cleanup trigger for deleted/replaced proof revision files
CREATE OR REPLACE FUNCTION ludy_projects.project_deliverable_proof_revision_enqueue_blob_cleanup()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.storage_key IS NOT NULL THEN
      INSERT INTO ludy_projects.task_attachment_blob_cleanup (org_id, storage_key, not_before)
      VALUES (OLD.org_id, OLD.storage_key, pg_catalog.now())
      ON CONFLICT (storage_key) DO NOTHING;
    END IF;
    RETURN OLD;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.storage_key IS NOT NULL AND OLD.storage_key IS DISTINCT FROM NEW.storage_key THEN
      INSERT INTO ludy_projects.task_attachment_blob_cleanup (org_id, storage_key, not_before)
      VALUES (OLD.org_id, OLD.storage_key, pg_catalog.now())
      ON CONFLICT (storage_key) DO NOTHING;
    END IF;
    RETURN NEW;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_deliverable_proof_revision_enqueue_blob_cleanup()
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.project_deliverable_proof_revision_enqueue_blob_cleanup() FROM %I', r.rolname);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS project_deliverable_proof_revision_enqueue_blob_cleanup ON ludy_projects.project_deliverable_proof_revision;
CREATE TRIGGER project_deliverable_proof_revision_enqueue_blob_cleanup
  AFTER DELETE OR UPDATE OF storage_key ON ludy_projects.project_deliverable_proof_revision
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_deliverable_proof_revision_enqueue_blob_cleanup();

-- ---------------------------------------------------------------------------
-- 3. ludy_projects.project_deliverable_proof_pin
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_projects.project_deliverable_proof_pin (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  project_id uuid NOT NULL,
  proof_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  pin_no integer NOT NULL,
  page_no integer NOT NULL DEFAULT 1,
  x_pct numeric(7, 4) NOT NULL,
  y_pct numeric(7, 4) NOT NULL,
  body text NOT NULL,
  author_kind text NOT NULL,
  author_name text NOT NULL,
  author_email_hash text,
  status text NOT NULL DEFAULT 'open',
  resolved_by uuid,
  resolved_at timestamptz,
  linked_task_id uuid,
  tainted boolean NOT NULL DEFAULT false,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT project_deliverable_proof_pin_no_uq UNIQUE (org_id, project_id, proof_id, revision_id, pin_no),
  CONSTRAINT project_deliverable_proof_pin_no_ck CHECK (pin_no > 0),
  CONSTRAINT project_deliverable_proof_pin_page_no_ck CHECK (page_no BETWEEN 1 AND 500),
  CONSTRAINT project_deliverable_proof_pin_x_pct_ck CHECK (x_pct >= 0 AND x_pct <= 100),
  CONSTRAINT project_deliverable_proof_pin_y_pct_ck CHECK (y_pct >= 0 AND y_pct <= 100),
  CONSTRAINT project_deliverable_proof_pin_body_ck CHECK (
    pg_catalog.char_length(pg_catalog.btrim(body)) BETWEEN 1 AND 2000
  ),
  CONSTRAINT project_deliverable_proof_pin_author_kind_ck CHECK (
    author_kind IN ('member', 'client')
  ),
  CONSTRAINT project_deliverable_proof_pin_author_name_ck CHECK (
    pg_catalog.char_length(pg_catalog.btrim(author_name)) BETWEEN 1 AND 120
  ),
  CONSTRAINT project_deliverable_proof_pin_author_email_hash_ck CHECK (
    author_email_hash IS NULL OR author_email_hash ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT project_deliverable_proof_pin_status_ck CHECK (
    status IN ('open', 'resolved')
  ),
  CONSTRAINT project_deliverable_proof_pin_tainted_ck CHECK (
    (author_kind = 'client' AND tainted = true)
    OR (author_kind = 'member' AND tainted = false)
  ),
  CONSTRAINT project_deliverable_proof_pin_resolved_ck CHECK (
    (status = 'open' AND resolved_at IS NULL)
    OR (status = 'resolved' AND resolved_at IS NOT NULL)
  ),
  CONSTRAINT project_deliverable_proof_pin_revision_fk
    FOREIGN KEY (org_id, project_id, proof_id, revision_id)
    REFERENCES ludy_projects.project_deliverable_proof_revision (org_id, project_id, proof_id, id)
    ON DELETE CASCADE,
  CONSTRAINT project_deliverable_proof_pin_linked_task_fk
    FOREIGN KEY (org_id, project_id, linked_task_id)
    REFERENCES ludy_projects.project_task (org_id, project_id, task_id)
    ON DELETE SET NULL (linked_task_id),
  CONSTRAINT project_deliverable_proof_pin_resolved_by_fk
    FOREIGN KEY (org_id, resolved_by)
    REFERENCES ludy_kernel.tenant_member (org_id, user_id)
    ON DELETE SET NULL (resolved_by),
  CONSTRAINT project_deliverable_proof_pin_created_by_fk
    FOREIGN KEY (org_id, created_by)
    REFERENCES ludy_kernel.tenant_member (org_id, user_id)
    ON DELETE SET NULL (created_by)
);

CREATE INDEX IF NOT EXISTS project_deliverable_proof_pin_rev_idx
  ON ludy_projects.project_deliverable_proof_pin (org_id, project_id, proof_id, revision_id, pin_no ASC);

CREATE INDEX IF NOT EXISTS project_deliverable_proof_pin_linked_task_idx
  ON ludy_projects.project_deliverable_proof_pin (org_id, project_id, linked_task_id);

CREATE INDEX IF NOT EXISTS project_deliverable_proof_pin_resolved_by_idx
  ON ludy_projects.project_deliverable_proof_pin (org_id, resolved_by);

CREATE INDEX IF NOT EXISTS project_deliverable_proof_pin_created_by_idx
  ON ludy_projects.project_deliverable_proof_pin (org_id, created_by);

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.project_deliverable_proof_pin');

REVOKE ALL ON TABLE ludy_projects.project_deliverable_proof_pin FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_deliverable_proof_pin FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_deliverable_proof_pin FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_projects.project_deliverable_proof_pin TO ludy_tenant;

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_projects.project_deliverable_proof_pin;
CREATE POLICY briefing_sealed_closed ON ludy_projects.project_deliverable_proof_pin
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS project_visibility ON ludy_projects.project_deliverable_proof_pin;
CREATE POLICY project_visibility ON ludy_projects.project_deliverable_proof_pin
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_projects.actor_bypasses_private_projects())
    OR ludy_projects.project_visible(org_id, project_id)
  )
  WITH CHECK (ludy_projects.project_visible(org_id, project_id));

DROP POLICY IF EXISTS project_deliverable_proof_pin_user_or_system_read ON ludy_projects.project_deliverable_proof_pin;
CREATE POLICY project_deliverable_proof_pin_user_or_system_read ON ludy_projects.project_deliverable_proof_pin
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

-- ---------------------------------------------------------------------------
-- 4. SECURITY DEFINER: ludy_projects.portal_proof_file(text, uuid, text)
--    Returns blob metadata for a revision of a portal-visible, non-archived
--    deliverable proof after enforcing org_app_on, active tenant/creator,
--    private project visibility, and optional OTP verification.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_projects.portal_proof_file(
  p_token_hash text,
  p_revision_id uuid,
  p_verified_email_hash text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_link ludy_projects.portal_link;
  v_project_visibility text;
  v_project_owner uuid;
  v_creator_role text;
  v_verified boolean := false;
  v_rev record;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' OR p_revision_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_projects.portal_link l
  WHERE l.token_hash = p_token_hash;

  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= pg_catalog.now() THEN
    RETURN NULL;
  END IF;

  PERFORM 1
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT p.visibility, p.owner_user_id
  INTO v_project_visibility, v_project_owner
  FROM ludy_projects.project p
  WHERE p.org_id = v_link.org_id
    AND p.id = v_link.project_id
    AND p.is_template = false;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_link.org_id
    AND tm.user_id = v_link.created_by;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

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
    RETURN NULL;
  END IF;

  IF v_link.allowed_emails IS NOT NULL AND pg_catalog.cardinality(v_link.allowed_emails) > 0 THEN
    IF p_verified_email_hash IS NOT NULL AND p_verified_email_hash ~ '^[0-9a-f]{64}$' THEN
      SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.unnest(v_link.allowed_emails) AS ae
        WHERE ludy_projects.portal_email_sha256(ae) = p_verified_email_hash
      )
      INTO v_verified;
    END IF;
    IF NOT v_verified THEN
      RETURN pg_catalog.jsonb_build_object(
        'orgId', v_link.org_id,
        'status', 'error',
        'code', 'PORTAL_OTP_REQUIRED',
        'httpStatus', 403,
        'message', 'Cần xác thực email trước khi xem tệp bàn giao'
      );
    END IF;
  END IF;

  SELECT
    r.id,
    r.storage_key,
    r.filename,
    r.content_type,
    r.size_bytes,
    r.sha256
  INTO v_rev
  FROM ludy_projects.project_deliverable_proof_revision r
  JOIN ludy_projects.project_deliverable_proof pf
    ON pf.org_id = r.org_id
   AND pf.project_id = r.project_id
   AND pf.id = r.proof_id
  WHERE r.org_id = v_link.org_id
    AND r.project_id = v_link.project_id
    AND r.id = p_revision_id
    AND pf.portal_visible = true
    AND pf.archived_at IS NULL
    AND pf.status NOT IN ('archived', 'draft');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_link.org_id,
    'status', 'ok',
    'storageKey', v_rev.storage_key,
    'filename', v_rev.filename,
    'contentType', v_rev.content_type,
    'sizeBytes', v_rev.size_bytes,
    'sha256', v_rev.sha256
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.portal_proof_file(text, uuid, text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.portal_proof_file(text, uuid, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.portal_proof_file(text, uuid, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 5. SECURITY DEFINER: ludy_projects.portal_proof_pin_create
--    Records a tainted client coordinate markup pin on a portal-visible,
--    non-approved proof revision with advisory-locked pin_no allocation and caps.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_projects.portal_proof_pin_create(
  p_token_hash text,
  p_proof_id uuid,
  p_revision_id uuid,
  p_page_no integer,
  p_x_pct numeric,
  p_y_pct numeric,
  p_body text,
  p_author_name text,
  p_verified_email_hash text DEFAULT NULL,
  p_author_email_hash text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_link ludy_projects.portal_link;
  v_project_visibility text;
  v_project_owner uuid;
  v_creator_role text;
  v_verified boolean := false;
  v_proof ludy_projects.project_deliverable_proof;
  v_rev ludy_projects.project_deliverable_proof_revision;
  v_body text;
  v_author_name text;
  v_proof_pin_count integer := 0;
  v_rev_pin_count integer := 0;
  v_next_pin_no integer := 1;
  v_x_pct numeric(7, 4);
  v_y_pct numeric(7, 4);
  v_inserted ludy_projects.project_deliverable_proof_pin;
  v_input_sha256 text;
  v_event_id uuid;
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$'
     OR p_proof_id IS NULL OR p_revision_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_projects.portal_link l
  WHERE l.token_hash = p_token_hash
  FOR SHARE;

  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= v_now THEN
    RETURN NULL;
  END IF;

  PERFORM 1
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT p.visibility, p.owner_user_id
  INTO v_project_visibility, v_project_owner
  FROM ludy_projects.project p
  WHERE p.org_id = v_link.org_id
    AND p.id = v_link.project_id
    AND p.is_template = false
    AND p.status <> 'archived';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_link.org_id
    AND tm.user_id = v_link.created_by;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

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
    RETURN NULL;
  END IF;

  IF v_link.allowed_emails IS NOT NULL AND pg_catalog.cardinality(v_link.allowed_emails) > 0 THEN
    IF p_verified_email_hash IS NOT NULL AND p_verified_email_hash ~ '^[0-9a-f]{64}$' THEN
      SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.unnest(v_link.allowed_emails) AS ae
        WHERE ludy_projects.portal_email_sha256(ae) = p_verified_email_hash
      )
      INTO v_verified;
    END IF;
    IF NOT v_verified THEN
      RETURN pg_catalog.jsonb_build_object(
        'orgId', v_link.org_id,
        'status', 'error',
        'code', 'PORTAL_OTP_REQUIRED',
        'httpStatus', 403,
        'message', 'Cần xác thực email trước khi ghim góp ý trên bản duyệt'
      );
    END IF;
  END IF;

  IF NOT v_link.allow_client_feedback THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'PORTAL_FEEDBACK_DISABLED',
      'httpStatus', 403,
      'message', 'Liên kết cổng khách hàng này ở chế độ chỉ xem, không cho phép ghim góp ý'
    );
  END IF;

  SELECT pf.* INTO v_proof
  FROM ludy_projects.project_deliverable_proof pf
  WHERE pf.org_id = v_link.org_id
    AND pf.project_id = v_link.project_id
    AND pf.id = p_proof_id
    AND pf.portal_visible = true
    AND pf.archived_at IS NULL
    AND pf.status NOT IN ('archived', 'draft')
  FOR SHARE;
  IF v_proof.id IS NULL THEN
    RETURN NULL;
  END IF;

  IF v_proof.status = 'approved' THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'PROJECT_PROOF_ALREADY_APPROVED',
      'httpStatus', 409,
      'message', 'Bản duyệt này đã được chốt duyệt, không thể ghim thêm góp ý mới'
    );
  END IF;

  SELECT r.* INTO v_rev
  FROM ludy_projects.project_deliverable_proof_revision r
  WHERE r.org_id = v_link.org_id
    AND r.project_id = v_link.project_id
    AND r.proof_id = v_proof.id
    AND r.id = p_revision_id
  FOR SHARE;
  IF v_rev.id IS NULL THEN
    RETURN NULL;
  END IF;

  IF p_page_no IS NULL OR p_page_no < 1 OR p_page_no > v_rev.page_count THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Số trang ghim góp ý vượt ngoài phạm vi của phiên bản tệp này'
    );
  END IF;

  IF p_x_pct IS NULL OR p_y_pct IS NULL
     OR p_x_pct < 0 OR p_x_pct > 100
     OR p_y_pct < 0 OR p_y_pct > 100 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Tọa độ ghim góp ý phải nằm trong khoảng từ 0 đến 100%'
    );
  END IF;
  v_x_pct := pg_catalog.round(p_x_pct, 4);
  v_y_pct := pg_catalog.round(p_y_pct, 4);

  v_body := pg_catalog.btrim(COALESCE(p_body, ''));
  IF pg_catalog.char_length(v_body) NOT BETWEEN 1 AND 2000 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Nội dung góp ý phải từ 1 đến 2000 ký tự'
    );
  END IF;

  v_author_name := pg_catalog.btrim(COALESCE(p_author_name, ''));
  IF pg_catalog.char_length(v_author_name) NOT BETWEEN 1 AND 120 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Tên người góp ý phải từ 1 đến 120 ký tự'
    );
  END IF;

  IF p_author_email_hash IS NOT NULL AND p_author_email_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Thông tin xác thực phiên không hợp lệ'
    );
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('projects.proof.pin:' || v_link.org_id::text || ':' || v_proof.id::text, 0)
  );

  SELECT pg_catalog.count(*)::integer
  INTO v_proof_pin_count
  FROM ludy_projects.project_deliverable_proof_pin pin
  WHERE pin.org_id = v_link.org_id
    AND pin.project_id = v_link.project_id
    AND pin.proof_id = v_proof.id;
  IF v_proof_pin_count >= 200 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'PROJECT_PROOF_PINS_MAX',
      'httpStatus', 422,
      'message', 'Bản duyệt này đã đạt giới hạn tối đa 200 ghim góp ý'
    );
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_rev_pin_count
  FROM ludy_projects.project_deliverable_proof_pin pin
  WHERE pin.org_id = v_link.org_id
    AND pin.project_id = v_link.project_id
    AND pin.proof_id = v_proof.id
    AND pin.revision_id = v_rev.id;
  IF v_rev_pin_count >= 100 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'PROJECT_PROOF_PINS_MAX',
      'httpStatus', 422,
      'message', 'Phiên bản này đã đạt giới hạn tối đa 100 ghim góp ý'
    );
  END IF;

  SELECT COALESCE(pg_catalog.max(pin.pin_no), 0) + 1
  INTO v_next_pin_no
  FROM ludy_projects.project_deliverable_proof_pin pin
  WHERE pin.org_id = v_link.org_id
    AND pin.project_id = v_link.project_id
    AND pin.proof_id = v_proof.id
    AND pin.revision_id = v_rev.id;

  INSERT INTO ludy_projects.project_deliverable_proof_pin (
    org_id,
    project_id,
    proof_id,
    revision_id,
    pin_no,
    page_no,
    x_pct,
    y_pct,
    body,
    author_kind,
    author_name,
    author_email_hash,
    status,
    tainted,
    created_at,
    updated_at
  ) VALUES (
    v_link.org_id,
    v_link.project_id,
    v_proof.id,
    v_rev.id,
    v_next_pin_no,
    p_page_no,
    v_x_pct,
    v_y_pct,
    v_body,
    'client',
    v_author_name,
    CASE WHEN v_verified THEN p_author_email_hash ELSE NULL END,
    'open',
    true,
    v_now,
    v_now
  )
  RETURNING * INTO v_inserted;

  v_input_sha256 := pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to(
        v_proof.id::text || ':' || v_rev.id::text || ':' || v_inserted.id::text || ':' || v_inserted.pin_no::text,
        'UTF8'
      )
    ),
    'hex'
  );

  INSERT INTO ludy_kernel.audit_event (
    org_id,
    actor_type,
    actor_id,
    command,
    command_id,
    outcome,
    target_type,
    target_id,
    input_sha256,
    detail
  ) VALUES (
    v_link.org_id,
    'system',
    NULL,
    'projects.proof.portal_pin_create',
    ludy_kernel.uuid_v7(),
    'ok',
    'projects.project',
    v_link.project_id,
    v_input_sha256,
    pg_catalog.jsonb_build_object(
      'actor', 'projects.portal_link',
      'portalLinkId', v_link.id,
      'projectId', v_link.project_id,
      'proofId', v_proof.id,
      'revisionId', v_rev.id,
      'pinId', v_inserted.id,
      'pinNo', v_inserted.pin_no,
      'pageNo', v_inserted.page_no,
      'tainted', true
    )
  );

  INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
  VALUES (
    v_link.org_id,
    'projects.proof.pin_created',
    pg_catalog.jsonb_build_object(
      'projectId', v_link.project_id,
      'proofId', v_proof.id,
      'revisionId', v_rev.id,
      'pinId', v_inserted.id,
      'tainted', true
    ),
    'system'
  )
  RETURNING id INTO v_event_id;

  INSERT INTO ludy_kernel.outbox_pending (org_id, event_id)
  VALUES (v_link.org_id, v_event_id);

  PERFORM pg_catalog.pg_notify('ludy_outbox', '');

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_link.org_id,
    'status', 'ok',
    'pin', pg_catalog.jsonb_build_object(
      'id', v_inserted.id,
      'revisionId', v_inserted.revision_id,
      'pinNo', v_inserted.pin_no,
      'pageNo', v_inserted.page_no,
      'xPct', v_inserted.x_pct::text,
      'yPct', v_inserted.y_pct::text,
      'body', v_inserted.body,
      'authorKind', v_inserted.author_kind,
      'authorName', v_inserted.author_name,
      'status', v_inserted.status,
      'tainted', v_inserted.tainted,
      'resolvedAt', NULL,
      'createdAt', pg_catalog.to_char(v_inserted.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.portal_proof_pin_create(text, uuid, uuid, integer, numeric, numeric, text, text, text, text)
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
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_projects.portal_proof_pin_create(text, uuid, uuid, integer, numeric, numeric, text, text, text, text) FROM %I',
      r.rolname
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.portal_proof_pin_create(text, uuid, uuid, integer, numeric, numeric, text, text, text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 6. SECURITY DEFINER: ludy_projects.portal_proof_decide
--    Records a revision-pinned client sign-off (approved or changes_requested)
--    with tainted = true and strict approval lock.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_projects.portal_proof_decide(
  p_token_hash text,
  p_proof_id uuid,
  p_revision_id uuid,
  p_decision text,
  p_decided_by_name text,
  p_decision_note text DEFAULT NULL,
  p_verified_email_hash text DEFAULT NULL,
  p_decided_by_email_hash text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_link ludy_projects.portal_link;
  v_project_visibility text;
  v_project_owner uuid;
  v_creator_role text;
  v_verified boolean := false;
  v_proof ludy_projects.project_deliverable_proof;
  v_rev ludy_projects.project_deliverable_proof_revision;
  v_updated ludy_projects.project_deliverable_proof;
  v_name text;
  v_note text;
  v_input_sha256 text;
  v_event_id uuid;
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$'
     OR p_proof_id IS NULL OR p_revision_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_projects.portal_link l
  WHERE l.token_hash = p_token_hash
  FOR SHARE;

  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= v_now THEN
    RETURN NULL;
  END IF;

  PERFORM 1
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT p.visibility, p.owner_user_id
  INTO v_project_visibility, v_project_owner
  FROM ludy_projects.project p
  WHERE p.org_id = v_link.org_id
    AND p.id = v_link.project_id
    AND p.is_template = false
    AND p.status <> 'archived';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_link.org_id
    AND tm.user_id = v_link.created_by;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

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
    RETURN NULL;
  END IF;

  IF v_link.allowed_emails IS NOT NULL AND pg_catalog.cardinality(v_link.allowed_emails) > 0 THEN
    IF p_verified_email_hash IS NOT NULL AND p_verified_email_hash ~ '^[0-9a-f]{64}$' THEN
      SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.unnest(v_link.allowed_emails) AS ae
        WHERE ludy_projects.portal_email_sha256(ae) = p_verified_email_hash
      )
      INTO v_verified;
    END IF;
    IF NOT v_verified THEN
      RETURN pg_catalog.jsonb_build_object(
        'orgId', v_link.org_id,
        'status', 'error',
        'code', 'PORTAL_OTP_REQUIRED',
        'httpStatus', 403,
        'message', 'Cần xác thực email trước khi chốt duyệt bản bàn giao'
      );
    END IF;
  END IF;

  IF NOT v_link.allow_client_feedback THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'PORTAL_FEEDBACK_DISABLED',
      'httpStatus', 403,
      'message', 'Liên kết cổng khách hàng này ở chế độ chỉ xem, không cho phép chốt duyệt bản bàn giao'
    );
  END IF;

  IF p_decision IS NULL OR p_decision NOT IN ('approved', 'changes_requested') THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Quyết định duyệt không hợp lệ'
    );
  END IF;

  v_name := pg_catalog.btrim(COALESCE(p_decided_by_name, ''));
  IF pg_catalog.char_length(v_name) NOT BETWEEN 1 AND 120 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Tên người xác nhận phải từ 1 đến 120 ký tự'
    );
  END IF;

  v_note := NULLIF(pg_catalog.btrim(COALESCE(p_decision_note, '')), '');
  IF v_note IS NOT NULL AND pg_catalog.char_length(v_note) > 2000 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Ghi chú xác nhận không vượt quá 2000 ký tự'
    );
  END IF;

  IF p_decided_by_email_hash IS NOT NULL AND p_decided_by_email_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Thông tin xác thực phiên không hợp lệ'
    );
  END IF;

  SELECT pf.* INTO v_proof
  FROM ludy_projects.project_deliverable_proof pf
  WHERE pf.org_id = v_link.org_id
    AND pf.project_id = v_link.project_id
    AND pf.id = p_proof_id
    AND pf.portal_visible = true
    AND pf.archived_at IS NULL
    AND pf.status NOT IN ('archived', 'draft')
  FOR UPDATE;
  IF v_proof.id IS NULL THEN
    RETURN NULL;
  END IF;

  IF v_proof.status = 'approved' THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'PROJECT_PROOF_ALREADY_APPROVED',
      'httpStatus', 409,
      'message', 'Bản duyệt này đã được chốt duyệt trước đó'
    );
  END IF;

  SELECT r.* INTO v_rev
  FROM ludy_projects.project_deliverable_proof_revision r
  WHERE r.org_id = v_link.org_id
    AND r.project_id = v_link.project_id
    AND r.proof_id = v_proof.id
    AND r.id = p_revision_id
  FOR SHARE;
  IF v_rev.id IS NULL THEN
    RETURN NULL;
  END IF;

  IF v_rev.revision_no <> v_proof.current_revision_no THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'PROJECT_PROOF_REVISION_STALE',
      'httpStatus', 409,
      'message', 'Phiên bản này đã cũ, vui lòng tải lại và xác nhận trên phiên bản mới nhất'
    );
  END IF;

  UPDATE ludy_projects.project_deliverable_proof pf
     SET status = p_decision,
         decision = p_decision,
         decision_revision_id = v_rev.id,
         decision_note = v_note,
         decided_via = 'portal',
         decided_by_user_id = NULL,
         decided_by_name = v_name,
         decided_by_email_hash = CASE WHEN v_verified THEN p_decided_by_email_hash ELSE NULL END,
         decided_at = v_now,
         tainted = true,
         updated_at = v_now
   WHERE pf.org_id = v_proof.org_id
     AND pf.id = v_proof.id
  RETURNING pf.* INTO v_updated;

  v_input_sha256 := pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to(
        v_updated.id::text || ':' || v_rev.id::text || ':' || p_decision || ':' || pg_catalog.date_part('epoch', v_now)::text,
        'UTF8'
      )
    ),
    'hex'
  );

  INSERT INTO ludy_kernel.audit_event (
    org_id,
    actor_type,
    actor_id,
    command,
    command_id,
    outcome,
    target_type,
    target_id,
    input_sha256,
    detail
  ) VALUES (
    v_link.org_id,
    'system',
    NULL,
    'projects.proof.portal_decide',
    ludy_kernel.uuid_v7(),
    'ok',
    'projects.project',
    v_link.project_id,
    v_input_sha256,
    pg_catalog.jsonb_build_object(
      'actor', 'projects.portal_link',
      'portalLinkId', v_link.id,
      'projectId', v_link.project_id,
      'proofId', v_updated.id,
      'code', v_updated.code,
      'revisionId', v_rev.id,
      'decision', p_decision,
      'decidedVia', 'portal',
      'previousDecision', v_proof.decision,
      'previousDecisionRevisionId', v_proof.decision_revision_id,
      'previousDecidedVia', v_proof.decided_via,
      'tainted', true
    )
  );

  INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
  VALUES (
    v_link.org_id,
    'projects.proof.decided',
    pg_catalog.jsonb_build_object(
      'projectId', v_link.project_id,
      'proofId', v_updated.id,
      'code', v_updated.code,
      'revisionId', v_rev.id,
      'decision', p_decision,
      'decidedVia', 'portal',
      'tainted', true
    ),
    'system'
  )
  RETURNING id INTO v_event_id;

  INSERT INTO ludy_kernel.outbox_pending (org_id, event_id)
  VALUES (v_link.org_id, v_event_id);

  PERFORM pg_catalog.pg_notify('ludy_outbox', '');

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_link.org_id,
    'status', 'ok',
    'proof', pg_catalog.jsonb_build_object(
      'id', v_updated.id,
      'code', v_updated.code,
      'status', v_updated.status,
      'decision', v_updated.decision,
      'decisionRevisionId', v_updated.decision_revision_id,
      'decisionNote', v_updated.decision_note,
      'decidedVia', v_updated.decided_via,
      'decidedByName', v_updated.decided_by_name,
      'decidedAt', pg_catalog.to_char(v_updated.decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'tainted', v_updated.tainted,
      'updatedAt', pg_catalog.to_char(v_updated.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.portal_proof_decide(text, uuid, uuid, text, text, text, text, text)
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
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_projects.portal_proof_decide(text, uuid, uuid, text, text, text, text, text) FROM %I',
      r.rolname
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.portal_proof_decide(text, uuid, uuid, text, text, text, text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 7. SECURITY DEFINER: ludy_projects.portal_link_open_v2(text, text)
--    Preserves all existing v2 sections and adds sanitized visual deliverable
--    proofs (portal_visible = true AND archived_at IS NULL), strictly omitting
--    storage_key, sha256, email hashes, and internal staff IDs.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_projects.portal_link_open_v2(
  p_token_hash text,
  p_verified_email_hash text DEFAULT NULL
) RETURNS TABLE (page jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_link ludy_projects.portal_link;
  v_org_name text;
  v_org_slug text;
  v_project_visibility text;
  v_project_owner uuid;
  v_project_status text;
  v_project_currency text;
  v_project_billing_mode text;
  v_project_retainer_cadence text;
  v_project_retainer_hours_cap numeric(10, 2);
  v_project_retainer_rollover_mode text;
  v_project_retainer_rollover_cap_hours numeric(10, 2);
  v_project_retainer_renewal_on date;
  v_creator_role text;
  v_creator_whole_org boolean;
  v_finance_on boolean := false;
  v_brand jsonb := NULL;
  v_tasks jsonb;
  v_milestones jsonb;
  v_updates jsonb;
  v_feedback jsonb;
  v_deliverables jsonb;
  v_doc_requests jsonb;
  v_change_orders jsonb;
  v_intake_form jsonb := NULL;
  v_esign_acceptance jsonb := NULL;
  v_wiki_nb_name text := NULL;
  v_wiki_pages jsonb := '[]'::jsonb;
  v_wiki_guide jsonb := NULL;
  v_payment_bank jsonb := NULL;
  v_payment_milestones jsonb := '[]'::jsonb;
  v_payment_strip jsonb := NULL;
  v_retainer_cycles jsonb := '[]'::jsonb;
  v_retainer_statement jsonb := NULL;
  v_csat_packs jsonb := '[]'::jsonb;
  v_csat_ratings jsonb := '[]'::jsonb;
  v_csat jsonb := NULL;
  v_warranty_items jsonb := '[]'::jsonb;
  v_warranty_card jsonb := NULL;
  v_defect_tickets jsonb := '[]'::jsonb;
  v_allow_defect_intake boolean := false;
  v_proofs jsonb := '[]'::jsonb;
  v_today_vn text;
  v_verified boolean := false;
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

  SELECT t.name, t.slug INTO v_org_name, v_org_slug
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT
    p.visibility,
    p.owner_user_id,
    p.status,
    p.budget_currency,
    p.billing_mode,
    p.retainer_cadence,
    p.retainer_hours_cap,
    p.retainer_rollover_mode,
    p.retainer_rollover_cap_hours,
    p.retainer_renewal_on
  INTO
    v_project_visibility,
    v_project_owner,
    v_project_status,
    v_project_currency,
    v_project_billing_mode,
    v_project_retainer_cadence,
    v_project_retainer_hours_cap,
    v_project_retainer_rollover_mode,
    v_project_retainer_rollover_cap_hours,
    v_project_retainer_renewal_on
  FROM ludy_projects.project p
  WHERE p.org_id = v_link.org_id
    AND p.id = v_link.project_id
    AND p.is_template = false;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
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

  IF v_link.brand_name IS NOT NULL
     OR v_link.brand_logo IS NOT NULL
     OR v_link.brand_accent IS NOT NULL
     OR v_link.hide_brand_footer = true THEN
    v_brand := pg_catalog.jsonb_build_object(
      'name', v_link.brand_name,
      'logo', v_link.brand_logo,
      'accent', v_link.brand_accent,
      'hideCrove', v_link.hide_brand_footer
    );
  END IF;

  IF v_link.allowed_emails IS NOT NULL AND pg_catalog.cardinality(v_link.allowed_emails) > 0 THEN
    IF p_verified_email_hash IS NOT NULL AND p_verified_email_hash ~ '^[0-9a-f]{64}$' THEN
      SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.unnest(v_link.allowed_emails) AS ae
        WHERE ludy_projects.portal_email_sha256(ae) = p_verified_email_hash
      )
      INTO v_verified;
    END IF;
    IF NOT v_verified THEN
      RETURN QUERY SELECT pg_catalog.jsonb_build_object(
        'requiresEmailOtp', true,
        'org', pg_catalog.left(v_org_name, 200),
        'brand', v_brand,
        'expiresAt', pg_catalog.to_char(v_link.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      );
      RETURN;
    END IF;
  END IF;

  IF v_project_visibility = 'org' AND ludy_kernel.org_app_on(v_link.org_id, 'sign') THEN
    SELECT pg_catalog.jsonb_build_object(
      'url', s.url,
      'title', s.title,
      'kind', s.kind
    )
    INTO v_esign_acceptance
    FROM (
      SELECT
        '/-/sign/p/' || v_org_slug AS url,
        pg_catalog.left(tpl.title, 200) AS title,
        'public_hub'::text AS kind,
        1 AS ord,
        e.updated_at AS sort_at
      FROM ludy_sign.envelope e
      JOIN ludy_sign.template_direct_link tdl
        ON tdl.org_id = e.org_id
       AND tdl.id = e.direct_link_id
       AND tdl.enabled = true
       AND tdl.revoked_at IS NULL
       AND tdl.listed_on_public_hub = true
       AND (tdl.expires_at IS NULL OR tdl.expires_at > pg_catalog.now())
       AND (tdl.max_uses IS NULL OR tdl.uses_count < tdl.max_uses)
      JOIN ludy_sign.template tpl
        ON tpl.org_id = tdl.org_id
       AND tpl.id = tdl.template_id
       AND tpl.archived_at IS NULL
       AND tpl.status = 'active'
       AND tpl.inspect_status = 'passed'
      WHERE e.org_id = v_link.org_id
        AND e.source_kind = 'project_acceptance'
        AND e.source_id = v_link.project_id
        AND e.status IN ('sent', 'in_progress', 'completed')
      UNION ALL
      SELECT
        '/-/sign/verify#code=' || e.certificate_code AS url,
        pg_catalog.left(e.title, 200) AS title,
        'verify'::text AS kind,
        2 AS ord,
        e.updated_at AS sort_at
      FROM ludy_sign.envelope e
      WHERE e.org_id = v_link.org_id
        AND e.source_kind = 'project_acceptance'
        AND e.source_id = v_link.project_id
        AND e.status = 'completed'
        AND e.certificate_code IS NOT NULL
        AND pg_catalog.btrim(e.certificate_code) <> ''
    ) s
    ORDER BY s.ord ASC, s.sort_at DESC
    LIMIT 1;
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      CASE
        WHEN pg_catalog.jsonb_array_length(r.custom_fields) > 0 THEN
          pg_catalog.jsonb_build_object(
            'id', r.id,
            'title', r.title,
            'summary', r.summary,
            'status', r.status,
            'due', r.due,
            'milestoneId', r.milestone_id,
            'latestVerdict', r.latest_verdict,
            'customFields', r.custom_fields
          )
        ELSE
          pg_catalog.jsonb_build_object(
            'id', r.id,
            'title', r.title,
            'summary', r.summary,
            'status', r.status,
            'due', r.due,
            'milestoneId', r.milestone_id,
            'latestVerdict', r.latest_verdict
          )
      END
      ORDER BY r.sort_order ASC, r.created_at ASC, r.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_tasks
  FROM (
    SELECT
      pt.id,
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
      pjt.milestone_id,
      (
        SELECT pf.verdict
        FROM ludy_projects.portal_feedback pf
        WHERE pf.org_id = v_link.org_id
          AND pf.portal_link_id = v_link.id
          AND pf.project_id = v_link.project_id
          AND pf.portal_task_id = pt.id
        ORDER BY pf.created_at DESC, pf.id DESC
        LIMIT 1
      ) AS latest_verdict,
      COALESCE(
        (
          SELECT pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
              'fieldId', pcf.id,
              'key', pcf.key,
              'name', pcf.name,
              'fieldType', pcf.field_type,
              'textValue', CASE
                WHEN pcf.field_type = 'text' THEN ptfv.text_value
                WHEN pcf.field_type = 'url' AND ptfv.text_value ~* '^https?://' THEN ptfv.text_value
                ELSE NULL
              END,
              'numericValue', CASE
                WHEN pcf.field_type IN ('number', 'money') AND ptfv.numeric_value IS NOT NULL
                  THEN pg_catalog.regexp_replace(ptfv.numeric_value::text, '(\.\d*?[1-9])0+$|\.0+$', '\1')
                ELSE NULL
              END,
              'currencyCode', CASE
                WHEN pcf.field_type = 'money' THEN ptfv.currency_code
                ELSE NULL
              END,
              'dateValue', CASE
                WHEN pcf.field_type = 'date' AND ptfv.date_value IS NOT NULL
                  THEN pg_catalog.to_char(ptfv.date_value, 'YYYY-MM-DD')
                ELSE NULL
              END,
              'boolValue', CASE
                WHEN pcf.field_type = 'checkbox' THEN ptfv.bool_value
                ELSE NULL
              END,
              'selectedOptions', CASE
                WHEN pcf.field_type IN ('select', 'multi_select') AND ptfv.option_keys IS NOT NULL
                  THEN COALESCE(
                    (
                      SELECT pg_catalog.jsonb_agg(opt ORDER BY ord)
                      FROM pg_catalog.jsonb_array_elements(pcf.options) WITH ORDINALITY AS o(opt, ord)
                      WHERE (o.opt ->> 'key') = ANY (ptfv.option_keys)
                    ),
                    '[]'::jsonb
                  )
                ELSE NULL
              END
            )
            ORDER BY pcf.position ASC, pcf.id ASC
          )
          FROM ludy_projects.project_task_field_value ptfv
          JOIN ludy_projects.project_custom_field pcf
            ON pcf.org_id = ptfv.org_id
           AND pcf.project_id = ptfv.project_id
           AND pcf.id = ptfv.field_id
          WHERE ptfv.org_id = v_link.org_id
            AND ptfv.project_id = v_link.project_id
            AND ptfv.task_id = pt.task_id
            AND pcf.archived_at IS NULL
            AND pcf.show_in_portal = true
            AND (
              (pcf.field_type = 'text' AND ptfv.text_value IS NOT NULL)
              OR (pcf.field_type = 'url' AND ptfv.text_value IS NOT NULL AND ptfv.text_value ~* '^https?://')
              OR (pcf.field_type IN ('number', 'money') AND ptfv.numeric_value IS NOT NULL)
              OR (pcf.field_type = 'date' AND ptfv.date_value IS NOT NULL)
              OR (pcf.field_type = 'checkbox' AND ptfv.bool_value IS NOT NULL)
              OR (pcf.field_type IN ('select', 'multi_select') AND ptfv.option_keys IS NOT NULL AND pg_catalog.cardinality(ptfv.option_keys) > 0)
            )
        ),
        '[]'::jsonb
      ) AS custom_fields,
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

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', ms.id,
        'name', ms.name,
        'status', ms.status,
        'targetDate', CASE
          WHEN v_link.show_due_date AND ms.target_on IS NOT NULL
            THEN pg_catalog.to_char(ms.target_on, 'YYYY-MM-DD')
          ELSE NULL
        END,
        'totalTasks', ms.total_tasks,
        'doneTasks', ms.done_tasks,
        'progressPct', CASE
          WHEN ms.total_tasks > 0
            THEN pg_catalog.round((ms.done_tasks::numeric * 100) / ms.total_tasks::numeric)::integer
          ELSE 0
        END
      )
      ORDER BY ms.sort_key ASC, ms.created_at ASC, ms.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_milestones
  FROM (
    SELECT
      pm.id,
      pm.name,
      pm.status,
      pm.target_on,
      pm.sort_key,
      pm.created_at,
      pg_catalog.count(*)::integer AS total_tasks,
      pg_catalog.count(*) FILTER (WHERE vt.task_status = 'done')::integer AS done_tasks
    FROM (
      SELECT
        (elem ->> 'milestoneId')::uuid AS milestone_id,
        elem ->> 'status' AS task_status
      FROM pg_catalog.jsonb_array_elements(v_tasks) AS elem
      WHERE elem ->> 'milestoneId' IS NOT NULL
    ) vt
    JOIN ludy_projects.project_milestone pm
      ON pm.org_id = v_link.org_id
     AND pm.project_id = v_link.project_id
     AND pm.id = vt.milestone_id
    GROUP BY pm.id, pm.name, pm.status, pm.target_on, pm.sort_key, pm.created_at
  ) ms;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', d.id,
        'portalTaskId', d.portal_task_id,
        'taskTitle', d.task_title,
        'filename', d.filename,
        'contentType', d.content_type,
        'sizeBytes', d.size_bytes
      )
      ORDER BY d.sort_order ASC, d.created_at ASC, d.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_deliverables
  FROM (
    SELECT
      ta.id,
      pt.id AS portal_task_id,
      CASE
        WHEN m.from_meeting THEN pt.client_title
        ELSE COALESCE(pt.client_title, t.title)
      END AS task_title,
      ta.filename,
      ta.content_type,
      ta.size_bytes,
      pt.sort_order,
      ta.created_at
    FROM ludy_projects.task_attachment ta
    JOIN ludy_projects.portal_task pt
      ON pt.org_id = ta.org_id
     AND pt.portal_link_id = v_link.id
     AND pt.project_id = ta.project_id
     AND pt.task_id = ta.task_id
    JOIN ludy_projects.project_task pjt
      ON pjt.org_id = ta.org_id
     AND pjt.project_id = ta.project_id
     AND pjt.id = ta.project_task_id
     AND pjt.task_id = ta.task_id
    JOIN ludy_kernel.task t
      ON t.org_id = ta.org_id
     AND t.id = ta.task_id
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
    WHERE ta.org_id = v_link.org_id
      AND ta.project_id = v_link.project_id
      AND ta.portal_curated = true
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
    ORDER BY pt.sort_order ASC, ta.created_at ASC, ta.id ASC
    LIMIT 200
  ) d;

  IF v_project_status <> 'archived'
     AND (v_link.allowed_emails IS NULL OR pg_catalog.cardinality(v_link.allowed_emails) = 0) THEN
    SELECT pg_catalog.jsonb_build_object(
      'title', f.title,
      'description', f.description,
      'allowedFields', pg_catalog.jsonb_build_object(
        'description', COALESCE((f.allowed_fields ->> 'description')::boolean, true),
        'priority', COALESCE((f.allowed_fields ->> 'priority')::boolean, true),
        'submitterName', COALESCE((f.allowed_fields ->> 'submitterName')::boolean, true),
        'submitterContact', COALESCE((f.allowed_fields ->> 'submitterContact')::boolean, true)
      ),
      'customQuestions', f.custom_questions
    )
    INTO v_intake_form
    FROM ludy_projects.project_intake_form f
    JOIN ludy_kernel.tenant_member ftm
      ON ftm.org_id = f.org_id
     AND ftm.user_id = f.created_by
    JOIN ludy_kernel.user_account fu
      ON fu.id = ftm.user_id
     AND fu.disabled_at IS NULL
    WHERE f.org_id = v_link.org_id
      AND f.project_id = v_link.project_id
      AND f.revoked_at IS NULL
      AND (f.expires_at IS NULL OR f.expires_at > pg_catalog.now())
      AND (
        v_project_visibility = 'org'
        OR ftm.role IN ('owner', 'admin')
        OR v_project_owner = f.created_by
        OR EXISTS (
          SELECT 1
          FROM ludy_projects.project_member pm2
          WHERE pm2.org_id = v_link.org_id
            AND pm2.project_id = v_link.project_id
            AND pm2.user_id = f.created_by
        )
      )
    ORDER BY f.created_at DESC, f.id DESC
    LIMIT 1;
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', u.id,
        'title', u.title,
        'bodyMd', u.body_md,
        'aiAssisted', u.ai_assisted,
        'publishedAt', pg_catalog.to_char(u.published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
      ORDER BY u.published_at DESC, u.created_at DESC, u.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_updates
  FROM (
    SELECT
      pu.id,
      pu.title,
      pu.body_md,
      pu.ai_assisted,
      pu.published_at,
      pu.created_at
    FROM ludy_projects.portal_update pu
    WHERE pu.org_id = v_link.org_id
      AND pu.portal_link_id = v_link.id
      AND pu.project_id = v_link.project_id
      AND pu.status = 'published'
      AND pu.published_at IS NOT NULL
    ORDER BY pu.published_at DESC, pu.created_at DESC, pu.id DESC
    LIMIT 200
  ) u;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', f.id,
        'portalTaskId', f.portal_task_id,
        'verdict', f.verdict,
        'authorName', f.author_name,
        'body', f.body,
        'tainted', f.tainted,
        'replyBody', f.reply_body,
        'repliedAt', CASE
          WHEN f.replied_at IS NOT NULL
            THEN pg_catalog.to_char(f.replied_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL
        END,
        'createdAt', pg_catalog.to_char(f.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
      ORDER BY f.created_at DESC, f.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_feedback
  FROM (
    SELECT
      pf.id,
      pf.portal_task_id,
      pf.verdict,
      pf.author_name,
      pf.body,
      pf.tainted,
      pf.reply_body,
      pf.replied_at,
      pf.created_at
    FROM ludy_projects.portal_feedback pf
    WHERE pf.org_id = v_link.org_id
      AND pf.portal_link_id = v_link.id
      AND pf.project_id = v_link.project_id
    ORDER BY pf.created_at DESC, pf.id DESC
    LIMIT 200
  ) f;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', dr.id,
        'portalTaskId', dr.portal_task_id,
        'title', dr.title,
        'description', dr.description,
        'dueOn', CASE
          WHEN dr.due_on IS NOT NULL THEN pg_catalog.to_char(dr.due_on, 'YYYY-MM-DD')
          ELSE NULL
        END,
        'status', dr.status,
        'reuploadNote', dr.reupload_note,
        'filename', dr.filename,
        'contentType', dr.content_type,
        'sizeBytes', dr.size_bytes,
        'uploadedAt', CASE
          WHEN dr.uploaded_at IS NOT NULL
            THEN pg_catalog.to_char(dr.uploaded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL
        END,
        'uploaderName', dr.uploader_name,
        'tainted', dr.tainted,
        'createdAt', pg_catalog.to_char(dr.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
      ORDER BY dr.due_on ASC NULLS LAST, dr.created_at ASC, dr.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_doc_requests
  FROM (
    SELECT
      pdr.id,
      pdr.portal_task_id,
      pdr.title,
      pdr.description,
      pdr.due_on,
      pdr.status,
      pdr.reupload_note,
      pdr.filename,
      pdr.content_type,
      pdr.size_bytes,
      pdr.uploaded_at,
      pdr.uploader_name,
      pdr.tainted,
      pdr.created_at
    FROM ludy_projects.portal_document_request pdr
    WHERE pdr.org_id = v_link.org_id
      AND pdr.portal_link_id = v_link.id
      AND pdr.project_id = v_link.project_id
    ORDER BY pdr.due_on ASC NULLS LAST, pdr.created_at ASC, pdr.id ASC
    LIMIT 50
  ) dr;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', co.id,
        'code', co.code,
        'seqNo', co.seq_no,
        'title', co.title,
        'description', co.description,
        'amountDelta', co.amount_delta::text,
        'currency', v_project_currency,
        'hoursDeltaMinutes', co.hours_delta_minutes,
        'scheduleDeltaDays', co.schedule_delta_days,
        'status', co.status,
        'approvedVia', co.approved_via,
        'decisionNote', CASE WHEN co.approved_via = 'portal' THEN co.decision_note ELSE NULL END,
        'decidedByName', co.decided_by_name,
        'decidedAt', CASE
          WHEN co.decided_at IS NOT NULL
            THEN pg_catalog.to_char(co.decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL
        END,
        'tainted', co.tainted,
        'createdAt', pg_catalog.to_char(co.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
      ORDER BY co.seq_no ASC, co.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_change_orders
  FROM (
    SELECT
      pco.id,
      pco.code,
      pco.seq_no,
      pco.title,
      pco.description,
      pco.amount_delta,
      pco.hours_delta_minutes,
      pco.schedule_delta_days,
      pco.status,
      pco.approved_via,
      pco.decision_note,
      pco.decided_by_name,
      pco.decided_at,
      pco.tainted,
      pco.created_at
    FROM ludy_projects.project_change_order pco
    WHERE pco.org_id = v_link.org_id
      AND pco.project_id = v_link.project_id
      AND pco.portal_link_id = v_link.id
      AND pco.status IN ('sent', 'approved', 'declined', 'applied')
    ORDER BY pco.seq_no ASC, pco.id ASC
    LIMIT 50
  ) co;

  IF v_link.wiki_notebook_id IS NOT NULL AND v_creator_whole_org AND ludy_kernel.org_app_on(v_link.org_id, 'notes') THEN
    SELECT nb.name
      INTO v_wiki_nb_name
      FROM ludy_notes.notebook nb
     WHERE nb.org_id = v_link.org_id
       AND nb.id = v_link.wiki_notebook_id
       AND nb.visibility = 'org';
    IF FOUND THEN
      WITH RECURSIVE live_pages AS (
        SELECT
          n.id,
          n.parent_note_id,
          n.title,
          n.body,
          n.tags,
          n.pinned,
          n.updated_at
        FROM ludy_notes.note n
        WHERE n.org_id = v_link.org_id
          AND n.notebook_id = v_link.wiki_notebook_id
          AND n.visibility = 'org'
          AND n.archived_at IS NULL
          AND n.deleted_at IS NULL
      ),
      tree AS (
        SELECT
          lp.id,
          NULL::uuid AS effective_parent_id,
          0 AS depth,
          ARRAY[lp.id] AS path,
          lp.title,
          lp.body,
          lp.tags,
          lp.pinned,
          lp.updated_at
        FROM live_pages lp
        WHERE lp.parent_note_id IS NULL
           OR NOT EXISTS (SELECT 1 FROM live_pages p WHERE p.id = lp.parent_note_id)
        UNION ALL
        SELECT
          lp.id,
          lp.parent_note_id AS effective_parent_id,
          t.depth + 1 AS depth,
          t.path || lp.id AS path,
          lp.title,
          lp.body,
          lp.tags,
          lp.pinned,
          lp.updated_at
        FROM live_pages lp
        JOIN tree t
          ON lp.parent_note_id = t.id
        WHERE t.depth < 4
          AND NOT (lp.id = ANY (t.path))
      ),
      limited AS (
        SELECT
          t.id,
          t.effective_parent_id,
          t.depth,
          t.title,
          t.body,
          t.tags,
          t.pinned,
          t.updated_at
        FROM tree t
        ORDER BY t.depth ASC, t.pinned DESC, t.title ASC, t.id ASC
        LIMIT 50
      )
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', l.id,
            'parentNoteId', l.effective_parent_id,
            'depth', l.depth,
            'title', l.title,
            'body', l.body,
            'tags', pg_catalog.to_jsonb(COALESCE(l.tags, ARRAY[]::text[])),
            'updatedAt', pg_catalog.to_char(l.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          )
          ORDER BY l.depth ASC, l.pinned DESC, l.title ASC, l.id ASC
        ),
        '[]'::jsonb
      )
      INTO v_wiki_pages
      FROM limited l;

      v_wiki_guide := pg_catalog.jsonb_build_object(
        'notebookId', v_link.wiki_notebook_id,
        'notebookName', pg_catalog.left(v_wiki_nb_name, 120),
        'pages', v_wiki_pages
      );
    END IF;
  END IF;

  IF v_link.show_payment_strip = true THEN
    v_finance_on := ludy_kernel.org_app_on(v_link.org_id, 'finance');

    IF v_finance_on AND v_link.payment_bank_account_id IS NOT NULL THEN
      SELECT pg_catalog.jsonb_build_object(
        'bankCode', ban.bank_code,
        'accountNumber', ban.account_number
      )
      INTO v_payment_bank
      FROM ludy_finance.bank_account_number ban
      WHERE ban.org_id = v_link.org_id
        AND ban.id = v_link.payment_bank_account_id
        AND (
          v_creator_whole_org
          OR EXISTS (
            SELECT 1
            FROM ludy_kernel.role_assignment ra
            WHERE ra.org_id = v_link.org_id
              AND ra.user_id = v_link.created_by
              AND ra.legal_entity_id = ban.legal_entity_id
          )
        );
    END IF;

    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'milestoneId', m.id,
          'name', m.name,
          'billingStatus', m.billing_status,
          'dueOn', CASE
            WHEN m.billing_due_on IS NOT NULL THEN pg_catalog.to_char(m.billing_due_on, 'YYYY-MM-DD')
            ELSE NULL
          END,
          'currency', m.billing_currency,
          'billedAmount', m.effective_billed_amount::text,
          'collectedAmount', m.effective_collected_amount::text,
          'invoiceRef', m.invoice_ref,
          'paymentIntent', CASE
            WHEN m.intent_id IS NOT NULL THEN
              pg_catalog.jsonb_build_object(
                'status', m.intent_status,
                'amount', m.intent_amount::text,
                'paidAmount', m.intent_paid_amount::text,
                'currency', m.intent_currency,
                'paymentUrl', m.intent_payment_url,
                'qrData', m.intent_qr_data,
                'virtualAccountNumber', m.intent_va_number,
                'bankCode', m.intent_bank_code,
                'expiresAt', CASE
                  WHEN m.intent_expires_at IS NOT NULL
                    THEN pg_catalog.to_char(m.intent_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                  ELSE NULL
                END
              )
            ELSE NULL
          END
        )
        ORDER BY m.billing_due_on ASC NULLS LAST, m.sort_key ASC, m.created_at ASC, m.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_payment_milestones
    FROM (
      SELECT
        pm.id,
        pm.name,
        pm.billing_status,
        pm.billing_due_on,
        pm.billing_currency,
        CASE
          WHEN pm.billing_status IN ('invoiced', 'partially_collected', 'collected')
            THEN COALESCE(pm.billed_amount, pm.billable_amount)
          WHEN pm.billed_amount IS NOT NULL AND pm.billed_amount > 0
            THEN pm.billed_amount
          ELSE 0::numeric
        END AS effective_billed_amount,
        COALESCE(pm.collected_amount, 0::numeric) AS effective_collected_amount,
        pm.invoice_ref,
        pm.sort_key,
        pm.created_at,
        pci.id AS intent_id,
        pci.status AS intent_status,
        pci.amount AS intent_amount,
        pci.paid_amount AS intent_paid_amount,
        pci.currency AS intent_currency,
        pci.payment_url AS intent_payment_url,
        pci.qr_data AS intent_qr_data,
        pci.virtual_account_number AS intent_va_number,
        pci.bank_code AS intent_bank_code,
        pci.expires_at AS intent_expires_at
      FROM ludy_projects.project_milestone pm
      LEFT JOIN ludy_finance.payment_collection_intent pci
        ON v_finance_on
       AND pci.org_id = pm.org_id
       AND pci.id = pm.payment_intent_id
       AND (
         pci.status = 'paid'
         OR (
           pci.status IN ('pending', 'partial')
           AND (pci.expires_at IS NULL OR pci.expires_at > pg_catalog.now())
         )
       )
       AND (
         v_creator_whole_org
         OR EXISTS (
           SELECT 1
           FROM ludy_kernel.role_assignment ra
           WHERE ra.org_id = v_link.org_id
             AND ra.user_id = v_link.created_by
             AND ra.legal_entity_id = pci.legal_entity_id
         )
       )
      WHERE pm.org_id = v_link.org_id
        AND pm.project_id = v_link.project_id
        AND pm.status <> 'archived'
        AND pm.billable_amount IS NOT NULL
        AND pm.billing_status IN ('accepted', 'invoice_proposed', 'invoiced', 'partially_collected', 'collected')
      ORDER BY pm.billing_due_on ASC NULLS LAST, pm.sort_key ASC, pm.created_at ASC, pm.id ASC
      LIMIT 50
    ) m;

    v_payment_strip := pg_catalog.jsonb_build_object(
      'currency', v_project_currency,
      'bankAccount', v_payment_bank,
      'milestones', v_payment_milestones
    );
  END IF;

  IF v_link.show_retainer_statement = true THEN
    v_today_vn := pg_catalog.to_char((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD');

    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'milestoneId', c.id,
          'name', c.name,
          'periodKey', c.retainer_period_key,
          'startOn', CASE
            WHEN c.retainer_period_start_on IS NOT NULL THEN pg_catalog.to_char(c.retainer_period_start_on, 'YYYY-MM-DD')
            ELSE NULL
          END,
          'endOn', CASE
            WHEN c.retainer_period_end_on IS NOT NULL THEN pg_catalog.to_char(c.retainer_period_end_on, 'YYYY-MM-DD')
            ELSE NULL
          END,
          'billingStatus', c.billing_status,
          'hoursCap', COALESCE(c.retainer_hours_cap_snapshot, v_project_retainer_hours_cap)::text,
          'carryInHours', COALESCE(c.retainer_carry_in_hours, 0::numeric)::text,
          'billableMinutes', c.billable_minutes
        )
        ORDER BY c.retainer_period_start_on DESC NULLS LAST, c.retainer_period_key DESC, c.id DESC
      ),
      '[]'::jsonb
    )
    INTO v_retainer_cycles
    FROM (
      SELECT
        pm.id,
        pm.name,
        pm.retainer_period_key,
        pm.retainer_period_start_on,
        pm.retainer_period_end_on,
        pm.billing_status,
        pm.retainer_hours_cap_snapshot,
        pm.retainer_carry_in_hours,
        CASE
          WHEN pm.retainer_period_start_on IS NOT NULL AND pm.retainer_period_end_on IS NOT NULL THEN
            COALESCE(
              (
                SELECT pg_catalog.sum(te.duration_minutes)::integer
                FROM ludy_projects.time_entry te
                WHERE te.org_id = v_link.org_id
                  AND te.project_id = v_link.project_id
                  AND te.billable = true
                  AND te.ended_at IS NOT NULL
                  AND te.duration_minutes IS NOT NULL
                  AND te.started_at >= (pm.retainer_period_start_on::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
                  AND te.started_at < ((pm.retainer_period_end_on + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
                  AND (
                    te.task_id IS NULL
                    OR EXISTS (
                      SELECT 1
                      FROM ludy_kernel.task t
                      WHERE t.org_id = te.org_id
                        AND t.id = te.task_id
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
                    )
                  )
              ),
              0
            )
          ELSE 0
        END AS billable_minutes
      FROM ludy_projects.project_milestone pm
      WHERE pm.org_id = v_link.org_id
        AND pm.project_id = v_link.project_id
        AND pm.retainer_period_key IS NOT NULL
        AND pm.status <> 'archived'
      ORDER BY pm.retainer_period_start_on DESC NULLS LAST, pm.retainer_period_key DESC, pm.id DESC
      LIMIT 12
    ) c;

    IF v_project_billing_mode = 'retainer'
       OR v_project_retainer_cadence IS NOT NULL
       OR v_project_retainer_hours_cap IS NOT NULL
       OR pg_catalog.jsonb_array_length(v_retainer_cycles) > 0 THEN
      v_retainer_statement := pg_catalog.jsonb_build_object(
        'cadence', COALESCE(v_project_retainer_cadence, CASE WHEN v_project_billing_mode = 'retainer' THEN 'monthly' ELSE NULL END),
        'hoursCap', v_project_retainer_hours_cap::text,
        'rolloverMode', v_project_retainer_rollover_mode,
        'rolloverCapHours', v_project_retainer_rollover_cap_hours::text,
        'renewalOn', CASE
          WHEN v_project_retainer_renewal_on IS NOT NULL
            THEN pg_catalog.to_char(v_project_retainer_renewal_on, 'YYYY-MM-DD')
          ELSE NULL
        END,
        'todayVn', v_today_vn,
        'cycles', v_retainer_cycles
      );
    END IF;
  END IF;

  IF v_link.allow_handover_csat = true THEN
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', p.id,
          'kind', p.kind,
          'publishedAt', pg_catalog.to_char(p.published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        )
        ORDER BY p.published_at DESC, p.id DESC
      ),
      '[]'::jsonb
    )
    INTO v_csat_packs
    FROM (
      SELECT
        hp.id,
        hp.kind,
        pu.published_at AS published_at
      FROM ludy_projects.project_handover_pack hp
      JOIN ludy_projects.portal_update pu
        ON pu.org_id = hp.org_id
       AND pu.project_id = hp.project_id
       AND pu.id = hp.portal_update_id
       AND pu.portal_link_id = v_link.id
       AND pu.status = 'published'
       AND pu.published_at IS NOT NULL
      WHERE hp.org_id = v_link.org_id
        AND hp.project_id = v_link.project_id
        AND hp.status = 'published_to_portal'
      ORDER BY pu.published_at DESC, hp.id DESC
      LIMIT 20
    ) p;

    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', r.id,
          'targetKind', r.target_kind,
          'targetId', r.target_id,
          'rating', r.rating,
          'authorName', r.author_name,
          'note', r.note,
          'allowTestimonialUse', r.allow_testimonial_use,
          'tainted', r.tainted,
          'createdAt', pg_catalog.to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        )
        ORDER BY r.created_at DESC, r.id DESC
      ),
      '[]'::jsonb
    )
    INTO v_csat_ratings
    FROM (
      SELECT
        cr.id,
        cr.target_kind,
        cr.target_id,
        cr.rating,
        cr.author_name,
        cr.note,
        cr.allow_testimonial_use,
        cr.tainted,
        cr.created_at
      FROM ludy_projects.portal_csat_rating cr
      WHERE cr.org_id = v_link.org_id
        AND cr.portal_link_id = v_link.id
        AND cr.project_id = v_link.project_id
      ORDER BY cr.created_at DESC, cr.id DESC
      LIMIT 50
    ) r;

    v_csat := pg_catalog.jsonb_build_object(
      'projectId', v_link.project_id,
      'maxRatings', 50,
      'publishedHandoverPacks', v_csat_packs,
      'ratings', v_csat_ratings
    );
  END IF;

  v_allow_defect_intake := (
    v_link.allow_defect_intake = true
    AND v_project_visibility = 'org'
    AND v_project_status <> 'archived'
  );

  IF v_link.show_warranty_card = true THEN
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', w.id,
          'code', w.code,
          'title', w.title,
          'scopeMd', w.scope_md,
          'warrantyStartOn', pg_catalog.to_char(w.warranty_start_on, 'YYYY-MM-DD'),
          'warrantyEndOn', pg_catalog.to_char(w.warranty_end_on, 'YYYY-MM-DD'),
          'slaResponseHours', w.sla_response_hours,
          'slaResolutionHours', w.sla_resolution_hours,
          'maintenanceCadence', w.maintenance_cadence,
          'maintenanceNextDueOn', CASE
            WHEN w.maintenance_next_due_on IS NOT NULL
              THEN pg_catalog.to_char(w.maintenance_next_due_on, 'YYYY-MM-DD')
            ELSE NULL
          END,
          'status', w.status
        )
        ORDER BY w.status_rank ASC, w.warranty_end_on DESC, w.seq_no ASC, w.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_warranty_items
    FROM (
      SELECT
        pw.id,
        pw.code,
        pw.title,
        pw.scope_md,
        pw.warranty_start_on,
        pw.warranty_end_on,
        pw.sla_response_hours,
        pw.sla_resolution_hours,
        pw.maintenance_cadence,
        pw.maintenance_next_due_on,
        pw.status,
        pw.seq_no,
        CASE WHEN pw.status = 'active' THEN 0 ELSE 1 END AS status_rank
      FROM ludy_projects.project_warranty pw
      WHERE pw.org_id = v_link.org_id
        AND pw.project_id = v_link.project_id
        AND pw.status <> 'voided'
      ORDER BY CASE WHEN pw.status = 'active' THEN 0 ELSE 1 END ASC, pw.warranty_end_on DESC, pw.seq_no ASC, pw.id ASC
      LIMIT 20
    ) w;

    v_warranty_card := pg_catalog.jsonb_build_object(
      'projectId', v_link.project_id,
      'allowDefectIntake', v_allow_defect_intake,
      'warranties', v_warranty_items
    );
  END IF;

  IF v_link.show_warranty_card = true OR v_allow_defect_intake = true THEN
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', dt.id,
          'code', dt.code,
          'warrantyId', dt.warranty_id,
          'title', dt.title,
          'description', dt.description,
          'location', dt.location,
          'severity', dt.severity,
          'status', dt.status,
          'coverageVerdict', dt.coverage_verdict,
          'reporterName', dt.reporter_name,
          'slaDueAt', CASE
            WHEN dt.sla_due_at IS NOT NULL
              THEN pg_catalog.to_char(dt.sla_due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL
          END,
          'hasPhoto', (dt.photo_storage_key IS NOT NULL),
          'photoFilename', dt.photo_filename,
          'photoContentType', dt.photo_content_type,
          'photoSizeBytes', dt.photo_size_bytes,
          'resolutionNote', dt.resolution_note,
          'fixedAt', CASE
            WHEN dt.fixed_at IS NOT NULL
              THEN pg_catalog.to_char(dt.fixed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL
          END,
          'verifiedAt', CASE
            WHEN dt.verified_at IS NOT NULL
              THEN pg_catalog.to_char(dt.verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL
          END,
          'tainted', dt.tainted,
          'createdAt', pg_catalog.to_char(dt.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        )
        ORDER BY dt.created_at DESC, dt.id DESC
      ),
      '[]'::jsonb
    )
    INTO v_defect_tickets
    FROM (
      SELECT
        ps.id,
        ps.code,
        ps.warranty_id,
        ps.title,
        ps.description,
        ps.location,
        ps.severity,
        ps.status,
        ps.coverage_verdict,
        ps.reporter_name,
        ps.sla_due_at,
        ps.photo_storage_key,
        ps.photo_filename,
        ps.photo_content_type,
        ps.photo_size_bytes,
        ps.resolution_note,
        ps.fixed_at,
        ps.verified_at,
        ps.tainted,
        ps.created_at
      FROM ludy_projects.project_snag ps
      WHERE ps.org_id = v_link.org_id
        AND ps.project_id = v_link.project_id
        AND ps.portal_link_id = v_link.id
        AND ps.origin = 'portal_defect'
      ORDER BY ps.created_at DESC, ps.id DESC
      LIMIT 50
    ) dt;
  END IF;

  -- Visual deliverable proofs (#12078): portal_visible = true and not archived.
  -- Strictly omits storage_key, sha256, email hashes, linked_task_id, and internal staff IDs.
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', prf.id,
        'code', prf.code,
        'seqNo', prf.seq_no,
        'title', prf.title,
        'description', prf.description,
        'deliverableKind', prf.deliverable_kind,
        'status', prf.status,
        'currentRevisionNo', prf.current_revision_no,
        'decision', prf.decision,
        'decisionRevisionId', prf.decision_revision_id,
        'decisionNote', CASE WHEN prf.decided_via = 'portal' THEN prf.decision_note ELSE NULL END,
        'decidedVia', prf.decided_via,
        'decidedByName', prf.decided_by_name,
        'decidedAt', CASE
          WHEN prf.decided_at IS NOT NULL
            THEN pg_catalog.to_char(prf.decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL
        END,
        'tainted', prf.tainted,
        'createdAt', pg_catalog.to_char(prf.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'updatedAt', pg_catalog.to_char(prf.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'revisions', prf.revisions
      )
      ORDER BY prf.seq_no DESC, prf.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_proofs
  FROM (
    SELECT
      pf.id,
      pf.code,
      pf.seq_no,
      pf.title,
      pf.description,
      pf.deliverable_kind,
      pf.status,
      pf.current_revision_no,
      pf.decision,
      pf.decision_revision_id,
      pf.decision_note,
      pf.decided_via,
      pf.decided_by_name,
      pf.decided_at,
      pf.tainted,
      pf.created_at,
      pf.updated_at,
      COALESCE(
        (
          SELECT pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
              'id', rv.id,
              'revisionNo', rv.revision_no,
              'filename', rv.filename,
              'contentType', rv.content_type,
              'sizeBytes', rv.size_bytes,
              'pageCount', rv.page_count,
              'notes', rv.notes,
              'createdAt', pg_catalog.to_char(rv.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
              'pins', rv.pins
            )
            ORDER BY rv.revision_no DESC, rv.id DESC
          )
          FROM (
            SELECT
              r.id,
              r.revision_no,
              r.filename,
              r.content_type,
              r.size_bytes,
              r.page_count,
              r.notes,
              r.created_at,
              COALESCE(
                (
                  SELECT pg_catalog.jsonb_agg(
                    pg_catalog.jsonb_build_object(
                      'id', pn.id,
                      'revisionId', pn.revision_id,
                      'pinNo', pn.pin_no,
                      'pageNo', pn.page_no,
                      'xPct', pn.x_pct::text,
                      'yPct', pn.y_pct::text,
                      'body', pn.body,
                      'authorKind', pn.author_kind,
                      'authorName', pn.author_name,
                      'status', pn.status,
                      'tainted', pn.tainted,
                      'resolvedAt', CASE
                        WHEN pn.resolved_at IS NOT NULL
                          THEN pg_catalog.to_char(pn.resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                        ELSE NULL
                      END,
                      'createdAt', pg_catalog.to_char(pn.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                    )
                    ORDER BY pn.pin_no ASC, pn.id ASC
                  )
                  FROM (
                    SELECT
                      p.id,
                      p.revision_id,
                      p.pin_no,
                      p.page_no,
                      p.x_pct,
                      p.y_pct,
                      p.body,
                      p.author_kind,
                      p.author_name,
                      p.status,
                      p.tainted,
                      p.resolved_at,
                      p.created_at
                    FROM ludy_projects.project_deliverable_proof_pin p
                    WHERE p.org_id = r.org_id
                      AND p.project_id = r.project_id
                      AND p.proof_id = r.proof_id
                      AND p.revision_id = r.id
                    ORDER BY p.pin_no ASC, p.id ASC
                    LIMIT 100
                  ) pn
                ),
                '[]'::jsonb
              ) AS pins
            FROM ludy_projects.project_deliverable_proof_revision r
            WHERE r.org_id = pf.org_id
              AND r.project_id = pf.project_id
              AND r.proof_id = pf.id
            ORDER BY r.revision_no DESC, r.id DESC
            LIMIT 50
          ) rv
        ),
        '[]'::jsonb
      ) AS revisions
    FROM ludy_projects.project_deliverable_proof pf
    WHERE pf.org_id = v_link.org_id
      AND pf.project_id = v_link.project_id
      AND pf.portal_visible = true
      AND pf.archived_at IS NULL
      AND pf.status NOT IN ('archived', 'draft')
    ORDER BY pf.seq_no DESC, pf.id DESC
    LIMIT 50
  ) prf;

  RETURN QUERY SELECT pg_catalog.jsonb_build_object(
    'requiresEmailOtp', false,
    'org', pg_catalog.left(v_org_name, 200),
    'brand', v_brand,
    'portalLabel', v_link.label,
    'expiresAt', pg_catalog.to_char(v_link.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'showDueDate', v_link.show_due_date,
    'allowClientFeedback', v_link.allow_client_feedback,
    'allowDefectIntake', v_allow_defect_intake,
    'tasks', v_tasks,
    'milestones', v_milestones,
    'updates', v_updates,
    'feedback', v_feedback,
    'deliverables', v_deliverables,
    'intakeForm', v_intake_form,
    'esignAcceptance', v_esign_acceptance,
    'documentRequests', v_doc_requests,
    'changeOrders', v_change_orders,
    'wikiGuide', v_wiki_guide,
    'paymentStrip', v_payment_strip,
    'retainerStatement', v_retainer_statement,
    'csat', v_csat,
    'warrantyCard', v_warranty_card,
    'defectTickets', v_defect_tickets
  ) || CASE
    WHEN pg_catalog.jsonb_array_length(v_proofs) > 0
      THEN pg_catalog.jsonb_build_object('proofs', v_proofs)
    ELSE '{}'::jsonb
  END;
END $$;

REVOKE ALL ON FUNCTION ludy_projects.portal_link_open_v2(text, text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.portal_link_open_v2(text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.portal_link_open_v2(text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 8. Restate ludy_kernel.org_purge(integer) to delete all 3 proofing tables
--    in FK-safe order and collect revision storage_keys for blob cleanup.
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #12078 org_purge restates the full cross-module table list from 20270605070000_ludy_sign_envelope_change_request.sql to delete ludy_projects.project_deliverable_proof_pin, ludy_projects.project_deliverable_proof_revision, and ludy_projects.project_deliverable_proof in FK-safe order and union revision storage_keys into v_project_attachment_keys
CREATE OR REPLACE FUNCTION ludy_kernel.org_purge(p_min_days integer)
 RETURNS TABLE(outcome text, counts jsonb, blob_keys text[])
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_refusal text;
  v_n bigint;
  v_t text;
  v_deleted jsonb := '{}'::jsonb;
  v_pinned jsonb := '{}'::jsonb;
  v_anonymized bigint;
  v_keep_proposal uuid[];
  v_keep_task uuid[];
  v_keep_position uuid[];
  v_keep_run uuid[];
  v_keep_agent uuid[];
  v_keep_variant uuid[];
  v_keep_post uuid[];
  v_keep_connection uuid[];
  v_keep_party uuid[];
  v_keep_file uuid[];
  v_keep_signed_file uuid[];
  v_keys text[];
  v_conversation_keys text[];
  v_note_attachment_keys text[];
  v_project_attachment_keys text[];
  v_hr_cv_keys text[];
  v_prev_lc_messages text;
  v_pin_lc_messages boolean := false;
  -- Rows of these tables are deleted whole, in this order (children before the rows they reference).
  v_kernel_first text[] := ARRAY[
    'ludy_email.provider_event_pending', 'ludy_email.provider_account_secret', 'ludy_email.provider_account',
    'ludy_email.webhook_delivery', 'ludy_email.webhook_endpoint',
    'ludy_email.api_daily_usage',
    'ludy_email.sequence_enrollment', 'ludy_email.sequence_step', 'ludy_email.sequence',
    'ludy_email.signup_form', 'ludy_email.topic',
    'ludy_email.template_version', 'ludy_email.template', 'ludy_email.dkim_key', 'ludy_email.sender_domain',
    'ludy_messenger.outgoing_webhook_delivery', 'ludy_messenger.outgoing_webhook', 'ludy_messenger.incoming_webhook', 'ludy_messenger.read_cursor', 'ludy_messenger.message_reaction', 'ludy_messenger.message', 'ludy_messenger.channel_member', 'ludy_messenger.channel',
    'ludy_analytics.anomaly_alert', 'ludy_analytics.query_usage_daily', 'ludy_analytics.saved_view', 'ludy_analytics.cohort_retention_daily', 'ludy_analytics.metric_daily', 'ludy_analytics.data_source',
    'ludy_kernel.contact_point',
    'ludy_kernel.api_key',
    'ludy_kernel.external_mcp_action_proposal', 'ludy_kernel.external_mcp_tool', 'ludy_kernel.external_mcp_server_secret', 'ludy_kernel.external_mcp_server',
    'ludy_sign.api_key',
    'ludy_sign.playbook_check', 'ludy_sign.playbook_rule',
    'ludy_sign.webhook_delivery', 'ludy_sign.webhook',
    'ludy_sign.brand_settings', 'ludy_sign.reminder_settings', 'ludy_sign.messaging_delivery', 'ludy_sign.messaging_settings', 'ludy_sign.org_seal_config', 'ludy_sign.member_signature', 'ludy_sign.org_stamp',
    'ludy_sign.kyc_check',
    'ludy_sign.envelope_obligation',
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_catalog_source', 'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_anchor_receipt', 'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_change_request',
    'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer_page_view', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope',
    'ludy_kernel.member_vy_memory', 'ludy_kernel.member_vy_result',
    'ludy_hr.preboarding_invite', 'ludy_hr.record_minutes', 'ludy_hr.interview_booking_link', 'ludy_hr.interview_scorecard', 'ludy_hr.job_offer', 'ludy_hr.candidate', 'ludy_hr.job_opening',
    'ludy_hr.payroll_bank_template', 'ludy_hr.dependent_request', 'ludy_hr.payroll_dependent', 'ludy_hr.kiosk_offline_punch', 'ludy_hr.employee_kiosk_pin', 'ludy_hr.branch_qr_secret', 'ludy_hr.attendance_log', 'ludy_hr.kiosk_device', 'ludy_hr.attendance_qr_config', 'ludy_hr.workplace_geofence', 'ludy_hr.overtime_request', 'ludy_hr.probation_review', 'ludy_hr.leave_request', 'ludy_hr.payroll_leave_entry', 'ludy_hr.offboarding_task', 'ludy_hr.employee_asset_handover', 'ludy_hr.onboarding_submission', 'ludy_hr.one_on_one_note', 'ludy_hr.okr_key_result', 'ludy_hr.okr_objective', 'ludy_hr.shift_open_claim', 'ludy_hr.shift_open_slot', 'ludy_hr.shift_swap_request', 'ludy_hr.shift_assignment', 'ludy_hr.shift_staffing_target', 'ludy_hr.shift_template', 'ludy_hr.pulse_participation', 'ludy_hr.pulse_response', 'ludy_hr.pulse_survey_secret', 'ludy_hr.pulse_survey', 'ludy_hr.chat_delivery', 'ludy_hr.member_chat_link', 'ludy_hr.chat_channel_target', 'ludy_hr.chat_channel', 'ludy_hr.contractor_payout', 'ludy_hr.contractor_commitment', 'ludy_hr.contractor', 'ludy_hr.payroll_employee', 'ludy_hr.work_location', 'ludy_hr.department',
    'ludy_meetings.sample_dismissal', 'ludy_meetings.tracker_alert', 'ludy_meetings.tracker_term', 'ludy_meetings.glossary_term', 'ludy_meetings.minutes_template', 'ludy_meetings.chat_post_body', 'ludy_meetings.chat_post', 'ludy_meetings.chat_channel_target', 'ludy_meetings.chat_channel', 'ludy_meetings.morning_brief_lines', 'ludy_meetings.morning_notice', 'ludy_meetings.weekly_notice', 'ludy_meetings.calendar_agenda', 'ludy_meetings.bot_session', 'ludy_meetings.capture_session', 'ludy_meetings.hook_delivery', 'ludy_meetings.member_hook', 'ludy_meetings.minutes_version', 'ludy_meetings.translation', 'ludy_meetings.meeting_brief_draft', 'ludy_meetings.meeting_note', 'ludy_meetings.media_key', 'ludy_meetings.minutes_hr_link', 'ludy_meetings.minutes_link', 'ludy_meetings.meeting_label', 'ludy_meetings.action_item', 'ludy_meetings.meeting_result', 'ludy_meetings.transcript_segment', 'ludy_meetings.live_line', 'ludy_meetings.live_chunk', 'ludy_meetings.audio_segment', 'ludy_meetings.meeting_video', 'ludy_meetings.meeting_reader', 'ludy_meetings.meeting',
    'ludy_kernel.zalo_broadcast', 'ludy_kernel.zalo_broadcast_opt_out', 'ludy_kernel.zalo_broadcast_config',
    'ludy_crm.dy_action_bundle', 'ludy_crm.pre_meeting_brief',
    'ludy_kernel.saved_reply', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_finance.ad_invoice_posting', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.notebook_share_otp', 'ludy_notes.notebook_share_link', 'ludy_notes.sop_onboarding_assignment', 'ludy_notes.sop_onboarding_pack_item', 'ludy_notes.sop_onboarding_pack', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
    'ludy_projects.project_deliverable_proof_pin', 'ludy_projects.project_deliverable_proof_revision', 'ludy_projects.project_deliverable_proof',
    'ludy_projects.project_snag', 'ludy_projects.project_warranty',
    'ludy_projects.project_cash_advance_settlement', 'ludy_projects.project_cash_advance', 'ludy_projects.project_material_return', 'ludy_projects.project_material_issue',
    'ludy_projects.project_work_order_attachment', 'ludy_projects.project_work_order_submission', 'ludy_projects.project_work_order',
    'ludy_projects.project_expense',
    'ludy_projects.project_budget_line',
    'ludy_projects.project_intake_form',
    'ludy_projects.portal_notification', 'ludy_projects.portal_zns_consent', 'ludy_projects.portal_messaging_settings', 'ludy_projects.portal_otp', 'ludy_projects.portal_csat_rating', 'ludy_projects.portal_feedback', 'ludy_projects.portal_update', 'ludy_projects.portal_document_request', 'ludy_projects.portal_task', 'ludy_projects.project_change_order', 'ludy_projects.portal_link',
    'ludy_projects.github_webhook_notice', 'ludy_projects.github_webhook_hook', 'ludy_projects.github_sync_delivery', 'ludy_projects.github_task_link', 'ludy_projects.github_project_repo', 'ludy_projects.github_project_binding',
    'ludy_projects.project_cycle_snapshot', 'ludy_projects.project_cycle_task_history',
    'ludy_projects.project_comms_read', 'ludy_projects.project_comms_attachment', 'ludy_projects.project_comms_bookmark', 'ludy_projects.project_comms_message', 'ludy_projects.project_comms_thread', 'ludy_projects.project_comms_channel',
    'ludy_projects.task_attachment', 'ludy_projects.task_attachment_blob_cleanup', 'ludy_projects.project_automation_proposal', 'ludy_projects.project_automation_run', 'ludy_projects.project_automation_rule', 'ludy_projects.project_issue_template', 'ludy_projects.project_task_label', 'ludy_projects.project_label', 'ludy_projects.project_triage_item', 'ludy_projects.time_entry', 'ludy_projects.task_dependency', 'ludy_projects.project_task', 'ludy_projects.project_column', 'ludy_projects.project_cycle', 'ludy_projects.project_goal_link', 'ludy_projects.project_goal', 'ludy_projects.project_task_field_value', 'ludy_projects.project_custom_field', 'ludy_projects.project_meta_field_value', 'ludy_projects.project_meta_field', 'ludy_projects.sop_playbook_run', 'ludy_projects.sop_playbook', 'ludy_projects.project_milestone', 'ludy_projects.project_member', 'ludy_projects.member_capacity', 'ludy_projects.project_saved_view', 'ludy_projects.project',
    'ludy_kernel.activity', 'ludy_kernel.agent_wakeup', 'ludy_kernel.extraction',
    'ludy_kernel.push_subscription', 'ludy_kernel.native_push_device', 'ludy_kernel.native_push_sent', 'ludy_kernel.notification', 'ludy_kernel.notification_mute', 'ludy_kernel.inbox_item',
    'ludy_kernel.mail_event', 'ludy_kernel.mail_suppression', 'ludy_kernel.mail_message',
    'ludy_kernel.org_external_link', 'ludy_kernel.member_invite', 'ludy_kernel.auth_session_org', 'ludy_kernel.inbound_drop',
    'ludy_kernel.idempotency_key', 'ludy_kernel.extension_token', 'ludy_kernel.extension_auth_code', 'ludy_kernel.agent_wake_delivery', 'ludy_kernel.agent_wake_signal_seen', 'ludy_kernel.agent_grant_wake', 'ludy_kernel.agent_grant', 'ludy_kernel.partner_grant', 'ludy_kernel.oauth_state', 'ludy_kernel.outbox_pending', 'ludy_kernel.outbox_held',
    'ludy_kernel.proposal_policy', 'ludy_kernel.refusal_tally', 'ludy_kernel.tax_lookup_cache', 'ludy_kernel.tax_obligation_done',
    'ludy_kernel.usage_deferral', 'ludy_kernel.file_upload', 'ludy_kernel.record_le',
    'ludy_kernel.ai_step', 'ludy_kernel.coworker_provision_retry', 'ludy_kernel.ai_budget_reservation', 'ludy_kernel.budget_policy', 'ludy_kernel.kill_switch', 'ludy_kernel.credential', 'ludy_kernel.subject_key', 'ludy_kernel.calendar_credential',
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_profile', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.pipeline', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page', 'ludy_social.brand_voice',
    'ludy_social.calendar_feed', 'ludy_social.calendar_note', 'ludy_social.channel_policy',
    'ludy_social.channel_set', 'ludy_social.chat_alert_target', 'ludy_social.chat_alert',
    'ludy_social.feed_item', 'ludy_social.feed', 'ludy_social.idea_label', 'ludy_social.idea',
    'ludy_social.post_label', 'ludy_social.queue_slot', 'ludy_social.queue', 'ludy_social.label',
    'ludy_social.link_preview', 'ludy_social.listening_item', 'ludy_social.listening_source_secret', 'ludy_social.listening_source',
    'ludy_social.media_tag', 'ludy_social.metric_snapshot',
    'ludy_social.notification', 'ludy_social.notification_mail_off', 'ludy_social.notification_mute', 'ludy_social.occasion_off',
    'ludy_social.post_comment', 'ludy_social.post_media', 'ludy_social.post_version', 'ludy_social.publish_hold', 'ludy_social.report_link',
    'ludy_social.report_schedule_run', 'ludy_social.report_schedule', 'ludy_social.review_feedback',
    'ludy_social.review_link_post', 'ludy_social.review_link', 'ludy_social.short_link_click',
    'ludy_social.short_link', 'ludy_social.snippet', 'ludy_social.watermark', 'ludy_social.report_branding', 'ludy_social.goal', 'ludy_social.banned_word', 'ludy_social.external_import', 'ludy_social.external_post', 'ludy_social.review_check', 'ludy_social.digest_week', 'ludy_social.channel_option', 'ludy_social.media_attribution', 'ludy_social.saved_view', 'ludy_social.media_archive'];
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ORG_PURGE_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'ORG_PURGE_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('kernel.org.purge:' || v_org::text, 0));
  PERFORM 1 FROM ludy_kernel.tenant t WHERE t.org_id = v_org FOR UPDATE;
  v_refusal := ludy_kernel.org_purge_refusal(v_org, p_min_days);
  IF v_refusal IS NOT NULL THEN
    outcome := v_refusal;
    RETURN NEXT;
    RETURN;
  END IF;

  PERFORM pg_catalog.set_config('ludy.org_purge', v_org::text, true);
  DELETE FROM ludy_email.campaign_link cl WHERE cl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_link', v_n);
  DELETE FROM ludy_email.campaign_recipient cr WHERE cr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_recipient', v_n);
  DELETE FROM ludy_email.campaign_approval ca WHERE ca.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_approval', v_n);
  DELETE FROM ludy_email.campaign c WHERE c.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign', v_n);
  DELETE FROM ludy_email.audience_member am WHERE am.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.audience_member', v_n);
  DELETE FROM ludy_email.audience a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.audience', v_n);
  DELETE FROM ludy_email.marketing_setting ms WHERE ms.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.marketing_setting', v_n);
  DELETE FROM ludy_email.unsubscribe_revocation ur WHERE ur.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.unsubscribe_revocation', v_n);
  DELETE FROM ludy_email.opt_in_token oit WHERE oit.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.opt_in_token', v_n);
  DELETE FROM ludy_email.subscription sub WHERE sub.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.subscription', v_n);
  DELETE FROM ludy_email.consent_event ce WHERE ce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.consent_event', v_n);
  DELETE FROM ludy_kernel.task_comment c WHERE c.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.task_comment', v_n);
  DELETE FROM ludy_social.post_approval a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post_approval', v_n);
  DELETE FROM ludy_sign.signing_event se WHERE se.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_sign.signing_event', v_n);
  v_keep_signed_file := ARRAY(SELECT d.signed_file_id FROM ludy_finance.einvoice_draft d WHERE d.org_id = v_org AND d.signed_file_id IS NOT NULL);
  DELETE FROM ludy_finance.einvoice_notice n WHERE n.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_notice', v_n);
  DELETE FROM ludy_finance.supplier_payment sp WHERE sp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_payment', v_n);
  DELETE FROM ludy_finance.supplier_bank_account_change h WHERE h.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account_change', v_n);
  DELETE FROM ludy_finance.supplier_bank_account b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account', v_n);
  DELETE FROM ludy_finance.recurring_sales_invoice_run rsr WHERE rsr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_sales_invoice_run', v_n);
  DELETE FROM ludy_finance.recurring_sales_invoice rsi WHERE rsi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_sales_invoice', v_n);
  DELETE FROM ludy_finance.einvoice_draft_line l WHERE l.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_draft_line', v_n);
  DELETE FROM ludy_finance.einvoice_draft d WHERE d.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_draft', v_n);
  DELETE FROM ludy_hr.review_participant rp WHERE rp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_participant', v_n);
  DELETE FROM ludy_hr.review_cycle rc WHERE rc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_cycle', v_n);
  DELETE FROM ludy_hr.candidate_email_delivery ced WHERE ced.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.candidate_email_delivery', v_n);
  DELETE FROM ludy_hr.candidate_stage_transition cst WHERE cst.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.candidate_stage_transition', v_n);
  DELETE FROM ludy_hr.attendance_import_batch aib WHERE aib.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_import_batch', v_n);
  DELETE FROM ludy_hr.employee_profile_change_request pcr WHERE pcr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_profile_change_request', v_n);
  DELETE FROM ludy_hr.employment_letter_request elr WHERE elr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employment_letter_request', v_n);
  DELETE FROM ludy_hr.pit_finalization_item pfi WHERE pfi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.pit_finalization_item', v_n);
  DELETE FROM ludy_hr.approval_delegation ad WHERE ad.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.approval_delegation', v_n);
  DELETE FROM ludy_hr.salary_advance_installment sai WHERE sai.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.salary_advance_installment', v_n);
  DELETE FROM ludy_hr.salary_advance_request r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.salary_advance_request', v_n);
  DELETE FROM ludy_hr.leave_carryover_entry lce WHERE lce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.leave_carryover_entry', v_n);
  DELETE FROM ludy_hr.employee_recognition_discipline erd WHERE erd.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_recognition_discipline', v_n);
  DELETE FROM ludy_hr.payroll_adjustment_item a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_adjustment_item', v_n);
  DELETE FROM ludy_hr.commission_statement_line csl WHERE csl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.commission_statement_line', v_n);
  DELETE FROM ludy_hr.commission_plan cp WHERE cp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.commission_plan', v_n);
  DELETE FROM ludy_hr.headcount_budget_line hbl WHERE hbl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.headcount_budget_line', v_n);
  DELETE FROM ludy_hr.payroll_budget_plan pbp WHERE pbp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_budget_plan', v_n);
  DELETE FROM ludy_hr.global_deduction_rule gdr WHERE gdr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.global_deduction_rule', v_n);
  DELETE FROM ludy_hr.staff_expense_claim sec WHERE sec.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.staff_expense_claim', v_n);
  DELETE FROM ludy_hr.staff_expense_policy sep WHERE sep.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.staff_expense_policy', v_n);
  DELETE FROM ludy_hr.business_trip_expense bte WHERE bte.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.business_trip_expense', v_n);
  DELETE FROM ludy_hr.kpi_commission_entry kce WHERE kce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.kpi_commission_entry', v_n);
  DELETE FROM ludy_hr.recurring_allowance ra WHERE ra.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.recurring_allowance', v_n);
  DELETE FROM ludy_hr.attendance_bonus_policy abp WHERE abp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_bonus_policy', v_n);
  DELETE FROM ludy_hr.comp_off_entry coe WHERE coe.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.comp_off_entry', v_n);
  DELETE FROM ludy_hr.timesheet_confirmation tc WHERE tc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.timesheet_confirmation', v_n);
  DELETE FROM ludy_hr.timesheet_period tp WHERE tp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.timesheet_period', v_n);
  DELETE FROM ludy_hr.attendance_correction_request acr WHERE acr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_correction_request', v_n);
  DELETE FROM ludy_hr.org_holiday_override oho WHERE oho.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.org_holiday_override', v_n);
  DELETE FROM ludy_hr.business_trip_request b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.business_trip_request', v_n);
  DELETE FROM ludy_hr.payslip_email_delivery ped WHERE ped.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payslip_email_delivery', v_n);
  DELETE FROM ludy_hr.payslip_receipt pr WHERE pr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payslip_receipt', v_n);
  DELETE FROM ludy_hr.policy_acknowledgement pa WHERE pa.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.policy_acknowledgement', v_n);
  DELETE FROM ludy_hr.bhxh_c12_reconcile bcr WHERE bcr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.bhxh_c12_reconcile', v_n);
  DELETE FROM ludy_hr.payroll_branch_allocation pba WHERE pba.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_branch_allocation', v_n);
  DELETE FROM ludy_hr.payroll_line l WHERE l.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_line', v_n);
  DELETE FROM ludy_hr.payroll_run r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_run', v_n);
  DELETE FROM ludy_hr.contract_addendum ca WHERE ca.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.contract_addendum', v_n);
  DELETE FROM ludy_hr.employee_certificate ec WHERE ec.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_certificate', v_n);
  DELETE FROM ludy_hr.employee_document ed WHERE ed.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_document', v_n);
  DELETE FROM ludy_hr.payroll_employment e WHERE e.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_employment', v_n);
  -- ludy_kernel.tax_profile_purge_gate() (BEFORE DELETE trigger a_tax_profile_purge_gate) checks the exact
  -- PG_CONTEXT caller frame for the statement below: keep `DELETE FROM ludy_kernel.tax_profile tp WHERE tp.org_id = v_org;`
  -- verbatim inside the ludy.org_purge window (covered by books-regime-write-path.db.test.ts).
  -- Pin lc_messages to 'C' when running as superuser so non-English server locales do not translate PG_CONTEXT
  -- frames (#6293), then restore the prior lc_messages value immediately after.
  v_prev_lc_messages := pg_catalog.current_setting('lc_messages', true);
  v_pin_lc_messages := coalesce(v_prev_lc_messages, '') NOT IN ('C', 'POSIX')
    AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper);
  IF v_pin_lc_messages THEN
    PERFORM pg_catalog.set_config('lc_messages', 'C', true);
  END IF;
  DELETE FROM ludy_kernel.tax_profile tp WHERE tp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.tax_profile', v_n);
  IF v_pin_lc_messages THEN
    PERFORM pg_catalog.set_config('lc_messages', coalesce(v_prev_lc_messages, ''), true);
  END IF;
  PERFORM pg_catalog.set_config('ludy.org_purge', '', true);

  v_keep_proposal := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT d.proposal_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.proposal_id IS NOT NULL
      UNION
      SELECT c.proposal_id FROM ludy_finance.cash_voucher c WHERE c.org_id = v_org AND c.proposal_id IS NOT NULL
      UNION
      SELECT j.proposal_id FROM ludy_finance.journal_voucher j WHERE j.org_id = v_org AND j.proposal_id IS NOT NULL
      UNION
      SELECT a.proposal_id FROM ludy_finance.employee_advance a WHERE a.org_id = v_org AND a.proposal_id IS NOT NULL
      UNION
      SELECT ec.proposal_id FROM ludy_finance.expense_claim ec WHERE ec.org_id = v_org AND ec.proposal_id IS NOT NULL
      UNION
      SELECT e.source_id FROM ludy_finance.journal_entry e
      WHERE e.org_id = v_org AND e.source_type = 'kernel.proposal' AND e.source_id IS NOT NULL
      UNION
      SELECT p.id FROM ludy_kernel.proposal p
      WHERE p.org_id = v_org AND p.command = 'finance.journal.reverse' AND p.status = 'executed'
        AND EXISTS (SELECT 1 FROM ludy_finance.journal_entry e
                    WHERE e.org_id = v_org AND e.source_type = 'reversal' AND e.reverses_entry_id::pg_catalog.text = pg_catalog.lower(p.payload ->> 'entryId'))
      UNION
      SELECT r.resubmitted_from FROM ludy_kernel.proposal r JOIN k ON r.org_id = v_org AND r.id = k.id WHERE r.resubmitted_from IS NOT NULL
    ) SELECT id FROM k);
  v_keep_task := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT c.task_id FROM ludy_kernel.task_comment c WHERE c.org_id = v_org
      UNION
      SELECT r.source_task_id FROM ludy_kernel.proposal r
      WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND r.source_task_id IS NOT NULL
      UNION
      SELECT t.parent_task_id FROM ludy_kernel.task t JOIN k ON t.org_id = v_org AND t.id = k.id WHERE t.parent_task_id IS NOT NULL
    ) SELECT id FROM k);
  v_keep_run := ARRAY(
    SELECT t.checkout_run_id FROM ludy_kernel.task t
    WHERE t.org_id = v_org AND t.id = ANY (v_keep_task) AND t.checkout_run_id IS NOT NULL
    UNION
    SELECT r.requested_by_run FROM ludy_kernel.proposal r
    WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND r.requested_by_run IS NOT NULL);
  v_keep_position := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT t.assignee_position_id FROM ludy_kernel.task t
      WHERE t.org_id = v_org AND t.id = ANY (v_keep_task) AND t.assignee_position_id IS NOT NULL
      UNION
      SELECT p.reports_to FROM ludy_kernel.position p JOIN k ON p.org_id = v_org AND p.id = k.id WHERE p.reports_to IS NOT NULL
    ) SELECT id FROM k);
  v_keep_agent := ARRAY(
    SELECT p.holder_agent_id FROM ludy_kernel.position p
    WHERE p.org_id = v_org AND p.id = ANY (v_keep_position) AND p.holder_agent_id IS NOT NULL
    UNION
    SELECT r.agent_id FROM ludy_kernel.ai_run r WHERE r.org_id = v_org AND r.id = ANY (v_keep_run) AND r.agent_id IS NOT NULL
    UNION
    SELECT a.agent FROM ludy_kernel.proposal r
    CROSS JOIN LATERAL (VALUES (r.requested_by_agent), (r.decided_by_agent)) a(agent)
    WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND a.agent IS NOT NULL);
  v_keep_variant := ARRAY(SELECT DISTINCT a.variant_id FROM ludy_social.post_approval a WHERE a.org_id = v_org);
  v_keep_post := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT a.post_id FROM ludy_social.post_approval a WHERE a.org_id = v_org
      UNION
      SELECT s.src FROM ludy_social.post p JOIN k ON p.org_id = v_org AND p.id = k.id
      CROSS JOIN LATERAL (VALUES (p.repost_of), (p.recurrence_source_id)) s(src) WHERE s.src IS NOT NULL
    ) SELECT id FROM k);
  v_keep_connection := ARRAY(
    SELECT DISTINCT v.channel_connection_id FROM ludy_social.post_variant v
    WHERE v.org_id = v_org AND v.id = ANY (v_keep_variant) AND v.channel_connection_id IS NOT NULL);
  v_keep_party := ARRAY(
    SELECT d.party_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.party_id IS NOT NULL
    UNION
    SELECT c.party_id FROM ludy_finance.cash_voucher c WHERE c.org_id = v_org AND c.party_id IS NOT NULL
    UNION
    SELECT l.party_id FROM ludy_finance.journal_line l WHERE l.org_id = v_org AND l.party_id IS NOT NULL);
  v_keep_file := ARRAY(
    SELECT d.source_file_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.source_file_id IS NOT NULL
    UNION
    SELECT x.file_id
    FROM ludy_finance.purchase_document d
    JOIN ludy_kernel.extraction x ON x.org_id = d.org_id AND x.original_of_proposal_id = d.proposal_id
    WHERE d.org_id = v_org AND d.proposal_id IS NOT NULL
    UNION
    SELECT l.file_id FROM ludy_finance.portal_invoice_list l WHERE l.org_id = v_org AND l.file_id IS NOT NULL
    UNION
    SELECT r.file_id FROM ludy_finance.tax_filing_receipt r WHERE r.org_id = v_org AND r.file_id IS NOT NULL
    UNION
    SELECT e.attachment_file_id FROM ludy_finance.tax_risk_explanation e WHERE e.org_id = v_org AND e.attachment_file_id IS NOT NULL);
  v_keep_file := v_keep_file || v_keep_signed_file;

  DELETE FROM ludy_finance.expense_claim_line WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_claim_line', v_n);
  DELETE FROM ludy_finance.expense_claim WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_claim', v_n);
  DELETE FROM ludy_finance.employee_advance WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.employee_advance', v_n);

  DELETE FROM ludy_finance.recurring_expense_generation WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_expense_generation', v_n);
  DELETE FROM ludy_finance.recurring_expense_template WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_expense_template', v_n);
  DELETE FROM ludy_finance.expense_budget WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_budget', v_n);

  DELETE FROM ludy_kernel.proposal r WHERE r.org_id = v_org AND r.id <> ALL (v_keep_proposal);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.proposal', v_n);

  v_conversation_keys := ARRAY(
    SELECT a.storage_key FROM ludy_kernel.conversation_attachment a
    WHERE a.org_id = v_org AND a.state = 'stored' AND a.storage_key LIKE 'conversation/' || v_org::text || '/%' ORDER BY 1);
  v_note_attachment_keys := ARRAY(
    SELECT a.storage_key FROM ludy_notes.attachment a
    WHERE a.org_id = v_org AND a.storage_key LIKE 'notes/' || v_org::text || '/%' ORDER BY 1);
  v_project_attachment_keys := ARRAY(
    SELECT DISTINCT k FROM (
      SELECT a.storage_key AS k FROM ludy_projects.task_attachment a
      WHERE a.org_id = v_org AND a.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ca.storage_key AS k FROM ludy_projects.project_comms_attachment ca
      WHERE ca.org_id = v_org AND ca.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT d.storage_key AS k FROM ludy_projects.task_attachment_blob_cleanup d
      WHERE d.org_id = v_org AND d.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT d.storage_key AS k FROM ludy_projects.portal_document_request d
      WHERE d.org_id = v_org AND d.storage_key IS NOT NULL AND d.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT wa.storage_key AS k FROM ludy_projects.project_work_order_attachment wa
      WHERE wa.org_id = v_org AND wa.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ps.photo_storage_key AS k FROM ludy_projects.project_snag ps
      WHERE ps.org_id = v_org AND ps.photo_storage_key IS NOT NULL AND ps.photo_storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ps.resolved_photo_storage_key AS k FROM ludy_projects.project_snag ps
      WHERE ps.org_id = v_org AND ps.resolved_photo_storage_key IS NOT NULL AND ps.resolved_photo_storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT pr.storage_key AS k FROM ludy_projects.project_deliverable_proof_revision pr
      WHERE pr.org_id = v_org AND pr.storage_key LIKE 'projects/' || v_org::text || '/%'
    ) s ORDER BY 1);
  v_hr_cv_keys := ARRAY(
    SELECT DISTINCT c.cv_storage_key FROM ludy_hr.candidate c
    WHERE c.org_id = v_org AND c.cv_storage_key IS NOT NULL AND c.cv_storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = c.cv_storage_key)
    ORDER BY 1);

  INSERT INTO ludy_kernel.coworker_agent_end (org_id, external_agent_id)
  SELECT e.org_id, e.external_agent_id
  FROM ludy_kernel.org_coworker_entitlement e
  WHERE e.org_id = v_org AND e.coworker_key = 'gm' AND e.external_agent_id IS NOT NULL
  ON CONFLICT (org_id, external_agent_id) DO NOTHING;

  FOREACH v_t IN ARRAY v_kernel_first || v_social LOOP
    EXECUTE pg_catalog.format('DELETE FROM %s WHERE org_id = $1', v_t::regclass) USING v_org;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_deleted := v_deleted || pg_catalog.jsonb_build_object(v_t, v_n);
  END LOOP;

  DELETE FROM ludy_finance.stock_lot l
  WHERE l.org_id = v_org
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_move m WHERE m.org_id = v_org AND m.lot_id = l.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_transfer_line tl WHERE tl.org_id = v_org AND tl.lot_id = l.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_count_line cl WHERE cl.org_id = v_org AND cl.lot_id = l.id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.stock_lot', v_n);

  DELETE FROM ludy_finance.stock_item i
  WHERE i.org_id = v_org
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_move m WHERE m.org_id = v_org AND m.item_id = i.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_lot l WHERE l.org_id = v_org AND l.item_id = i.id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.stock_item', v_n);

  DELETE FROM ludy_social.post_variant v WHERE v.org_id = v_org AND v.id <> ALL (v_keep_variant);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post_variant', v_n);
  DELETE FROM ludy_social.post p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_post);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post', v_n);
  DELETE FROM ludy_kernel.channel_connection c WHERE c.org_id = v_org AND c.id <> ALL (v_keep_connection);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.channel_connection', v_n);

  DELETE FROM ludy_ads.ad_token_seal s WHERE s.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_token_seal', v_n);
  DELETE FROM ludy_ads.ad_token_revoke r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_token_revoke', v_n);

  DELETE FROM ludy_kernel.task t WHERE t.org_id = v_org AND t.id <> ALL (v_keep_task);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.task', v_n);
  DELETE FROM ludy_kernel.ai_run r WHERE r.org_id = v_org AND r.id <> ALL (v_keep_run);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.ai_run', v_n);
  DELETE FROM ludy_kernel.position p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_position);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.position', v_n);
  DELETE FROM ludy_kernel.agent a WHERE a.org_id = v_org AND a.id <> ALL (v_keep_agent);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.agent', v_n);

  DELETE FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.tenant_member', v_n);

  UPDATE ludy_kernel.party p SET duplicate_of = NULL
  WHERE p.org_id = v_org AND p.id = ANY (v_keep_party) AND p.duplicate_of IS NOT NULL;
  UPDATE ludy_kernel.party p SET address = NULL, email = NULL, email_trust = NULL, email_source_conversation_id = NULL, phone = NULL, phone_trust = NULL, phone_source_conversation_id = NULL, job_title = NULL, website = NULL, verified_by = NULL
  WHERE p.org_id = v_org AND p.id = ANY (v_keep_party)
    AND (p.address IS NOT NULL OR p.email IS NOT NULL OR p.email_trust IS NOT NULL OR p.email_source_conversation_id IS NOT NULL OR p.phone IS NOT NULL OR p.phone_trust IS NOT NULL OR p.phone_source_conversation_id IS NOT NULL OR p.job_title IS NOT NULL OR p.website IS NOT NULL OR p.verified_by IS NOT NULL);
  GET DIAGNOSTICS v_anonymized = ROW_COUNT;
  DELETE FROM ludy_kernel.party p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_party);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.party', v_n);

  WITH gone AS (
    DELETE FROM ludy_kernel.file f WHERE f.org_id = v_org AND f.id <> ALL (v_keep_file) RETURNING f.storage_key
  )
  SELECT pg_catalog.count(*), ARRAY(
    SELECT DISTINCT g.storage_key FROM gone g
    WHERE g.storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = g.storage_key)
    ORDER BY 1)
  INTO v_n, v_keys FROM gone;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.file', v_n);
  v_keys := ARRAY(
    SELECT DISTINCT x FROM pg_catalog.unnest(COALESCE(v_keys, ARRAY[]::text[]) || v_hr_cv_keys) AS x ORDER BY 1
  ) || v_conversation_keys || v_note_attachment_keys || v_project_attachment_keys;

  DELETE FROM ludy_kernel.inbound_message m WHERE m.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.inbound_message', v_n);

  v_pinned := pg_catalog.jsonb_build_object(
    'ludy_kernel.task_comment', (SELECT pg_catalog.count(*) FROM ludy_kernel.task_comment c WHERE c.org_id = v_org),
    'ludy_kernel.task', pg_catalog.cardinality(v_keep_task),
    'ludy_kernel.ai_run', pg_catalog.cardinality(v_keep_run),
    'ludy_kernel.position', pg_catalog.cardinality(v_keep_position),
    'ludy_kernel.agent', pg_catalog.cardinality(v_keep_agent),
    'ludy_social.post_approval', (SELECT pg_catalog.count(*) FROM ludy_social.post_approval a WHERE a.org_id = v_org),
    'ludy_social.post_variant', pg_catalog.cardinality(v_keep_variant),
    'ludy_social.post', pg_catalog.cardinality(v_keep_post),
    'ludy_kernel.channel_connection', pg_catalog.cardinality(v_keep_connection),
    'ludy_finance.stock_lot', (SELECT pg_catalog.count(*) FROM ludy_finance.stock_lot l WHERE l.org_id = v_org),
    'ludy_finance.stock_item', (SELECT pg_catalog.count(*) FROM ludy_finance.stock_item i WHERE i.org_id = v_org));

  UPDATE ludy_kernel.tenant t SET status = 'closed' WHERE t.org_id = v_org;

  outcome := 'ok';
  counts := pg_catalog.jsonb_build_object(
    'deleted', v_deleted,
    'pinned', v_pinned,
    'anonymized', pg_catalog.jsonb_build_object('ludy_kernel.party', v_anonymized),
    'keptFiles', pg_catalog.cardinality(v_keep_file),
    'keptParties', pg_catalog.cardinality(v_keep_party),
    'keptProposals', pg_catalog.cardinality(v_keep_proposal));
  blob_keys := v_keys;
  RETURN NEXT;
END $$;

-- migration-lint: cross-module #12078 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #12078 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12078 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12078 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
