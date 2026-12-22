-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Messenger Pillar 2 (#11757): Messenger Apps, Incoming/Outgoing Webhooks, and Interactive App Cards.
--   1. Extends ludy_messenger.message with sender_kind 'app', app_name, app_card jsonb, and app idempotency index.
--   2. Creates definer-only MACHINERY tables ludy_messenger.incoming_webhook, outgoing_webhook, and
--      outgoing_webhook_delivery (RLS enabled, zero login-role table grants, agent_write_guard_install).
--   3. Creates SECURITY DEFINER functions for public incoming webhook ingress (org_app_on gated),
--      sealed-context owner/admin webhook management, and worker-only outbound HMAC delivery lifecycle.
--   4. Registers pg-boss queues messenger-hook-deliver (stately) and messenger-hook-sweep (standard).

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Extend ludy_messenger.message for App senders & structured App Cards
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_messenger.message
  ADD COLUMN IF NOT EXISTS app_name text CHECK (app_name IS NULL OR pg_catalog.char_length(pg_catalog.btrim(app_name)) BETWEEN 1 AND 80),
  ADD COLUMN IF NOT EXISTS app_card jsonb CHECK (
    app_card IS NULL
    OR (
      pg_catalog.jsonb_typeof(app_card) = 'object'
      AND pg_catalog.octet_length(app_card::text) <= 16384
    )
  );

ALTER TABLE ludy_messenger.message
  DROP CONSTRAINT IF EXISTS message_sender_kind_check;

ALTER TABLE ludy_messenger.message
  ADD CONSTRAINT message_sender_kind_check CHECK (sender_kind IN ('user', 'vy', 'system', 'app'));

CREATE UNIQUE INDEX IF NOT EXISTS message_app_idempotency_uq
  ON ludy_messenger.message (org_id, channel_id, client_idempotency_key)
  WHERE sender_kind = 'app' AND client_idempotency_key IS NOT NULL;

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
     OR NEW.app_name IS DISTINCT FROM OLD.app_name
     OR NEW.app_card IS DISTINCT FROM OLD.app_card
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (NEW.author_user_id IS DISTINCT FROM OLD.author_user_id AND NEW.author_user_id IS NOT NULL)
     OR (NEW.approval_id IS DISTINCT FROM OLD.approval_id AND NEW.approval_id IS NOT NULL) THEN
    RAISE EXCEPTION 'MESSENGER_MESSAGE_IMMUTABLE_COLUMNS' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.message_immutable_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- ---------------------------------------------------------------------------
-- 2. Definer-only MACHINERY table: ludy_messenger.incoming_webhook
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_messenger.incoming_webhook (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  channel_id uuid NOT NULL,
  name text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 1 AND 80),
  description text NOT NULL DEFAULT '' CHECK (pg_catalog.char_length(description) <= 300),
  hook_key_sha256 text NOT NULL CHECK (hook_key_sha256 ~ '^[0-9a-f]{64}$'),
  token_sha256 text NOT NULL CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  token_hint text NOT NULL CHECK (token_hint ~ '^lmwh_[0-9a-f]{8}$'),
  previous_token_sha256 text CHECK (previous_token_sha256 IS NULL OR previous_token_sha256 ~ '^[0-9a-f]{64}$'),
  previous_expires_at timestamptz,
  enabled boolean NOT NULL DEFAULT true,
  revoked_at timestamptz,
  last_used_at timestamptz,
  message_count integer NOT NULL DEFAULT 0 CHECK (message_count >= 0),
  created_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT incoming_webhook_hook_key_uq UNIQUE (hook_key_sha256),
  CONSTRAINT incoming_webhook_channel_fk
    FOREIGN KEY (org_id, channel_id) REFERENCES ludy_messenger.channel (org_id, id) ON DELETE CASCADE,
  CONSTRAINT incoming_webhook_previous_token_ck CHECK (
    (previous_token_sha256 IS NULL) = (previous_expires_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS incoming_webhook_org_channel_idx
  ON ludy_messenger.incoming_webhook (org_id, channel_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS incoming_webhook_org_created_idx
  ON ludy_messenger.incoming_webhook (org_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS incoming_webhook_created_by_idx
  ON ludy_messenger.incoming_webhook (created_by)
  WHERE created_by IS NOT NULL;

ALTER TABLE ludy_messenger.incoming_webhook ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- 3. Definer-only MACHINERY tables: outgoing_webhook & outgoing_webhook_delivery
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_messenger.outgoing_webhook_payload_ok(
  p_payload jsonb,
  p_id uuid,
  p_org uuid,
  p_event_type text,
  p_status text
) RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c_instant constant text := '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z$';
  v_key text;
BEGIN
  IF p_status = 'queued' AND p_payload IS NULL THEN
    RETURN false;
  END IF;
  IF p_status IS DISTINCT FROM 'queued' AND p_payload IS NULL THEN
    RETURN true;
  END IF;
  IF p_payload IS NULL OR pg_catalog.jsonb_typeof(p_payload) <> 'object' THEN
    RETURN false;
  END IF;

  FOR v_key IN SELECT pg_catalog.jsonb_object_keys(p_payload) LOOP
    IF v_key NOT IN (
      'eventId',
      'eventType',
      'occurredAt',
      'orgId',
      'status',
      'channelId',
      'messageId',
      'senderKind',
      'appName',
      'hasCard'
    ) THEN
      RETURN false;
    END IF;
  END LOOP;

  IF NOT (p_payload ?& ARRAY['eventId', 'eventType', 'occurredAt', 'orgId', 'status']) THEN
    RETURN false;
  END IF;

  IF pg_catalog.jsonb_typeof(p_payload -> 'eventId') <> 'string'
     OR p_payload ->> 'eventId' <> p_id::text
     OR pg_catalog.jsonb_typeof(p_payload -> 'orgId') <> 'string'
     OR p_payload ->> 'orgId' <> p_org::text
     OR pg_catalog.jsonb_typeof(p_payload -> 'eventType') <> 'string'
     OR p_payload ->> 'eventType' <> p_event_type
     OR pg_catalog.jsonb_typeof(p_payload -> 'occurredAt') <> 'string'
     OR p_payload ->> 'occurredAt' !~ c_instant
     OR pg_catalog.jsonb_typeof(p_payload -> 'status') <> 'string' THEN
    RETURN false;
  END IF;

  RETURN true;
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.outgoing_webhook_payload_ok(jsonb, uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.outgoing_webhook_payload_ok(jsonb, uuid, uuid, text, text) TO ludy_tenant, ludy_app, ludy_worker;

CREATE TABLE IF NOT EXISTS ludy_messenger.outgoing_webhook (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  channel_id uuid,
  name text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 1 AND 80),
  url text NOT NULL CHECK (
    pg_catalog.char_length(url) BETWEEN 12 AND 2048
    AND url ~ '^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:443)?(/[^[:space:]#]*)?$'
    AND url !~ '^https://[0-9.]+(:|/|$)'
  ),
  events text[] NOT NULL CHECK (
    pg_catalog.cardinality(events) >= 1
    AND events <@ ARRAY['message.created', 'message.card_posted', 'channel.created']::text[]
  ),
  enabled boolean NOT NULL DEFAULT true,
  key_id text NOT NULL CHECK (pg_catalog.length(key_id) BETWEEN 1 AND 128),
  secret_envelope text NOT NULL CHECK (pg_catalog.length(secret_envelope) BETWEEN 16 AND 16384),
  secret_hint text NOT NULL CHECK (secret_hint ~ '^whk_[0-9a-f]{8}$'),
  previous_key_id text CHECK (previous_key_id IS NULL OR pg_catalog.length(previous_key_id) BETWEEN 1 AND 128),
  previous_secret_envelope text CHECK (previous_secret_envelope IS NULL OR pg_catalog.length(previous_secret_envelope) BETWEEN 16 AND 16384),
  previous_expires_at timestamptz,
  consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  failing_since timestamptz,
  paused_reason text CHECK (paused_reason IS NULL OR paused_reason = 'failing'),
  last_delivery_at timestamptz,
  last_status text CHECK (last_status IS NULL OR last_status IN ('sent', 'failed')),
  created_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT outgoing_webhook_channel_fk
    FOREIGN KEY (org_id, channel_id) REFERENCES ludy_messenger.channel (org_id, id) ON DELETE CASCADE,
  CONSTRAINT outgoing_webhook_previous_secret_ck CHECK (
    (previous_key_id IS NULL) = (previous_secret_envelope IS NULL)
    AND (previous_key_id IS NULL) = (previous_expires_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS outgoing_webhook_org_created_idx
  ON ludy_messenger.outgoing_webhook (org_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS outgoing_webhook_org_channel_idx
  ON ludy_messenger.outgoing_webhook (org_id, channel_id)
  WHERE channel_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS outgoing_webhook_created_by_idx
  ON ludy_messenger.outgoing_webhook (created_by)
  WHERE created_by IS NOT NULL;

ALTER TABLE ludy_messenger.outgoing_webhook ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS ludy_messenger.outgoing_webhook_delivery (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  webhook_id uuid NOT NULL,
  channel_id uuid,
  message_id uuid,
  event_type text NOT NULL CHECK (
    event_type IN ('message.created', 'message.card_posted', 'channel.created', 'ping')
  ),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed', 'dropped')),
  payload_json jsonb,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_code smallint CHECK (last_code IS NULL OR last_code BETWEEN 100 AND 599),
  handed_at timestamptz,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT outgoing_webhook_delivery_webhook_fk
    FOREIGN KEY (org_id, webhook_id) REFERENCES ludy_messenger.outgoing_webhook (org_id, id) ON DELETE CASCADE,
  CONSTRAINT outgoing_webhook_delivery_channel_fk
    FOREIGN KEY (org_id, channel_id) REFERENCES ludy_messenger.channel (org_id, id) ON DELETE CASCADE,
  CONSTRAINT outgoing_webhook_delivery_message_fk
    FOREIGN KEY (org_id, message_id) REFERENCES ludy_messenger.message (org_id, id) ON DELETE CASCADE,
  CONSTRAINT outgoing_webhook_delivery_payload_ck
    CHECK (ludy_messenger.outgoing_webhook_payload_ok(payload_json, id, org_id, event_type, status))
);

CREATE INDEX IF NOT EXISTS outgoing_webhook_delivery_open_idx
  ON ludy_messenger.outgoing_webhook_delivery (created_at, id)
  WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS outgoing_webhook_delivery_webhook_idx
  ON ludy_messenger.outgoing_webhook_delivery (org_id, webhook_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS outgoing_webhook_delivery_channel_idx
  ON ludy_messenger.outgoing_webhook_delivery (org_id, channel_id)
  WHERE channel_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS outgoing_webhook_delivery_message_idx
  ON ludy_messenger.outgoing_webhook_delivery (org_id, message_id)
  WHERE message_id IS NOT NULL;

ALTER TABLE ludy_messenger.outgoing_webhook_delivery ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  r record;
BEGIN
  REVOKE ALL ON
    ludy_messenger.incoming_webhook,
    ludy_messenger.outgoing_webhook,
    ludy_messenger.outgoing_webhook_delivery
    FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON ludy_messenger.incoming_webhook, ludy_messenger.outgoing_webhook, ludy_messenger.outgoing_webhook_delivery FROM %I',
      r.rolname
    );
  END LOOP;
END $$;

SELECT ludy_kernel.agent_write_guard_install('ludy_messenger.incoming_webhook');
SELECT ludy_kernel.agent_write_guard_install('ludy_messenger.outgoing_webhook');
SELECT ludy_kernel.agent_write_guard_install('ludy_messenger.outgoing_webhook_delivery');

-- ---------------------------------------------------------------------------
-- 4. Internal helpers (ungranted to login roles)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_messenger.webhook_admin_caller()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF v_org IS NULL OR v_user IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF NOT ludy_kernel.org_app_on(v_org, 'messenger') THEN
    RAISE EXCEPTION 'MESSENGER_APP_DISABLED' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant_member m
    JOIN ludy_kernel.tenant t ON t.org_id = m.org_id AND t.status = 'active'
    JOIN ludy_kernel.user_account u ON u.id = m.user_id AND u.disabled_at IS NULL
    WHERE m.org_id = v_org
      AND m.user_id = v_user
      AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'MESSENGER_WEBHOOK_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  RETURN v_user;
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.webhook_admin_caller()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_messenger.webhook_system_org()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  RETURN v_org;
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.webhook_system_org()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_messenger.incoming_webhook_json(w ludy_messenger.incoming_webhook)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT pg_catalog.jsonb_build_object(
    'id', w.id,
    'channelId', w.channel_id,
    'name', w.name,
    'description', w.description,
    'tokenHint', w.token_hint,
    'enabled', w.enabled,
    'revokedAt', CASE WHEN w.revoked_at IS NULL THEN NULL ELSE pg_catalog.to_char(w.revoked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
    'lastUsedAt', CASE WHEN w.last_used_at IS NULL THEN NULL ELSE pg_catalog.to_char(w.last_used_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
    'messageCount', w.message_count,
    'previousExpiresAt', CASE WHEN w.previous_expires_at IS NULL THEN NULL ELSE pg_catalog.to_char(w.previous_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
    'createdBy', w.created_by,
    'createdAt', pg_catalog.to_char(w.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', pg_catalog.to_char(w.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
$$;
REVOKE ALL ON FUNCTION ludy_messenger.incoming_webhook_json(ludy_messenger.incoming_webhook)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_messenger.outgoing_webhook_json(w ludy_messenger.outgoing_webhook)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT pg_catalog.jsonb_build_object(
    'id', w.id,
    'channelId', w.channel_id,
    'name', w.name,
    'url', w.url,
    'events', pg_catalog.to_jsonb(w.events),
    'enabled', w.enabled,
    'secretHint', w.secret_hint,
    'previousExpiresAt', CASE WHEN w.previous_expires_at IS NULL THEN NULL ELSE pg_catalog.to_char(w.previous_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
    'consecutiveFailures', w.consecutive_failures,
    'failingSince', CASE WHEN w.failing_since IS NULL THEN NULL ELSE pg_catalog.to_char(w.failing_since AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
    'pausedReason', w.paused_reason,
    'lastDeliveryAt', CASE WHEN w.last_delivery_at IS NULL THEN NULL ELSE pg_catalog.to_char(w.last_delivery_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
    'lastStatus', w.last_status,
    'createdBy', w.created_by,
    'createdAt', pg_catalog.to_char(w.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', pg_catalog.to_char(w.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
$$;
REVOKE ALL ON FUNCTION ludy_messenger.outgoing_webhook_json(ludy_messenger.outgoing_webhook)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- ---------------------------------------------------------------------------
-- 5. Public Incoming Webhook Ingress Definers (CHECKED: org_app_on gated)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_messenger.incoming_webhook_resolve(p_hook_key_sha256 text)
RETURNS TABLE(
  org_id uuid,
  id uuid,
  channel_id uuid,
  name text,
  token_sha256 text,
  previous_token_sha256 text,
  previous_expires_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT
    w.org_id,
    w.id,
    w.channel_id,
    w.name,
    w.token_sha256,
    w.previous_token_sha256,
    w.previous_expires_at
  FROM ludy_messenger.incoming_webhook w
  JOIN ludy_kernel.tenant t ON t.org_id = w.org_id AND t.status = 'active'
  JOIN ludy_messenger.channel c ON c.org_id = w.org_id AND c.id = w.channel_id AND c.archived_at IS NULL AND c.kind <> 'dm'
  WHERE w.hook_key_sha256 = p_hook_key_sha256
    AND w.enabled = true
    AND w.revoked_at IS NULL
    AND ludy_kernel.org_app_on(w.org_id, 'messenger')
  LIMIT 1;
$$;
REVOKE ALL ON FUNCTION ludy_messenger.incoming_webhook_resolve(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.incoming_webhook_resolve(text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_messenger.incoming_webhook_post(
  p_org_id uuid,
  p_webhook_id uuid,
  p_channel_id uuid,
  p_app_name text,
  p_body text,
  p_app_card jsonb,
  p_idempotency_key text
)
RETURNS TABLE(
  id uuid,
  channel_id uuid,
  deduplicated boolean,
  created_at timestamptz,
  updated_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_existing record;
  v_inserted record;
  v_event_type text;
  v_occurred text;
  v_hook record;
  v_delivery_id uuid;
BEGIN
  IF p_org_id IS NULL OR p_webhook_id IS NULL OR p_channel_id IS NULL THEN
    RETURN;
  END IF;
  IF NOT ludy_kernel.org_app_on(p_org_id, 'messenger') THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM ludy_messenger.incoming_webhook w
    JOIN ludy_kernel.tenant t ON t.org_id = w.org_id AND t.status = 'active'
    JOIN ludy_messenger.channel c ON c.org_id = w.org_id AND c.id = w.channel_id AND c.archived_at IS NULL AND c.kind <> 'dm'
    WHERE w.org_id = p_org_id
      AND w.id = p_webhook_id
      AND w.channel_id = p_channel_id
      AND w.enabled = true
      AND w.revoked_at IS NULL
  ) THEN
    RETURN;
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT m.id, m.channel_id, m.created_at, m.updated_at
    INTO v_existing
    FROM ludy_messenger.message m
    WHERE m.org_id = p_org_id
      AND m.channel_id = p_channel_id
      AND m.sender_kind = 'app'
      AND m.client_idempotency_key = p_idempotency_key
    LIMIT 1;
    IF FOUND THEN
      RETURN QUERY SELECT v_existing.id, v_existing.channel_id, true, v_existing.created_at, v_existing.updated_at;
      RETURN;
    END IF;
  END IF;

  INSERT INTO ludy_messenger.message (
    org_id,
    channel_id,
    sender_kind,
    author_user_id,
    app_name,
    app_card,
    body,
    mentions,
    mentions_vy,
    client_idempotency_key
  ) VALUES (
    p_org_id,
    p_channel_id,
    'app',
    NULL,
    p_app_name,
    p_app_card,
    p_body,
    '[]'::jsonb,
    false,
    p_idempotency_key
  )
  ON CONFLICT DO NOTHING
  RETURNING ludy_messenger.message.id, ludy_messenger.message.channel_id, ludy_messenger.message.created_at, ludy_messenger.message.updated_at
  INTO v_inserted;

  IF NOT FOUND AND p_idempotency_key IS NOT NULL THEN
    SELECT m.id, m.channel_id, m.created_at, m.updated_at
    INTO v_existing
    FROM ludy_messenger.message m
    WHERE m.org_id = p_org_id
      AND m.channel_id = p_channel_id
      AND m.sender_kind = 'app'
      AND m.client_idempotency_key = p_idempotency_key
    LIMIT 1;
    IF FOUND THEN
      RETURN QUERY SELECT v_existing.id, v_existing.channel_id, true, v_existing.created_at, v_existing.updated_at;
      RETURN;
    END IF;
    RETURN;
  END IF;

  UPDATE ludy_messenger.incoming_webhook
     SET last_used_at = v_now,
         message_count = message_count + 1,
         updated_at = v_now
   WHERE org_id = p_org_id
     AND id = p_webhook_id;

  -- Enqueue matching outgoing webhook deliveries for message.card_posted / message.created (non-DM only).
  v_event_type := CASE WHEN p_app_card IS NOT NULL THEN 'message.card_posted' ELSE 'message.created' END;
  v_occurred := pg_catalog.to_char(v_inserted.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');

  FOR v_hook IN
    SELECT ow.id
    FROM ludy_messenger.outgoing_webhook ow
    JOIN ludy_messenger.channel ch ON ch.org_id = ow.org_id AND ch.id = p_channel_id
    WHERE ow.org_id = p_org_id
      AND ow.enabled = true
      AND v_event_type = ANY(ow.events)
      AND (
        ow.channel_id = p_channel_id
        OR (ow.channel_id IS NULL AND ch.kind = 'public')
      )
  LOOP
    v_delivery_id := ludy_kernel.uuid_v7();
    INSERT INTO ludy_messenger.outgoing_webhook_delivery (
      org_id,
      id,
      webhook_id,
      channel_id,
      message_id,
      event_type,
      status,
      payload_json
    ) VALUES (
      p_org_id,
      v_delivery_id,
      v_hook.id,
      p_channel_id,
      v_inserted.id,
      v_event_type,
      'queued',
      pg_catalog.jsonb_build_object(
        'eventId', v_delivery_id::text,
        'eventType', v_event_type,
        'occurredAt', v_occurred,
        'orgId', p_org_id::text,
        'status', 'created',
        'channelId', p_channel_id::text,
        'messageId', v_inserted.id::text,
        'senderKind', 'app',
        'appName', p_app_name,
        'hasCard', (p_app_card IS NOT NULL)
      )
    );
  END LOOP;

  RETURN QUERY SELECT v_inserted.id, v_inserted.channel_id, false, v_inserted.created_at, v_inserted.updated_at;
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.incoming_webhook_post(uuid, uuid, uuid, text, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.incoming_webhook_post(uuid, uuid, uuid, text, text, jsonb, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 6. Sealed-context Incoming Webhook Admin Definers (EXEMPT: behind Runtime)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_messenger.incoming_webhook_list(p_channel_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  PERFORM ludy_messenger.webhook_admin_caller();
  RETURN COALESCE(
    (
      SELECT pg_catalog.jsonb_agg(ludy_messenger.incoming_webhook_json(w) ORDER BY w.created_at DESC, w.id DESC)
      FROM ludy_messenger.incoming_webhook w
      WHERE w.org_id = v_org
        AND (p_channel_id IS NULL OR w.channel_id = p_channel_id)
    ),
    '[]'::jsonb
  );
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.incoming_webhook_list(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.incoming_webhook_list(uuid) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_messenger.incoming_webhook_create(
  p_id uuid,
  p_channel_id uuid,
  p_name text,
  p_description text,
  p_hook_key_sha256 text,
  p_token_sha256 text,
  p_token_hint text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_messenger.webhook_admin_caller();
  v_kind text;
  v_count integer;
  v_row ludy_messenger.incoming_webhook;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('messenger.incoming_webhook:' || v_org::text, 0));

  SELECT c.kind INTO v_kind
  FROM ludy_messenger.channel c
  WHERE c.org_id = v_org
    AND c.id = p_channel_id
    AND c.archived_at IS NULL;
  IF v_kind IS NULL THEN
    RAISE EXCEPTION 'MESSENGER_CHANNEL_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_kind = 'dm' THEN
    RAISE EXCEPTION 'MESSENGER_WEBHOOK_DM_FORBIDDEN' USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.count(*)::int INTO v_count
  FROM ludy_messenger.incoming_webhook w
  WHERE w.org_id = v_org AND w.revoked_at IS NULL;
  IF v_count >= 20 THEN
    RAISE EXCEPTION 'MESSENGER_INCOMING_WEBHOOKS_MAX' USING ERRCODE = '22023';
  END IF;

  INSERT INTO ludy_messenger.incoming_webhook (
    org_id,
    id,
    channel_id,
    name,
    description,
    hook_key_sha256,
    token_sha256,
    token_hint,
    created_by
  ) VALUES (
    v_org,
    p_id,
    p_channel_id,
    p_name,
    COALESCE(p_description, ''),
    p_hook_key_sha256,
    p_token_sha256,
    p_token_hint,
    v_user
  )
  RETURNING * INTO v_row;

  RETURN ludy_messenger.incoming_webhook_json(v_row);
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.incoming_webhook_create(uuid, uuid, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.incoming_webhook_create(uuid, uuid, text, text, text, text, text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_messenger.incoming_webhook_rotate(
  p_id uuid,
  p_token_sha256 text,
  p_token_hint text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_now timestamptz := pg_catalog.now();
  v_row ludy_messenger.incoming_webhook;
BEGIN
  PERFORM ludy_messenger.webhook_admin_caller();

  SELECT * INTO v_row
  FROM ludy_messenger.incoming_webhook w
  WHERE w.org_id = v_org AND w.id = p_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'MESSENGER_INCOMING_WEBHOOK_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_row.revoked_at IS NOT NULL OR NOT v_row.enabled THEN
    RAISE EXCEPTION 'MESSENGER_INCOMING_WEBHOOK_REVOKED' USING ERRCODE = '22023';
  END IF;

  UPDATE ludy_messenger.incoming_webhook
     SET previous_token_sha256 = token_sha256,
         previous_expires_at = v_now + interval '24 hours',
         token_sha256 = p_token_sha256,
         token_hint = p_token_hint,
         updated_at = v_now
   WHERE org_id = v_org AND id = p_id
  RETURNING * INTO v_row;

  RETURN ludy_messenger.incoming_webhook_json(v_row);
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.incoming_webhook_rotate(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.incoming_webhook_rotate(uuid, text, text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_messenger.incoming_webhook_revoke(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_now timestamptz := pg_catalog.now();
  v_row ludy_messenger.incoming_webhook;
BEGIN
  PERFORM ludy_messenger.webhook_admin_caller();

  UPDATE ludy_messenger.incoming_webhook
     SET enabled = false,
         revoked_at = COALESCE(revoked_at, v_now),
         previous_token_sha256 = NULL,
         previous_expires_at = NULL,
         updated_at = v_now
   WHERE org_id = v_org AND id = p_id
  RETURNING * INTO v_row;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'MESSENGER_INCOMING_WEBHOOK_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  RETURN ludy_messenger.incoming_webhook_json(v_row);
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.incoming_webhook_revoke(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.incoming_webhook_revoke(uuid) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 7. Sealed-context Outgoing Webhook Admin & Enqueue Definers (EXEMPT)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_messenger.outgoing_webhook_list(p_channel_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  PERFORM ludy_messenger.webhook_admin_caller();
  RETURN COALESCE(
    (
      SELECT pg_catalog.jsonb_agg(ludy_messenger.outgoing_webhook_json(w) ORDER BY w.created_at DESC, w.id DESC)
      FROM ludy_messenger.outgoing_webhook w
      WHERE w.org_id = v_org
        AND (p_channel_id IS NULL OR w.channel_id = p_channel_id OR w.channel_id IS NULL)
    ),
    '[]'::jsonb
  );
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.outgoing_webhook_list(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.outgoing_webhook_list(uuid) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_messenger.outgoing_webhook_create(
  p_id uuid,
  p_channel_id uuid,
  p_name text,
  p_url text,
  p_events text[],
  p_enabled boolean,
  p_key_id text,
  p_secret_envelope text,
  p_secret_hint text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_messenger.webhook_admin_caller();
  v_kind text;
  v_count integer;
  v_row ludy_messenger.outgoing_webhook;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('messenger.outgoing_webhook:' || v_org::text, 0));

  IF p_channel_id IS NOT NULL THEN
    SELECT c.kind INTO v_kind
    FROM ludy_messenger.channel c
    WHERE c.org_id = v_org AND c.id = p_channel_id AND c.archived_at IS NULL;
    IF v_kind IS NULL THEN
      RAISE EXCEPTION 'MESSENGER_CHANNEL_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF v_kind = 'dm' THEN
      RAISE EXCEPTION 'MESSENGER_WEBHOOK_DM_FORBIDDEN' USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT pg_catalog.count(*)::int INTO v_count
  FROM ludy_messenger.outgoing_webhook w
  WHERE w.org_id = v_org;
  IF v_count >= 10 THEN
    RAISE EXCEPTION 'MESSENGER_OUTGOING_WEBHOOKS_MAX' USING ERRCODE = '22023';
  END IF;

  BEGIN
    INSERT INTO ludy_messenger.outgoing_webhook (
      org_id,
      id,
      channel_id,
      name,
      url,
      events,
      enabled,
      key_id,
      secret_envelope,
      secret_hint,
      created_by
    ) VALUES (
      v_org,
      p_id,
      p_channel_id,
      p_name,
      p_url,
      p_events,
      COALESCE(p_enabled, true),
      p_key_id,
      p_secret_envelope,
      p_secret_hint,
      v_user
    )
    RETURNING * INTO v_row;
  EXCEPTION WHEN check_violation THEN
    RAISE EXCEPTION 'MESSENGER_OUTGOING_WEBHOOK_INVALID' USING ERRCODE = '22023';
  END;

  RETURN ludy_messenger.outgoing_webhook_json(v_row);
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.outgoing_webhook_create(uuid, uuid, text, text, text[], boolean, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.outgoing_webhook_create(uuid, uuid, text, text, text[], boolean, text, text, text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_messenger.outgoing_webhook_update(
  p_id uuid,
  p_name text,
  p_url text,
  p_events text[],
  p_enabled boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_now timestamptz := pg_catalog.now();
  v_row ludy_messenger.outgoing_webhook;
BEGIN
  PERFORM ludy_messenger.webhook_admin_caller();

  BEGIN
    UPDATE ludy_messenger.outgoing_webhook
       SET name = p_name,
           url = p_url,
           events = p_events,
           enabled = p_enabled,
           paused_reason = CASE WHEN p_enabled THEN NULL ELSE paused_reason END,
           failing_since = CASE WHEN p_enabled THEN NULL ELSE failing_since END,
           consecutive_failures = CASE WHEN p_enabled THEN 0 ELSE consecutive_failures END,
           updated_at = v_now
     WHERE org_id = v_org AND id = p_id
    RETURNING * INTO v_row;
  EXCEPTION WHEN check_violation THEN
    RAISE EXCEPTION 'MESSENGER_OUTGOING_WEBHOOK_INVALID' USING ERRCODE = '22023';
  END;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MESSENGER_OUTGOING_WEBHOOK_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF NOT p_enabled THEN
    UPDATE ludy_messenger.outgoing_webhook_delivery
       SET status = 'dropped',
           payload_json = NULL
     WHERE org_id = v_org
       AND webhook_id = p_id
       AND status = 'queued';
  END IF;

  RETURN ludy_messenger.outgoing_webhook_json(v_row);
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.outgoing_webhook_update(uuid, text, text, text[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.outgoing_webhook_update(uuid, text, text, text[], boolean) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_messenger.outgoing_webhook_rotate(
  p_id uuid,
  p_key_id text,
  p_secret_envelope text,
  p_secret_hint text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_now timestamptz := pg_catalog.now();
  v_row ludy_messenger.outgoing_webhook;
BEGIN
  PERFORM ludy_messenger.webhook_admin_caller();

  UPDATE ludy_messenger.outgoing_webhook
     SET previous_key_id = key_id,
         previous_secret_envelope = secret_envelope,
         previous_expires_at = v_now + interval '24 hours',
         key_id = p_key_id,
         secret_envelope = p_secret_envelope,
         secret_hint = p_secret_hint,
         updated_at = v_now
   WHERE org_id = v_org AND id = p_id
  RETURNING * INTO v_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MESSENGER_OUTGOING_WEBHOOK_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  RETURN ludy_messenger.outgoing_webhook_json(v_row);
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.outgoing_webhook_rotate(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.outgoing_webhook_rotate(uuid, text, text, text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_messenger.outgoing_webhook_delete(p_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_deleted integer;
BEGIN
  PERFORM ludy_messenger.webhook_admin_caller();

  DELETE FROM ludy_messenger.outgoing_webhook
   WHERE org_id = v_org AND id = p_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  IF v_deleted = 0 THEN
    RAISE EXCEPTION 'MESSENGER_OUTGOING_WEBHOOK_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  RETURN true;
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.outgoing_webhook_delete(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.outgoing_webhook_delete(uuid) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_messenger.outgoing_webhook_ping(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_now timestamptz := pg_catalog.now();
  v_enabled boolean;
  v_recent_min integer;
  v_recent_hr integer;
  v_delivery_id uuid := ludy_kernel.uuid_v7();
  v_occurred text := pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
BEGIN
  PERFORM ludy_messenger.webhook_admin_caller();

  SELECT w.enabled INTO v_enabled
  FROM ludy_messenger.outgoing_webhook w
  WHERE w.org_id = v_org AND w.id = p_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'MESSENGER_OUTGOING_WEBHOOK_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF NOT v_enabled THEN
    RAISE EXCEPTION 'MESSENGER_OUTGOING_WEBHOOK_DISABLED' USING ERRCODE = '22023';
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE d.created_at > v_now - interval '1 minute')::int,
    pg_catalog.count(*) FILTER (WHERE d.created_at > v_now - interval '1 hour')::int
  INTO v_recent_min, v_recent_hr
  FROM ludy_messenger.outgoing_webhook_delivery d
  WHERE d.org_id = v_org
    AND d.webhook_id = p_id
    AND d.event_type = 'ping'
    AND d.created_at > v_now - interval '1 hour';

  IF v_recent_min >= 1 OR v_recent_hr >= 10 THEN
    RAISE EXCEPTION 'MESSENGER_OUTGOING_WEBHOOK_PING_RATE_LIMITED' USING ERRCODE = '22023';
  END IF;

  INSERT INTO ludy_messenger.outgoing_webhook_delivery (
    org_id,
    id,
    webhook_id,
    event_type,
    status,
    payload_json,
    created_at
  ) VALUES (
    v_org,
    v_delivery_id,
    p_id,
    'ping',
    'queued',
    pg_catalog.jsonb_build_object(
      'eventId', v_delivery_id::text,
      'eventType', 'ping',
      'occurredAt', v_occurred,
      'orgId', v_org::text,
      'status', 'ok'
    ),
    v_now
  );

  RETURN pg_catalog.jsonb_build_object(
    'deliveryId', v_delivery_id,
    'eventType', 'ping',
    'status', 'queued',
    'createdAt', v_occurred
  );
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.outgoing_webhook_ping(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.outgoing_webhook_ping(uuid) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_messenger.outgoing_webhook_deliveries_list(
  p_webhook_id uuid,
  p_limit integer,
  p_status text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 50), 100));
BEGIN
  PERFORM ludy_messenger.webhook_admin_caller();
  RETURN COALESCE(
    (
      SELECT pg_catalog.jsonb_agg(sub.item ORDER BY sub.created_at DESC, sub.id DESC)
      FROM (
        SELECT
          d.id,
          d.created_at,
          pg_catalog.jsonb_build_object(
            'id', d.id,
            'webhookId', d.webhook_id,
            'channelId', d.channel_id,
            'messageId', d.message_id,
            'eventType', d.event_type,
            'status', d.status,
            'attempts', d.attempts,
            'lastCode', d.last_code,
            'handedAt', CASE WHEN d.handed_at IS NULL THEN NULL ELSE pg_catalog.to_char(d.handed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
            'sentAt', CASE WHEN d.sent_at IS NULL THEN NULL ELSE pg_catalog.to_char(d.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
            'createdAt', pg_catalog.to_char(d.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ) AS item
        FROM ludy_messenger.outgoing_webhook_delivery d
        WHERE d.org_id = v_org
          AND (p_webhook_id IS NULL OR d.webhook_id = p_webhook_id)
          AND (p_status IS NULL OR d.status = p_status)
        ORDER BY d.created_at DESC, d.id DESC
        LIMIT v_limit
      ) sub
    ),
    '[]'::jsonb
  );
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.outgoing_webhook_deliveries_list(uuid, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.outgoing_webhook_deliveries_list(uuid, integer, text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_messenger.outgoing_webhook_enqueue_event(
  p_event_type text,
  p_channel_id uuid,
  p_message_id uuid,
  p_sender_kind text,
  p_app_name text,
  p_has_card boolean,
  p_occurred_at timestamptz
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_kind text;
  v_occurred text := pg_catalog.to_char(COALESCE(p_occurred_at, pg_catalog.now()) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_hook record;
  v_delivery_id uuid;
  v_count integer := 0;
  v_payload jsonb;
BEGIN
  IF v_org IS NULL OR p_channel_id IS NULL THEN
    RETURN 0;
  END IF;
  IF NOT ludy_kernel.org_app_on(v_org, 'messenger') THEN
    RETURN 0;
  END IF;

  SELECT c.kind INTO v_kind
  FROM ludy_messenger.channel c
  WHERE c.org_id = v_org AND c.id = p_channel_id;
  IF v_kind IS NULL OR v_kind = 'dm' THEN
    RETURN 0;
  END IF;

  FOR v_hook IN
    SELECT w.id
    FROM ludy_messenger.outgoing_webhook w
    WHERE w.org_id = v_org
      AND w.enabled = true
      AND p_event_type = ANY(w.events)
      AND (
        w.channel_id = p_channel_id
        OR (w.channel_id IS NULL AND v_kind = 'public')
      )
  LOOP
    v_delivery_id := ludy_kernel.uuid_v7();
    v_payload := pg_catalog.jsonb_build_object(
      'eventId', v_delivery_id::text,
      'eventType', p_event_type,
      'occurredAt', v_occurred,
      'orgId', v_org::text,
      'status', 'created',
      'channelId', p_channel_id::text
    );
    IF p_message_id IS NOT NULL THEN
      v_payload := v_payload || pg_catalog.jsonb_build_object('messageId', p_message_id::text);
    END IF;
    IF p_sender_kind IS NOT NULL THEN
      v_payload := v_payload || pg_catalog.jsonb_build_object('senderKind', p_sender_kind);
    END IF;
    IF p_app_name IS NOT NULL THEN
      v_payload := v_payload || pg_catalog.jsonb_build_object('appName', p_app_name);
    END IF;
    IF p_has_card IS NOT NULL THEN
      v_payload := v_payload || pg_catalog.jsonb_build_object('hasCard', p_has_card);
    END IF;

    INSERT INTO ludy_messenger.outgoing_webhook_delivery (
      org_id,
      id,
      webhook_id,
      channel_id,
      message_id,
      event_type,
      status,
      payload_json
    ) VALUES (
      v_org,
      v_delivery_id,
      v_hook.id,
      p_channel_id,
      p_message_id,
      p_event_type,
      'queued',
      v_payload
    );
    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.outgoing_webhook_enqueue_event(text, uuid, uuid, text, text, boolean, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.outgoing_webhook_enqueue_event(text, uuid, uuid, text, text, boolean, timestamptz) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 8. Worker-only Outgoing Webhook Delivery Lifecycle Definers (ludy_worker only)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_messenger.outgoing_webhook_open(p_limit integer)
RETURNS TABLE(org_id uuid, id uuid, kind text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT
    d.org_id,
    d.id,
    CASE
      WHEN d.created_at < pg_catalog.now() - interval '8 hours' THEN 'expire'
      ELSE 'send'
    END AS kind
  FROM ludy_messenger.outgoing_webhook_delivery d
  WHERE d.status = 'queued'
    AND (
      d.created_at < pg_catalog.now() - interval '8 hours'
      OR d.handed_at IS NULL
      OR d.handed_at < pg_catalog.now() - interval '10 minutes'
    )
  ORDER BY d.created_at ASC, d.id ASC
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 500));
$$;
REVOKE ALL ON FUNCTION ludy_messenger.outgoing_webhook_open(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.outgoing_webhook_open(integer) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_messenger.outgoing_webhook_queued(p_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_messenger.webhook_system_org();
  v_updated integer;
BEGIN
  UPDATE ludy_messenger.outgoing_webhook_delivery
     SET handed_at = pg_catalog.now()
   WHERE org_id = v_org
     AND id = p_id
     AND status = 'queued';
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.outgoing_webhook_queued(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.outgoing_webhook_queued(uuid) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_messenger.outgoing_webhook_delivery_get(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_messenger.webhook_system_org();
  v_row ludy_messenger.outgoing_webhook_delivery;
BEGIN
  SELECT * INTO v_row
  FROM ludy_messenger.outgoing_webhook_delivery d
  WHERE d.org_id = v_org AND d.id = p_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  RETURN pg_catalog.jsonb_build_object(
    'id', v_row.id,
    'webhookId', v_row.webhook_id,
    'channelId', v_row.channel_id,
    'messageId', v_row.message_id,
    'eventType', v_row.event_type,
    'status', v_row.status,
    'payload', v_row.payload_json
  );
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.outgoing_webhook_delivery_get(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.outgoing_webhook_delivery_get(uuid) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_messenger.outgoing_webhook_target_get(p_webhook_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_messenger.webhook_system_org();
  v_now timestamptz := pg_catalog.now();
  v_row ludy_messenger.outgoing_webhook;
BEGIN
  SELECT w.* INTO v_row
  FROM ludy_messenger.outgoing_webhook w
  JOIN ludy_kernel.tenant t ON t.org_id = w.org_id AND t.status = 'active'
  WHERE w.org_id = v_org
    AND w.id = p_webhook_id
    AND w.enabled = true
    AND ludy_kernel.org_app_on(v_org, 'messenger');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  RETURN pg_catalog.jsonb_build_object(
    'id', v_row.id,
    'url', v_row.url,
    'sealed', pg_catalog.jsonb_build_object('keyId', v_row.key_id, 'envelope', v_row.secret_envelope),
    'previous', CASE
      WHEN v_row.previous_key_id IS NOT NULL
       AND v_row.previous_secret_envelope IS NOT NULL
       AND v_row.previous_expires_at IS NOT NULL
       AND v_row.previous_expires_at > v_now
      THEN pg_catalog.jsonb_build_object('keyId', v_row.previous_key_id, 'envelope', v_row.previous_secret_envelope)
      ELSE NULL
    END
  );
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.outgoing_webhook_target_get(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.outgoing_webhook_target_get(uuid) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_messenger.outgoing_webhook_record(
  p_id uuid,
  p_outcome text,
  p_code smallint
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_messenger.webhook_system_org();
  v_now timestamptz := pg_catalog.now();
  v_webhook_id uuid;
  v_failing_since timestamptz;
BEGIN
  SELECT d.webhook_id INTO v_webhook_id
  FROM ludy_messenger.outgoing_webhook_delivery d
  WHERE d.org_id = v_org AND d.id = p_id AND d.status = 'queued'
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF p_outcome = 'sent' THEN
    UPDATE ludy_messenger.outgoing_webhook_delivery
       SET status = 'sent',
           attempts = attempts + 1,
           last_code = p_code,
           sent_at = v_now,
           payload_json = NULL
     WHERE org_id = v_org AND id = p_id;

    UPDATE ludy_messenger.outgoing_webhook
       SET consecutive_failures = 0,
           failing_since = NULL,
           paused_reason = NULL,
           last_delivery_at = v_now,
           last_status = 'sent',
           updated_at = v_now
     WHERE org_id = v_org AND id = v_webhook_id;
    RETURN true;
  END IF;

  IF p_outcome = 'retry' THEN
    UPDATE ludy_messenger.outgoing_webhook_delivery
       SET attempts = attempts + 1,
           last_code = p_code
     WHERE org_id = v_org AND id = p_id;
    RETURN true;
  END IF;

  IF p_outcome = 'dropped' THEN
    UPDATE ludy_messenger.outgoing_webhook_delivery
       SET status = 'dropped',
           payload_json = NULL
     WHERE org_id = v_org AND id = p_id;
    RETURN true;
  END IF;

  -- failed or expired
  UPDATE ludy_messenger.outgoing_webhook_delivery
     SET status = 'failed',
         attempts = attempts + CASE WHEN p_outcome = 'failed' THEN 1 ELSE 0 END,
         last_code = COALESCE(p_code, last_code),
         payload_json = NULL
   WHERE org_id = v_org AND id = p_id;

  SELECT COALESCE(w.failing_since, v_now) INTO v_failing_since
  FROM ludy_messenger.outgoing_webhook w
  WHERE w.org_id = v_org AND w.id = v_webhook_id
  FOR UPDATE;

  UPDATE ludy_messenger.outgoing_webhook
     SET consecutive_failures = consecutive_failures + 1,
         failing_since = v_failing_since,
         last_delivery_at = v_now,
         last_status = 'failed',
         enabled = CASE WHEN v_failing_since <= v_now - interval '7 days' THEN false ELSE enabled END,
         paused_reason = CASE WHEN v_failing_since <= v_now - interval '7 days' THEN 'failing' ELSE paused_reason END,
         updated_at = v_now
   WHERE org_id = v_org AND id = v_webhook_id;

  RETURN true;
END $$;
REVOKE ALL ON FUNCTION ludy_messenger.outgoing_webhook_record(uuid, text, smallint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_messenger.outgoing_webhook_record(uuid, text, smallint) TO ludy_worker;

-- ---------------------------------------------------------------------------
-- 9. pg-boss queues for Messenger outbound webhooks
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #11757 register pg-boss queue messenger-hook-deliver for Messenger outbound webhook delivery
SELECT ludy_jobs.create_queue('messenger-hook-deliver', '{"policy":"stately","deadLetter":"kernel-job.dlq"}'::jsonb);
-- migration-lint: cross-module #11757 register pg-boss queue messenger-hook-sweep for Messenger outbound webhook sweep
SELECT ludy_jobs.create_queue('messenger-hook-sweep', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
