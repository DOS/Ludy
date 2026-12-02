-- SPDX-License-Identifier: AGPL-3.0-only
-- Conversation tombstone and write guards (#5571, review follow-up of PR #5554 / #2355):
-- Extends ludy_kernel.conversation_identity_erased_guard() beyond erased_at alone:
--   1. Enforces sealed-context org and actor authorization (system or active non-disabled owner/admin of the
--      row's org) across all INSERT, UPDATE, and DELETE writes on ludy_kernel.conversation_identity, even when
--      RLS is bypassed or a disabled admin retains a tenant_member row.
--      Non-tombstone INSERTs (erased_at IS NULL AND external_user_id !~ '^erased:k1:[0-9a-f]{64}$') run in an
--      AFTER INSERT trigger so RLS WITH CHECK runs first on tenant roles while RLS-bypassed and disabled-admin
--      inserts still fail cleanly; erased/tombstone INSERTs and all UPDATE/DELETE writes run in BEFORE triggers.
--   2. Locks down tombstone keys and state transitions:
--      - INSERT in a sealed, legacy-GUC, or context-locked session cannot set erased_at or a tombstone key
--        (external_user_id ~ '^erased:k1:[0-9a-f]{64}$').
--      - UPDATE cannot mutate id, provider, or created_at.
--      - UPDATE cannot change external_user_id unless transitioning an unreferenced row without a real tombstone
--        key (OLD.external_user_id !~ '^erased:k1:[0-9a-f]{64}$', no referencing conversation or conversation_message)
--        to a valid erase tombstone (NEW.erased_at within +-5 minutes of pg_catalog.clock_timestamp(), then pinned
--        to pg_catalog.clock_timestamp() so rollback-era API timestamps and post-lock timestamps remain monotonic,
--        NEW.display_name IS NULL, NEW.party_id IS NULL, and
--        NEW.external_user_id = 'erased:' || ludy_kernel.conversation_identity_hash(OLD.provider, OLD.external_user_id)).
--      - UPDATE cannot clear erased_at (OLD.erased_at IS NOT NULL AND NEW.erased_at IS NULL) except as the
--        system actor (30-day retention purge) with external_user_id, display_name, and party_id unchanged, and
--        cannot mutate erased_at to another non-null value (except when completing tombstoning above) or re-erase
--        a tombstone key, nor set an erased_at outside +-5 minutes of pg_catalog.clock_timestamp() (pinned on write).
--      - UPDATE cannot change display_name, party_id, profile_checked_at, or profile_requested_at on a row
--        that is erased (OLD.erased_at IS NOT NULL) or holds a tombstone key (except clearing display_name and
--        party_id when completing tombstoning above).
--   3. DELETE in a sealed, legacy-GUC, or context-locked session refuses deleting an identity still referenced
--      by a conversation or conversation_message (preventing silent ON DELETE SET NULL orphaning), and a deferred
--      constraint trigger prevents non-system contexts from dropping an active tombstone (OLD.erased_at IS NOT NULL)
--      unless replaced in the same transaction by a newer tombstone for the same (org_id, provider, external_user_id).
--   4. Restates ludy_kernel.conversation_sync_due(text[], text[], integer, integer) from
--      20261230030000_crove_kernel_youtube_comments.sql (with ludy_* names) to also exclude tombstone keys
--      (external_user_id !~ '^erased:k1:[0-9a-f]{64}$') after the 30-day purge clears erased_at.
-- Genuine unsealed maintenance sessions (no sealed context, no legacy org/user GUC, no active context advisory
-- lock 1280656473) remain unrestricted.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.conversation_identity
  ADD COLUMN IF NOT EXISTS tombstone_key text;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_identity_tombstone_key(p_org_id uuid, p_provider text, p_external_user_id text)
RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ipad bytea;
  v_opad bytea;
BEGIN
  IF p_external_user_id IS NOT NULL AND p_external_user_id ~ '^erased:k1:[0-9a-f]{64}$' THEN
    RETURN p_external_user_id;
  END IF;
  IF p_org_id IS NULL OR p_provider IS NULL OR p_external_user_id IS NULL OR pg_catalog.strpos(p_provider, pg_catalog.chr(31)) > 0 THEN
    RAISE EXCEPTION 'IDENTITY_HASH_ARGUMENT' USING ERRCODE = '22023';
  END IF;
  SELECT k.k_ipad, k.k_opad INTO v_ipad, v_opad FROM ludy_kernel.mail_hash_key k WHERE k.id = 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'MAIL_HASH_KEY_MISSING' USING ERRCODE = '55000';
  END IF;
  RETURN 'erased:k1:' || pg_catalog.encode(
    pg_catalog.sha256(
      v_opad || pg_catalog.sha256(
        v_ipad || pg_catalog.convert_to(
          'crove.conversation.identity.v1' || pg_catalog.chr(31) || p_org_id::text || pg_catalog.chr(31) || p_provider || pg_catalog.chr(31) || p_external_user_id,
          'UTF8'
        )
      )
    ),
    'hex'
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_identity_tombstone_key_fill() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.tombstone_key := ludy_kernel.conversation_identity_tombstone_key(NEW.org_id, NEW.provider, NEW.external_user_id);
  RETURN NEW;
END $$;

UPDATE ludy_kernel.conversation_identity
SET tombstone_key = ludy_kernel.conversation_identity_tombstone_key(org_id, provider, external_user_id)
WHERE tombstone_key IS DISTINCT FROM ludy_kernel.conversation_identity_tombstone_key(org_id, provider, external_user_id);

CREATE INDEX IF NOT EXISTS conversation_identity_tombstone_key_idx
  ON ludy_kernel.conversation_identity (org_id, provider, tombstone_key);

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
             OR EXISTS (SELECT 1 FROM ludy_kernel.conversation c WHERE c.org_id = OLD.org_id AND c.identity_id = OLD.id)
             OR EXISTS (SELECT 1 FROM ludy_kernel.conversation_message m WHERE m.org_id = OLD.org_id AND m.author_identity_id = OLD.id)
           )
         )
         OR NEW.erased_at < v_now - interval '5 minutes'
         OR NEW.erased_at > v_now + interval '5 minutes' THEN
        RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      NEW.erased_at := GREATEST(v_now, COALESCE(OLD.erased_at, v_now));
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
          AND NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation c WHERE c.org_id = OLD.org_id AND c.identity_id = OLD.id)
          AND NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation_message m WHERE m.org_id = OLD.org_id AND m.author_identity_id = OLD.id)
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

  IF NOT EXISTS (
       SELECT 1 FROM ludy_kernel.conversation_identity i
       WHERE i.org_id = OLD.org_id
         AND i.provider = OLD.provider
         AND (
           (OLD.external_user_id ~ '^erased:k1:[0-9a-f]{64}$' AND i.external_user_id = OLD.external_user_id)
           OR (
             OLD.external_user_id !~ '^erased:k1:[0-9a-f]{64}$'
             AND i.external_user_id = ('erased:' || ludy_kernel.conversation_identity_hash(OLD.provider, OLD.external_user_id))
           )
         )
         AND i.erased_at IS NOT NULL
         AND i.erased_at >= OLD.erased_at
     ) THEN
    RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_sync_due(p_history_providers text[], p_profile_providers text[], p_history_stale_minutes integer, p_limit integer)
RETURNS TABLE (kind text, org_id uuid, connection_id uuid, identity_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CONVERSATION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  (SELECT 'history'::text, c.org_id, c.id, NULL::uuid
   FROM ludy_kernel.channel_connection c
   JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
   WHERE c.provider = ANY (p_history_providers) AND c.status = 'active'
     AND (
       (c.history_next_at IS NOT NULL AND c.history_next_at <= pg_catalog.now())
       OR (c.history_next_at IS NULL AND (c.history_synced_at IS NULL OR c.history_synced_at < pg_catalog.now() - pg_catalog.make_interval(mins => p_history_stale_minutes)))
     )
     AND (
       c.history_requested_at IS NULL
       OR c.history_requested_at < pg_catalog.now() - interval '30 minutes'
       OR (c.history_next_at IS NOT NULL AND c.history_synced_at IS NOT NULL AND c.history_synced_at >= c.history_requested_at)
     )
   ORDER BY c.history_synced_at NULLS FIRST, c.id
   LIMIT LEAST(GREATEST(p_limit, 1), 200))
  UNION ALL
  (SELECT 'profile'::text, i.org_id, k.id, i.id
   FROM ludy_kernel.conversation_identity i
   JOIN ludy_kernel.tenant t ON t.org_id = i.org_id AND t.status = 'active'
   JOIN LATERAL (
     SELECT c2.channel_connection_id AS id FROM ludy_kernel.conversation c2
     JOIN ludy_kernel.channel_connection cc ON cc.org_id = c2.org_id AND cc.id = c2.channel_connection_id AND cc.status = 'active'
     WHERE c2.org_id = i.org_id AND c2.identity_id = i.id ORDER BY c2.updated_at DESC LIMIT 1) k ON true
   WHERE i.provider = ANY (p_profile_providers) AND i.display_name IS NULL AND i.profile_checked_at IS NULL AND i.erased_at IS NULL
     AND i.external_user_id !~ '^erased:k1:[0-9a-f]{64}$'
     AND (i.profile_requested_at IS NULL OR i.profile_requested_at < pg_catalog.now() - interval '10 minutes')
   ORDER BY i.created_at, i.id
   LIMIT LEAST(GREATEST(p_limit, 1), 200));
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.conversation_identity_tombstone_key(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_identity_tombstone_key_fill() FROM PUBLIC;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_identity_erased_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_identity_tombstone_delete_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_sync_due(text[], text[], integer, integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_identity_tombstone_key(uuid, text, text) FROM %I', v_role);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_identity_tombstone_key_fill() FROM %I', v_role);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_identity_erased_guard() FROM %I', v_role);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_identity_tombstone_delete_guard() FROM %I', v_role);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_sync_due(text[], text[], integer, integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_sync_due(text[], text[], integer, integer) TO ludy_worker;

DROP TRIGGER IF EXISTS a_conversation_identity_tombstone_key_fill ON ludy_kernel.conversation_identity;
CREATE TRIGGER a_conversation_identity_tombstone_key_fill
  BEFORE INSERT OR UPDATE ON ludy_kernel.conversation_identity
  FOR EACH ROW
  EXECUTE FUNCTION ludy_kernel.conversation_identity_tombstone_key_fill();
ALTER TABLE ludy_kernel.conversation_identity ENABLE ALWAYS TRIGGER a_conversation_identity_tombstone_key_fill;

DROP TRIGGER IF EXISTS conversation_identity_erased_guard ON ludy_kernel.conversation_identity;
CREATE TRIGGER conversation_identity_erased_guard
  BEFORE UPDATE OR DELETE ON ludy_kernel.conversation_identity
  FOR EACH ROW
  EXECUTE FUNCTION ludy_kernel.conversation_identity_erased_guard();
ALTER TABLE ludy_kernel.conversation_identity ENABLE ALWAYS TRIGGER conversation_identity_erased_guard;

DROP TRIGGER IF EXISTS conversation_identity_erased_insert_guard ON ludy_kernel.conversation_identity;
CREATE TRIGGER conversation_identity_erased_insert_guard
  BEFORE INSERT ON ludy_kernel.conversation_identity
  FOR EACH ROW WHEN (NEW.erased_at IS NOT NULL OR NEW.external_user_id ~ '^erased:k1:[0-9a-f]{64}$')
  EXECUTE FUNCTION ludy_kernel.conversation_identity_erased_guard();
ALTER TABLE ludy_kernel.conversation_identity ENABLE ALWAYS TRIGGER conversation_identity_erased_insert_guard;

DROP TRIGGER IF EXISTS conversation_identity_insert_guard ON ludy_kernel.conversation_identity;
CREATE TRIGGER conversation_identity_insert_guard
  AFTER INSERT ON ludy_kernel.conversation_identity
  FOR EACH ROW WHEN (NEW.erased_at IS NULL AND NEW.external_user_id !~ '^erased:k1:[0-9a-f]{64}$')
  EXECUTE FUNCTION ludy_kernel.conversation_identity_erased_guard();
ALTER TABLE ludy_kernel.conversation_identity ENABLE ALWAYS TRIGGER conversation_identity_insert_guard;

DROP TRIGGER IF EXISTS conversation_identity_tombstone_delete_guard ON ludy_kernel.conversation_identity;
CREATE CONSTRAINT TRIGGER conversation_identity_tombstone_delete_guard
  AFTER DELETE ON ludy_kernel.conversation_identity
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.erased_at IS NOT NULL)
  EXECUTE FUNCTION ludy_kernel.conversation_identity_tombstone_delete_guard();
ALTER TABLE ludy_kernel.conversation_identity ENABLE ALWAYS TRIGGER conversation_identity_tombstone_delete_guard;
