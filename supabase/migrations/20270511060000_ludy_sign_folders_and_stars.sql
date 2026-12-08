-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Slice 15a (#7353, Refs #3318): normalized per-org Folders, Envelope-Folder mapping,
-- and per-user Starred envelopes.
--
-- None of these tables alter ludy_sign.envelope, so completed/sealed envelopes can be filed
-- into folders or starred without tripping ludy_sign.envelope_guard().
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_sign.folder (org-scoped custom folders)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ludy_sign.folder (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  name text NOT NULL CHECK (
    pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 1 AND 80
    AND name = pg_catalog.btrim(name)
    AND name !~ '[[:cntrl:]]'
  ),
  color text CHECK (color IS NULL OR color IN ('slate', 'violet', 'blue', 'emerald', 'amber', 'rose')),
  created_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS folder_org_name_uq
  ON ludy_sign.folder (org_id, pg_catalog.lower(pg_catalog.btrim(name)));

-- migration-lint: cross-module apply tenant RLS helper from ludy_kernel (#7353).
SELECT ludy_kernel.apply_tenant_rls('ludy_sign.folder');

DROP POLICY IF EXISTS folder_select ON ludy_sign.folder;
CREATE POLICY folder_select ON ludy_sign.folder
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = folder.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member', 'viewer')
      )
    )
  );

DROP POLICY IF EXISTS folder_insert ON ludy_sign.folder;
CREATE POLICY folder_insert ON ludy_sign.folder
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = folder.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS folder_update ON ludy_sign.folder;
CREATE POLICY folder_update ON ludy_sign.folder
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = folder.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = folder.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS folder_delete ON ludy_sign.folder;
CREATE POLICY folder_delete ON ludy_sign.folder
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = folder.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 2. ludy_sign.envelope_folder (at most one folder per envelope)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ludy_sign.envelope_folder (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  envelope_id uuid NOT NULL,
  folder_id uuid NOT NULL,
  assigned_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT envelope_folder_envelope_uq UNIQUE (org_id, envelope_id),
  CONSTRAINT envelope_folder_envelope_fk FOREIGN KEY (org_id, envelope_id)
    REFERENCES ludy_sign.envelope (org_id, id) ON DELETE CASCADE,
  CONSTRAINT envelope_folder_folder_fk FOREIGN KEY (org_id, folder_id)
    REFERENCES ludy_sign.folder (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS envelope_folder_folder_idx
  ON ludy_sign.envelope_folder (org_id, folder_id, envelope_id);

-- migration-lint: cross-module apply tenant RLS helper from ludy_kernel (#7353).
SELECT ludy_kernel.apply_tenant_rls('ludy_sign.envelope_folder');

DROP POLICY IF EXISTS envelope_folder_envelope_access ON ludy_sign.envelope_folder;
CREATE POLICY envelope_folder_envelope_access ON ludy_sign.envelope_folder
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    EXISTS (
      SELECT 1
      FROM ludy_sign.envelope e
      WHERE e.org_id = envelope_folder.org_id
        AND e.id = envelope_folder.envelope_id
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM ludy_sign.envelope e
      WHERE e.org_id = envelope_folder.org_id
        AND e.id = envelope_folder.envelope_id
    )
  );

DROP POLICY IF EXISTS envelope_folder_select ON ludy_sign.envelope_folder;
CREATE POLICY envelope_folder_select ON ludy_sign.envelope_folder
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_folder.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member', 'viewer')
      )
    )
  );

DROP POLICY IF EXISTS envelope_folder_insert ON ludy_sign.envelope_folder;
CREATE POLICY envelope_folder_insert ON ludy_sign.envelope_folder
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_folder.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS envelope_folder_update ON ludy_sign.envelope_folder;
CREATE POLICY envelope_folder_update ON ludy_sign.envelope_folder
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_folder.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_folder.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS envelope_folder_delete ON ludy_sign.envelope_folder;
CREATE POLICY envelope_folder_delete ON ludy_sign.envelope_folder
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_folder.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 3. ludy_sign.envelope_star (per-user starred envelopes; private to owning member)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ludy_sign.envelope_star (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  user_id uuid NOT NULL REFERENCES ludy_kernel.user_account (id) ON DELETE CASCADE,
  envelope_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT envelope_star_user_envelope_uq UNIQUE (org_id, user_id, envelope_id),
  CONSTRAINT envelope_star_envelope_fk FOREIGN KEY (org_id, envelope_id)
    REFERENCES ludy_sign.envelope (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS envelope_star_user_created_idx
  ON ludy_sign.envelope_star (org_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS envelope_star_envelope_idx
  ON ludy_sign.envelope_star (org_id, envelope_id);
CREATE INDEX IF NOT EXISTS envelope_star_user_id_idx
  ON ludy_sign.envelope_star (user_id);

-- migration-lint: cross-module apply tenant RLS helper from ludy_kernel (#7353).
SELECT ludy_kernel.apply_tenant_rls('ludy_sign.envelope_star');

DROP POLICY IF EXISTS envelope_star_envelope_access ON ludy_sign.envelope_star;
CREATE POLICY envelope_star_envelope_access ON ludy_sign.envelope_star
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    EXISTS (
      SELECT 1
      FROM ludy_sign.envelope e
      WHERE e.org_id = envelope_star.org_id
        AND e.id = envelope_star.envelope_id
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM ludy_sign.envelope e
      WHERE e.org_id = envelope_star.org_id
        AND e.id = envelope_star.envelope_id
    )
  );

DROP POLICY IF EXISTS envelope_star_select ON ludy_sign.envelope_star;
CREATE POLICY envelope_star_select ON ludy_sign.envelope_star
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND user_id = (SELECT ludy_kernel.ctx_user_id())
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = envelope_star.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin', 'member', 'viewer')
    )
  );

DROP POLICY IF EXISTS envelope_star_insert ON ludy_sign.envelope_star;
CREATE POLICY envelope_star_insert ON ludy_sign.envelope_star
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND user_id = (SELECT ludy_kernel.ctx_user_id())
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = envelope_star.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin', 'member', 'viewer')
    )
  );

DROP POLICY IF EXISTS envelope_star_update ON ludy_sign.envelope_star;
CREATE POLICY envelope_star_update ON ludy_sign.envelope_star
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND user_id = (SELECT ludy_kernel.ctx_user_id())
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = envelope_star.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin', 'member', 'viewer')
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND user_id = (SELECT ludy_kernel.ctx_user_id())
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = envelope_star.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin', 'member', 'viewer')
    )
  );

DROP POLICY IF EXISTS envelope_star_delete ON ludy_sign.envelope_star;
CREATE POLICY envelope_star_delete ON ludy_sign.envelope_star
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND user_id = (SELECT ludy_kernel.ctx_user_id())
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = envelope_star.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin', 'member', 'viewer')
    )
  );
