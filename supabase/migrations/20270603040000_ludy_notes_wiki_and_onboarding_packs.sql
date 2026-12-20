-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 34D Slice 1 (Refs #10619): Notes Multi-Page Wiki Share Engine, Portal Wiki Guide & Onboarding SOP Packs.
-- - ludy_notes.notebook_share_link: revocable public capability links for shared ('org') notebooks (token_hash only, strictly forbidden on private notebooks, auto-revoked on visibility flip)
-- - ludy_notes.notebook_share_otp: definer-only MACHINERY table for short-lived hashed 6-digit email OTP challenges
-- - ludy_notes.sop_onboarding_pack, sop_onboarding_pack_item, sop_onboarding_assignment: role-based Onboarding SOP Packs computing live completion against ludy_notes.note_read_ack
-- - ludy_notes.public_page_org extended with 'notebook_share_link' branch
-- - Public SECURITY DEFINER functions (notebook_share_link_open, notebook_share_link_view, notebook_share_otp_request, notebook_share_otp_verify)
-- - Worker-only OTP issuer and nightly retention sweep definers + PDPL erasure definer (personal_erase_notebook_share_machinery)
-- - ludy_projects.portal_link.wiki_notebook_id + ludy_projects.portal_link_open_v2 wikiGuide projection (<= 50 live 'org' pages, Notes app on)
-- - ludy_kernel.org_purge(integer) restatement synced verbatim with 20270603030000_ludy_email_api_webhooks.sql adding the 5 new ludy_notes tables
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Notebook Multi-Page Wiki Share Links & OTP Machinery
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ludy_notes.notebook_share_link (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  notebook_id uuid NOT NULL,
  token_hash text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  require_otp boolean NOT NULL DEFAULT false,
  allowed_emails text[] CHECK (
    allowed_emails IS NULL OR pg_catalog.cardinality(allowed_emails) BETWEEN 1 AND 20
  ),
  expires_at timestamptz,
  revoked_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT notebook_share_link_token_hash_uq UNIQUE (token_hash),
  CONSTRAINT notebook_share_link_notebook_fk
    FOREIGN KEY (org_id, notebook_id)
    REFERENCES ludy_notes.notebook (org_id, id) ON DELETE CASCADE,
  CONSTRAINT notebook_share_link_allowed_emails_require_otp_ck
    CHECK (allowed_emails IS NULL OR require_otp = true)
);

-- Non-partial G3 FK index backing (org_id, notebook_id) and share-link list ordering.
CREATE INDEX IF NOT EXISTS notebook_share_link_notebook_idx
  ON ludy_notes.notebook_share_link (org_id, notebook_id, created_at DESC, id DESC);

SELECT ludy_kernel.apply_tenant_rls('ludy_notes.notebook_share_link');
REVOKE UPDATE, DELETE ON ludy_notes.notebook_share_link FROM ludy_tenant;
GRANT UPDATE (require_otp, allowed_emails, expires_at, revoked_at, updated_at)
  ON ludy_notes.notebook_share_link TO ludy_tenant;

-- Read policy: human org users and the system context (for org export) read Wiki links of shared ('org') notebooks only;
-- agent contexts (including member_vy) read none.
DROP POLICY IF EXISTS notebook_share_link_read ON ludy_notes.notebook_share_link;
CREATE POLICY notebook_share_link_read ON ludy_notes.notebook_share_link
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND EXISTS (
      SELECT 1
      FROM ludy_notes.notebook nb
      WHERE nb.org_id = notebook_share_link.org_id
        AND nb.id = notebook_share_link.notebook_id
        AND nb.visibility = 'org'
    )
  );

-- Insert policy: human user context only (never agents or system); whole-org notebook author or whole-org owner/admin.
DROP POLICY IF EXISTS notebook_share_link_insert ON ludy_notes.notebook_share_link;
CREATE POLICY notebook_share_link_insert ON ludy_notes.notebook_share_link
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND created_by = (SELECT ludy_kernel.ctx_user_id())
    AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    AND EXISTS (
      SELECT 1
      FROM ludy_notes.notebook nb
      WHERE nb.org_id = notebook_share_link.org_id
        AND nb.id = notebook_share_link.notebook_id
        AND nb.visibility = 'org'
        AND (
          (
            nb.author_user_id = (SELECT ludy_kernel.ctx_user_id())
            AND EXISTS (
              SELECT 1
              FROM ludy_kernel.tenant_member m
              WHERE m.org_id = notebook_share_link.org_id
                AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
                AND m.role IN ('owner', 'admin', 'member')
            )
          )
          OR EXISTS (
            SELECT 1
            FROM ludy_kernel.tenant_member m
            WHERE m.org_id = notebook_share_link.org_id
              AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
              AND m.role IN ('owner', 'admin')
          )
        )
    )
  );

-- Update policy: human user context only; notebook author or whole-org owner/admin (can revoke or adjust links).
DROP POLICY IF EXISTS notebook_share_link_update ON ludy_notes.notebook_share_link;
CREATE POLICY notebook_share_link_update ON ludy_notes.notebook_share_link
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND EXISTS (
      SELECT 1
      FROM ludy_notes.notebook nb
      WHERE nb.org_id = notebook_share_link.org_id
        AND nb.id = notebook_share_link.notebook_id
        AND nb.visibility = 'org'
        AND (
          (
            nb.author_user_id = (SELECT ludy_kernel.ctx_user_id())
            AND EXISTS (
              SELECT 1
              FROM ludy_kernel.tenant_member m
              WHERE m.org_id = notebook_share_link.org_id
                AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
                AND m.role IN ('owner', 'admin', 'member')
            )
          )
          OR (
            '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
            AND EXISTS (
              SELECT 1
              FROM ludy_kernel.tenant_member m
              WHERE m.org_id = notebook_share_link.org_id
                AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
                AND m.role IN ('owner', 'admin')
            )
          )
        )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND EXISTS (
      SELECT 1
      FROM ludy_notes.notebook nb
      WHERE nb.org_id = notebook_share_link.org_id
        AND nb.id = notebook_share_link.notebook_id
        AND nb.visibility = 'org'
        AND (
          (
            nb.author_user_id = (SELECT ludy_kernel.ctx_user_id())
            AND EXISTS (
              SELECT 1
              FROM ludy_kernel.tenant_member m
              WHERE m.org_id = notebook_share_link.org_id
                AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
                AND m.role IN ('owner', 'admin', 'member')
            )
          )
          OR (
            '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
            AND EXISTS (
              SELECT 1
              FROM ludy_kernel.tenant_member m
              WHERE m.org_id = notebook_share_link.org_id
                AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
                AND m.role IN ('owner', 'admin')
            )
          )
        )
    )
  );

-- AFTER trigger so Postgres evaluates RLS WITH CHECK policies (and agent_write_guard) first, ensuring cross-org
-- inserts fail with 42501 RLS while same-org inserts targeting private notebooks roll back with 23514.
CREATE OR REPLACE FUNCTION ludy_notes.notebook_share_link_org_only()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_vis text;
BEGIN
  IF TG_OP = 'INSERT'
     OR (TG_OP = 'UPDATE' AND NEW.revoked_at IS NULL AND (OLD.revoked_at IS NOT NULL OR NEW.notebook_id IS DISTINCT FROM OLD.notebook_id)) THEN
    SELECT nb.visibility
      INTO v_vis
      FROM ludy_notes.notebook nb
     WHERE nb.org_id = NEW.org_id
       AND nb.id = NEW.notebook_id
       FOR SHARE;
    IF NOT FOUND OR v_vis <> 'org' THEN
      RAISE EXCEPTION 'NOTEBOOK_SHARE_ORG_ONLY' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_notes.notebook_share_link_org_only()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.notebook_share_link_org_only() FROM %I', r.rolname);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS b_notebook_share_link_org_only ON ludy_notes.notebook_share_link;
CREATE TRIGGER b_notebook_share_link_org_only
  AFTER INSERT OR UPDATE OF notebook_id, revoked_at, expires_at, require_otp, allowed_emails
  ON ludy_notes.notebook_share_link
  FOR EACH ROW EXECUTE FUNCTION ludy_notes.notebook_share_link_org_only();

-- Auto-revoke all active Wiki share links and detach Client Portal wiki guides whenever a shared notebook is switched back to private.
-- migration-lint: cross-module #10619 clears ludy_projects.portal_link.wiki_notebook_id when a shared notebook turns private so revocation is permanent
CREATE OR REPLACE FUNCTION ludy_notes.notebook_share_link_auto_revoke()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.visibility = 'org' AND NEW.visibility <> 'org' THEN
    UPDATE ludy_notes.notebook_share_link
       SET revoked_at = pg_catalog.now(),
           updated_at = pg_catalog.now()
     WHERE org_id = NEW.org_id
       AND notebook_id = NEW.id
       AND revoked_at IS NULL;

    UPDATE ludy_projects.portal_link
       SET wiki_notebook_id = NULL,
           updated_at = pg_catalog.now()
     WHERE org_id = NEW.org_id
       AND wiki_notebook_id = NEW.id;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_notes.notebook_share_link_auto_revoke()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.notebook_share_link_auto_revoke() FROM %I', r.rolname);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_notebook_share_link_auto_revoke ON ludy_notes.notebook;
CREATE TRIGGER z_notebook_share_link_auto_revoke
  AFTER UPDATE OF visibility
  ON ludy_notes.notebook
  FOR EACH ROW EXECUTE FUNCTION ludy_notes.notebook_share_link_auto_revoke();

-- Definer-only MACHINERY table for short-lived hashed 6-digit email OTP challenges (mirroring note_share_otp).
CREATE TABLE IF NOT EXISTS ludy_notes.notebook_share_otp (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  share_link_id uuid NOT NULL,
  email text NOT NULL CHECK (pg_catalog.length(email) BETWEEN 3 AND 254),
  email_hash text NOT NULL CHECK (email_hash ~ '^[0-9a-f]{64}$'),
  ip_hash text NOT NULL CHECK (ip_hash ~ '^[0-9a-f]{64}$'),
  otp_sha256 text CHECK (otp_sha256 IS NULL OR otp_sha256 ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  verified_at timestamptz,
  invalidated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT notebook_share_otp_link_fk
    FOREIGN KEY (org_id, share_link_id)
    REFERENCES ludy_notes.notebook_share_link (org_id, id) ON DELETE CASCADE
);

-- Non-partial G3 FK index backing (org_id, share_link_id) plus rate and cleanup indexes.
CREATE INDEX IF NOT EXISTS notebook_share_otp_link_idx
  ON ludy_notes.notebook_share_otp (org_id, share_link_id, created_at DESC);

CREATE INDEX IF NOT EXISTS notebook_share_otp_email_rate_idx
  ON ludy_notes.notebook_share_otp (org_id, share_link_id, email_hash, created_at DESC);

CREATE INDEX IF NOT EXISTS notebook_share_otp_ip_rate_idx
  ON ludy_notes.notebook_share_otp (org_id, share_link_id, ip_hash, created_at DESC);

CREATE INDEX IF NOT EXISTS notebook_share_otp_cleanup_idx
  ON ludy_notes.notebook_share_otp (expires_at, invalidated_at);

CREATE INDEX IF NOT EXISTS notebook_share_otp_org_cleanup_idx
  ON ludy_notes.notebook_share_otp (org_id, expires_at, invalidated_at);

ALTER TABLE ludy_notes.notebook_share_otp ENABLE ROW LEVEL SECURITY;
SELECT ludy_kernel.agent_write_guard_install('ludy_notes.notebook_share_otp');
REVOKE ALL ON TABLE ludy_notes.notebook_share_otp
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_notes.notebook_share_otp FROM %I', r.rolname);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Onboarding SOP Packs (pack, item, assignment)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ludy_notes.sop_onboarding_pack (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  title text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(title)) BETWEEN 1 AND 160),
  description text CHECK (description IS NULL OR pg_catalog.char_length(description) <= 2000),
  role_label text CHECK (role_label IS NULL OR pg_catalog.char_length(pg_catalog.btrim(role_label)) BETWEEN 1 AND 80),
  active boolean NOT NULL DEFAULT true,
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id)
);

CREATE INDEX IF NOT EXISTS sop_onboarding_pack_org_active_idx
  ON ludy_notes.sop_onboarding_pack (org_id, active, created_at DESC, id DESC);

SELECT ludy_kernel.apply_tenant_rls('ludy_notes.sop_onboarding_pack');
REVOKE UPDATE ON ludy_notes.sop_onboarding_pack FROM ludy_tenant;
GRANT UPDATE (title, description, role_label, active, updated_by, updated_at)
  ON ludy_notes.sop_onboarding_pack TO ludy_tenant;

DROP POLICY IF EXISTS sop_onboarding_pack_read ON ludy_notes.sop_onboarding_pack;
CREATE POLICY sop_onboarding_pack_read ON ludy_notes.sop_onboarding_pack
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND (
      (SELECT ludy_kernel.ctx_actor_type()) = 'system'
      OR (
        (SELECT ludy_kernel.ctx_actor_type()) = 'user'
        AND (
          active = true
          OR (
            '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
            AND EXISTS (
              SELECT 1
              FROM ludy_kernel.tenant_member m
              WHERE m.org_id = sop_onboarding_pack.org_id
                AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
                AND m.role IN ('owner', 'admin')
            )
          )
        )
      )
    )
  );

DROP POLICY IF EXISTS sop_onboarding_pack_insert ON ludy_notes.sop_onboarding_pack;
CREATE POLICY sop_onboarding_pack_insert ON ludy_notes.sop_onboarding_pack
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND created_by = (SELECT ludy_kernel.ctx_user_id())
    AND updated_by = (SELECT ludy_kernel.ctx_user_id())
    AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = sop_onboarding_pack.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    )
  );

DROP POLICY IF EXISTS sop_onboarding_pack_update ON ludy_notes.sop_onboarding_pack;
CREATE POLICY sop_onboarding_pack_update ON ludy_notes.sop_onboarding_pack
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = sop_onboarding_pack.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND updated_by = (SELECT ludy_kernel.ctx_user_id())
    AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = sop_onboarding_pack.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    )
  );

DROP POLICY IF EXISTS sop_onboarding_pack_delete ON ludy_notes.sop_onboarding_pack;
CREATE POLICY sop_onboarding_pack_delete ON ludy_notes.sop_onboarding_pack
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = sop_onboarding_pack.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    )
  );

CREATE TABLE IF NOT EXISTS ludy_notes.sop_onboarding_pack_item (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  pack_id uuid NOT NULL,
  note_id uuid NOT NULL,
  position integer NOT NULL DEFAULT 0 CHECK (position >= 0),
  required boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT sop_onboarding_pack_item_uq UNIQUE (org_id, pack_id, note_id),
  CONSTRAINT sop_onboarding_pack_item_pack_fk
    FOREIGN KEY (org_id, pack_id)
    REFERENCES ludy_notes.sop_onboarding_pack (org_id, id) ON DELETE CASCADE,
  CONSTRAINT sop_onboarding_pack_item_note_fk
    FOREIGN KEY (org_id, note_id)
    REFERENCES ludy_notes.note (org_id, id) ON DELETE CASCADE
);

-- Non-partial G3 FK indexes backing (org_id, pack_id) and (org_id, note_id).
CREATE INDEX IF NOT EXISTS sop_onboarding_pack_item_pack_idx
  ON ludy_notes.sop_onboarding_pack_item (org_id, pack_id, position ASC, id ASC);

CREATE INDEX IF NOT EXISTS sop_onboarding_pack_item_note_idx
  ON ludy_notes.sop_onboarding_pack_item (org_id, note_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_notes.sop_onboarding_pack_item');
REVOKE UPDATE ON ludy_notes.sop_onboarding_pack_item FROM ludy_tenant;
GRANT UPDATE (position, required, updated_at)
  ON ludy_notes.sop_onboarding_pack_item TO ludy_tenant;

DROP POLICY IF EXISTS sop_onboarding_pack_item_read ON ludy_notes.sop_onboarding_pack_item;
CREATE POLICY sop_onboarding_pack_item_read ON ludy_notes.sop_onboarding_pack_item
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND EXISTS (
      SELECT 1
      FROM ludy_notes.sop_onboarding_pack p
      WHERE p.org_id = sop_onboarding_pack_item.org_id
        AND p.id = sop_onboarding_pack_item.pack_id
    )
    AND EXISTS (
      SELECT 1
      FROM ludy_notes.note n
      WHERE n.org_id = sop_onboarding_pack_item.org_id
        AND n.id = sop_onboarding_pack_item.note_id
        AND n.visibility = 'org'
    )
  );

DROP POLICY IF EXISTS sop_onboarding_pack_item_insert ON ludy_notes.sop_onboarding_pack_item;
CREATE POLICY sop_onboarding_pack_item_insert ON ludy_notes.sop_onboarding_pack_item
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = sop_onboarding_pack_item.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    )
  );

DROP POLICY IF EXISTS sop_onboarding_pack_item_update ON ludy_notes.sop_onboarding_pack_item;
CREATE POLICY sop_onboarding_pack_item_update ON ludy_notes.sop_onboarding_pack_item
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = sop_onboarding_pack_item.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = sop_onboarding_pack_item.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    )
  );

DROP POLICY IF EXISTS sop_onboarding_pack_item_delete ON ludy_notes.sop_onboarding_pack_item;
CREATE POLICY sop_onboarding_pack_item_delete ON ludy_notes.sop_onboarding_pack_item
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = sop_onboarding_pack_item.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    )
  );

-- Enforce that every SOP onboarding pack item references an active live shared ('org') SOP note and cap items at 50 per pack.
CREATE OR REPLACE FUNCTION ludy_notes.sop_onboarding_pack_item_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_vis text;
  v_kind text;
  v_sop_status text;
  v_deleted timestamptz;
  v_count integer;
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.pack_id IS NOT DISTINCT FROM OLD.pack_id
     AND NEW.note_id IS NOT DISTINCT FROM OLD.note_id
     AND NEW.position IS NOT DISTINCT FROM OLD.position
     AND NEW.required IS NOT DISTINCT FROM OLD.required THEN
    RETURN NULL;
  END IF;

  PERFORM 1
  FROM ludy_notes.sop_onboarding_pack p
  WHERE p.org_id = NEW.org_id
    AND p.id = NEW.pack_id
  FOR UPDATE;

  SELECT n.visibility, n.doc_kind, n.sop_status, n.deleted_at
    INTO v_vis, v_kind, v_sop_status, v_deleted
    FROM ludy_notes.note n
   WHERE n.org_id = NEW.org_id
     AND n.id = NEW.note_id
     FOR SHARE;

  IF NOT FOUND OR v_vis <> 'org' OR v_kind <> 'sop' OR v_sop_status <> 'active' OR v_deleted IS NOT NULL THEN
    RAISE EXCEPTION 'SOP_ONBOARDING_ITEM_SOP_ORG_ONLY' USING ERRCODE = '23514';
  END IF;

  SELECT pg_catalog.count(*)::integer
    INTO v_count
    FROM ludy_notes.sop_onboarding_pack_item i
   WHERE i.org_id = NEW.org_id
     AND i.pack_id = NEW.pack_id;

  IF v_count > 50 THEN
    RAISE EXCEPTION 'SOP_ONBOARDING_PACK_ITEMS_LIMIT' USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_notes.sop_onboarding_pack_item_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.sop_onboarding_pack_item_guard() FROM %I', r.rolname);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS b_sop_onboarding_pack_item_guard ON ludy_notes.sop_onboarding_pack_item;
CREATE TRIGGER b_sop_onboarding_pack_item_guard
  AFTER INSERT OR UPDATE OF pack_id, note_id, position, required
  ON ludy_notes.sop_onboarding_pack_item
  FOR EACH ROW EXECUTE FUNCTION ludy_notes.sop_onboarding_pack_item_guard();

-- Prune pack items automatically when a referenced note leaves shared ('org') SOP status or is trashed,
-- so hidden items never occupy the 50-item cap or resurrect if the note is re-shared later.
CREATE OR REPLACE FUNCTION ludy_notes.sop_onboarding_pack_item_prune()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.visibility <> 'org' OR NEW.doc_kind <> 'sop' OR NEW.deleted_at IS NOT NULL THEN
    DELETE FROM ludy_notes.sop_onboarding_pack_item
     WHERE org_id = NEW.org_id
       AND note_id = NEW.id;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_notes.sop_onboarding_pack_item_prune()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.sop_onboarding_pack_item_prune() FROM %I', r.rolname);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_sop_onboarding_pack_item_prune ON ludy_notes.note;
CREATE TRIGGER z_sop_onboarding_pack_item_prune
  AFTER UPDATE OF visibility, doc_kind, deleted_at
  ON ludy_notes.note
  FOR EACH ROW EXECUTE FUNCTION ludy_notes.sop_onboarding_pack_item_prune();

CREATE TABLE IF NOT EXISTS ludy_notes.sop_onboarding_assignment (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  pack_id uuid NOT NULL,
  assignee_user_id uuid NOT NULL,
  assigned_by uuid NOT NULL,
  due_on date,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT sop_onboarding_assignment_uq UNIQUE (org_id, pack_id, assignee_user_id),
  CONSTRAINT sop_onboarding_assignment_pack_fk
    FOREIGN KEY (org_id, pack_id)
    REFERENCES ludy_notes.sop_onboarding_pack (org_id, id) ON DELETE CASCADE
);

-- Non-partial G3 FK index backing (org_id, pack_id) plus assignee lookup index.
CREATE INDEX IF NOT EXISTS sop_onboarding_assignment_pack_idx
  ON ludy_notes.sop_onboarding_assignment (org_id, pack_id, created_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS sop_onboarding_assignment_assignee_idx
  ON ludy_notes.sop_onboarding_assignment (org_id, assignee_user_id, created_at DESC, id DESC);

SELECT ludy_kernel.apply_tenant_rls('ludy_notes.sop_onboarding_assignment');
REVOKE UPDATE ON ludy_notes.sop_onboarding_assignment FROM ludy_tenant;
GRANT UPDATE (due_on, updated_at)
  ON ludy_notes.sop_onboarding_assignment TO ludy_tenant;

DROP POLICY IF EXISTS sop_onboarding_assignment_read ON ludy_notes.sop_onboarding_assignment;
CREATE POLICY sop_onboarding_assignment_read ON ludy_notes.sop_onboarding_assignment
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND (
      (SELECT ludy_kernel.ctx_actor_type()) = 'system'
      OR (
        (SELECT ludy_kernel.ctx_actor_type()) = 'user'
        AND (
          assignee_user_id = (SELECT ludy_kernel.ctx_user_id())
          OR (
            '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
            AND EXISTS (
              SELECT 1
              FROM ludy_kernel.tenant_member m
              WHERE m.org_id = sop_onboarding_assignment.org_id
                AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
                AND m.role IN ('owner', 'admin')
            )
          )
        )
      )
    )
  );

DROP POLICY IF EXISTS sop_onboarding_assignment_insert ON ludy_notes.sop_onboarding_assignment;
CREATE POLICY sop_onboarding_assignment_insert ON ludy_notes.sop_onboarding_assignment
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND assigned_by = (SELECT ludy_kernel.ctx_user_id())
    AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = sop_onboarding_assignment.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    )
  );

DROP POLICY IF EXISTS sop_onboarding_assignment_update ON ludy_notes.sop_onboarding_assignment;
CREATE POLICY sop_onboarding_assignment_update ON ludy_notes.sop_onboarding_assignment
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = sop_onboarding_assignment.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = sop_onboarding_assignment.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    )
  );

DROP POLICY IF EXISTS sop_onboarding_assignment_delete ON ludy_notes.sop_onboarding_assignment;
CREATE POLICY sop_onboarding_assignment_delete ON ludy_notes.sop_onboarding_assignment
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = sop_onboarding_assignment.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    )
  );

-- ---------------------------------------------------------------------------
-- 3. Public page org resolver & public Wiki SECURITY DEFINER endpoints (ludy_app)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_notes.public_page_org(p_kind text, p_key text)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid;
  v_token_hash text;
BEGIN
  IF p_kind = 'todo_feed' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) <> 43 OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_notes.todo_feed f
    JOIN ludy_kernel.tenant t
      ON t.org_id = f.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'notes')
    WHERE f.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex')
      AND f.revoked_at IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        JOIN ludy_kernel.user_account u ON u.id = m.user_id
        WHERE m.org_id = f.org_id
          AND m.user_id = f.owner_user_id
          AND m.role IN ('owner', 'admin', 'member')
          AND u.disabled_at IS NULL
      );
    RETURN v_org;
  ELSIF p_kind = 'note_share_link' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) <> 43 OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    v_token_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex');
    SELECT t.org_id INTO v_org
    FROM ludy_notes.note_share_link l
    JOIN ludy_kernel.tenant t
      ON t.org_id = l.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'notes')
    JOIN ludy_notes.note n
      ON n.org_id = l.org_id
     AND n.id = l.note_id
     AND n.visibility = 'org'
     AND n.deleted_at IS NULL
    JOIN ludy_kernel.tenant_member tm
      ON tm.org_id = l.org_id
     AND tm.user_id = l.created_by
     AND tm.role IN ('owner', 'admin', 'member')
    JOIN ludy_kernel.user_account u
      ON u.id = tm.user_id
     AND u.disabled_at IS NULL
    WHERE l.token_hash = v_token_hash
      AND l.revoked_at IS NULL
      AND (l.expires_at IS NULL OR l.expires_at > pg_catalog.now());
    RETURN v_org;
  ELSIF p_kind = 'notebook_share_link' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) <> 43 OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    v_token_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex');
    SELECT t.org_id INTO v_org
    FROM ludy_notes.notebook_share_link l
    JOIN ludy_kernel.tenant t
      ON t.org_id = l.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'notes')
    JOIN ludy_notes.notebook nb
      ON nb.org_id = l.org_id
     AND nb.id = l.notebook_id
     AND nb.visibility = 'org'
    JOIN ludy_kernel.tenant_member tm
      ON tm.org_id = l.org_id
     AND tm.user_id = l.created_by
     AND tm.role IN ('owner', 'admin', 'member')
    JOIN ludy_kernel.user_account u
      ON u.id = tm.user_id
     AND u.disabled_at IS NULL
    WHERE l.token_hash = v_token_hash
      AND l.revoked_at IS NULL
      AND (l.expires_at IS NULL OR l.expires_at > pg_catalog.now());
    RETURN v_org;
  ELSE
    RAISE EXCEPTION 'unknown notes public page kind' USING ERRCODE = '22023';
  END IF;
END $$;

REVOKE ALL ON FUNCTION ludy_notes.public_page_org(text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.public_page_org(text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.public_page_org(text, text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_notes.notebook_share_link_open(
  p_token_hash text,
  p_verified_email_hash text DEFAULT NULL
) RETURNS TABLE (page jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_link ludy_notes.notebook_share_link;
  v_org_name text;
  v_notebook_name text;
  v_verified boolean := false;
  v_pages jsonb := '[]'::jsonb;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_notes.notebook_share_link l
  WHERE l.token_hash = p_token_hash;

  IF v_link.id IS NULL
     OR v_link.revoked_at IS NOT NULL
     OR (v_link.expires_at IS NOT NULL AND v_link.expires_at <= v_now) THEN
    RETURN;
  END IF;

  SELECT t.name INTO v_org_name
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'notes');
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT nb.name INTO v_notebook_name
  FROM ludy_notes.notebook nb
  WHERE nb.org_id = v_link.org_id
    AND nb.id = v_link.notebook_id
    AND nb.visibility = 'org';
  IF NOT FOUND THEN
    RETURN;
  END IF;

  PERFORM 1
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_link.org_id
    AND tm.user_id = v_link.created_by
    AND tm.role IN ('owner', 'admin', 'member')
    AND (
      tm.role = 'owner'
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
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_link.require_otp THEN
    IF p_verified_email_hash IS NOT NULL AND p_verified_email_hash ~ '^[0-9a-f]{64}$' THEN
      IF v_link.allowed_emails IS NOT NULL AND pg_catalog.cardinality(v_link.allowed_emails) > 0 THEN
        SELECT EXISTS (
          SELECT 1
          FROM pg_catalog.unnest(v_link.allowed_emails) AS ae
          WHERE ludy_notes.note_share_email_sha256(ae) = p_verified_email_hash
        )
        INTO v_verified;
      ELSE
        v_verified := true;
      END IF;
    END IF;
    IF NOT v_verified THEN
      RETURN QUERY SELECT pg_catalog.jsonb_build_object(
        'requiresEmailOtp', true,
        'org', pg_catalog.left(v_org_name, 200),
        'expiresAt', CASE
          WHEN v_link.expires_at IS NOT NULL
            THEN pg_catalog.to_char(v_link.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL
        END
      );
      RETURN;
    END IF;
  END IF;

  -- Strictly live 'org' non-archived non-deleted pages in this notebook (max 5 levels: depth 0..4, max 100 pages).
  -- Never expose private/archived/deleted notes or internal author IDs; null parentNoteId when parent is not a live org page in the same notebook.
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
      AND n.notebook_id = v_link.notebook_id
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
    LIMIT 100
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
  INTO v_pages
  FROM limited l;

  RETURN QUERY SELECT pg_catalog.jsonb_build_object(
    'requiresEmailOtp', false,
    'org', pg_catalog.left(v_org_name, 200),
    'notebookId', v_link.notebook_id,
    'notebookName', pg_catalog.left(v_notebook_name, 120),
    'pages', v_pages,
    'expiresAt', CASE
      WHEN v_link.expires_at IS NOT NULL
        THEN pg_catalog.to_char(v_link.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ELSE NULL
    END
  );
END $$;

REVOKE ALL ON FUNCTION ludy_notes.notebook_share_link_open(text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.notebook_share_link_open(text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.notebook_share_link_open(text, text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_notes.notebook_share_link_view(p_token_hash text)
RETURNS TABLE (page jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_link ludy_notes.notebook_share_link;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_notes.notebook_share_link l
  WHERE l.token_hash = p_token_hash;

  IF v_link.id IS NULL
     OR v_link.revoked_at IS NOT NULL
     OR (v_link.expires_at IS NOT NULL AND v_link.expires_at <= pg_catalog.now()) THEN
    RETURN;
  END IF;

  PERFORM 1
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'notes');
  IF NOT FOUND THEN
    RETURN;
  END IF;

  RETURN QUERY SELECT p.page FROM ludy_notes.notebook_share_link_open(p_token_hash, NULL) AS p;
END $$;

REVOKE ALL ON FUNCTION ludy_notes.notebook_share_link_view(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.notebook_share_link_view(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.notebook_share_link_view(text) TO ludy_app;

-- migration-lint: cross-module #10619 queues notes.wiki_otp transactional mail in ludy_kernel.mail_message
CREATE OR REPLACE FUNCTION ludy_notes.notebook_share_otp_request(
  p_token_hash text,
  p_email text,
  p_email_hash text,
  p_ip_hash text,
  p_mail_domain text DEFAULT 'ludy.invalid'
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_exp timestamptz := v_now + interval '10 minutes';
  v_email text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_email, '')));
  v_email_hash text := ludy_notes.note_share_email_sha256(v_email);
  v_ip_hash text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_ip_hash, '')));
  v_domain text := COALESCE(NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_mail_domain, ''))), ''), 'ludy.invalid');
  v_link ludy_notes.notebook_share_link;
  v_org_name text;
  v_org_label text;
  v_mail_hash text;
  v_allowed boolean := false;
  v_suppressed boolean := false;
  v_recent_email integer := 0;
  v_recent_ip integer := 0;
  v_otp_id uuid;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  IF v_domain !~ '^[a-z0-9.-]+$' THEN
    v_domain := 'ludy.invalid';
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_notes.notebook_share_link l
  WHERE l.token_hash = p_token_hash;

  IF v_link.id IS NULL
     OR v_link.revoked_at IS NOT NULL
     OR (v_link.expires_at IS NOT NULL AND v_link.expires_at <= v_now) THEN
    RETURN NULL;
  END IF;

  SELECT t.name INTO v_org_name
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'notes');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  PERFORM 1
  FROM ludy_notes.notebook nb
  WHERE nb.org_id = v_link.org_id
    AND nb.id = v_link.notebook_id
    AND nb.visibility = 'org';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  PERFORM 1
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_link.org_id
    AND tm.user_id = v_link.created_by
    AND tm.role IN ('owner', 'admin', 'member');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF NOT ludy_notes.note_share_is_single_email(v_email)
     OR v_email_hash IS NULL
     OR (p_email_hash IS NOT NULL AND pg_catalog.btrim(p_email_hash) <> '' AND pg_catalog.lower(pg_catalog.btrim(p_email_hash)) IS DISTINCT FROM v_email_hash)
     OR v_ip_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Invalid wiki share OTP input'
    );
  END IF;

  IF NOT v_link.require_otp THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'issued', false
    );
  END IF;

  IF v_link.allowed_emails IS NOT NULL AND pg_catalog.cardinality(v_link.allowed_emails) > 0 THEN
    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.unnest(v_link.allowed_emails) AS ae
      WHERE pg_catalog.lower(pg_catalog.btrim(ae)) = v_email
    )
    INTO v_allowed;
  ELSE
    v_allowed := true;
  END IF;

  IF NOT v_allowed THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'issued', false
    );
  END IF;

  -- Serialize concurrent OTP issuance per link only after allowlist membership passes.
  SELECT l.* INTO v_link
  FROM ludy_notes.notebook_share_link l
  WHERE l.org_id = v_link.org_id
    AND l.id = v_link.id
    AND l.token_hash = p_token_hash
  FOR UPDATE;

  v_now := pg_catalog.clock_timestamp();
  v_exp := v_now + interval '10 minutes';

  IF v_link.id IS NULL
     OR v_link.revoked_at IS NOT NULL
     OR (v_link.expires_at IS NOT NULL AND v_link.expires_at <= v_now)
     OR NOT v_link.require_otp THEN
    RETURN NULL;
  END IF;

  IF v_link.allowed_emails IS NOT NULL AND pg_catalog.cardinality(v_link.allowed_emails) > 0 THEN
    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.unnest(v_link.allowed_emails) AS ae
      WHERE pg_catalog.lower(pg_catalog.btrim(ae)) = v_email
    )
    INTO v_allowed;
    IF NOT v_allowed THEN
      RETURN pg_catalog.jsonb_build_object(
        'orgId', v_link.org_id,
        'issued', false
      );
    END IF;
  END IF;

  v_mail_hash := ludy_kernel.mail_address_hash(v_email);
  IF v_mail_hash IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM ludy_kernel.mail_suppression ms
      WHERE ms.org_id = v_link.org_id
        AND ms.to_hash = v_mail_hash
        AND ms.scope = 'all'
        AND ms.lifted_at IS NULL
    )
    INTO v_suppressed;
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE o.email_hash = v_email_hash)::integer,
    pg_catalog.count(*) FILTER (WHERE o.ip_hash = v_ip_hash)::integer
  INTO v_recent_email, v_recent_ip
  FROM ludy_notes.notebook_share_otp o
  WHERE o.org_id = v_link.org_id
    AND o.share_link_id = v_link.id
    AND o.created_at > v_now - interval '1 hour';

  IF v_recent_email >= 5 OR v_recent_ip >= 20 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'issued', false,
      'status', 'rate_limited'
    );
  END IF;

  PERFORM 1
  FROM ludy_notes.notebook_share_otp o
  WHERE o.org_id = v_link.org_id
    AND o.share_link_id = v_link.id
    AND o.email_hash = v_email_hash
    AND o.verified_at IS NULL
    AND o.invalidated_at IS NULL
  ORDER BY o.id
  FOR UPDATE;

  UPDATE ludy_notes.notebook_share_otp o
  SET invalidated_at = v_now
  WHERE o.org_id = v_link.org_id
    AND o.share_link_id = v_link.id
    AND o.email_hash = v_email_hash
    AND o.verified_at IS NULL
    AND o.invalidated_at IS NULL;

  INSERT INTO ludy_notes.notebook_share_otp (
    org_id,
    share_link_id,
    email,
    email_hash,
    ip_hash,
    otp_sha256,
    expires_at,
    attempts,
    invalidated_at,
    created_at
  )
  VALUES (
    v_link.org_id,
    v_link.id,
    v_email,
    v_email_hash,
    v_ip_hash,
    NULL,
    v_exp,
    0,
    CASE WHEN v_suppressed THEN v_now ELSE NULL END,
    v_now
  )
  RETURNING id INTO v_otp_id;

  v_org_label := COALESCE(NULLIF(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_org_name, ''), '[[:cntrl:]]+', ' ', 'g')), 200), ''), 'Ludy');

  IF NOT v_suppressed THEN
    -- migration-lint: cross-module #10619 queues notes.wiki_otp transactional mail in ludy_kernel.mail_message
    INSERT INTO ludy_kernel.mail_message (
      org_id,
      stream,
      source,
      source_id,
      template_key,
      to_address,
      to_hash,
      subject,
      payload,
      message_id_header,
      status,
      created_by
    )
    VALUES (
      v_link.org_id,
      'transactional',
      'notes.notebook_share_link.otp_request',
      v_otp_id,
      'notes.wiki_otp',
      v_email,
      v_mail_hash,
      pg_catalog.left('Mã xác thực xem Wiki: ' || v_org_label, 300),
      pg_catalog.jsonb_build_object(
        'lang', 'vi',
        'orgName', v_org_label,
        'shareLinkId', v_link.id::text,
        'otpId', v_otp_id::text,
        'expiresAt', pg_catalog.to_char(v_exp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ),
      '<' || pg_catalog.gen_random_uuid()::text || '@' || v_domain || '>',
      'queued',
      NULL
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_link.org_id,
    'issued', NOT v_suppressed,
    'otpId', v_otp_id,
    'org', v_org_label,
    'expiresAt', pg_catalog.to_char(v_exp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END $$;

REVOKE ALL ON FUNCTION ludy_notes.notebook_share_otp_request(text, text, text, text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.notebook_share_otp_request(text, text, text, text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.notebook_share_otp_request(text, text, text, text, text) TO ludy_app;

-- Worker-only OTP issuer (ADR-0034): derives deterministic 6-digit code via ludy_kernel.mail_hash_key at send time
-- and stores only its salted SHA-256 hash inside ludy_notes.notebook_share_otp.
-- migration-lint: cross-module #10619 reads ludy_kernel.mail_hash_key in worker-only wiki share OTP issuer
CREATE OR REPLACE FUNCTION ludy_notes.notebook_share_otp_issue(
  p_otp_id uuid,
  p_expires_at timestamptz,
  p_now timestamptz
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_ipad bytea;
  v_opad bytea;
  v_otp ludy_notes.notebook_share_otp;
  v_link ludy_notes.notebook_share_link;
  v_allowed boolean := false;
  v_ctr integer := 0;
  v_msg text;
  v_mac bytea;
  v_u32 bigint;
  v_code text;
  v_hash text;
  v_final_exp timestamptz;
BEGIN
  IF v_org IS NULL
     OR v_actor IS DISTINCT FROM 'system'
     OR NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR p_otp_id IS NULL
     OR p_now IS NULL
     OR p_expires_at IS NULL THEN
    RAISE EXCEPTION 'NOTES_SYSTEM_CONTEXT_REQUIRED' USING ERRCODE = '42501';
  END IF;
  IF p_expires_at <= p_now THEN
    RAISE EXCEPTION 'NOTES_INVALID_OTP_EXPIRY' USING ERRCODE = '22023';
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_notes.notebook_share_otp o
  JOIN ludy_notes.notebook_share_link l
    ON l.org_id = o.org_id
   AND l.id = o.share_link_id
  WHERE o.org_id = v_org
    AND o.id = p_otp_id
  FOR SHARE OF l;

  IF NOT FOUND
     OR v_link.revoked_at IS NOT NULL
     OR (v_link.expires_at IS NOT NULL AND v_link.expires_at <= p_now)
     OR NOT v_link.require_otp
     OR NOT ludy_kernel.org_app_on(v_org, 'notes') THEN
    RETURN NULL;
  END IF;

  PERFORM 1
  FROM ludy_notes.notebook nb
  WHERE nb.org_id = v_org
    AND nb.id = v_link.notebook_id
    AND nb.visibility = 'org';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  PERFORM 1
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_org
    AND tm.user_id = v_link.created_by
    AND tm.role IN ('owner', 'admin', 'member');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT o.* INTO v_otp
  FROM ludy_notes.notebook_share_otp o
  WHERE o.org_id = v_org
    AND o.id = p_otp_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_otp.verified_at IS NOT NULL
     OR v_otp.invalidated_at IS NOT NULL
     OR v_otp.attempts >= 5 THEN
    RETURN NULL;
  END IF;

  IF v_link.allowed_emails IS NOT NULL AND pg_catalog.cardinality(v_link.allowed_emails) > 0 THEN
    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.unnest(v_link.allowed_emails) AS ae
      WHERE ludy_notes.note_share_email_sha256(ae) = v_otp.email_hash
    )
    INTO v_allowed;
  ELSE
    v_allowed := true;
  END IF;
  IF NOT v_allowed THEN
    RETURN NULL;
  END IF;

  SELECT k.k_ipad, k.k_opad
  INTO v_ipad, v_opad
  FROM ludy_kernel.mail_hash_key k
  WHERE k.id = 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'MAIL_HASH_KEY_MISSING' USING ERRCODE = '55000';
  END IF;

  LOOP
    v_msg := 'ludy:notes:wiki-otp:hmac:v1:' || v_org::text || ':' || v_otp.share_link_id::text || ':' || v_otp.id::text || ':' || v_ctr::text;
    v_mac := pg_catalog.sha256(v_opad OPERATOR(pg_catalog.||) pg_catalog.sha256(v_ipad OPERATOR(pg_catalog.||) pg_catalog.convert_to(v_msg, 'UTF8')));
    v_u32 := pg_catalog.get_byte(v_mac, 0)::bigint * 16777216
           + pg_catalog.get_byte(v_mac, 1)::bigint * 65536
           + pg_catalog.get_byte(v_mac, 2)::bigint * 256
           + pg_catalog.get_byte(v_mac, 3)::bigint;
    IF v_u32 < 4294000000 OR v_ctr >= 64 THEN
      v_code := pg_catalog.lpad((v_u32 % 1000000)::text, 6, '0');
      EXIT;
    END IF;
    v_ctr := v_ctr + 1;
  END LOOP;

  v_hash := pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to('ludy:notes:wiki-otp:v1:' || v_otp.share_link_id::text || ':' || v_otp.id::text || ':' || v_code, 'UTF8')
    ),
    'hex'
  );

  IF v_otp.otp_sha256 IS NOT NULL AND v_otp.otp_sha256 IS DISTINCT FROM v_hash THEN
    RETURN NULL;
  END IF;

  v_final_exp := GREATEST(v_otp.expires_at, p_expires_at);

  UPDATE ludy_notes.notebook_share_otp
  SET otp_sha256 = v_hash,
      expires_at = v_final_exp
  WHERE org_id = v_org
    AND id = v_otp.id;

  RETURN pg_catalog.jsonb_build_object(
    'otpId', v_otp.id,
    'shareLinkId', v_link.id,
    'email', v_otp.email,
    'code', v_code,
    'expiresAt', pg_catalog.to_char(v_final_exp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END $$;

REVOKE ALL ON FUNCTION ludy_notes.notebook_share_otp_issue(uuid, timestamptz, timestamptz)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.notebook_share_otp_issue(uuid, timestamptz, timestamptz) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.notebook_share_otp_issue(uuid, timestamptz, timestamptz) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_notes.notebook_share_otp_verify(
  p_token_hash text,
  p_email_hash text,
  p_ip_hash text,
  p_code text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_email_hash text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_email_hash, '')));
  v_ip_hash text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_ip_hash, '')));
  v_code text := pg_catalog.btrim(COALESCE(p_code, ''));
  v_cand_hash text;
  v_link ludy_notes.notebook_share_link;
  v_allowed boolean := false;
  v_otp ludy_notes.notebook_share_otp;
  v_next integer;
  v_locked boolean;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_notes.notebook_share_link l
  WHERE l.token_hash = p_token_hash;

  IF v_link.id IS NULL
     OR v_link.revoked_at IS NOT NULL
     OR (v_link.expires_at IS NOT NULL AND v_link.expires_at <= v_now) THEN
    RETURN NULL;
  END IF;

  PERFORM 1
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'notes');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  PERFORM 1
  FROM ludy_notes.notebook nb
  WHERE nb.org_id = v_link.org_id
    AND nb.id = v_link.notebook_id
    AND nb.visibility = 'org';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  PERFORM 1
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_link.org_id
    AND tm.user_id = v_link.created_by
    AND tm.role IN ('owner', 'admin', 'member');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF NOT v_link.require_otp
     OR v_email_hash !~ '^[0-9a-f]{64}$'
     OR v_ip_hash !~ '^[0-9a-f]{64}$'
     OR v_code !~ '^\d{6}$' THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'verified', false,
      'reason', 'invalid'
    );
  END IF;

  IF v_link.allowed_emails IS NOT NULL AND pg_catalog.cardinality(v_link.allowed_emails) > 0 THEN
    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.unnest(v_link.allowed_emails) AS ae
      WHERE ludy_notes.note_share_email_sha256(ae) = v_email_hash
    )
    INTO v_allowed;
  ELSE
    v_allowed := true;
  END IF;

  IF NOT v_allowed THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'verified', false,
      'reason', 'invalid'
    );
  END IF;

  SELECT o.* INTO v_otp
  FROM ludy_notes.notebook_share_otp o
  WHERE o.org_id = v_link.org_id
    AND o.share_link_id = v_link.id
    AND o.email_hash = v_email_hash
    AND o.verified_at IS NULL
  ORDER BY o.created_at DESC, o.id DESC
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'verified', false,
      'reason', 'invalid'
    );
  END IF;

  IF v_otp.invalidated_at IS NOT NULL AND v_otp.otp_sha256 IS NULL AND v_otp.attempts < 5 AND v_otp.expires_at > v_now THEN
    v_next := v_otp.attempts + 1;
    UPDATE ludy_notes.notebook_share_otp
    SET attempts = v_next
    WHERE org_id = v_link.org_id
      AND id = v_otp.id;
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'verified', false,
      'reason', 'invalid'
    );
  END IF;

  IF v_otp.invalidated_at IS NOT NULL OR v_otp.attempts >= 5 THEN
    UPDATE ludy_notes.notebook_share_otp
    SET invalidated_at = COALESCE(invalidated_at, v_now)
    WHERE org_id = v_link.org_id
      AND id = v_otp.id;
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'verified', false,
      'reason', 'invalid'
    );
  END IF;

  IF v_otp.expires_at <= v_now THEN
    UPDATE ludy_notes.notebook_share_otp
    SET invalidated_at = v_now
    WHERE org_id = v_link.org_id
      AND id = v_otp.id;
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'verified', false,
      'reason', 'invalid'
    );
  END IF;

  IF v_otp.otp_sha256 IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'verified', false,
      'reason', 'invalid'
    );
  END IF;

  v_cand_hash := pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to('ludy:notes:wiki-otp:v1:' || v_link.id::text || ':' || v_otp.id::text || ':' || v_code, 'UTF8')
    ),
    'hex'
  );

  IF ludy_notes.note_share_hash_matches(v_cand_hash, v_otp.otp_sha256) THEN
    UPDATE ludy_notes.notebook_share_otp
    SET verified_at = v_now
    WHERE org_id = v_link.org_id
      AND id = v_otp.id;
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'shareLinkId', v_link.id,
      'verified', true,
      'emailHash', v_email_hash,
      'expiresAt', CASE
        WHEN v_link.expires_at IS NOT NULL
          THEN pg_catalog.to_char(v_link.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL
      END
    );
  END IF;

  v_next := v_otp.attempts + 1;
  v_locked := v_next >= 5;
  UPDATE ludy_notes.notebook_share_otp
  SET attempts = v_next,
      invalidated_at = CASE WHEN v_locked THEN v_now ELSE NULL END
  WHERE org_id = v_link.org_id
    AND id = v_otp.id;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_link.org_id,
    'verified', false,
    'reason', 'invalid'
  );
END $$;

REVOKE ALL ON FUNCTION ludy_notes.notebook_share_otp_verify(text, text, text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.notebook_share_otp_verify(text, text, text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.notebook_share_otp_verify(text, text, text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 4. PDPL erasure & nightly OTP retention sweep definers
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_notes.personal_erase_notebook_share_machinery(p_email text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_clean text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_email, '')));
  v_email_hash text := ludy_notes.note_share_email_sha256(v_clean);
  v_otp_deleted integer := 0;
  v_private_links_scrubbed integer := 0;
BEGIN
  IF v_org IS NULL
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
     OR ludy_kernel.ctx_agent_id() IS NOT NULL
     OR ludy_kernel.ctx_user_id() IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = v_org
         AND m.user_id = ludy_kernel.ctx_user_id()
         AND m.role = 'owner'
     ) THEN
    RAISE EXCEPTION 'NOTES_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF v_clean = '' THEN
    RETURN pg_catalog.jsonb_build_object('otps', 0, 'private_links', 0);
  END IF;

  DELETE FROM ludy_notes.notebook_share_otp o
  WHERE o.org_id = v_org
    AND (
      pg_catalog.lower(pg_catalog.btrim(o.email)) = v_clean
      OR (v_email_hash IS NOT NULL AND o.email_hash = v_email_hash)
    );
  GET DIAGNOSTICS v_otp_deleted = ROW_COUNT;

  -- Also scrub the erased email from allowed_emails on any Wiki share link whose parent notebook was unshared back to private.
  UPDATE ludy_notes.notebook_share_link t
     SET allowed_emails = CASE
           WHEN COALESCE(
             pg_catalog.cardinality(
               ARRAY(SELECT r.v FROM pg_catalog.unnest(t.allowed_emails) AS r(v) WHERE pg_catalog.lower(r.v) <> v_clean)
             ),
             0
           ) = 0 THEN NULL
           ELSE ARRAY(SELECT r.v FROM pg_catalog.unnest(t.allowed_emails) AS r(v) WHERE pg_catalog.lower(r.v) <> v_clean)
         END,
         revoked_at = COALESCE(t.revoked_at, pg_catalog.now()),
         updated_at = pg_catalog.now()
   WHERE t.org_id = v_org
     AND t.allowed_emails IS NOT NULL
     AND EXISTS (
       SELECT 1
         FROM pg_catalog.unnest(t.allowed_emails) AS r(v)
        WHERE pg_catalog.lower(r.v) = v_clean
     )
     AND EXISTS (
       SELECT 1
         FROM ludy_notes.notebook nb
        WHERE nb.org_id = t.org_id
          AND nb.id = t.notebook_id
          AND nb.visibility <> 'org'
     );
  GET DIAGNOSTICS v_private_links_scrubbed = ROW_COUNT;

  RETURN pg_catalog.jsonb_build_object('otps', v_otp_deleted, 'private_links', v_private_links_scrubbed);
END $$;

REVOKE ALL ON FUNCTION ludy_notes.personal_erase_notebook_share_machinery(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.personal_erase_notebook_share_machinery(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.personal_erase_notebook_share_machinery(text) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_notes.cleanup_notebook_share_otp_due_orgs(
  p_cutoff timestamptz,
  p_limit integer DEFAULT 500
) RETURNS TABLE (org_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'NOTES_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT DISTINCT o.org_id
  FROM ludy_notes.notebook_share_otp o
  WHERE o.expires_at < p_cutoff
     OR o.invalidated_at < p_cutoff
  ORDER BY o.org_id
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 500), 1), 5000);
END $$;

REVOKE ALL ON FUNCTION ludy_notes.cleanup_notebook_share_otp_due_orgs(timestamptz, integer)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.cleanup_notebook_share_otp_due_orgs(timestamptz, integer) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.cleanup_notebook_share_otp_due_orgs(timestamptz, integer) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_notes.cleanup_notebook_share_otp_org(
  p_cutoff timestamptz
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_deleted integer := 0;
BEGIN
  IF v_org IS NULL
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     OR NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'NOTES_SYSTEM_CONTEXT_REQUIRED' USING ERRCODE = '42501';
  END IF;

  DELETE FROM ludy_notes.notebook_share_otp o
  WHERE o.org_id = v_org
    AND (o.expires_at < p_cutoff OR o.invalidated_at < p_cutoff);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  RETURN v_deleted;
END $$;

REVOKE ALL ON FUNCTION ludy_notes.cleanup_notebook_share_otp_org(timestamptz)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.cleanup_notebook_share_otp_org(timestamptz) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.cleanup_notebook_share_otp_org(timestamptz) TO ludy_worker;

-- ---------------------------------------------------------------------------
-- 5. Client Portal Wiki Guide Attachment (ludy_projects.portal_link.wiki_notebook_id)
-- ---------------------------------------------------------------------------

-- migration-lint: cross-module #10619 adds nullable wiki_notebook_id pointer (no cross-module FK) to ludy_projects.portal_link
ALTER TABLE ludy_projects.portal_link
  ADD COLUMN IF NOT EXISTS wiki_notebook_id uuid;

-- migration-lint: cross-module #10619 grants UPDATE on ludy_projects.portal_link.wiki_notebook_id to ludy_tenant
GRANT UPDATE (wiki_notebook_id)
  ON ludy_projects.portal_link TO ludy_tenant;

-- Enforce that attaching a Wiki notebook to a Client Portal requires a shared ('org') notebook
-- and, in user context, a whole-org notebook author or whole-org owner/admin (matching notebook_share_link_insert).
-- migration-lint: cross-module #10619 adds ludy_projects.portal_link_wiki_notebook_guard trigger function enforcing org-notebook publish rights
CREATE OR REPLACE FUNCTION ludy_projects.portal_link_wiki_notebook_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_vis text;
  v_author uuid;
  v_actor_type text;
  v_user_id uuid;
BEGIN
  IF NEW.wiki_notebook_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.wiki_notebook_id IS NOT DISTINCT FROM OLD.wiki_notebook_id THEN
    RETURN NULL;
  END IF;

  SELECT nb.visibility, nb.author_user_id
    INTO v_vis, v_author
    FROM ludy_notes.notebook nb
   WHERE nb.org_id = NEW.org_id
     AND nb.id = NEW.wiki_notebook_id
     FOR SHARE;
  IF NOT FOUND OR v_vis <> 'org' THEN
    RAISE EXCEPTION 'PORTAL_WIKI_NOTEBOOK_INVALID' USING ERRCODE = '23514';
  END IF;

  v_actor_type := ludy_kernel.ctx_actor_type();
  IF v_actor_type = 'user' THEN
    v_user_id := ludy_kernel.ctx_user_id();
    IF NOT ('*' = ANY ((ludy_kernel.ctx_le_scope())::text[])) THEN
      RAISE EXCEPTION 'PORTAL_WIKI_NOTEBOOK_FORBIDDEN' USING ERRCODE = '23514';
    END IF;
    IF v_author IS DISTINCT FROM v_user_id
       AND NOT EXISTS (
         SELECT 1
         FROM ludy_kernel.tenant_member m
         WHERE m.org_id = NEW.org_id
           AND m.user_id = v_user_id
           AND m.role IN ('owner', 'admin')
       ) THEN
      RAISE EXCEPTION 'PORTAL_WIKI_NOTEBOOK_FORBIDDEN' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NULL;
END $$;
-- migration-lint: cross-module #10619 revokes EXECUTE on ludy_projects.portal_link_wiki_notebook_guard from non-owner roles
REVOKE ALL ON FUNCTION ludy_projects.portal_link_wiki_notebook_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #10619 revokes EXECUTE on ludy_projects.portal_link_wiki_notebook_guard from all ludy/crove roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.portal_link_wiki_notebook_guard() FROM %I', r.rolname);
  END LOOP;
END $$;

-- migration-lint: cross-module #10619 drops existing b_portal_link_wiki_notebook_guard trigger on ludy_projects.portal_link
DROP TRIGGER IF EXISTS b_portal_link_wiki_notebook_guard ON ludy_projects.portal_link;
-- migration-lint: cross-module #10619 installs b_portal_link_wiki_notebook_guard trigger on ludy_projects.portal_link
CREATE TRIGGER b_portal_link_wiki_notebook_guard
  AFTER INSERT OR UPDATE OF wiki_notebook_id
  ON ludy_projects.portal_link
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.portal_link_wiki_notebook_guard();

-- migration-lint: cross-module #10619 extends ludy_projects.portal_link_open_v2 with optional read-only wikiGuide from ludy_notes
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
  v_creator_role text;
  v_creator_whole_org boolean;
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

  SELECT p.visibility, p.owner_user_id, p.status, p.budget_currency
  INTO v_project_visibility, v_project_owner, v_project_status, v_project_currency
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

  -- Check for an already-existing active public eSign acceptance link on org-visible projects only
  -- (never mints tokens or exposes private/internal sign links; requires sign app active).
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

  -- Milestones progress derived strictly from the visible allowlisted v_tasks array only
  -- (never counts unshared internal tasks and never exposes milestones with zero allowlisted tasks).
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

  -- Curated deliverable attachments explicitly opted in via task_attachment.portal_curated = true
  -- on allowlisted portal_task items visible to this portal link.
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

  -- Embedded intake form metadata for non-OTP Client Portals when the project has an active intake form.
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

  -- Client Portal document requests (#10250): strictly omits storage_key, sha256, and uploader_email_hash.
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

  -- Client Portal scope change orders (#10401): strictly exposes sent/approved/declined/applied
  -- bound to this portal link, omitting draft/cancelled and internal actor/esign/applied/hash fields.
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

  -- Client Portal embedded Wiki guide (#10619): populated strictly when wiki_notebook_id is set,
  -- portal creator has whole-org scope, Notes app is active for the org, and the notebook has visibility = 'org' (<= 50 live org pages, depth 0..4, zero author IDs).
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

  RETURN QUERY SELECT pg_catalog.jsonb_build_object(
    'requiresEmailOtp', false,
    'org', pg_catalog.left(v_org_name, 200),
    'brand', v_brand,
    'portalLabel', v_link.label,
    'expiresAt', pg_catalog.to_char(v_link.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'showDueDate', v_link.show_due_date,
    'allowClientFeedback', v_link.allow_client_feedback,
    'tasks', v_tasks,
    'milestones', v_milestones,
    'updates', v_updates,
    'feedback', v_feedback,
    'deliverables', v_deliverables,
    'intakeForm', v_intake_form,
    'esignAcceptance', v_esign_acceptance,
    'documentRequests', v_doc_requests,
    'changeOrders', v_change_orders,
    'wikiGuide', v_wiki_guide
  );
END $$;

-- migration-lint: cross-module #10619 restates EXECUTE revoke matrix for ludy_projects.portal_link_open_v2
REVOKE ALL ON FUNCTION ludy_projects.portal_link_open_v2(text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
-- migration-lint: cross-module #10619 restates EXECUTE revoke matrix for ludy_projects.portal_link_open_v2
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
    -- migration-lint: cross-module #10619 restates EXECUTE revoke matrix for ludy_projects.portal_link_open_v2
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.portal_link_open_v2(text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
-- migration-lint: cross-module #10619 grants EXECUTE on ludy_projects.portal_link_open_v2 to ludy_app
GRANT EXECUTE ON FUNCTION ludy_projects.portal_link_open_v2(text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 6. ludy_kernel.org_purge(integer) restatement (#10619)
--    Deletes ludy_notes.notebook_share_otp, notebook_share_link,
--    sop_onboarding_assignment, sop_onboarding_pack_item, sop_onboarding_pack
--    before ludy_notes.note and ludy_notes.notebook.
-- ---------------------------------------------------------------------------

-- migration-lint: cross-module #10619 org_purge restates the full cross-module table list from 20270603030000_ludy_email_api_webhooks.sql to include ludy_notes.notebook_share_otp, ludy_notes.notebook_share_link, ludy_notes.sop_onboarding_assignment, ludy_notes.sop_onboarding_pack_item, and ludy_notes.sop_onboarding_pack ahead of ludy_notes.note and ludy_notes.notebook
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
    'ludy_email.webhook_delivery', 'ludy_email.webhook_endpoint',
    'ludy_email.api_daily_usage',
    'ludy_email.sequence_enrollment', 'ludy_email.sequence_step', 'ludy_email.sequence',
    'ludy_email.signup_form', 'ludy_email.topic',
    'ludy_email.template_version', 'ludy_email.template', 'ludy_email.dkim_key', 'ludy_email.sender_domain',
    'ludy_messenger.read_cursor', 'ludy_messenger.message_reaction', 'ludy_messenger.message', 'ludy_messenger.channel_member', 'ludy_messenger.channel',
    'ludy_analytics.anomaly_alert', 'ludy_analytics.query_usage_daily', 'ludy_analytics.saved_view', 'ludy_analytics.cohort_retention_daily', 'ludy_analytics.metric_daily', 'ludy_analytics.data_source',
    'ludy_kernel.contact_point',
    'ludy_kernel.api_key',
    'ludy_sign.api_key',
    'ludy_sign.playbook_check', 'ludy_sign.playbook_rule',
    'ludy_sign.webhook_delivery', 'ludy_sign.webhook',
    'ludy_sign.brand_settings', 'ludy_sign.reminder_settings', 'ludy_sign.messaging_delivery', 'ludy_sign.messaging_settings', 'ludy_sign.member_signature', 'ludy_sign.org_stamp',
    'ludy_sign.kyc_check',
    'ludy_sign.envelope_obligation',
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_anchor_receipt', 'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope',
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
    'ludy_projects.project_intake_form',
    'ludy_projects.portal_otp', 'ludy_projects.portal_feedback', 'ludy_projects.portal_update', 'ludy_projects.portal_document_request', 'ludy_projects.portal_task', 'ludy_projects.project_change_order', 'ludy_projects.portal_link',
    'ludy_projects.github_webhook_notice', 'ludy_projects.github_webhook_hook', 'ludy_projects.github_sync_delivery', 'ludy_projects.github_task_link', 'ludy_projects.github_project_repo', 'ludy_projects.github_project_binding',
    'ludy_projects.project_cycle_snapshot', 'ludy_projects.project_cycle_task_history',
    'ludy_projects.project_comms_read', 'ludy_projects.project_comms_attachment', 'ludy_projects.project_comms_bookmark', 'ludy_projects.project_comms_message', 'ludy_projects.project_comms_thread', 'ludy_projects.project_comms_channel',
    'ludy_projects.task_attachment', 'ludy_projects.task_attachment_blob_cleanup', 'ludy_projects.project_automation_proposal', 'ludy_projects.project_automation_run', 'ludy_projects.project_automation_rule', 'ludy_projects.project_issue_template', 'ludy_projects.project_task_label', 'ludy_projects.project_label', 'ludy_projects.project_triage_item', 'ludy_projects.time_entry', 'ludy_projects.task_dependency', 'ludy_projects.project_task', 'ludy_projects.project_column', 'ludy_projects.project_cycle', 'ludy_projects.project_goal_link', 'ludy_projects.project_goal', 'ludy_projects.project_task_field_value', 'ludy_projects.project_custom_field', 'ludy_projects.project_meta_field_value', 'ludy_projects.project_meta_field', 'ludy_projects.sop_playbook_run', 'ludy_projects.sop_playbook', 'ludy_projects.project_milestone', 'ludy_projects.project_member', 'ludy_projects.member_capacity', 'ludy_projects.project_saved_view', 'ludy_projects.project',
    'ludy_kernel.activity', 'ludy_kernel.agent_wakeup', 'ludy_kernel.extraction',
    'ludy_kernel.push_subscription', 'ludy_kernel.native_push_device', 'ludy_kernel.native_push_sent', 'ludy_kernel.notification', 'ludy_kernel.notification_mute', 'ludy_kernel.inbox_item',
    'ludy_kernel.mail_event', 'ludy_kernel.mail_suppression', 'ludy_kernel.mail_message',
    'ludy_kernel.org_external_link', 'ludy_kernel.member_invite', 'ludy_kernel.auth_session_org', 'ludy_kernel.inbound_drop',
    'ludy_kernel.idempotency_key', 'ludy_kernel.extension_token', 'ludy_kernel.extension_auth_code', 'ludy_kernel.agent_wake_delivery', 'ludy_kernel.agent_wake_signal_seen', 'ludy_kernel.agent_grant_wake', 'ludy_kernel.agent_grant', 'ludy_kernel.oauth_state', 'ludy_kernel.outbox_pending', 'ludy_kernel.outbox_held',
    'ludy_kernel.proposal_policy', 'ludy_kernel.refusal_tally', 'ludy_kernel.tax_lookup_cache', 'ludy_kernel.tax_obligation_done',
    'ludy_kernel.usage_deferral', 'ludy_kernel.file_upload', 'ludy_kernel.record_le',
    'ludy_kernel.ai_step', 'ludy_kernel.coworker_provision_retry', 'ludy_kernel.ai_budget_reservation', 'ludy_kernel.budget_policy', 'ludy_kernel.kill_switch', 'ludy_kernel.credential', 'ludy_kernel.subject_key', 'ludy_kernel.calendar_credential',
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_profile', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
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
    ) s ORDER BY 1);
  v_hr_cv_keys := ARRAY(
    SELECT DISTINCT c.cv_storage_key FROM ludy_hr.candidate c
    WHERE c.org_id = v_org AND c.cv_storage_key IS NOT NULL AND c.cv_storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = c.cv_storage_key)
    ORDER BY 1);

  -- The org's `gm` row is about to go with the other kernel rows: when it holds a gateway agent id, that id moves to the hand-off queue first, so the worker can still end the agent
  -- (#7291). The purge never calls the gateway and never waits for it; the queue entry outlives the purge with the org's kept tenant row.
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

-- migration-lint: cross-module #10619 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #10619 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #10619 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #10619 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;

