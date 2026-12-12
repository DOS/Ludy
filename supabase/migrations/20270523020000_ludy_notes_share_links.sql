-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 17A Slice 2 (Refs #8344, Refs #8337): Public Read-Only Share-to-Web Note Links (/-/note/:token)
-- with expiry, revocation, and optional 6-digit email OTP mirroring ADR-0062.
-- - ludy_notes.note_share_link: tenant table storing SHA-256 token_hash only, strictly forbidden on private/trashed notes
-- - Trigger auto-revoking active share links if a note becomes private or is moved to trash
-- - ludy_notes.note_share_otp: definer-only MACHINERY table for short-lived hashed 6-digit email OTP challenges
-- - ludy_notes.public_page_org extended with 'note_share_link' branch
-- - Public SECURITY DEFINER functions (note_share_link_open, note_share_link_view, note_share_otp_request, note_share_otp_verify)
-- - Worker-only OTP issuer and nightly retention sweep definers + PDPL erasure definer (personal_erase_note_share_machinery)
-- - ludy_kernel.org_purge restatement adding ludy_notes.note_share_otp and ludy_notes.note_share_link
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Tables, indexes, triggers & RLS
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ludy_notes.note_share_link (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  note_id uuid NOT NULL,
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
  CONSTRAINT note_share_link_token_hash_uq UNIQUE (token_hash),
  CONSTRAINT note_share_link_note_fk
    FOREIGN KEY (org_id, note_id)
    REFERENCES ludy_notes.note (org_id, id) ON DELETE CASCADE,
  CONSTRAINT note_share_link_allowed_emails_require_otp_ck
    CHECK (allowed_emails IS NULL OR require_otp = true)
);

-- Non-partial G3 FK index backing (org_id, note_id) and share-link list ordering.
CREATE INDEX IF NOT EXISTS note_share_link_note_idx
  ON ludy_notes.note_share_link (org_id, note_id, created_at DESC, id DESC);

SELECT ludy_kernel.apply_tenant_rls('ludy_notes.note_share_link');
REVOKE UPDATE, DELETE ON ludy_notes.note_share_link FROM ludy_tenant;
GRANT UPDATE (require_otp, allowed_emails, expires_at, revoked_at, updated_at)
  ON ludy_notes.note_share_link TO ludy_tenant;

-- Read policy: human org writers and the system context (for org export) read share links of shared ('org') notes only;
-- agent contexts (including member_vy) read none.
DROP POLICY IF EXISTS note_share_link_read ON ludy_notes.note_share_link;
CREATE POLICY note_share_link_read ON ludy_notes.note_share_link
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND EXISTS (
      SELECT 1
      FROM ludy_notes.note n
      WHERE n.org_id = note_share_link.org_id
        AND n.id = note_share_link.note_id
        AND n.visibility = 'org'
    )
  );

-- Insert policy: human user context only (never agents or system); author of the shared note or whole-org owner/admin.
DROP POLICY IF EXISTS note_share_link_insert ON ludy_notes.note_share_link;
CREATE POLICY note_share_link_insert ON ludy_notes.note_share_link
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND created_by = (SELECT ludy_kernel.ctx_user_id())
    AND EXISTS (
      SELECT 1
      FROM ludy_notes.note n
      WHERE n.org_id = note_share_link.org_id
        AND n.id = note_share_link.note_id
        AND n.visibility = 'org'
        AND n.deleted_at IS NULL
        AND (
          (
            n.author_user_id = (SELECT ludy_kernel.ctx_user_id())
            AND EXISTS (
              SELECT 1
              FROM ludy_kernel.tenant_member m
              WHERE m.org_id = note_share_link.org_id
                AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
                AND m.role IN ('owner', 'admin', 'member')
            )
          )
          OR (
            '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
            AND EXISTS (
              SELECT 1
              FROM ludy_kernel.tenant_member m
              WHERE m.org_id = note_share_link.org_id
                AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
                AND m.role IN ('owner', 'admin')
            )
          )
        )
    )
  );

-- Update policy: human user context only; note author or whole-org owner/admin (can revoke or adjust share links).
DROP POLICY IF EXISTS note_share_link_update ON ludy_notes.note_share_link;
CREATE POLICY note_share_link_update ON ludy_notes.note_share_link
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND EXISTS (
      SELECT 1
      FROM ludy_notes.note n
      WHERE n.org_id = note_share_link.org_id
        AND n.id = note_share_link.note_id
        AND n.visibility = 'org'
        AND (
          (
            n.author_user_id = (SELECT ludy_kernel.ctx_user_id())
            AND EXISTS (
              SELECT 1
              FROM ludy_kernel.tenant_member m
              WHERE m.org_id = note_share_link.org_id
                AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
                AND m.role IN ('owner', 'admin', 'member')
            )
          )
          OR (
            '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
            AND EXISTS (
              SELECT 1
              FROM ludy_kernel.tenant_member m
              WHERE m.org_id = note_share_link.org_id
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
      FROM ludy_notes.note n
      WHERE n.org_id = note_share_link.org_id
        AND n.id = note_share_link.note_id
        AND n.visibility = 'org'
        AND (
          (
            n.author_user_id = (SELECT ludy_kernel.ctx_user_id())
            AND EXISTS (
              SELECT 1
              FROM ludy_kernel.tenant_member m
              WHERE m.org_id = note_share_link.org_id
                AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
                AND m.role IN ('owner', 'admin', 'member')
            )
          )
          OR (
            '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
            AND EXISTS (
              SELECT 1
              FROM ludy_kernel.tenant_member m
              WHERE m.org_id = note_share_link.org_id
                AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
                AND m.role IN ('owner', 'admin')
            )
          )
        )
    )
  );

-- AFTER trigger so Postgres evaluates RLS WITH CHECK policies (and agent_write_guard) first, ensuring cross-org
-- inserts fail with 42501 RLS while same-org inserts targeting private/trashed notes roll back with 23514.
CREATE OR REPLACE FUNCTION ludy_notes.note_share_link_org_only()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_vis text;
  v_deleted timestamptz;
BEGIN
  IF TG_OP = 'INSERT'
     OR (TG_OP = 'UPDATE' AND NEW.revoked_at IS NULL AND (OLD.revoked_at IS NOT NULL OR NEW.note_id IS DISTINCT FROM OLD.note_id)) THEN
    SELECT n.visibility, n.deleted_at
      INTO v_vis, v_deleted
      FROM ludy_notes.note n
     WHERE n.org_id = NEW.org_id
       AND n.id = NEW.note_id
       FOR SHARE;
    IF NOT FOUND OR v_vis <> 'org' OR v_deleted IS NOT NULL THEN
      RAISE EXCEPTION 'NOTE_SHARE_ORG_ONLY' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_notes.note_share_link_org_only()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS b_note_share_link_org_only ON ludy_notes.note_share_link;
CREATE TRIGGER b_note_share_link_org_only
  AFTER INSERT OR UPDATE OF note_id, revoked_at, expires_at, require_otp, allowed_emails
  ON ludy_notes.note_share_link
  FOR EACH ROW EXECUTE FUNCTION ludy_notes.note_share_link_org_only();

-- Auto-revoke all active share links whenever a shared note is switched back to private or moved to trash.
CREATE OR REPLACE FUNCTION ludy_notes.note_share_link_auto_revoke()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (OLD.visibility = 'org' AND NEW.visibility <> 'org')
     OR (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL) THEN
    UPDATE ludy_notes.note_share_link
       SET revoked_at = pg_catalog.now(),
           updated_at = pg_catalog.now()
     WHERE org_id = NEW.org_id
       AND note_id = NEW.id
       AND revoked_at IS NULL;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_notes.note_share_link_auto_revoke()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_note_share_link_auto_revoke ON ludy_notes.note;
CREATE TRIGGER z_note_share_link_auto_revoke
  AFTER UPDATE OF visibility, deleted_at
  ON ludy_notes.note
  FOR EACH ROW EXECUTE FUNCTION ludy_notes.note_share_link_auto_revoke();

-- Definer-only MACHINERY table for short-lived hashed 6-digit email OTP challenges (mirroring ADR-0062 portal_otp).
CREATE TABLE IF NOT EXISTS ludy_notes.note_share_otp (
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
  CONSTRAINT note_share_otp_link_fk
    FOREIGN KEY (org_id, share_link_id)
    REFERENCES ludy_notes.note_share_link (org_id, id) ON DELETE CASCADE
);

-- Non-partial G3 FK index backing (org_id, share_link_id) plus rate and cleanup indexes.
CREATE INDEX IF NOT EXISTS note_share_otp_link_idx
  ON ludy_notes.note_share_otp (org_id, share_link_id, created_at DESC);

CREATE INDEX IF NOT EXISTS note_share_otp_email_rate_idx
  ON ludy_notes.note_share_otp (org_id, share_link_id, email_hash, created_at DESC);

CREATE INDEX IF NOT EXISTS note_share_otp_ip_rate_idx
  ON ludy_notes.note_share_otp (org_id, share_link_id, ip_hash, created_at DESC);

CREATE INDEX IF NOT EXISTS note_share_otp_cleanup_idx
  ON ludy_notes.note_share_otp (expires_at, invalidated_at);

CREATE INDEX IF NOT EXISTS note_share_otp_org_cleanup_idx
  ON ludy_notes.note_share_otp (org_id, expires_at, invalidated_at);

ALTER TABLE ludy_notes.note_share_otp ENABLE ROW LEVEL SECURITY;
SELECT ludy_kernel.agent_write_guard_install('ludy_notes.note_share_otp');
REVOKE ALL ON TABLE ludy_notes.note_share_otp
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
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_notes.note_share_otp FROM %I', r.rolname);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Private email/validation helpers (zero role grants)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_notes.note_share_is_single_email(p_email text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_email IS NOT NULL
    AND pg_catalog.length(p_email) BETWEEN 3 AND 254
    AND p_email = pg_catalog.btrim(p_email)
    AND p_email !~ '[[:cntrl:][:space:]<>,;"]'
    AND pg_catalog.strpos(p_email, '@') > 1
    AND pg_catalog.strpos(pg_catalog.substr(p_email, pg_catalog.strpos(p_email, '@') + 1), '@') = 0
    AND pg_catalog.strpos(pg_catalog.substr(p_email, pg_catalog.strpos(p_email, '@') + 1), '.') > 1
    AND pg_catalog.right(p_email, 1) <> '.'
    AND pg_catalog.substr(p_email, pg_catalog.strpos(p_email, '@') - 1, 1) <> '.'
$$;

REVOKE ALL ON FUNCTION ludy_notes.note_share_is_single_email(text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.note_share_is_single_email(text) FROM %I', r.rolname);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION ludy_notes.note_share_email_sha256(p_email text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN pg_catalog.btrim(COALESCE(p_email, '')) = '' THEN NULL
    ELSE pg_catalog.encode(
      pg_catalog.sha256(
        pg_catalog.convert_to(pg_catalog.lower(pg_catalog.btrim(p_email)), 'UTF8')
      ),
      'hex'
    )
  END
$$;

REVOKE ALL ON FUNCTION ludy_notes.note_share_email_sha256(text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.note_share_email_sha256(text) FROM %I', r.rolname);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION ludy_notes.note_share_hash_matches(p_a text, p_b text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_diff integer := 0;
  v_i integer;
BEGIN
  IF p_a IS NULL OR p_b IS NULL OR p_a !~ '^[0-9a-f]{64}$' OR p_b !~ '^[0-9a-f]{64}$' THEN
    RETURN false;
  END IF;
  FOR v_i IN 1..64 LOOP
    v_diff := v_diff | (pg_catalog.ascii(pg_catalog.substr(p_a, v_i, 1)) # pg_catalog.ascii(pg_catalog.substr(p_b, v_i, 1)));
  END LOOP;
  RETURN v_diff = 0;
END $$;

REVOKE ALL ON FUNCTION ludy_notes.note_share_hash_matches(text, text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.note_share_hash_matches(text, text) FROM %I', r.rolname);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Public page org resolver & public SECURITY DEFINER endpoints (ludy_app)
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

CREATE OR REPLACE FUNCTION ludy_notes.note_share_link_open(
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
  v_link ludy_notes.note_share_link;
  v_org_name text;
  v_note_title text;
  v_note_body text;
  v_note_tags text[];
  v_note_updated_at timestamptz;
  v_verified boolean := false;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_notes.note_share_link l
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

  SELECT n.title, n.body, n.tags, n.updated_at
  INTO v_note_title, v_note_body, v_note_tags, v_note_updated_at
  FROM ludy_notes.note n
  WHERE n.org_id = v_link.org_id
    AND n.id = v_link.note_id
    AND n.visibility = 'org'
    AND n.deleted_at IS NULL;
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
    AND tm.role IN ('owner', 'admin', 'member');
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

  RETURN QUERY SELECT pg_catalog.jsonb_build_object(
    'requiresEmailOtp', false,
    'org', pg_catalog.left(v_org_name, 200),
    'title', v_note_title,
    'body', v_note_body,
    'tags', pg_catalog.to_jsonb(COALESCE(v_note_tags, ARRAY[]::text[])),
    'updatedAt', pg_catalog.to_char(v_note_updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'expiresAt', CASE
      WHEN v_link.expires_at IS NOT NULL
        THEN pg_catalog.to_char(v_link.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ELSE NULL
    END
  );
END $$;

REVOKE ALL ON FUNCTION ludy_notes.note_share_link_open(text, text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.note_share_link_open(text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.note_share_link_open(text, text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_notes.note_share_link_view(p_token_hash text)
RETURNS TABLE (page jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_link ludy_notes.note_share_link;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_notes.note_share_link l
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

  RETURN QUERY SELECT p.page FROM ludy_notes.note_share_link_open(p_token_hash, NULL) AS p;
END $$;

REVOKE ALL ON FUNCTION ludy_notes.note_share_link_view(text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.note_share_link_view(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.note_share_link_view(text) TO ludy_app;

-- migration-lint: cross-module #8344 queues notes.share_otp transactional mail in ludy_kernel.mail_message
CREATE OR REPLACE FUNCTION ludy_notes.note_share_otp_request(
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
  v_link ludy_notes.note_share_link;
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
  FROM ludy_notes.note_share_link l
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
  FROM ludy_notes.note n
  WHERE n.org_id = v_link.org_id
    AND n.id = v_link.note_id
    AND n.visibility = 'org'
    AND n.deleted_at IS NULL;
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
      'message', 'Invalid note share OTP input'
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
  FROM ludy_notes.note_share_link l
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
  FROM ludy_notes.note_share_otp o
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
  FROM ludy_notes.note_share_otp o
  WHERE o.org_id = v_link.org_id
    AND o.share_link_id = v_link.id
    AND o.email_hash = v_email_hash
    AND o.verified_at IS NULL
    AND o.invalidated_at IS NULL
  ORDER BY o.id
  FOR UPDATE;

  UPDATE ludy_notes.note_share_otp o
  SET invalidated_at = v_now
  WHERE o.org_id = v_link.org_id
    AND o.share_link_id = v_link.id
    AND o.email_hash = v_email_hash
    AND o.verified_at IS NULL
    AND o.invalidated_at IS NULL;

  INSERT INTO ludy_notes.note_share_otp (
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
    -- migration-lint: cross-module #8344 queues notes.share_otp transactional mail in ludy_kernel.mail_message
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
      'notes.share_link.otp_request',
      v_otp_id,
      'notes.share_otp',
      v_email,
      v_mail_hash,
      pg_catalog.left('Mã xác thực xem ghi chú: ' || v_org_label, 300),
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

REVOKE ALL ON FUNCTION ludy_notes.note_share_otp_request(text, text, text, text, text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.note_share_otp_request(text, text, text, text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.note_share_otp_request(text, text, text, text, text) TO ludy_app;

-- Worker-only OTP issuer (ADR-0034): derives deterministic 6-digit code via ludy_kernel.mail_hash_key at send time
-- and stores only its salted SHA-256 hash inside ludy_notes.note_share_otp.
-- migration-lint: cross-module #8344 reads ludy_kernel.mail_hash_key in worker-only note share OTP issuer
CREATE OR REPLACE FUNCTION ludy_notes.note_share_otp_issue(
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
  v_otp ludy_notes.note_share_otp;
  v_link ludy_notes.note_share_link;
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
  FROM ludy_notes.note_share_otp o
  JOIN ludy_notes.note_share_link l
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
  FROM ludy_notes.note n
  WHERE n.org_id = v_org
    AND n.id = v_link.note_id
    AND n.visibility = 'org'
    AND n.deleted_at IS NULL;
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
  FROM ludy_notes.note_share_otp o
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
    v_msg := 'ludy:notes:share-otp:hmac:v1:' || v_org::text || ':' || v_otp.share_link_id::text || ':' || v_otp.id::text || ':' || v_ctr::text;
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
      pg_catalog.convert_to('ludy:notes:share-otp:v1:' || v_otp.share_link_id::text || ':' || v_otp.id::text || ':' || v_code, 'UTF8')
    ),
    'hex'
  );

  IF v_otp.otp_sha256 IS NOT NULL AND v_otp.otp_sha256 IS DISTINCT FROM v_hash THEN
    RETURN NULL;
  END IF;

  v_final_exp := GREATEST(v_otp.expires_at, p_expires_at);

  UPDATE ludy_notes.note_share_otp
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

REVOKE ALL ON FUNCTION ludy_notes.note_share_otp_issue(uuid, timestamptz, timestamptz)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.note_share_otp_issue(uuid, timestamptz, timestamptz) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.note_share_otp_issue(uuid, timestamptz, timestamptz) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_notes.note_share_otp_verify(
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
  v_link ludy_notes.note_share_link;
  v_allowed boolean := false;
  v_otp ludy_notes.note_share_otp;
  v_next integer;
  v_locked boolean;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_notes.note_share_link l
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
  FROM ludy_notes.note n
  WHERE n.org_id = v_link.org_id
    AND n.id = v_link.note_id
    AND n.visibility = 'org'
    AND n.deleted_at IS NULL;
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
  FROM ludy_notes.note_share_otp o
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
    UPDATE ludy_notes.note_share_otp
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
    UPDATE ludy_notes.note_share_otp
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
    UPDATE ludy_notes.note_share_otp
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
      pg_catalog.convert_to('ludy:notes:share-otp:v1:' || v_link.id::text || ':' || v_otp.id::text || ':' || v_code, 'UTF8')
    ),
    'hex'
  );

  IF ludy_notes.note_share_hash_matches(v_cand_hash, v_otp.otp_sha256) THEN
    UPDATE ludy_notes.note_share_otp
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
  UPDATE ludy_notes.note_share_otp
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

REVOKE ALL ON FUNCTION ludy_notes.note_share_otp_verify(text, text, text, text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.note_share_otp_verify(text, text, text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.note_share_otp_verify(text, text, text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 4. PDPL erasure & nightly OTP retention sweep definers
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_notes.personal_erase_note_share_machinery(p_email text)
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

  DELETE FROM ludy_notes.note_share_otp o
  WHERE o.org_id = v_org
    AND (
      pg_catalog.lower(pg_catalog.btrim(o.email)) = v_clean
      OR (v_email_hash IS NOT NULL AND o.email_hash = v_email_hash)
    );
  GET DIAGNOSTICS v_otp_deleted = ROW_COUNT;

  -- Also scrub the erased email from allowed_emails on any share link whose parent note was unshared back to private
  -- (so RLS on note_share_link would otherwise hide that revoked row from the owner's UPDATE).
  UPDATE ludy_notes.note_share_link t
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
         FROM ludy_notes.note n
        WHERE n.org_id = t.org_id
          AND n.id = t.note_id
          AND n.visibility <> 'org'
     );
  GET DIAGNOSTICS v_private_links_scrubbed = ROW_COUNT;

  RETURN pg_catalog.jsonb_build_object('otps', v_otp_deleted, 'private_links', v_private_links_scrubbed);
END $$;

REVOKE ALL ON FUNCTION ludy_notes.personal_erase_note_share_machinery(text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.personal_erase_note_share_machinery(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.personal_erase_note_share_machinery(text) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_notes.cleanup_note_share_otp_due_orgs(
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
  FROM ludy_notes.note_share_otp o
  WHERE o.expires_at < p_cutoff
     OR o.invalidated_at < p_cutoff
  ORDER BY o.org_id
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 500), 1), 5000);
END $$;

REVOKE ALL ON FUNCTION ludy_notes.cleanup_note_share_otp_due_orgs(timestamptz, integer)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.cleanup_note_share_otp_due_orgs(timestamptz, integer) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.cleanup_note_share_otp_due_orgs(timestamptz, integer) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_notes.cleanup_note_share_otp_org(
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

  DELETE FROM ludy_notes.note_share_otp o
  WHERE o.org_id = v_org
    AND (o.expires_at < p_cutoff OR o.invalidated_at < p_cutoff);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  RETURN v_deleted;
END $$;

REVOKE ALL ON FUNCTION ludy_notes.cleanup_note_share_otp_org(timestamptz)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.cleanup_note_share_otp_org(timestamptz) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.cleanup_note_share_otp_org(timestamptz) TO ludy_worker;

-- ---------------------------------------------------------------------------
-- 5. ludy_kernel.org_purge restatement adding note_share_otp and note_share_link
-- ---------------------------------------------------------------------------

-- migration-lint: cross-module #8344 org_purge restates the full cross-module table list adding ludy_notes.note_share_otp and ludy_notes.note_share_link ahead of ludy_notes.note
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
  -- Rows of these tables are deleted whole, in this order (children before the rows they reference).
  v_kernel_first text[] := ARRAY[
    'ludy_email.signup_form', 'ludy_email.topic',
    'ludy_email.template_version', 'ludy_email.template', 'ludy_email.dkim_key', 'ludy_email.sender_domain',
    'ludy_kernel.contact_point',
    'ludy_sign.api_key',
    'ludy_sign.playbook_check', 'ludy_sign.playbook_rule',
    'ludy_sign.webhook_delivery', 'ludy_sign.webhook',
    'ludy_sign.brand_settings', 'ludy_sign.reminder_settings', 'ludy_sign.member_signature', 'ludy_sign.org_stamp',
    'ludy_sign.kyc_check',
    'ludy_sign.envelope_obligation',
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope',
    'ludy_kernel.member_vy_memory', 'ludy_kernel.member_vy_result',
    'ludy_hr.preboarding_invite', 'ludy_hr.record_minutes', 'ludy_hr.interview_booking_link', 'ludy_hr.interview_scorecard', 'ludy_hr.job_offer', 'ludy_hr.candidate', 'ludy_hr.job_opening',
    'ludy_hr.payroll_bank_template', 'ludy_hr.dependent_request', 'ludy_hr.payroll_dependent', 'ludy_hr.attendance_log', 'ludy_hr.attendance_qr_config', 'ludy_hr.workplace_geofence', 'ludy_hr.overtime_request', 'ludy_hr.probation_review', 'ludy_hr.leave_request', 'ludy_hr.payroll_leave_entry', 'ludy_hr.offboarding_task', 'ludy_hr.employee_asset_handover', 'ludy_hr.onboarding_submission', 'ludy_hr.one_on_one_note', 'ludy_hr.okr_key_result', 'ludy_hr.okr_objective', 'ludy_hr.shift_open_claim', 'ludy_hr.shift_open_slot', 'ludy_hr.shift_swap_request', 'ludy_hr.shift_assignment', 'ludy_hr.shift_template', 'ludy_hr.pulse_participation', 'ludy_hr.pulse_response', 'ludy_hr.pulse_survey_secret', 'ludy_hr.pulse_survey', 'ludy_hr.chat_delivery', 'ludy_hr.member_chat_link', 'ludy_hr.chat_channel_target', 'ludy_hr.chat_channel', 'ludy_hr.contractor_payout', 'ludy_hr.contractor_commitment', 'ludy_hr.contractor', 'ludy_hr.payroll_employee', 'ludy_hr.department',
    'ludy_meetings.sample_dismissal', 'ludy_meetings.tracker_alert', 'ludy_meetings.tracker_term', 'ludy_meetings.glossary_term', 'ludy_meetings.minutes_template', 'ludy_meetings.chat_post_body', 'ludy_meetings.chat_post', 'ludy_meetings.chat_channel_target', 'ludy_meetings.chat_channel', 'ludy_meetings.morning_brief_lines', 'ludy_meetings.morning_notice', 'ludy_meetings.weekly_notice', 'ludy_meetings.calendar_agenda', 'ludy_meetings.bot_session', 'ludy_meetings.capture_session', 'ludy_meetings.hook_delivery', 'ludy_meetings.member_hook', 'ludy_meetings.minutes_version', 'ludy_meetings.translation', 'ludy_meetings.meeting_brief_draft', 'ludy_meetings.meeting_note', 'ludy_meetings.media_key', 'ludy_meetings.minutes_hr_link', 'ludy_meetings.minutes_link', 'ludy_meetings.meeting_label', 'ludy_meetings.action_item', 'ludy_meetings.meeting_result', 'ludy_meetings.transcript_segment', 'ludy_meetings.live_line', 'ludy_meetings.live_chunk', 'ludy_meetings.audio_segment', 'ludy_meetings.meeting_video', 'ludy_meetings.meeting_reader', 'ludy_meetings.meeting',
    'ludy_kernel.zalo_broadcast', 'ludy_kernel.zalo_broadcast_opt_out', 'ludy_kernel.zalo_broadcast_config',
    'ludy_kernel.saved_reply', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
    'ludy_projects.portal_otp', 'ludy_projects.portal_feedback', 'ludy_projects.portal_update', 'ludy_projects.portal_task', 'ludy_projects.portal_link',
    'ludy_projects.github_webhook_notice', 'ludy_projects.github_webhook_hook', 'ludy_projects.github_sync_delivery', 'ludy_projects.github_task_link', 'ludy_projects.github_project_repo', 'ludy_projects.github_project_binding',
    'ludy_projects.project_cycle_snapshot', 'ludy_projects.project_cycle_task_history',
    'ludy_projects.project_comms_read', 'ludy_projects.project_comms_message', 'ludy_projects.project_comms_thread', 'ludy_projects.project_comms_channel',
    'ludy_projects.task_attachment', 'ludy_projects.task_attachment_blob_cleanup', 'ludy_projects.project_automation_proposal', 'ludy_projects.project_automation_run', 'ludy_projects.project_automation_rule', 'ludy_projects.project_issue_template', 'ludy_projects.project_task_label', 'ludy_projects.project_label', 'ludy_projects.project_triage_item', 'ludy_projects.time_entry', 'ludy_projects.task_dependency', 'ludy_projects.project_task', 'ludy_projects.project_column', 'ludy_projects.project_cycle', 'ludy_projects.project_goal_link', 'ludy_projects.project_goal', 'ludy_projects.project_task_field_value', 'ludy_projects.project_custom_field', 'ludy_projects.project_milestone', 'ludy_projects.project_member', 'ludy_projects.member_capacity', 'ludy_projects.project_saved_view', 'ludy_projects.project',
    'ludy_kernel.activity', 'ludy_kernel.agent_wakeup', 'ludy_kernel.extraction',
    'ludy_kernel.push_subscription', 'ludy_kernel.native_push_device', 'ludy_kernel.native_push_sent', 'ludy_kernel.notification', 'ludy_kernel.notification_mute', 'ludy_kernel.inbox_item',
    'ludy_kernel.mail_event', 'ludy_kernel.mail_suppression', 'ludy_kernel.mail_message',
    'ludy_kernel.org_external_link', 'ludy_kernel.member_invite', 'ludy_kernel.auth_session_org', 'ludy_kernel.inbound_drop',
    'ludy_kernel.idempotency_key', 'ludy_kernel.extension_token', 'ludy_kernel.extension_auth_code', 'ludy_kernel.agent_wake_delivery', 'ludy_kernel.agent_wake_signal_seen', 'ludy_kernel.agent_grant_wake', 'ludy_kernel.agent_grant', 'ludy_kernel.oauth_state', 'ludy_kernel.outbox_pending', 'ludy_kernel.outbox_held',
    'ludy_kernel.proposal_policy', 'ludy_kernel.refusal_tally', 'ludy_kernel.tax_lookup_cache', 'ludy_kernel.tax_obligation_done',
    'ludy_kernel.usage_deferral', 'ludy_kernel.file_upload', 'ludy_kernel.record_le',
    'ludy_kernel.ai_step', 'ludy_kernel.coworker_provision_retry', 'ludy_kernel.ai_budget_reservation', 'ludy_kernel.budget_policy', 'ludy_kernel.kill_switch', 'ludy_kernel.credential', 'ludy_kernel.subject_key', 'ludy_kernel.calendar_credential',
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_attention_seen', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page', 'ludy_social.brand_voice',
    'ludy_social.calendar_feed', 'ludy_social.calendar_note', 'ludy_social.channel_policy',
    'ludy_social.channel_set', 'ludy_social.chat_alert_target', 'ludy_social.chat_alert',
    'ludy_social.feed_item', 'ludy_social.feed', 'ludy_social.idea_label', 'ludy_social.idea',
    'ludy_social.post_label', 'ludy_social.queue_slot', 'ludy_social.queue', 'ludy_social.label',
    'ludy_social.link_preview', 'ludy_social.media_tag', 'ludy_social.metric_snapshot',
    'ludy_social.notification', 'ludy_social.notification_mail_off', 'ludy_social.notification_mute',
    'ludy_social.occasion_off',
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
  DELETE FROM ludy_kernel.tax_profile tp WHERE tp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.tax_profile', v_n);
  PERFORM pg_catalog.set_config('ludy.org_purge', '', true);

  v_keep_proposal := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT d.proposal_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.proposal_id IS NOT NULL
      UNION
      SELECT c.proposal_id FROM ludy_finance.cash_voucher c WHERE c.org_id = v_org AND c.proposal_id IS NOT NULL
      UNION
      SELECT j.proposal_id FROM ludy_finance.journal_voucher j WHERE j.org_id = v_org AND j.proposal_id IS NOT NULL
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
    SELECT r.file_id FROM ludy_finance.tax_filing_receipt r WHERE r.org_id = v_org AND r.file_id IS NOT NULL);
  v_keep_file := v_keep_file || v_keep_signed_file;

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
      SELECT d.storage_key AS k FROM ludy_projects.task_attachment_blob_cleanup d
      WHERE d.org_id = v_org AND d.storage_key LIKE 'projects/' || v_org::text || '/%'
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
  UPDATE ludy_kernel.party p SET address = NULL, email = NULL, phone = NULL, job_title = NULL, website = NULL, verified_by = NULL
  WHERE p.org_id = v_org AND p.id = ANY (v_keep_party)
    AND (p.address IS NOT NULL OR p.email IS NOT NULL OR p.phone IS NOT NULL OR p.job_title IS NOT NULL OR p.website IS NOT NULL OR p.verified_by IS NOT NULL);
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

-- migration-lint: cross-module #8344 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #8344 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #8344 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
