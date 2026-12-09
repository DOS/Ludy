-- SPDX-License-Identifier: AGPL-3.0-only
-- Scope conversation identities to the channel connection's external account (#2340):
--   1. Adds account_scope text NOT NULL DEFAULT '' to ludy_kernel.conversation_identity (immutable to ludy_tenant).
--   2. Safely backfills existing non-email identities from their newest linked conversation's channel_connection
--      external_account_id when non-empty and collision-free in (org_id, provider, account_scope, external_user_id).
--   3. Replaces conversation_identity_external_uq with conversation_identity_external_scope_uq on
--      (org_id, provider, account_scope, external_user_id).
--   4. Updates conversation_identity_erased_guard() and conversation_identity_tombstone_delete_guard() to forbid
--      mutating account_scope and to scope peer tombstone checks by account_scope.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.conversation_identity
  ADD COLUMN IF NOT EXISTS account_scope text NOT NULL DEFAULT '';

WITH candidate_links AS (
  SELECT
    i.org_id,
    i.id,
    i.provider,
    i.external_user_id,
    NULLIF(pg_catalog.btrim(cc.external_account_id), '') AS ext_account_id,
    c.updated_at AS sort_ts
  FROM ludy_kernel.conversation_identity i
  JOIN ludy_kernel.conversation c
    ON c.org_id = i.org_id
   AND c.identity_id = i.id
  JOIN ludy_kernel.channel_connection cc
    ON cc.org_id = c.org_id
   AND cc.id = c.channel_connection_id
  WHERE i.account_scope = ''
    AND i.provider <> 'email'
    AND NULLIF(pg_catalog.btrim(cc.external_account_id), '') IS NOT NULL
  UNION ALL
  SELECT
    i.org_id,
    i.id,
    i.provider,
    i.external_user_id,
    NULLIF(pg_catalog.btrim(cc.external_account_id), '') AS ext_account_id,
    m.received_at AS sort_ts
  FROM ludy_kernel.conversation_identity i
  JOIN ludy_kernel.conversation_message m
    ON m.org_id = i.org_id
   AND m.author_identity_id = i.id
  JOIN ludy_kernel.conversation c
    ON c.org_id = m.org_id
   AND c.id = m.conversation_id
  JOIN ludy_kernel.channel_connection cc
    ON cc.org_id = c.org_id
   AND cc.id = c.channel_connection_id
  WHERE i.account_scope = ''
    AND i.provider <> 'email'
    AND NULLIF(pg_catalog.btrim(cc.external_account_id), '') IS NOT NULL
),
picked AS (
  SELECT DISTINCT ON (org_id, id)
    org_id,
    id,
    provider,
    external_user_id,
    ext_account_id AS new_scope
  FROM candidate_links
  ORDER BY org_id, id, sort_ts DESC, ext_account_id ASC
),
safe_targets AS (
  SELECT p.org_id, p.id, p.new_scope
  FROM picked p
  WHERE NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.conversation_identity existing
    WHERE existing.org_id = p.org_id
      AND existing.provider = p.provider
      AND existing.account_scope = p.new_scope
      AND existing.external_user_id = p.external_user_id
      AND existing.id <> p.id
  )
  AND NOT EXISTS (
    SELECT 1
    FROM picked other
    WHERE other.org_id = p.org_id
      AND other.provider = p.provider
      AND other.new_scope = p.new_scope
      AND other.external_user_id = p.external_user_id
      AND other.id <> p.id
  )
)
UPDATE ludy_kernel.conversation_identity i
SET account_scope = s.new_scope
FROM safe_targets s
WHERE i.org_id = s.org_id
  AND i.id = s.id
  AND i.account_scope = '';

CREATE UNIQUE INDEX IF NOT EXISTS conversation_identity_external_scope_uq
  ON ludy_kernel.conversation_identity (org_id, provider, account_scope, external_user_id);

DROP INDEX IF EXISTS ludy_kernel.conversation_identity_external_uq;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_identity_erased_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_pid int := pg_catalog.pg_backend_pid();
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_actor text;
  v_org uuid;
  v_user uuid;
  v_is_tomb_key boolean;
  v_peer_max timestamptz;
BEGIN
  -- Genuine unsealed maintenance sessions (no sealed context, no legacy org/user GUC, no context advisory lock)
  -- are not restricted; a transaction that entered a context and cleared its GUCs still holds the advisory lock
  -- and is refused.
  IF v_ctx IS NULL THEN
    IF nullif(pg_catalog.current_setting('ludy.org_id', true), '') IS NOT NULL
       OR nullif(pg_catalog.current_setting('ludy.user_id', true), '') IS NOT NULL
       OR EXISTS (
         SELECT 1 FROM pg_catalog.pg_locks l
         WHERE l.locktype = 'advisory'
           AND l.classid = 1280656473::oid
           AND l.objid = v_pid::oid
           AND l.objsubid = 2
           AND l.pid = v_pid
           AND l.granted
       ) THEN
      RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  v_actor := v_ctx ->> 'actor';
  v_org := (v_ctx ->> 'org')::uuid;
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.org_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.org_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF v_actor = 'user' THEN
    v_user := (v_ctx ->> 'user')::uuid;
    IF NOT EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u ON u.id = m.user_id
      WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin') AND u.disabled_at IS NULL
    ) THEN
      RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  ELSIF v_actor IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.erased_at IS NOT NULL OR NEW.external_user_id ~ '^erased:k1:[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF EXISTS (
      SELECT 1 FROM ludy_kernel.conversation c
      WHERE c.org_id = OLD.org_id AND c.identity_id = OLD.id
    ) OR EXISTS (
      SELECT 1 FROM ludy_kernel.conversation_message m
      WHERE m.org_id = OLD.org_id AND m.author_identity_id = OLD.id
    ) THEN
      RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.account_scope IS DISTINCT FROM OLD.account_scope
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  v_is_tomb_key := OLD.external_user_id ~ '^erased:k1:[0-9a-f]{64}$';

  IF OLD.external_user_id IS DISTINCT FROM NEW.external_user_id THEN
    IF v_is_tomb_key
       OR NEW.erased_at IS NULL
       OR NEW.erased_at < v_now - interval '5 minutes'
       OR NEW.erased_at > v_now + interval '5 minutes'
       OR NEW.display_name IS NOT NULL
       OR NEW.party_id IS NOT NULL
       OR EXISTS (
         SELECT 1 FROM ludy_kernel.conversation c
         WHERE c.org_id = OLD.org_id AND c.identity_id = OLD.id
       )
       OR EXISTS (
         SELECT 1 FROM ludy_kernel.conversation_message m
         WHERE m.org_id = OLD.org_id AND m.author_identity_id = OLD.id
       )
       OR NEW.external_user_id IS DISTINCT FROM (
         'erased:' || ludy_kernel.conversation_identity_hash(OLD.provider, OLD.external_user_id)
       ) THEN
      RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    NEW.erased_at := GREATEST(v_now, COALESCE(OLD.erased_at, v_now));
  ELSIF OLD.erased_at IS DISTINCT FROM NEW.erased_at
        OR (v_is_tomb_key AND NEW.erased_at IS NOT NULL AND OLD.erased_at IS NOT NULL AND OLD.external_user_id IS NOT DISTINCT FROM NEW.external_user_id AND (NEW.display_name IS DISTINCT FROM OLD.display_name OR NEW.party_id IS DISTINCT FROM OLD.party_id)) THEN
    IF NEW.erased_at IS NOT NULL AND (OLD.erased_at IS NULL OR v_is_tomb_key) THEN
      IF (
           v_is_tomb_key
           AND (
             NEW.display_name IS NOT NULL
             OR NEW.party_id IS NOT NULL
           )
         )
         OR NEW.erased_at < v_now - interval '5 minutes' THEN
        RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      IF v_is_tomb_key AND NEW.erased_at > GREATEST(v_now, COALESCE(OLD.erased_at, v_now)) THEN
        SELECT pg_catalog.max(p.erased_at) INTO v_peer_max
        FROM ludy_kernel.conversation_identity p
        WHERE p.org_id = OLD.org_id
          AND p.provider = OLD.provider
          AND p.account_scope = OLD.account_scope
          AND p.id <> OLD.id
          AND p.erased_at IS NOT NULL
          AND p.erased_at >= NEW.erased_at
          AND ('erased:' || ludy_kernel.conversation_identity_hash(p.provider, p.external_user_id)) = OLD.external_user_id;
        IF v_peer_max IS NOT NULL THEN
          NEW.erased_at := LEAST(NEW.erased_at, v_peer_max);
        ELSIF NEW.erased_at > v_now + interval '5 minutes' THEN
          RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
        ELSE
          NEW.erased_at := GREATEST(v_now, COALESCE(OLD.erased_at, v_now));
        END IF;
      ELSIF NOT v_is_tomb_key AND NEW.erased_at > v_now + interval '5 minutes' THEN
        RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
      ELSE
        NEW.erased_at := GREATEST(v_now, COALESCE(OLD.erased_at, v_now));
      END IF;
    ELSIF OLD.erased_at IS NOT NULL AND NEW.erased_at IS NULL THEN
      IF v_actor IS DISTINCT FROM 'system'
         OR NEW.display_name IS DISTINCT FROM OLD.display_name
         OR NEW.party_id IS DISTINCT FROM OLD.party_id THEN
        RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    ELSE
      RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF OLD.erased_at IS NOT NULL OR v_is_tomb_key THEN
    IF OLD.external_user_id IS NOT DISTINCT FROM NEW.external_user_id THEN
      IF (
           (NEW.display_name IS DISTINCT FROM OLD.display_name AND (NEW.display_name IS NOT NULL OR NOT v_is_tomb_key OR OLD.erased_at IS NOT NULL))
           OR (NEW.party_id IS DISTINCT FROM OLD.party_id AND (NEW.party_id IS NOT NULL OR NOT v_is_tomb_key OR OLD.erased_at IS NOT NULL))
           OR NEW.profile_checked_at IS DISTINCT FROM OLD.profile_checked_at
           OR NEW.profile_requested_at IS DISTINCT FROM OLD.profile_requested_at
         ) THEN
        IF NOT (
          v_is_tomb_key
          AND NEW.erased_at IS NOT NULL
          AND NEW.display_name IS NULL
          AND NEW.party_id IS NULL
          AND NEW.profile_checked_at IS NOT DISTINCT FROM OLD.profile_checked_at
          AND NEW.profile_requested_at IS NOT DISTINCT FROM OLD.profile_requested_at
        ) THEN
          RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
        END IF;
      END IF;
    ELSIF NEW.profile_checked_at IS DISTINCT FROM OLD.profile_checked_at
          OR NEW.profile_requested_at IS DISTINCT FROM OLD.profile_requested_at THEN
      RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_identity_tombstone_delete_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_pid int := pg_catalog.pg_backend_pid();
  v_actor text;
  v_target_key text;
BEGIN
  IF v_ctx IS NULL THEN
    IF nullif(pg_catalog.current_setting('ludy.org_id', true), '') IS NOT NULL
       OR nullif(pg_catalog.current_setting('ludy.user_id', true), '') IS NOT NULL
       OR EXISTS (
         SELECT 1 FROM pg_catalog.pg_locks l
         WHERE l.locktype = 'advisory'
           AND l.classid = 1280656473::oid
           AND l.objid = v_pid::oid
           AND l.objsubid = 2
           AND l.pid = v_pid
           AND l.granted
       ) THEN
      RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN NULL;
  END IF;

  v_actor := v_ctx ->> 'actor';
  IF OLD.org_id IS DISTINCT FROM (v_ctx ->> 'org')::uuid THEN
    RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_actor = 'system' THEN
    RETURN NULL;
  END IF;

  IF OLD.external_user_id ~ '^erased:k1:[0-9a-f]{64}$' THEN
    v_target_key := OLD.external_user_id;
  ELSE
    v_target_key := 'erased:' || ludy_kernel.conversation_identity_hash(OLD.provider, OLD.external_user_id);
  END IF;

  IF NOT EXISTS (
       SELECT 1 FROM ludy_kernel.conversation_identity i
       WHERE i.org_id = OLD.org_id
         AND i.provider = OLD.provider
         AND i.account_scope = OLD.account_scope
         AND i.external_user_id = v_target_key
         AND i.erased_at IS NOT NULL
         AND i.erased_at >= OLD.erased_at
     ) THEN
    RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.conversation_identity_erased_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_identity_tombstone_delete_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_identity_erased_guard() FROM %I', v_role);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_identity_tombstone_delete_guard() FROM %I', v_role);
  END LOOP;
END $$;
