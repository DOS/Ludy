-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Slice 20 (#7731, Refs #3318): per-org reusable SME contract clause snippets library.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_sign.clause_snippet (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  title text NOT NULL CHECK (
    pg_catalog.char_length(pg_catalog.btrim(title)) BETWEEN 1 AND 200
    AND title = pg_catalog.btrim(title)
    AND title !~ '[[:cntrl:]]'
  ),
  category text NOT NULL CHECK (
    category IN ('payment', 'penalty', 'confidentiality', 'termination', 'warranty', 'dispute', 'custom')
  ),
  body text NOT NULL CHECK (
    pg_catalog.char_length(pg_catalog.btrim(body)) BETWEEN 1 AND 3000
    AND body !~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]'
  ),
  template_kinds text[] NOT NULL DEFAULT '{}'::text[],
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS clause_snippet_org_title_uq
  ON ludy_sign.clause_snippet (org_id, pg_catalog.lower(pg_catalog.btrim(title)));

CREATE INDEX IF NOT EXISTS clause_snippet_org_category_idx
  ON ludy_sign.clause_snippet (org_id, category, updated_at DESC);

-- migration-lint: cross-module apply tenant RLS helper from ludy_kernel (#7731).
SELECT ludy_kernel.apply_tenant_rls('ludy_sign.clause_snippet');

-- migration-lint: cross-module install agent write guard from ludy_kernel (#7731).
SELECT ludy_kernel.agent_write_guard_install('ludy_sign.clause_snippet');

DROP POLICY IF EXISTS clause_snippet_select ON ludy_sign.clause_snippet;
CREATE POLICY clause_snippet_select ON ludy_sign.clause_snippet
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = clause_snippet.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member', 'viewer')
      )
    )
  );

DROP POLICY IF EXISTS clause_snippet_insert ON ludy_sign.clause_snippet;
CREATE POLICY clause_snippet_insert ON ludy_sign.clause_snippet
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = clause_snippet.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS clause_snippet_update ON ludy_sign.clause_snippet;
CREATE POLICY clause_snippet_update ON ludy_sign.clause_snippet
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = clause_snippet.org_id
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
        WHERE m.org_id = clause_snippet.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS clause_snippet_delete ON ludy_sign.clause_snippet;
CREATE POLICY clause_snippet_delete ON ludy_sign.clause_snippet
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = clause_snippet.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );
