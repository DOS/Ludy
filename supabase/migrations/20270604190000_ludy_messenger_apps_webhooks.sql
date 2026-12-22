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
     OR (NEW.app_card IS DISTINCT FROM OLD.app_card AND NOT (NEW.deleted_at IS NOT NULL AND NEW.app_card IS NULL))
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
CREATE INDEX IF NOT EXISTS outgoing_webhook_delivery_org_created_idx
  ON ludy_messenger.outgoing_webhook_delivery (org_id, created_at DESC, id DESC);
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
      AND ludy_kernel.org_app_on(w.org_id, 'messenger')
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

  IF NOT FOUND THEN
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
    RETURN;
  END IF;

  UPDATE ludy_messenger.incoming_webhook w
     SET last_used_at = v_now,
         message_count = w.message_count + 1,
         updated_at = v_now
   WHERE w.org_id = p_org_id
     AND w.id = p_webhook_id;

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
        AND ludy_messenger.can_access_channel(v_org, w.channel_id)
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
    AND c.archived_at IS NULL
    AND ludy_messenger.can_access_channel(v_org, c.id);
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
  WHERE w.org_id = v_org
    AND w.id = p_id
    AND ludy_messenger.can_access_channel(v_org, w.channel_id)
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

  UPDATE ludy_messenger.incoming_webhook w
     SET enabled = false,
         revoked_at = COALESCE(w.revoked_at, v_now),
         previous_token_sha256 = NULL,
         previous_expires_at = NULL,
         updated_at = v_now
   WHERE w.org_id = v_org
     AND w.id = p_id
     AND ludy_messenger.can_access_channel(v_org, w.channel_id)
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
        AND (w.channel_id IS NULL OR ludy_messenger.can_access_channel(v_org, w.channel_id))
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
    WHERE c.org_id = v_org
      AND c.id = p_channel_id
      AND c.archived_at IS NULL
      AND ludy_messenger.can_access_channel(v_org, c.id);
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
    UPDATE ludy_messenger.outgoing_webhook w
       SET name = p_name,
           url = p_url,
           events = p_events,
           enabled = p_enabled,
           paused_reason = CASE WHEN p_enabled THEN NULL ELSE w.paused_reason END,
           failing_since = CASE WHEN p_enabled THEN NULL ELSE w.failing_since END,
           consecutive_failures = CASE WHEN p_enabled THEN 0 ELSE w.consecutive_failures END,
           updated_at = v_now
     WHERE w.org_id = v_org
       AND w.id = p_id
       AND (w.channel_id IS NULL OR ludy_messenger.can_access_channel(v_org, w.channel_id))
    RETURNING * INTO v_row;
  EXCEPTION WHEN check_violation THEN
    RAISE EXCEPTION 'MESSENGER_OUTGOING_WEBHOOK_INVALID' USING ERRCODE = '22023';
  END;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MESSENGER_OUTGOING_WEBHOOK_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  -- Drop stale queued deliveries if disabled, or for events no longer subscribed.
  IF NOT p_enabled THEN
    UPDATE ludy_messenger.outgoing_webhook_delivery
       SET status = 'dropped',
           payload_json = NULL
     WHERE org_id = v_org
       AND webhook_id = p_id
       AND status = 'queued';
  ELSE
    UPDATE ludy_messenger.outgoing_webhook_delivery
       SET status = 'dropped',
           payload_json = NULL
     WHERE org_id = v_org
       AND webhook_id = p_id
       AND status = 'queued'
       AND event_type <> 'ping'
       AND NOT (event_type = ANY(p_events));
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

  UPDATE ludy_messenger.outgoing_webhook w
     SET previous_key_id = w.key_id,
         previous_secret_envelope = w.secret_envelope,
         previous_expires_at = v_now + interval '24 hours',
         key_id = p_key_id,
         secret_envelope = p_secret_envelope,
         secret_hint = p_secret_hint,
         updated_at = v_now
   WHERE w.org_id = v_org
     AND w.id = p_id
     AND (w.channel_id IS NULL OR ludy_messenger.can_access_channel(v_org, w.channel_id))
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

  DELETE FROM ludy_messenger.outgoing_webhook w
   WHERE w.org_id = v_org
     AND w.id = p_id
     AND (w.channel_id IS NULL OR ludy_messenger.can_access_channel(v_org, w.channel_id));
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
  WHERE w.org_id = v_org
    AND w.id = p_id
    AND (w.channel_id IS NULL OR ludy_messenger.can_access_channel(v_org, w.channel_id))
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
        JOIN ludy_messenger.outgoing_webhook w ON w.org_id = d.org_id AND w.id = d.webhook_id
        WHERE d.org_id = v_org
          AND (p_webhook_id IS NULL OR d.webhook_id = p_webhook_id)
          AND (p_status IS NULL OR d.status = p_status)
          AND (w.channel_id IS NULL OR ludy_messenger.can_access_channel(v_org, w.channel_id))
          AND (d.channel_id IS NULL OR ludy_messenger.can_access_channel(v_org, d.channel_id))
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
  IF ludy_kernel.ctx_actor_type() NOT IN ('user', 'system') THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF ludy_kernel.ctx_actor_type() = 'user' THEN
    IF ludy_kernel.ctx_user_id() IS NULL OR NOT ludy_messenger.can_access_channel(v_org, p_channel_id) THEN
      RAISE EXCEPTION 'MESSENGER_WEBHOOK_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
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
      OR (
        ludy_kernel.org_app_on(d.org_id, 'messenger')
        AND (
          d.handed_at IS NULL
          OR (d.attempts = 0 AND d.handed_at <= pg_catalog.clock_timestamp() - interval '3 minutes')
        )
      )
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
  v_updated integer;
BEGIN
  -- Lockless lookup of parent webhook_id, then lock parent outgoing_webhook BEFORE delivery
  -- to match outgoing_webhook_update / outgoing_webhook_delete lock order and prevent 40P01 deadlocks.
  SELECT d.webhook_id INTO v_webhook_id
  FROM ludy_messenger.outgoing_webhook_delivery d
  WHERE d.org_id = v_org AND d.id = p_id AND d.status = 'queued';
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT COALESCE(w.failing_since, v_now) INTO v_failing_since
  FROM ludy_messenger.outgoing_webhook w
  WHERE w.org_id = v_org AND w.id = v_webhook_id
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
     WHERE org_id = v_org AND id = p_id AND status = 'queued';
    GET DIAGNOSTICS v_updated = ROW_COUNT;
    IF v_updated = 0 THEN
      RETURN false;
    END IF;

    UPDATE ludy_messenger.outgoing_webhook
       SET consecutive_failures = 0,
           failing_since = NULL,
           paused_reason = NULL,
           last_delivery_at = v_now,
           last_status = 'sent',
           updated_at = v_now
     WHERE org_id = v_org AND id = v_webhook_id;

    DELETE FROM ludy_messenger.outgoing_webhook_delivery
     WHERE org_id = v_org
       AND status <> 'queued'
       AND created_at < v_now - interval '30 days';
    RETURN true;
  END IF;

  IF p_outcome = 'retry' THEN
    UPDATE ludy_messenger.outgoing_webhook_delivery
       SET attempts = attempts + 1,
           last_code = p_code
     WHERE org_id = v_org AND id = p_id AND status = 'queued';
    GET DIAGNOSTICS v_updated = ROW_COUNT;
    RETURN v_updated > 0;
  END IF;

  IF p_outcome = 'dropped' THEN
    UPDATE ludy_messenger.outgoing_webhook_delivery
       SET status = 'dropped',
           payload_json = NULL
     WHERE org_id = v_org AND id = p_id AND status = 'queued';
    GET DIAGNOSTICS v_updated = ROW_COUNT;
    RETURN v_updated > 0;
  END IF;

  -- failed or expired: only real delivery failures ('failed') increment receiver circuit-breaker counters.
  UPDATE ludy_messenger.outgoing_webhook_delivery
     SET status = 'failed',
         attempts = attempts + CASE WHEN p_outcome = 'failed' THEN 1 ELSE 0 END,
         last_code = COALESCE(p_code, last_code),
         payload_json = NULL
   WHERE org_id = v_org AND id = p_id AND status = 'queued';
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = 0 THEN
    RETURN false;
  END IF;

  IF p_outcome = 'failed' THEN
    UPDATE ludy_messenger.outgoing_webhook
       SET consecutive_failures = consecutive_failures + 1,
           failing_since = v_failing_since,
           last_delivery_at = v_now,
           last_status = 'failed',
           enabled = CASE WHEN v_failing_since <= v_now - interval '7 days' THEN false ELSE enabled END,
           paused_reason = CASE WHEN v_failing_since <= v_now - interval '7 days' THEN 'failing' ELSE paused_reason END,
           updated_at = v_now
     WHERE org_id = v_org AND id = v_webhook_id;
  END IF;

  DELETE FROM ludy_messenger.outgoing_webhook_delivery
   WHERE org_id = v_org
     AND status <> 'queued'
     AND created_at < v_now - interval '30 days';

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

-- ---------------------------------------------------------------------------
-- 10. ludy_kernel.org_purge(integer) restatement (#11757)
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #11757 org_purge restates the full cross-module table list from 20270604160000_ludy_kernel_partner_connect.sql to delete ludy_messenger webhook tables before ludy_messenger.channel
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
    'ludy_messenger.outgoing_webhook_delivery', 'ludy_messenger.outgoing_webhook', 'ludy_messenger.incoming_webhook', 'ludy_messenger.read_cursor', 'ludy_messenger.message_reaction', 'ludy_messenger.message', 'ludy_messenger.channel_member', 'ludy_messenger.channel',
    'ludy_analytics.anomaly_alert', 'ludy_analytics.query_usage_daily', 'ludy_analytics.saved_view', 'ludy_analytics.cohort_retention_daily', 'ludy_analytics.metric_daily', 'ludy_analytics.data_source',
    'ludy_kernel.contact_point',
    'ludy_kernel.api_key',
    'ludy_sign.api_key',
    'ludy_sign.playbook_check', 'ludy_sign.playbook_rule',
    'ludy_sign.webhook_delivery', 'ludy_sign.webhook',
    'ludy_sign.brand_settings', 'ludy_sign.reminder_settings', 'ludy_sign.messaging_delivery', 'ludy_sign.messaging_settings', 'ludy_sign.org_seal_config', 'ludy_sign.member_signature', 'ludy_sign.org_stamp',
    'ludy_sign.kyc_check',
    'ludy_sign.envelope_obligation',
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_catalog_source', 'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_anchor_receipt', 'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer_page_view', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope',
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
    'ludy_projects.project_cash_advance_settlement', 'ludy_projects.project_cash_advance', 'ludy_projects.project_material_return', 'ludy_projects.project_material_issue',
    'ludy_projects.project_work_order_attachment', 'ludy_projects.project_work_order_submission', 'ludy_projects.project_work_order',
    'ludy_projects.project_expense',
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

-- migration-lint: cross-module #11757 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #11757 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #11757 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #11757 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;

-- Restate ludy_kernel.health(integer) so 'messenger' joins the optional modules whose queues can drop out of job age (#1877, #11757).
-- migration-lint: cross-module #11757 adds 'messenger' to optional module list in ludy_kernel.health
CREATE OR REPLACE FUNCTION ludy_kernel.health(p_dead_letter_window_seconds integer DEFAULT 3600)
 RETURNS TABLE(checked_at timestamp with time zone, outbox_pending integer, outbox_oldest_age_seconds double precision, inbound_pending integer, inbound_oldest_age_seconds double precision, jobs_schema_present boolean, jobs_queued integer, job_oldest_queued_age_seconds double precision, dead_letter_count integer, worker_heartbeat_age_seconds double precision)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_window interval := pg_catalog.make_interval(secs => LEAST(GREATEST(COALESCE(p_dead_letter_window_seconds, 3600), 60), 604800));
  v_worked text[];
  v_expected text[] := pg_catalog.string_to_array(
    COALESCE(pg_catalog.current_setting('ludy.prober_modules', true), ''),
    ','
  );
BEGIN
  checked_at := pg_catalog.now();

  SELECT pg_catalog.count(*)::int INTO outbox_pending
  FROM (SELECT 1 FROM ludy_kernel.outbox_pending LIMIT 10000) s;
  SELECT GREATEST(EXTRACT(EPOCH FROM checked_at - p.enqueued_at)::double precision, 0) INTO outbox_oldest_age_seconds
  FROM ludy_kernel.outbox_pending p
  ORDER BY p.seq LIMIT 1;

  SELECT pg_catalog.count(*)::int INTO inbound_pending
  FROM (SELECT 1 FROM ludy_kernel.inbound_pending LIMIT 10000) s;
  SELECT EXTRACT(EPOCH FROM checked_at - i.received_at)::double precision INTO inbound_oldest_age_seconds
  FROM ludy_kernel.inbound_pending i ORDER BY i.seq LIMIT 1;

  IF NOT EXISTS (SELECT 1 FROM ludy_kernel.worker_heartbeat h WHERE h.beat_at > checked_at - interval '1 hour' AND h.modules IS NULL) THEN
    SELECT pg_catalog.array_agg(DISTINCT m) INTO v_worked
    FROM ludy_kernel.worker_heartbeat h, pg_catalog.unnest(h.modules) m
    WHERE h.beat_at > checked_at - interval '7 days';
  END IF;

  jobs_schema_present := pg_catalog.to_regclass('ludy_jobs.job') IS NOT NULL;
  IF jobs_schema_present THEN
    SELECT pg_catalog.count(*)::int, EXTRACT(EPOCH FROM checked_at - pg_catalog.min(q.start_after))::double precision
    INTO jobs_queued, job_oldest_queued_age_seconds
    FROM (
      SELECT j.start_after FROM ludy_jobs.job j
      WHERE j.state IN ('created', 'retry') AND j.start_after <= checked_at
        AND (v_worked IS NULL OR pg_catalog.split_part(j.name, '-', 1) <> ALL (ARRAY['finance', 'social', 'ads', 'crm', 'notes', 'meetings', 'sign', 'hr', 'projects', 'email', 'messenger'])
             OR pg_catalog.split_part(j.name, '-', 1) = ANY (v_worked)
             OR pg_catalog.split_part(j.name, '-', 1) = ANY (v_expected))
      ORDER BY j.start_after LIMIT 10000
    ) q;
    SELECT pg_catalog.count(*)::int INTO dead_letter_count
    FROM (
      SELECT 1 FROM ludy_jobs.job j
      WHERE j.state = 'failed' AND COALESCE(j.completed_on, j.created_on) > checked_at - v_window
      LIMIT 10000
    ) d;
  END IF;

  SELECT EXTRACT(EPOCH FROM checked_at - pg_catalog.max(h.beat_at))::double precision INTO worker_heartbeat_age_seconds
  FROM ludy_kernel.worker_heartbeat h;

  RETURN NEXT;
END $$;
-- migration-lint: cross-module #11757 keeps prober-only execute privileges on ludy_kernel.health
REVOKE ALL ON FUNCTION ludy_kernel.health(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #11757 revokes ludy_kernel.health from non-prober roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.health(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #11757 grants execute on ludy_kernel.health to ludy_prober
GRANT EXECUTE ON FUNCTION ludy_kernel.health(integer) TO ludy_prober;
