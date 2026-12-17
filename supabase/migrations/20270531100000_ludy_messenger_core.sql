-- SPDX-License-Identifier: AGPL-3.0-only
-- Phase 2A Ludy Messenger core schema (#9580, Refs #9274; docs/plan/ludy-messenger-and-rail.md sections 4 and 6):
-- Creates ludy_messenger schema, core tenant tables (channel, channel_member, message, message_reaction, read_cursor),
-- strict tenant + private-channel/DM membership RLS policies, covering indexes, immutable-column & role guards,
-- atomic message-stats sync trigger, and scoped ludy_stream NOTIFY triggers for SSE realtime delivery.

SET LOCAL lock_timeout = '2s';

CREATE SCHEMA IF NOT EXISTS ludy_messenger;
GRANT USAGE ON SCHEMA ludy_messenger TO ludy_tenant, ludy_worker;

-- ---------------------------------------------------------------------------
-- 1. ludy_messenger.channel
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_messenger.channel (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  kind text NOT NULL CHECK (kind IN ('public', 'private', 'dm')),
  slug text CHECK (slug IS NULL OR slug ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  name text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 1 AND 120),
  description text NOT NULL DEFAULT '' CHECK (pg_catalog.char_length(description) <= 500),
  dm_key text CHECK (dm_key IS NULL OR (kind = 'dm' AND pg_catalog.char_length(dm_key) BETWEEN 1 AND 128)),
  object_type text CHECK (object_type IS NULL OR object_type IN ('invoice', 'deal', 'contract', 'task', 'proposal', 'voucher', 'project')),
  object_id uuid,
  is_default boolean NOT NULL DEFAULT false,
  created_by uuid,
  last_message_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  message_count integer NOT NULL DEFAULT 0 CHECK (message_count >= 0),
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT channel_object_pair_ck CHECK ((object_type IS NULL) = (object_id IS NULL)),
  CONSTRAINT channel_creator_fk
    FOREIGN KEY (org_id, created_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (created_by)
);

CREATE UNIQUE INDEX IF NOT EXISTS channel_slug_active_uq
  ON ludy_messenger.channel (org_id, slug)
  WHERE slug IS NOT NULL AND archived_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS channel_dm_key_uq
  ON ludy_messenger.channel (org_id, dm_key)
  WHERE dm_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS channel_default_uq
  ON ludy_messenger.channel (org_id)
  WHERE is_default = true AND archived_at IS NULL;

CREATE INDEX IF NOT EXISTS channel_org_recent_idx
  ON ludy_messenger.channel (org_id, archived_at, last_message_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS channel_object_idx
  ON ludy_messenger.channel (org_id, object_type, object_id)
  WHERE object_type IS NOT NULL AND object_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS channel_creator_idx
  ON ludy_messenger.channel (org_id, created_by)
  WHERE created_by IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. ludy_messenger.channel_member
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_messenger.channel_member (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  channel_id uuid NOT NULL,
  user_id uuid NOT NULL,
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
  muted boolean NOT NULL DEFAULT false,
  added_by uuid,
  joined_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT channel_member_unique UNIQUE (org_id, channel_id, user_id),
  CONSTRAINT channel_member_channel_fk
    FOREIGN KEY (org_id, channel_id) REFERENCES ludy_messenger.channel (org_id, id) ON DELETE CASCADE,
  CONSTRAINT channel_member_user_fk
    FOREIGN KEY (org_id, user_id) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE CASCADE,
  CONSTRAINT channel_member_added_by_fk
    FOREIGN KEY (org_id, added_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (added_by)
);

CREATE INDEX IF NOT EXISTS channel_member_user_idx
  ON ludy_messenger.channel_member (org_id, user_id, channel_id);

CREATE INDEX IF NOT EXISTS channel_member_channel_idx
  ON ludy_messenger.channel_member (org_id, channel_id, role, joined_at ASC, id ASC);

-- ---------------------------------------------------------------------------
-- 3. ludy_messenger.message
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_messenger.message (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  channel_id uuid NOT NULL,
  parent_message_id uuid,
  sender_kind text NOT NULL DEFAULT 'user' CHECK (sender_kind IN ('user', 'vy', 'system')),
  author_user_id uuid,
  body text NOT NULL CHECK (
    pg_catalog.char_length(body) <= 10000
    AND (deleted_at IS NOT NULL OR pg_catalog.char_length(pg_catalog.btrim(body)) >= 1)
  ),
  mentions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (
    pg_catalog.jsonb_typeof(mentions) = 'array'
    AND pg_catalog.jsonb_array_length(mentions) <= 50
    AND pg_catalog.octet_length(mentions::text) <= 4096
  ),
  mentions_vy boolean NOT NULL DEFAULT false,
  object_type text CHECK (object_type IS NULL OR object_type IN ('invoice', 'deal', 'contract', 'task', 'proposal', 'voucher', 'project')),
  object_id uuid,
  approval_id uuid,
  client_idempotency_key text CHECK (client_idempotency_key IS NULL OR pg_catalog.char_length(client_idempotency_key) BETWEEN 1 AND 128),
  reply_count integer NOT NULL DEFAULT 0 CHECK (reply_count >= 0),
  edited_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT message_object_pair_ck CHECK ((object_type IS NULL) = (object_id IS NULL)),
  CONSTRAINT message_channel_fk
    FOREIGN KEY (org_id, channel_id) REFERENCES ludy_messenger.channel (org_id, id) ON DELETE CASCADE,
  CONSTRAINT message_parent_fk
    FOREIGN KEY (org_id, parent_message_id) REFERENCES ludy_messenger.message (org_id, id) ON DELETE CASCADE,
  CONSTRAINT message_author_fk
    FOREIGN KEY (org_id, author_user_id) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (author_user_id),
  CONSTRAINT message_approval_fk
    FOREIGN KEY (org_id, approval_id) REFERENCES ludy_kernel.proposal (org_id, id) ON DELETE SET NULL (approval_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS message_user_idempotency_uq
  ON ludy_messenger.message (org_id, channel_id, author_user_id, client_idempotency_key)
  WHERE sender_kind = 'user' AND author_user_id IS NOT NULL AND client_idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS message_vy_idempotency_uq
  ON ludy_messenger.message (org_id, channel_id, client_idempotency_key)
  WHERE sender_kind = 'vy' AND client_idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS message_channel_timeline_idx
  ON ludy_messenger.message (org_id, channel_id, id DESC)
  WHERE parent_message_id IS NULL;

CREATE INDEX IF NOT EXISTS message_channel_all_idx
  ON ludy_messenger.message (org_id, channel_id, created_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS message_parent_idx
  ON ludy_messenger.message (org_id, parent_message_id, id ASC)
  WHERE parent_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS message_object_idx
  ON ludy_messenger.message (org_id, object_type, object_id, id DESC)
  WHERE object_type IS NOT NULL AND object_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS message_approval_idx
  ON ludy_messenger.message (org_id, approval_id)
  WHERE approval_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS message_author_idx
  ON ludy_messenger.message (org_id, author_user_id)
  WHERE author_user_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 4. ludy_messenger.message_reaction (NO_UPDATE: INSERT and DELETE only)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_messenger.message_reaction (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  channel_id uuid NOT NULL,
  message_id uuid NOT NULL,
  user_id uuid NOT NULL,
  emoji text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(emoji)) BETWEEN 1 AND 32),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT message_reaction_unique UNIQUE (org_id, message_id, user_id, emoji),
  CONSTRAINT message_reaction_channel_fk
    FOREIGN KEY (org_id, channel_id) REFERENCES ludy_messenger.channel (org_id, id) ON DELETE CASCADE,
  CONSTRAINT message_reaction_message_fk
    FOREIGN KEY (org_id, message_id) REFERENCES ludy_messenger.message (org_id, id) ON DELETE CASCADE,
  CONSTRAINT message_reaction_user_fk
    FOREIGN KEY (org_id, user_id) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS message_reaction_message_idx
  ON ludy_messenger.message_reaction (org_id, message_id, emoji, created_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS message_reaction_channel_idx
  ON ludy_messenger.message_reaction (org_id, channel_id);

-- ---------------------------------------------------------------------------
-- 5. ludy_messenger.read_cursor
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_messenger.read_cursor (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  channel_id uuid NOT NULL,
  user_id uuid NOT NULL,
  last_read_message_id uuid,
  last_read_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT read_cursor_unique UNIQUE (org_id, channel_id, user_id),
  CONSTRAINT read_cursor_channel_fk
    FOREIGN KEY (org_id, channel_id) REFERENCES ludy_messenger.channel (org_id, id) ON DELETE CASCADE,
  CONSTRAINT read_cursor_user_fk
    FOREIGN KEY (org_id, user_id) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE CASCADE,
  CONSTRAINT read_cursor_message_fk
    FOREIGN KEY (org_id, last_read_message_id) REFERENCES ludy_messenger.message (org_id, id) ON DELETE SET NULL (last_read_message_id)
);

CREATE INDEX IF NOT EXISTS read_cursor_user_idx
  ON ludy_messenger.read_cursor (org_id, user_id, channel_id);

-- ---------------------------------------------------------------------------
-- 6. SECURITY DEFINER RLS helpers (non-recursive; strictly caller-bound via ctx_user_id())
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_messenger.caller_org_role() RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT tm.role
    FROM ludy_kernel.tenant_member tm
   WHERE tm.org_id = ludy_kernel.ctx_org_id()
     AND tm.user_id = ludy_kernel.ctx_user_id()
   LIMIT 1;
$$;
REVOKE ALL ON FUNCTION ludy_messenger.caller_org_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.caller_org_role() TO ludy_tenant;
CREATE OR REPLACE FUNCTION ludy_messenger.is_channel_member(
  p_org_id uuid,
  p_channel_id uuid
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_org_id IS NOT NULL
    AND p_channel_id IS NOT NULL
    AND p_org_id = ludy_kernel.ctx_org_id()
    AND ludy_kernel.ctx_user_id() IS NOT NULL
    AND EXISTS (
      SELECT 1
        FROM ludy_messenger.channel_member m
       WHERE m.org_id = p_org_id
         AND m.channel_id = p_channel_id
         AND m.user_id = ludy_kernel.ctx_user_id()
    );
$$;
REVOKE ALL ON FUNCTION ludy_messenger.is_channel_member(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.is_channel_member(uuid, uuid) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_messenger.is_channel_owner(
  p_org_id uuid,
  p_channel_id uuid
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_org_id IS NOT NULL
    AND p_channel_id IS NOT NULL
    AND p_org_id = ludy_kernel.ctx_org_id()
    AND ludy_kernel.ctx_user_id() IS NOT NULL
    AND EXISTS (
      SELECT 1
        FROM ludy_messenger.channel_member m
       WHERE m.org_id = p_org_id
         AND m.channel_id = p_channel_id
         AND m.user_id = ludy_kernel.ctx_user_id()
         AND m.role = 'owner'
    );
$$;
REVOKE ALL ON FUNCTION ludy_messenger.is_channel_owner(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.is_channel_owner(uuid, uuid) TO ludy_tenant;

-- Strictly scoped to the inserting transaction (created_at >= transaction_timestamp()) so a removed
-- creator can never regain access to an empty private channel in a later transaction.
CREATE OR REPLACE FUNCTION ludy_messenger.can_bootstrap_channel_creator(
  p_org_id uuid,
  p_channel_id uuid
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_org_id IS NOT NULL
    AND p_channel_id IS NOT NULL
    AND p_org_id = ludy_kernel.ctx_org_id()
    AND ludy_kernel.ctx_user_id() IS NOT NULL
    AND EXISTS (
      SELECT 1
        FROM ludy_messenger.channel c
       WHERE c.org_id = p_org_id
         AND c.id = p_channel_id
         AND c.created_by = ludy_kernel.ctx_user_id()
         AND c.created_at >= pg_catalog.transaction_timestamp()
         AND NOT EXISTS (
           SELECT 1
             FROM ludy_messenger.channel_member m
            WHERE m.org_id = p_org_id
              AND m.channel_id = p_channel_id
         )
    );
$$;
REVOKE ALL ON FUNCTION ludy_messenger.can_bootstrap_channel_creator(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.can_bootstrap_channel_creator(uuid, uuid) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_messenger.can_access_channel(
  p_org_id uuid,
  p_channel_id uuid
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_org_id IS NOT NULL
    AND p_channel_id IS NOT NULL
    AND p_org_id = ludy_kernel.ctx_org_id()
    AND (
      ludy_kernel.ctx_actor_type() = 'system'
      OR (
        ludy_kernel.ctx_actor_type() = 'user'
        AND ludy_kernel.ctx_user_id() IS NOT NULL
        AND EXISTS (
          SELECT 1
            FROM ludy_messenger.channel c
           WHERE c.org_id = p_org_id
             AND c.id = p_channel_id
             AND (
               c.kind = 'public'
               OR EXISTS (
                 SELECT 1
                   FROM ludy_messenger.channel_member m
                  WHERE m.org_id = p_org_id
                    AND m.channel_id = p_channel_id
                    AND m.user_id = ludy_kernel.ctx_user_id()
               )
             )
        )
      )
    );
$$;
REVOKE ALL ON FUNCTION ludy_messenger.can_access_channel(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.can_access_channel(uuid, uuid) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_messenger.can_manage_channel_members(
  p_org_id uuid,
  p_channel_id uuid
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_org_id IS NOT NULL
    AND p_channel_id IS NOT NULL
    AND p_org_id = ludy_kernel.ctx_org_id()
    AND (
      ludy_kernel.ctx_actor_type() = 'system'
      OR (
        ludy_kernel.ctx_actor_type() = 'user'
        AND ludy_kernel.ctx_user_id() IS NOT NULL
        AND EXISTS (
          SELECT 1
            FROM ludy_messenger.channel c
           WHERE c.org_id = p_org_id
             AND c.id = p_channel_id
             AND (
               ludy_messenger.can_bootstrap_channel_creator(p_org_id, p_channel_id)
               OR (c.kind = 'public' AND ludy_messenger.caller_org_role() IN ('owner', 'admin', 'member'))
               OR (c.kind = 'private' AND ludy_messenger.is_channel_owner(p_org_id, p_channel_id))
               OR (
                 c.kind = 'dm'
                 AND c.created_by = ludy_kernel.ctx_user_id()
                 AND c.created_at >= pg_catalog.transaction_timestamp()
               )
             )
        )
      )
    );
$$;
REVOKE ALL ON FUNCTION ludy_messenger.can_manage_channel_members(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.can_manage_channel_members(uuid, uuid) TO ludy_tenant;

-- Safely re-attaches missing memberships for an existing 1:1 DM when a removed org member rejoins.
CREATE OR REPLACE FUNCTION ludy_messenger.reopen_dm_channel(
  p_peer_user_id uuid
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_self uuid := ludy_kernel.ctx_user_id();
  v_dm_key text;
  v_channel_id uuid;
BEGIN
  IF v_org IS NULL OR v_self IS NULL OR p_peer_user_id IS NULL OR p_peer_user_id = v_self THEN
    RETURN NULL;
  END IF;
  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member tm
     WHERE tm.org_id = v_org AND tm.user_id = p_peer_user_id
  ) THEN
    RETURN NULL;
  END IF;

  v_dm_key := CASE
    WHEN v_self::text < p_peer_user_id::text
      THEN 'dm:' || v_self::text || ':' || p_peer_user_id::text
    ELSE 'dm:' || p_peer_user_id::text || ':' || v_self::text
  END;

  SELECT c.id INTO v_channel_id
    FROM ludy_messenger.channel c
   WHERE c.org_id = v_org
     AND c.kind = 'dm'
     AND c.dm_key = v_dm_key;

  IF v_channel_id IS NULL THEN
    RETURN NULL;
  END IF;

  INSERT INTO ludy_messenger.channel_member (org_id, channel_id, user_id, role, added_by)
  VALUES
    (v_org, v_channel_id, v_self, 'owner', v_self),
    (v_org, v_channel_id, p_peer_user_id, 'owner', v_self)
  ON CONFLICT (org_id, channel_id, user_id) DO NOTHING;

  RETURN v_channel_id;
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.reopen_dm_channel(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.reopen_dm_channel(uuid) TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 7. Tenant RLS + strict visibility/membership policies + grants
-- ---------------------------------------------------------------------------

-- channel
SELECT ludy_kernel.apply_tenant_rls('ludy_messenger.channel');

REVOKE ALL ON TABLE ludy_messenger.channel FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_messenger.channel FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_messenger.channel FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_messenger.channel TO ludy_tenant;

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_messenger.channel;
CREATE POLICY briefing_sealed_closed ON ludy_messenger.channel
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS messenger_channel_user_or_system_read ON ludy_messenger.channel;
CREATE POLICY messenger_channel_user_or_system_read ON ludy_messenger.channel
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS messenger_channel_visibility ON ludy_messenger.channel;
CREATE POLICY messenger_channel_visibility ON ludy_messenger.channel
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR kind = 'public'
    OR ludy_messenger.is_channel_member(org_id, id)
    OR ludy_messenger.can_bootstrap_channel_creator(org_id, id)
  );

DROP POLICY IF EXISTS messenger_channel_write_guard ON ludy_messenger.channel;
CREATE POLICY messenger_channel_write_guard ON ludy_messenger.channel
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_messenger.caller_org_role()) IN ('owner', 'admin', 'member')
      AND (kind = 'public' OR created_by = (SELECT ludy_kernel.ctx_user_id()))
    )
  );

DROP POLICY IF EXISTS messenger_channel_update_guard ON ludy_messenger.channel;
CREATE POLICY messenger_channel_update_guard ON ludy_messenger.channel
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (kind = 'public' AND (SELECT ludy_messenger.caller_org_role()) IN ('owner', 'admin'))
    OR ludy_messenger.is_channel_owner(org_id, id)
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (kind = 'public' AND (SELECT ludy_messenger.caller_org_role()) IN ('owner', 'admin'))
    OR ludy_messenger.is_channel_owner(org_id, id)
  );

DROP POLICY IF EXISTS messenger_channel_delete_guard ON ludy_messenger.channel;
CREATE POLICY messenger_channel_delete_guard ON ludy_messenger.channel
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (kind = 'public' AND (SELECT ludy_messenger.caller_org_role()) IN ('owner', 'admin'))
    OR ludy_messenger.is_channel_owner(org_id, id)
  );

-- channel_member
SELECT ludy_kernel.apply_tenant_rls('ludy_messenger.channel_member');

REVOKE ALL ON TABLE ludy_messenger.channel_member FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_messenger.channel_member FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_messenger.channel_member FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_messenger.channel_member TO ludy_tenant;

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_messenger.channel_member;
CREATE POLICY briefing_sealed_closed ON ludy_messenger.channel_member
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS messenger_channel_member_user_or_system_read ON ludy_messenger.channel_member;
CREATE POLICY messenger_channel_member_user_or_system_read ON ludy_messenger.channel_member
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS messenger_channel_member_visibility ON ludy_messenger.channel_member;
CREATE POLICY messenger_channel_member_visibility ON ludy_messenger.channel_member
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (ludy_messenger.can_access_channel(org_id, channel_id));

DROP POLICY IF EXISTS messenger_channel_member_insert_guard ON ludy_messenger.channel_member;
CREATE POLICY messenger_channel_member_insert_guard ON ludy_messenger.channel_member
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (ludy_messenger.can_manage_channel_members(org_id, channel_id));

DROP POLICY IF EXISTS messenger_channel_member_update_guard ON ludy_messenger.channel_member;
CREATE POLICY messenger_channel_member_update_guard ON ludy_messenger.channel_member
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (user_id = (SELECT ludy_kernel.ctx_user_id()) AND ludy_messenger.can_access_channel(org_id, channel_id))
    OR ludy_messenger.is_channel_owner(org_id, channel_id)
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (user_id = (SELECT ludy_kernel.ctx_user_id()) AND ludy_messenger.can_access_channel(org_id, channel_id))
    OR ludy_messenger.is_channel_owner(org_id, channel_id)
  );

DROP POLICY IF EXISTS messenger_channel_member_delete_guard ON ludy_messenger.channel_member;
CREATE POLICY messenger_channel_member_delete_guard ON ludy_messenger.channel_member
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (user_id = (SELECT ludy_kernel.ctx_user_id()) AND ludy_messenger.can_access_channel(org_id, channel_id))
    OR ludy_messenger.is_channel_owner(org_id, channel_id)
    OR (
      (SELECT ludy_messenger.caller_org_role()) IN ('owner', 'admin')
      AND EXISTS (
        SELECT 1
          FROM ludy_messenger.channel c
         WHERE c.org_id = channel_member.org_id
           AND c.id = channel_member.channel_id
           AND c.kind = 'public'
      )
    )
  );

-- message
SELECT ludy_kernel.apply_tenant_rls('ludy_messenger.message');

REVOKE ALL ON TABLE ludy_messenger.message FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_messenger.message FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_messenger.message FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_messenger.message TO ludy_tenant;

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_messenger.message;
CREATE POLICY briefing_sealed_closed ON ludy_messenger.message
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS messenger_message_user_or_system_read ON ludy_messenger.message;
CREATE POLICY messenger_message_user_or_system_read ON ludy_messenger.message
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS messenger_message_visibility ON ludy_messenger.message;
CREATE POLICY messenger_message_visibility ON ludy_messenger.message
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (ludy_messenger.can_access_channel(org_id, channel_id))
  WITH CHECK (ludy_messenger.can_access_channel(org_id, channel_id));

DROP POLICY IF EXISTS messenger_message_insert_guard ON ludy_messenger.message;
CREATE POLICY messenger_message_insert_guard ON ludy_messenger.message
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (
        (sender_kind = 'user' AND author_user_id = (SELECT ludy_kernel.ctx_user_id()))
        OR (sender_kind = 'vy' AND author_user_id IS NULL AND (SELECT ludy_kernel.ctx_vy_use()))
      )
    )
  );

DROP POLICY IF EXISTS messenger_message_mutate_guard ON ludy_messenger.message;
CREATE POLICY messenger_message_mutate_guard ON ludy_messenger.message
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR author_user_id = (SELECT ludy_kernel.ctx_user_id())
    OR ludy_messenger.is_channel_owner(org_id, channel_id)
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR author_user_id = (SELECT ludy_kernel.ctx_user_id())
    OR ludy_messenger.is_channel_owner(org_id, channel_id)
  );

DROP POLICY IF EXISTS messenger_message_delete_guard ON ludy_messenger.message;
CREATE POLICY messenger_message_delete_guard ON ludy_messenger.message
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR author_user_id = (SELECT ludy_kernel.ctx_user_id())
    OR ludy_messenger.is_channel_owner(org_id, channel_id)
  );

-- message_reaction (NO_UPDATE: SELECT, INSERT, DELETE only)
SELECT ludy_kernel.apply_tenant_rls('ludy_messenger.message_reaction');

REVOKE ALL ON TABLE ludy_messenger.message_reaction FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_messenger.message_reaction FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_messenger.message_reaction FROM authenticated';
  END IF;
END $$;
REVOKE UPDATE ON TABLE ludy_messenger.message_reaction FROM ludy_tenant;
GRANT SELECT, INSERT, DELETE ON TABLE ludy_messenger.message_reaction TO ludy_tenant;

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_messenger.message_reaction;
CREATE POLICY briefing_sealed_closed ON ludy_messenger.message_reaction
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS messenger_message_reaction_user_or_system_read ON ludy_messenger.message_reaction;
CREATE POLICY messenger_message_reaction_user_or_system_read ON ludy_messenger.message_reaction
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS messenger_message_reaction_visibility ON ludy_messenger.message_reaction;
CREATE POLICY messenger_message_reaction_visibility ON ludy_messenger.message_reaction
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (ludy_messenger.can_access_channel(org_id, channel_id));

DROP POLICY IF EXISTS messenger_message_reaction_write_guard ON ludy_messenger.message_reaction;
CREATE POLICY messenger_message_reaction_write_guard ON ludy_messenger.message_reaction
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    ludy_messenger.can_access_channel(org_id, channel_id)
    AND (
      (SELECT ludy_kernel.ctx_actor_type()) = 'system'
      OR user_id = (SELECT ludy_kernel.ctx_user_id())
    )
  );

DROP POLICY IF EXISTS messenger_message_reaction_delete_guard ON ludy_messenger.message_reaction;
CREATE POLICY messenger_message_reaction_delete_guard ON ludy_messenger.message_reaction
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    ludy_messenger.can_access_channel(org_id, channel_id)
    AND (
      (SELECT ludy_kernel.ctx_actor_type()) = 'system'
      OR user_id = (SELECT ludy_kernel.ctx_user_id())
    )
  );

-- read_cursor
SELECT ludy_kernel.apply_tenant_rls('ludy_messenger.read_cursor');

REVOKE ALL ON TABLE ludy_messenger.read_cursor FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_messenger.read_cursor FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_messenger.read_cursor FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_messenger.read_cursor TO ludy_tenant;

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_messenger.read_cursor;
CREATE POLICY briefing_sealed_closed ON ludy_messenger.read_cursor
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS messenger_read_cursor_user_or_system_read ON ludy_messenger.read_cursor;
CREATE POLICY messenger_read_cursor_user_or_system_read ON ludy_messenger.read_cursor
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS messenger_read_cursor_owner_scope ON ludy_messenger.read_cursor;
CREATE POLICY messenger_read_cursor_owner_scope ON ludy_messenger.read_cursor
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    ludy_messenger.can_access_channel(org_id, channel_id)
    AND (
      (SELECT ludy_kernel.ctx_actor_type()) = 'system'
      OR user_id = (SELECT ludy_kernel.ctx_user_id())
    )
  )
  WITH CHECK (
    ludy_messenger.can_access_channel(org_id, channel_id)
    AND (
      (SELECT ludy_kernel.ctx_actor_type()) = 'system'
      OR user_id = (SELECT ludy_kernel.ctx_user_id())
    )
  );

-- ---------------------------------------------------------------------------
-- 8. Immutable-column guards, role-escalation guard, and atomic message stats
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_messenger.channel_immutable_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF ludy_kernel.ctx_org_id() IS NOT NULL AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.dm_key IS DISTINCT FROM OLD.dm_key
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (NEW.created_by IS DISTINCT FROM OLD.created_by AND NEW.created_by IS NOT NULL) THEN
    RAISE EXCEPTION 'MESSENGER_CHANNEL_IMMUTABLE_COLUMNS' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.channel_immutable_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS channel_immutable_guard ON ludy_messenger.channel;
CREATE TRIGGER channel_immutable_guard
  BEFORE UPDATE ON ludy_messenger.channel
  FOR EACH ROW EXECUTE FUNCTION ludy_messenger.channel_immutable_guard();

CREATE OR REPLACE FUNCTION ludy_messenger.channel_member_role_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_kind text;
  v_dm_key text;
  v_is_admin boolean := ludy_messenger.caller_org_role() IN ('owner', 'admin');
BEGIN
  IF ludy_kernel.ctx_org_id() IS NULL OR ludy_kernel.ctx_actor_type() = 'system' THEN
    RETURN NEW;
  END IF;
  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  SELECT c.kind, c.dm_key INTO v_kind, v_dm_key
    FROM ludy_messenger.channel c
   WHERE c.org_id = NEW.org_id
     AND c.id = NEW.channel_id;

  IF TG_OP = 'INSERT' THEN
    IF v_kind = 'dm' AND v_dm_key IS NOT NULL THEN
      IF pg_catalog.strpos(v_dm_key, NEW.user_id::text) = 0 THEN
        RAISE EXCEPTION 'MESSENGER_DM_MEMBERSHIP_FIXED' USING ERRCODE = '42501';
      END IF;
    END IF;
    IF NEW.role = 'owner' THEN
      IF NOT (
        ludy_messenger.can_bootstrap_channel_creator(NEW.org_id, NEW.channel_id)
        OR ludy_messenger.is_channel_owner(NEW.org_id, NEW.channel_id)
        OR (v_kind = 'public' AND v_is_admin)
        OR (v_kind = 'dm' AND pg_catalog.strpos(COALESCE(v_dm_key, ''), NEW.user_id::text) > 0)
      ) THEN
        RAISE EXCEPTION 'MESSENGER_OWNER_GRANT_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: immutable key columns + role-change guard (prevents self-promotion to owner).
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.channel_id IS DISTINCT FROM OLD.channel_id
     OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.joined_at IS DISTINCT FROM OLD.joined_at THEN
    RAISE EXCEPTION 'MESSENGER_CHANNEL_MEMBER_IMMUTABLE_COLUMNS' USING ERRCODE = '42501';
  END IF;

  IF NEW.role IS DISTINCT FROM OLD.role THEN
    IF NOT (
      ludy_messenger.is_channel_owner(NEW.org_id, NEW.channel_id)
      OR (v_kind = 'public' AND v_is_admin)
    ) THEN
      RAISE EXCEPTION 'MESSENGER_ROLE_ESCALATION_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.channel_member_role_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS channel_member_role_guard ON ludy_messenger.channel_member;
CREATE TRIGGER channel_member_role_guard
  BEFORE INSERT OR UPDATE ON ludy_messenger.channel_member
  FOR EACH ROW EXECUTE FUNCTION ludy_messenger.channel_member_role_guard();

CREATE OR REPLACE FUNCTION ludy_messenger.message_immutable_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF ludy_kernel.ctx_org_id() IS NOT NULL AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.channel_id IS DISTINCT FROM OLD.channel_id
     OR NEW.parent_message_id IS DISTINCT FROM OLD.parent_message_id
     OR NEW.sender_kind IS DISTINCT FROM OLD.sender_kind
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (NEW.author_user_id IS DISTINCT FROM OLD.author_user_id AND NEW.author_user_id IS NOT NULL)
     OR (NEW.approval_id IS DISTINCT FROM OLD.approval_id AND NEW.approval_id IS NOT NULL) THEN
    RAISE EXCEPTION 'MESSENGER_MESSAGE_IMMUTABLE_COLUMNS' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.message_immutable_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS message_immutable_guard ON ludy_messenger.message;
CREATE TRIGGER message_immutable_guard
  BEFORE UPDATE ON ludy_messenger.message
  FOR EACH ROW EXECUTE FUNCTION ludy_messenger.message_immutable_guard();

-- Atomically updates channel message_count/last_message_at and parent reply_count on every message insert
-- regardless of whether the sender owns the channel or parent message.
CREATE OR REPLACE FUNCTION ludy_messenger.message_stats_sync() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE ludy_messenger.channel
     SET last_message_at = GREATEST(last_message_at, NEW.created_at),
         message_count = message_count + 1,
         updated_at = GREATEST(updated_at, NEW.created_at)
   WHERE org_id = NEW.org_id
     AND id = NEW.channel_id;

  IF NEW.parent_message_id IS NOT NULL THEN
    UPDATE ludy_messenger.message
       SET reply_count = reply_count + 1
     WHERE org_id = NEW.org_id
       AND id = NEW.parent_message_id;
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.message_stats_sync()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS message_stats_sync ON ludy_messenger.message;
CREATE TRIGGER message_stats_sync
  AFTER INSERT ON ludy_messenger.message
  FOR EACH ROW EXECUTE FUNCTION ludy_messenger.message_stats_sync();

-- ---------------------------------------------------------------------------
-- 9. Scoped realtime SSE invalidation hints via Postgres NOTIFY ludy_stream
--    (IDs only, never message body or PII; private/DM channels emit strictly
--     recipient-scoped @<user_id> hints so non-members never receive events.)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_messenger.emit_stream_hint(
  p_org_id uuid,
  p_type text,
  p_channel_id uuid
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_kind text;
  v_member record;
BEGIN
  IF p_org_id IS NULL OR p_channel_id IS NULL OR p_type NOT IN ('messenger_channel', 'messenger_message') THEN
    RETURN;
  END IF;
  SELECT c.kind INTO v_kind
    FROM ludy_messenger.channel c
   WHERE c.org_id = p_org_id
     AND c.id = p_channel_id;
  IF v_kind IS NULL THEN
    RETURN;
  END IF;
  IF v_kind = 'public' THEN
    PERFORM pg_catalog.pg_notify(
      'ludy_stream',
      p_org_id::text || ' ' || p_type || ' ' || p_channel_id::text
    );
  ELSE
    FOR v_member IN
      SELECT m.user_id
        FROM ludy_messenger.channel_member m
       WHERE m.org_id = p_org_id
         AND m.channel_id = p_channel_id
       ORDER BY m.joined_at ASC, m.id ASC
    LOOP
      PERFORM pg_catalog.pg_notify(
        'ludy_stream',
        p_org_id::text || ' ' || p_type || ' ' || p_channel_id::text || ' @' || v_member.user_id::text
      );
    END LOOP;
  END IF;
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.emit_stream_hint(uuid, text, uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_messenger.channel_stream_notify() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.kind = 'public' THEN
      PERFORM pg_catalog.pg_notify(
        'ludy_stream',
        OLD.org_id::text || ' messenger_channel ' || OLD.id::text
      );
    END IF;
    RETURN OLD;
  END IF;
  PERFORM ludy_messenger.emit_stream_hint(NEW.org_id, 'messenger_channel', NEW.id);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.channel_stream_notify()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS channel_stream_notify ON ludy_messenger.channel;
CREATE TRIGGER channel_stream_notify
  AFTER INSERT OR UPDATE OR DELETE ON ludy_messenger.channel
  FOR EACH ROW EXECUTE FUNCTION ludy_messenger.channel_stream_notify();

CREATE OR REPLACE FUNCTION ludy_messenger.channel_member_stream_notify() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := COALESCE(NEW.org_id, OLD.org_id);
  v_channel uuid := COALESCE(NEW.channel_id, OLD.channel_id);
  v_user uuid := COALESCE(NEW.user_id, OLD.user_id);
BEGIN
  IF v_org IS NOT NULL AND v_channel IS NOT NULL AND v_user IS NOT NULL THEN
    PERFORM pg_catalog.pg_notify(
      'ludy_stream',
      v_org::text || ' messenger_channel ' || v_channel::text || ' @' || v_user::text
    );
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.channel_member_stream_notify()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS channel_member_stream_notify ON ludy_messenger.channel_member;
CREATE TRIGGER channel_member_stream_notify
  AFTER INSERT OR DELETE ON ludy_messenger.channel_member
  FOR EACH ROW EXECUTE FUNCTION ludy_messenger.channel_member_stream_notify();

CREATE OR REPLACE FUNCTION ludy_messenger.message_stream_notify() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := COALESCE(NEW.org_id, OLD.org_id);
  v_channel uuid := COALESCE(NEW.channel_id, OLD.channel_id);
BEGIN
  PERFORM ludy_messenger.emit_stream_hint(v_org, 'messenger_message', v_channel);
  RETURN COALESCE(NEW, OLD);
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.message_stream_notify()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS message_stream_notify ON ludy_messenger.message;
CREATE TRIGGER message_stream_notify
  AFTER INSERT OR UPDATE OR DELETE ON ludy_messenger.message
  FOR EACH ROW EXECUTE FUNCTION ludy_messenger.message_stream_notify();

CREATE OR REPLACE FUNCTION ludy_messenger.message_reaction_stream_notify() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := COALESCE(NEW.org_id, OLD.org_id);
  v_channel uuid := COALESCE(NEW.channel_id, OLD.channel_id);
BEGIN
  PERFORM ludy_messenger.emit_stream_hint(v_org, 'messenger_message', v_channel);
  RETURN COALESCE(NEW, OLD);
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.message_reaction_stream_notify()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS message_reaction_stream_notify ON ludy_messenger.message_reaction;
CREATE TRIGGER message_reaction_stream_notify
  AFTER INSERT OR DELETE ON ludy_messenger.message_reaction
  FOR EACH ROW EXECUTE FUNCTION ludy_messenger.message_reaction_stream_notify();
