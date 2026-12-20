-- SPDX-License-Identifier: AGPL-3.0-only
-- External Email API v1.1 Slice 3 (#10370):
--   1. Definer-only MACHINERY tables ludy_email.webhook_endpoint and ludy_email.webhook_delivery
--      (RLS enabled, zero login-role table grants, agent_write_guard_install, broker-sealed
--      HMAC secrets in text secret_envelope with 24-hour dual-secret rotation grace period,
--      strict PII-minimal payload_json CHECK constraint excluding email addresses, subjects,
--      and bodies, and 7-day consecutive-failure circuit breaker).
--   2. SECURITY DEFINER management (8 ludy_app-executable definers) and worker delivery
--      (5 ludy_worker-only definers) functions enforcing owner/admin RBAC, strict
--      mail_message.source = 'email.api_v1' isolation for delivery/bounce/complaint events,
--      and contact_is_api_managed() isolation for email.unsubscribed events.
--   3. Restate ludy_email.unsubscribe_apply and ludy_email.api_v1_subscription_record to
--      enqueue email.unsubscribed atomically on actual transitions to 'unsubscribed'.
--   4. Create pg-boss queues email-hook-deliver (stately) and email-hook-sweep (standard).
--   5. Restate ludy_kernel.org_purge(integer) to delete ludy_email.webhook_delivery and
--      ludy_email.webhook_endpoint before ludy_kernel.contact_point and mail_message.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Strict PII-minimal JSON payload validator
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.webhook_payload_ok(
  p_payload jsonb,
  p_id uuid,
  p_org uuid,
  p_event_type text,
  p_message_id uuid,
  p_contact_point_id uuid,
  p_status text
) RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c_instant constant text := '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z$';
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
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
      'messageId',
      'bounceType',
      'contactId',
      'topicId'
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

  IF p_event_type = 'ping' THEN
    IF p_message_id IS NOT NULL
       OR p_contact_point_id IS NOT NULL
       OR p_payload ->> 'status' <> 'ok'
       OR (p_payload ?| ARRAY['messageId', 'bounceType', 'contactId', 'topicId']) THEN
      RETURN false;
    END IF;
    RETURN true;
  END IF;

  IF p_event_type IN ('email.delivered', 'email.bounced', 'email.complained') THEN
    IF p_message_id IS NULL OR p_contact_point_id IS NOT NULL THEN
      RETURN false;
    END IF;
    IF NOT (p_payload ? 'messageId')
       OR pg_catalog.jsonb_typeof(p_payload -> 'messageId') <> 'string'
       OR p_payload ->> 'messageId' <> p_message_id::text
       OR (p_payload ?| ARRAY['contactId', 'topicId']) THEN
      RETURN false;
    END IF;
    IF p_event_type = 'email.delivered' THEN
      IF p_payload ->> 'status' <> 'delivered' OR (p_payload ? 'bounceType') THEN
        RETURN false;
      END IF;
    ELSIF p_event_type = 'email.bounced' THEN
      IF p_payload ->> 'status' <> 'bounced' THEN
        RETURN false;
      END IF;
      IF (p_payload ? 'bounceType')
         AND (pg_catalog.jsonb_typeof(p_payload -> 'bounceType') <> 'string'
              OR (p_payload ->> 'bounceType') NOT IN ('hard', 'soft')) THEN
        RETURN false;
      END IF;
    ELSIF p_event_type = 'email.complained' THEN
      IF p_payload ->> 'status' <> 'complained' OR (p_payload ? 'bounceType') THEN
        RETURN false;
      END IF;
    END IF;
    RETURN true;
  END IF;

  IF p_event_type = 'email.unsubscribed' THEN
    IF p_message_id IS NOT NULL OR p_contact_point_id IS NULL THEN
      RETURN false;
    END IF;
    IF p_payload ->> 'status' <> 'unsubscribed'
       OR NOT (p_payload ? 'contactId')
       OR pg_catalog.jsonb_typeof(p_payload -> 'contactId') <> 'string'
       OR p_payload ->> 'contactId' <> p_contact_point_id::text
       OR (p_payload ?| ARRAY['messageId', 'bounceType']) THEN
      RETURN false;
    END IF;
    IF (p_payload ? 'topicId')
       AND (pg_catalog.jsonb_typeof(p_payload -> 'topicId') <> 'string'
            OR (p_payload ->> 'topicId') !~ c_uuid) THEN
      RETURN false;
    END IF;
    RETURN true;
  END IF;

  RETURN false;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Definer-only MACHINERY tables: ludy_email.webhook_endpoint & webhook_delivery
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_email.webhook_endpoint (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  url text NOT NULL CHECK (
    pg_catalog.char_length(url) BETWEEN 12 AND 2048
    AND url ~ '^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:443)?(/[^[:space:]#]*)?$'
    AND url !~ '^https://[0-9.]+(:|/|$)'
  ),
  events text[] NOT NULL CHECK (
    pg_catalog.cardinality(events) >= 1
    AND events <@ ARRAY[
      'email.delivered',
      'email.bounced',
      'email.complained',
      'email.unsubscribed'
    ]::text[]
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
  CONSTRAINT webhook_endpoint_previous_secret_ck CHECK (
    (previous_key_id IS NULL) = (previous_secret_envelope IS NULL)
    AND (previous_key_id IS NULL) = (previous_expires_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS webhook_endpoint_org_created_idx
  ON ludy_email.webhook_endpoint (org_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS webhook_endpoint_created_by_idx
  ON ludy_email.webhook_endpoint (created_by)
  WHERE created_by IS NOT NULL;

ALTER TABLE ludy_email.webhook_endpoint ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS ludy_email.webhook_delivery (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  endpoint_id uuid NOT NULL,
  message_id uuid,
  contact_point_id uuid,
  event_type text NOT NULL CHECK (
    event_type IN (
      'email.delivered',
      'email.bounced',
      'email.complained',
      'email.unsubscribed',
      'ping'
    )
  ),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed', 'dropped')),
  payload_json jsonb,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_code smallint CHECK (last_code IS NULL OR last_code BETWEEN 100 AND 599),
  handed_at timestamptz,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT webhook_delivery_endpoint_fk
    FOREIGN KEY (org_id, endpoint_id) REFERENCES ludy_email.webhook_endpoint (org_id, id) ON DELETE CASCADE,
  CONSTRAINT webhook_delivery_message_fk
    FOREIGN KEY (org_id, message_id) REFERENCES ludy_kernel.mail_message (org_id, id) ON DELETE CASCADE,
  CONSTRAINT webhook_delivery_contact_point_fk
    FOREIGN KEY (org_id, contact_point_id) REFERENCES ludy_kernel.contact_point (org_id, id) ON DELETE CASCADE,
  CONSTRAINT webhook_delivery_target_ck CHECK (
    (event_type = 'ping' AND message_id IS NULL AND contact_point_id IS NULL)
    OR (event_type IN ('email.delivered', 'email.bounced', 'email.complained') AND message_id IS NOT NULL AND contact_point_id IS NULL)
    OR (event_type = 'email.unsubscribed' AND message_id IS NULL AND contact_point_id IS NOT NULL)
  ),
  CONSTRAINT webhook_delivery_payload_ck
    CHECK (ludy_email.webhook_payload_ok(payload_json, id, org_id, event_type, message_id, contact_point_id, status))
);

CREATE INDEX IF NOT EXISTS webhook_delivery_open_idx
  ON ludy_email.webhook_delivery (created_at, id)
  WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS webhook_delivery_endpoint_idx
  ON ludy_email.webhook_delivery (org_id, endpoint_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS webhook_delivery_message_idx
  ON ludy_email.webhook_delivery (org_id, message_id)
  WHERE message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS webhook_delivery_contact_point_idx
  ON ludy_email.webhook_delivery (org_id, contact_point_id)
  WHERE contact_point_id IS NOT NULL;

ALTER TABLE ludy_email.webhook_delivery ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  r record;
BEGIN
  REVOKE ALL ON ludy_email.webhook_endpoint, ludy_email.webhook_delivery
    FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON ludy_email.webhook_endpoint, ludy_email.webhook_delivery FROM %I', r.rolname);
  END LOOP;
END $$;

SELECT ludy_kernel.agent_write_guard_install('ludy_email.webhook_endpoint');
SELECT ludy_kernel.agent_write_guard_install('ludy_email.webhook_delivery');

-- ---------------------------------------------------------------------------
-- 3. Internal helpers for RBAC, isolation, disable cleanup, and JSON shaping
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.webhook_admin_caller()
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
  IF NOT ludy_kernel.org_app_on(v_org, 'email') THEN
    RAISE EXCEPTION 'EMAIL_APP_DISABLED' USING ERRCODE = '42501';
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
    RAISE EXCEPTION 'EMAIL_WEBHOOK_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  RETURN v_user;
END $$;

CREATE OR REPLACE FUNCTION ludy_email.webhook_system_org()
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

CREATE OR REPLACE FUNCTION ludy_email.webhook_standing(p_org uuid, p_endpoint uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM ludy_email.webhook_endpoint w
    JOIN ludy_kernel.tenant t ON t.org_id = w.org_id AND t.status = 'active'
    WHERE w.org_id = p_org
      AND w.id = p_endpoint
      AND w.enabled
      AND ludy_kernel.org_app_on(p_org, 'email')
  )
$$;

CREATE OR REPLACE FUNCTION ludy_email.webhook_drop_queued(p_org uuid, p_endpoint uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_count integer;
BEGIN
  UPDATE ludy_email.webhook_delivery d
  SET status = 'dropped',
      payload_json = NULL
  WHERE d.org_id = p_org
    AND d.status = 'queued'
    AND (p_endpoint IS NULL OR d.endpoint_id = p_endpoint);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;

CREATE OR REPLACE FUNCTION ludy_email.webhook_drop_on_disable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM ludy_email.webhook_drop_queued(NEW.org_id, NEW.id);
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS webhook_drop_on_disable ON ludy_email.webhook_endpoint;
CREATE TRIGGER webhook_drop_on_disable
  AFTER UPDATE OF enabled ON ludy_email.webhook_endpoint
  FOR EACH ROW WHEN (OLD.enabled AND NOT NEW.enabled)
  EXECUTE FUNCTION ludy_email.webhook_drop_on_disable();

CREATE OR REPLACE FUNCTION ludy_email.webhook_row_json(p_row ludy_email.webhook_endpoint)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT pg_catalog.jsonb_build_object(
    'id', p_row.id,
    'url', p_row.url,
    'events', pg_catalog.to_jsonb(p_row.events),
    'enabled', p_row.enabled,
    'secretHint', p_row.secret_hint,
    'previousExpiresAt', CASE
      WHEN p_row.previous_expires_at > pg_catalog.clock_timestamp()
      THEN pg_catalog.to_char(p_row.previous_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ELSE NULL
    END,
    'consecutiveFailures', p_row.consecutive_failures,
    'failingSince', CASE
      WHEN p_row.failing_since IS NOT NULL
      THEN pg_catalog.to_char(p_row.failing_since AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ELSE NULL
    END,
    'pausedReason', p_row.paused_reason,
    'lastDeliveryAt', CASE
      WHEN p_row.last_delivery_at IS NOT NULL
      THEN pg_catalog.to_char(p_row.last_delivery_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ELSE NULL
    END,
    'lastStatus', p_row.last_status,
    'createdBy', p_row.created_by,
    'createdAt', pg_catalog.to_char(p_row.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', pg_catalog.to_char(p_row.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  )
$$;

-- Strict External Email API scope gate for email.unsubscribed events:
-- returns true only if the contact has API-originated consent history or has been mailed via email.api_v1.
CREATE OR REPLACE FUNCTION ludy_email.contact_is_api_managed(
  p_org uuid,
  p_contact_point_id uuid
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_org IS NOT NULL
     AND p_contact_point_id IS NOT NULL
     AND (
       EXISTS (
         SELECT 1
         FROM ludy_email.consent_event ce
         WHERE ce.org_id = p_org
           AND ce.contact_point_id = p_contact_point_id
           AND ce.source = 'api'
       )
       OR EXISTS (
         SELECT 1
         FROM ludy_kernel.contact_point cp
         JOIN ludy_kernel.mail_message m
           ON m.org_id = cp.org_id
          AND m.source = 'email.api_v1'
          AND m.to_hash = ludy_kernel.mail_address_hash(cp.value_norm)
         WHERE cp.org_id = p_org
           AND cp.id = p_contact_point_id
           AND cp.kind = 'email'
           AND cp.value_norm IS NOT NULL
       )
     )
$$;

-- Internal enqueue helper: enforces strict source = 'email.api_v1' isolation for mail events
-- and contact_is_api_managed() isolation for email.unsubscribed events.
CREATE OR REPLACE FUNCTION ludy_email.webhook_enqueue_internal(
  p_org uuid,
  p_event_type text,
  p_message_id uuid DEFAULT NULL,
  p_bounce_type text DEFAULT NULL,
  p_occurred_at timestamptz DEFAULT NULL,
  p_contact_point_id uuid DEFAULT NULL,
  p_topic_id uuid DEFAULT NULL
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', COALESCE(p_occurred_at, pg_catalog.clock_timestamp()));
  v_occurred text := pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_mail_source text;
  v_status text;
  v_bounce text := CASE WHEN p_event_type = 'email.bounced' AND p_bounce_type IN ('hard', 'soft') THEN p_bounce_type ELSE NULL END;
  v_hook record;
  v_id uuid;
  v_payload jsonb;
  v_count integer := 0;
BEGIN
  IF p_org IS NULL OR p_event_type IS NULL THEN
    RETURN 0;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant t
    WHERE t.org_id = p_org AND t.status = 'active'
  ) OR NOT ludy_kernel.org_app_on(p_org, 'email') THEN
    RETURN 0;
  END IF;

  IF p_event_type IN ('email.delivered', 'email.bounced', 'email.complained') THEN
    IF p_message_id IS NULL OR p_contact_point_id IS NOT NULL THEN
      RETURN 0;
    END IF;
    SELECT m.source
    INTO v_mail_source
    FROM ludy_kernel.mail_message m
    WHERE m.org_id = p_org AND m.id = p_message_id;

    -- Strict event isolation: emit only for External Email API v1 sends (never HR/eSign/Finance/auth/meetings/projects/campaigns/DOI).
    IF NOT FOUND OR v_mail_source IS DISTINCT FROM 'email.api_v1' THEN
      RETURN 0;
    END IF;

    v_status := CASE p_event_type
      WHEN 'email.delivered' THEN 'delivered'
      WHEN 'email.bounced' THEN 'bounced'
      WHEN 'email.complained' THEN 'complained'
    END;
  ELSIF p_event_type = 'email.unsubscribed' THEN
    IF p_message_id IS NOT NULL OR p_contact_point_id IS NULL THEN
      RETURN 0;
    END IF;
    IF NOT ludy_email.contact_is_api_managed(p_org, p_contact_point_id) THEN
      RETURN 0;
    END IF;
    v_status := 'unsubscribed';
  ELSE
    RETURN 0;
  END IF;

  FOR v_hook IN
    SELECT w.id
    FROM ludy_email.webhook_endpoint w
    WHERE w.org_id = p_org
      AND w.enabled = true
      AND p_event_type = ANY(w.events)
    ORDER BY w.created_at ASC, w.id ASC
  LOOP
    v_id := ludy_kernel.uuid_v7();
    IF p_event_type = 'email.unsubscribed' THEN
      v_payload := pg_catalog.jsonb_strip_nulls(
        pg_catalog.jsonb_build_object(
          'eventId', v_id::text,
          'eventType', p_event_type,
          'occurredAt', v_occurred,
          'orgId', p_org::text,
          'status', v_status,
          'contactId', p_contact_point_id::text,
          'topicId', CASE WHEN p_topic_id IS NOT NULL THEN p_topic_id::text ELSE NULL END
        )
      );
    ELSE
      v_payload := pg_catalog.jsonb_strip_nulls(
        pg_catalog.jsonb_build_object(
          'eventId', v_id::text,
          'eventType', p_event_type,
          'occurredAt', v_occurred,
          'orgId', p_org::text,
          'status', v_status,
          'messageId', p_message_id::text,
          'bounceType', v_bounce
        )
      );
    END IF;

    INSERT INTO ludy_email.webhook_delivery (
      org_id, id, endpoint_id, message_id, contact_point_id, event_type, status, payload_json, created_at
    )
    VALUES (
      p_org,
      v_id,
      v_hook.id,
      CASE WHEN p_event_type = 'email.unsubscribed' THEN NULL ELSE p_message_id END,
      CASE WHEN p_event_type = 'email.unsubscribed' THEN p_contact_point_id ELSE NULL END,
      p_event_type,
      'queued',
      v_payload,
      pg_catalog.clock_timestamp()
    );
    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Eight ludy_app-executable SECURITY DEFINER functions (matching Step 0)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.webhook_list()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_out jsonb;
BEGIN
  PERFORM ludy_email.webhook_admin_caller();
  SELECT COALESCE(
    pg_catalog.jsonb_agg(ludy_email.webhook_row_json(w) ORDER BY w.created_at DESC, w.id DESC),
    '[]'::jsonb
  )
  INTO v_out
  FROM ludy_email.webhook_endpoint w
  WHERE w.org_id = v_org;
  RETURN v_out;
END $$;

CREATE OR REPLACE FUNCTION ludy_email.webhook_deliveries_list(
  p_endpoint_id uuid DEFAULT NULL,
  p_limit integer DEFAULT 50
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_cap integer := GREATEST(1, LEAST(COALESCE(p_limit, 50), 100));
  v_out jsonb;
BEGIN
  PERFORM ludy_email.webhook_admin_caller();
  IF p_endpoint_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM ludy_email.webhook_endpoint w WHERE w.org_id = v_org AND w.id = p_endpoint_id
  ) THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_NOT_FOUND' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', q.id,
        'endpointId', q.endpoint_id,
        'messageId', q.message_id,
        'contactPointId', q.contact_point_id,
        'eventType', q.event_type,
        'status', q.status,
        'attempts', q.attempts,
        'lastCode', q.last_code,
        'handedAt', CASE WHEN q.handed_at IS NOT NULL THEN pg_catalog.to_char(q.handed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END,
        'sentAt', CASE WHEN q.sent_at IS NOT NULL THEN pg_catalog.to_char(q.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END,
        'createdAt', pg_catalog.to_char(q.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'payload', q.payload_json
      )
      ORDER BY q.created_at DESC, q.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_out
  FROM (
    SELECT d.*
    FROM ludy_email.webhook_delivery d
    WHERE d.org_id = v_org
      AND (p_endpoint_id IS NULL OR d.endpoint_id = p_endpoint_id)
    ORDER BY d.created_at DESC, d.id DESC
    LIMIT v_cap
  ) q;

  RETURN v_out;
END $$;

CREATE OR REPLACE FUNCTION ludy_email.webhook_create(
  p_id uuid,
  p_url text,
  p_events text[],
  p_enabled boolean,
  p_key_id text,
  p_secret_envelope text,
  p_secret_hint text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_events text[];
  v_count integer;
  v_row ludy_email.webhook_endpoint;
BEGIN
  v_user := ludy_email.webhook_admin_caller();

  IF p_url IS NULL
     OR pg_catalog.char_length(p_url) NOT BETWEEN 12 AND 2048
     OR p_url !~ '^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:443)?(/[^[:space:]#]*)?$'
     OR p_url ~ '^https://[0-9.]+(:|/|$)'
     OR p_events IS NULL
     OR pg_catalog.cardinality(p_events) < 1
     OR NOT (p_events <@ ARRAY[
       'email.delivered',
       'email.bounced',
       'email.complained',
       'email.unsubscribed'
     ]::text[])
     OR p_enabled IS NULL
     OR p_key_id IS NULL OR pg_catalog.length(p_key_id) NOT BETWEEN 1 AND 128
     OR p_secret_envelope IS NULL OR pg_catalog.length(p_secret_envelope) NOT BETWEEN 16 AND 16384
     OR p_secret_hint IS NULL OR p_secret_hint !~ '^whk_[0-9a-f]{8}$' THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_INVALID' USING ERRCODE = '22023';
  END IF;

  SELECT ARRAY(SELECT DISTINCT e FROM pg_catalog.unnest(p_events) AS e ORDER BY e)
  INTO v_events;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('email.webhook.create:' || v_org::text, 0));

  SELECT pg_catalog.count(*)::int
  INTO v_count
  FROM ludy_email.webhook_endpoint w
  WHERE w.org_id = v_org;

  IF v_count >= 10 THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOKS_MAX' USING ERRCODE = '22023';
  END IF;

  INSERT INTO ludy_email.webhook_endpoint (
    org_id, id, url, events, enabled, key_id, secret_envelope, secret_hint, created_by, created_at, updated_at
  )
  VALUES (
    v_org,
    COALESCE(p_id, ludy_kernel.uuid_v7()),
    p_url,
    v_events,
    p_enabled,
    p_key_id,
    p_secret_envelope,
    p_secret_hint,
    v_user,
    v_now,
    v_now
  )
  RETURNING * INTO v_row;

  RETURN ludy_email.webhook_row_json(v_row);
END $$;

CREATE OR REPLACE FUNCTION ludy_email.webhook_update(
  p_endpoint_id uuid,
  p_url text,
  p_events text[],
  p_enabled boolean
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_events text[];
  v_old ludy_email.webhook_endpoint;
  v_row ludy_email.webhook_endpoint;
BEGIN
  PERFORM ludy_email.webhook_admin_caller();

  IF p_endpoint_id IS NULL
     OR p_url IS NULL
     OR pg_catalog.char_length(p_url) NOT BETWEEN 12 AND 2048
     OR p_url !~ '^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:443)?(/[^[:space:]#]*)?$'
     OR p_url ~ '^https://[0-9.]+(:|/|$)'
     OR p_events IS NULL
     OR pg_catalog.cardinality(p_events) < 1
     OR NOT (p_events <@ ARRAY[
       'email.delivered',
       'email.bounced',
       'email.complained',
       'email.unsubscribed'
     ]::text[])
     OR p_enabled IS NULL THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_INVALID' USING ERRCODE = '22023';
  END IF;

  SELECT ARRAY(SELECT DISTINCT e FROM pg_catalog.unnest(p_events) AS e ORDER BY e)
  INTO v_events;

  SELECT w.*
  INTO v_old
  FROM ludy_email.webhook_endpoint w
  WHERE w.org_id = v_org AND w.id = p_endpoint_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_NOT_FOUND' USING ERRCODE = '22023';
  END IF;

  IF v_old.url IS DISTINCT FROM p_url OR NOT p_enabled THEN
    PERFORM ludy_email.webhook_drop_queued(v_org, v_old.id);
  ELSIF NOT (v_old.events <@ v_events) THEN
    UPDATE ludy_email.webhook_delivery d
    SET status = 'dropped',
        payload_json = NULL
    WHERE d.org_id = v_org
      AND d.endpoint_id = v_old.id
      AND d.status = 'queued'
      AND d.event_type <> 'ping'
      AND NOT (d.event_type = ANY(v_events));
  END IF;

  UPDATE ludy_email.webhook_endpoint w
  SET url = p_url,
      events = v_events,
      enabled = p_enabled,
      paused_reason = CASE WHEN p_enabled THEN NULL ELSE w.paused_reason END,
      failing_since = CASE WHEN (p_enabled AND NOT w.enabled) OR v_old.url IS DISTINCT FROM p_url THEN NULL ELSE w.failing_since END,
      consecutive_failures = CASE WHEN (p_enabled AND NOT w.enabled) OR v_old.url IS DISTINCT FROM p_url THEN 0 ELSE w.consecutive_failures END,
      updated_at = v_now
  WHERE w.org_id = v_org AND w.id = v_old.id
  RETURNING * INTO v_row;

  RETURN ludy_email.webhook_row_json(v_row);
END $$;

CREATE OR REPLACE FUNCTION ludy_email.webhook_rotate_secret(
  p_endpoint_id uuid,
  p_key_id text,
  p_secret_envelope text,
  p_secret_hint text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_row ludy_email.webhook_endpoint;
BEGIN
  PERFORM ludy_email.webhook_admin_caller();

  IF p_endpoint_id IS NULL
     OR p_key_id IS NULL OR pg_catalog.length(p_key_id) NOT BETWEEN 1 AND 128
     OR p_secret_envelope IS NULL OR pg_catalog.length(p_secret_envelope) NOT BETWEEN 16 AND 16384
     OR p_secret_hint IS NULL OR p_secret_hint !~ '^whk_[0-9a-f]{8}$' THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_INVALID' USING ERRCODE = '22023';
  END IF;

  UPDATE ludy_email.webhook_endpoint w
  SET previous_key_id = w.key_id,
      previous_secret_envelope = w.secret_envelope,
      previous_expires_at = v_now + interval '24 hours',
      key_id = p_key_id,
      secret_envelope = p_secret_envelope,
      secret_hint = p_secret_hint,
      updated_at = v_now
  WHERE w.org_id = v_org AND w.id = p_endpoint_id
  RETURNING * INTO v_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_NOT_FOUND' USING ERRCODE = '22023';
  END IF;

  RETURN ludy_email.webhook_row_json(v_row);
END $$;

CREATE OR REPLACE FUNCTION ludy_email.webhook_delete(p_endpoint_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_count integer;
BEGIN
  PERFORM ludy_email.webhook_admin_caller();
  DELETE FROM ludy_email.webhook_endpoint w
  WHERE w.org_id = v_org AND w.id = p_endpoint_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count = 1;
END $$;

CREATE OR REPLACE FUNCTION ludy_email.webhook_ping(p_endpoint_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_id uuid := ludy_kernel.uuid_v7();
  v_webhook ludy_email.webhook_endpoint;
  v_occurred text := pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
BEGIN
  PERFORM ludy_email.webhook_admin_caller();

  SELECT w.*
  INTO v_webhook
  FROM ludy_email.webhook_endpoint w
  WHERE w.org_id = v_org AND w.id = p_endpoint_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_NOT_FOUND' USING ERRCODE = '22023';
  END IF;
  IF NOT ludy_email.webhook_standing(v_org, v_webhook.id) THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_DISABLED' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM ludy_email.webhook_delivery d
    WHERE d.org_id = v_org
      AND d.endpoint_id = v_webhook.id
      AND d.event_type = 'ping'
      AND d.created_at > pg_catalog.clock_timestamp() - interval '1 minute'
  ) OR (
    SELECT pg_catalog.count(*)
    FROM ludy_email.webhook_delivery d
    WHERE d.org_id = v_org
      AND d.endpoint_id = v_webhook.id
      AND d.event_type = 'ping'
      AND d.created_at > pg_catalog.clock_timestamp() - interval '1 hour'
  ) >= 10 THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_PING_RATE_LIMITED' USING ERRCODE = '22023';
  END IF;

  INSERT INTO ludy_email.webhook_delivery (
    org_id, id, endpoint_id, message_id, contact_point_id, event_type, status, payload_json, created_at
  )
  VALUES (
    v_org,
    v_id,
    v_webhook.id,
    NULL,
    NULL,
    'ping',
    'queued',
    pg_catalog.jsonb_build_object(
      'eventId', v_id::text,
      'eventType', 'ping',
      'occurredAt', v_occurred,
      'orgId', v_org::text,
      'status', 'ok'
    ),
    v_now
  );

  RETURN pg_catalog.jsonb_build_object(
    'deliveryId', v_id,
    'endpointId', v_webhook.id,
    'eventType', 'ping',
    'status', 'queued',
    'createdAt', v_occurred
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_email.webhook_enqueue_event(
  p_event_type text,
  p_message_id uuid DEFAULT NULL,
  p_bounce_type text DEFAULT NULL,
  p_occurred_at timestamptz DEFAULT NULL,
  p_contact_point_id uuid DEFAULT NULL,
  p_topic_id uuid DEFAULT NULL
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
BEGIN
  IF v_org IS NULL OR v_actor IS NULL OR v_actor NOT IN ('user', 'system') THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF NOT ludy_kernel.org_app_on(v_org, 'email') THEN
    RETURN 0;
  END IF;
  IF p_event_type IN ('email.delivered', 'email.bounced', 'email.complained') THEN
    IF v_actor IS DISTINCT FROM 'system' THEN
      RAISE EXCEPTION 'EMAIL_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  ELSIF p_event_type = 'email.unsubscribed' THEN
    IF v_actor = 'user' AND NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.tenant t ON t.org_id = m.org_id AND t.status = 'active'
      JOIN ludy_kernel.user_account u ON u.id = m.user_id AND u.disabled_at IS NULL
      WHERE m.org_id = v_org
        AND m.user_id = ludy_kernel.ctx_user_id()
        AND m.role IN ('owner', 'admin', 'member')
    ) THEN
      RAISE EXCEPTION 'EMAIL_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  ELSE
    RETURN 0;
  END IF;

  RETURN ludy_email.webhook_enqueue_internal(
    v_org,
    p_event_type,
    p_message_id,
    p_bounce_type,
    p_occurred_at,
    p_contact_point_id,
    p_topic_id
  );
END $$;

-- ---------------------------------------------------------------------------
-- 5. Five ludy_worker-only SECURITY DEFINER functions (sweep & delivery)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.webhook_open(p_limit integer)
RETURNS TABLE (org_id uuid, id uuid, kind text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH now_ts AS MATERIALIZED (
    SELECT pg_catalog.clock_timestamp() AS ts
  )
  SELECT d.org_id, d.id,
         CASE WHEN d.created_at <= now_ts.ts - interval '8 hours' THEN 'expire' ELSE 'send' END
  FROM now_ts
  CROSS JOIN ludy_email.webhook_delivery d
  JOIN ludy_kernel.tenant t
    ON t.org_id = d.org_id
   AND t.status IN ('active', 'offboarding')
  LEFT JOIN ludy_kernel.mail_message m
    ON m.org_id = d.org_id AND m.id = d.message_id
  WHERE d.status = 'queued'
    AND (
      d.created_at <= now_ts.ts - interval '8 hours'
      OR (
        NOT ('email' = ANY (t.apps_off))
        AND (
          d.handed_at IS NULL
          OR (d.attempts = 0 AND d.handed_at <= now_ts.ts - interval '3 minutes')
        )
      )
    )
    AND (
      d.created_at <= now_ts.ts - interval '8 hours'
      OR d.message_id IS NULL
      OR m.source = 'email.api_v1'
    )
  ORDER BY d.created_at, d.id
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 500))
$$;

CREATE OR REPLACE FUNCTION ludy_email.webhook_delivery_get(p_org_id uuid, p_id uuid)
RETURNS TABLE (
  id uuid,
  endpoint_id uuid,
  message_id uuid,
  message_source text,
  contact_point_id uuid,
  event_type text,
  payload_json jsonb,
  status text,
  attempts integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_email.webhook_system_org();
BEGIN
  RETURN QUERY
  SELECT
    d.id,
    d.endpoint_id,
    d.message_id,
    m.source,
    d.contact_point_id,
    d.event_type,
    d.payload_json,
    d.status,
    d.attempts
  FROM ludy_email.webhook_delivery d
  LEFT JOIN ludy_kernel.mail_message m ON m.org_id = d.org_id AND m.id = d.message_id
  WHERE d.org_id = p_org_id
    AND d.id = p_id
    AND p_org_id = v_org;
END $$;

CREATE OR REPLACE FUNCTION ludy_email.webhook_target(p_endpoint_id uuid)
RETURNS TABLE (
  id uuid,
  url text,
  key_id text,
  secret_envelope text,
  previous_key_id text,
  previous_secret_envelope text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_email.webhook_system_org();
BEGIN
  RETURN QUERY
  SELECT
    w.id,
    w.url,
    w.key_id,
    w.secret_envelope,
    CASE WHEN w.previous_expires_at > pg_catalog.clock_timestamp() THEN w.previous_key_id ELSE NULL END,
    CASE WHEN w.previous_expires_at > pg_catalog.clock_timestamp() THEN w.previous_secret_envelope ELSE NULL END
  FROM ludy_email.webhook_endpoint w
  WHERE w.org_id = v_org
    AND w.id = p_endpoint_id
    AND ludy_email.webhook_standing(v_org, w.id);
END $$;

CREATE OR REPLACE FUNCTION ludy_email.webhook_touch(p_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_email.webhook_system_org();
  v_count integer;
BEGIN
  UPDATE ludy_email.webhook_delivery d
  SET handed_at = pg_catalog.clock_timestamp()
  WHERE d.org_id = v_org
    AND d.id = p_id
    AND d.status = 'queued';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count = 1;
END $$;

CREATE OR REPLACE FUNCTION ludy_email.webhook_record(
  p_id uuid,
  p_outcome text,
  p_code integer
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_email.webhook_system_org();
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_endpoint uuid;
BEGIN
  IF p_outcome IS NULL
     OR p_outcome NOT IN ('sent', 'retry', 'failed', 'dropped', 'expired')
     OR (p_code IS NOT NULL AND p_code NOT BETWEEN 100 AND 599) THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_INVALID' USING ERRCODE = '22023';
  END IF;

  -- Lock the parent endpoint before updating delivery rows to match webhook_update's
  -- lock ordering (endpoint -> delivery) and prevent deadlocks on concurrent updates.
  SELECT w.id
  INTO v_endpoint
  FROM ludy_email.webhook_endpoint w
  WHERE w.org_id = v_org
    AND w.id = (
      SELECT d.endpoint_id
      FROM ludy_email.webhook_delivery d
      WHERE d.org_id = v_org
        AND d.id = p_id
        AND d.status = 'queued'
    )
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  UPDATE ludy_email.webhook_delivery d
  SET status = CASE p_outcome
        WHEN 'sent' THEN 'sent'
        WHEN 'failed' THEN 'failed'
        WHEN 'expired' THEN 'failed'
        WHEN 'dropped' THEN 'dropped'
        ELSE d.status
      END,
      payload_json = CASE WHEN p_outcome = 'dropped' THEN NULL ELSE d.payload_json END,
      attempts = d.attempts + CASE WHEN p_outcome IN ('dropped', 'expired') THEN 0 ELSE 1 END,
      last_code = COALESCE(p_code, d.last_code),
      sent_at = CASE WHEN p_outcome = 'sent' THEN v_now ELSE d.sent_at END
  WHERE d.org_id = v_org
    AND d.id = p_id
    AND d.endpoint_id = v_endpoint
    AND d.status = 'queued';

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF p_outcome = 'sent' THEN
    UPDATE ludy_email.webhook_endpoint w
    SET last_delivery_at = v_now,
        last_status = 'sent',
        consecutive_failures = 0,
        failing_since = NULL,
        updated_at = v_now
    WHERE w.org_id = v_org AND w.id = v_endpoint;
  ELSIF p_outcome IN ('retry', 'failed') THEN
    UPDATE ludy_email.webhook_endpoint w
    SET last_status = 'failed',
        consecutive_failures = w.consecutive_failures + 1,
        failing_since = COALESCE(w.failing_since, v_now),
        updated_at = v_now
    WHERE w.org_id = v_org AND w.id = v_endpoint;

    UPDATE ludy_email.webhook_endpoint w
    SET enabled = false,
        paused_reason = 'failing',
        updated_at = v_now
    WHERE w.org_id = v_org
      AND w.id = v_endpoint
      AND w.enabled
      AND w.failing_since <= v_now - interval '7 days';
  END IF;

  DELETE FROM ludy_email.webhook_delivery d
  WHERE d.org_id = v_org
    AND d.endpoint_id = v_endpoint
    AND d.status <> 'queued'
    AND d.created_at < v_now - interval '30 days';

  RETURN true;
END $$;

-- ---------------------------------------------------------------------------
-- 6. Grants on webhook functions
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION
  ludy_email.webhook_payload_ok(jsonb, uuid, uuid, text, uuid, uuid, text),
  ludy_email.webhook_admin_caller(),
  ludy_email.webhook_system_org(),
  ludy_email.webhook_standing(uuid, uuid),
  ludy_email.webhook_drop_queued(uuid, uuid),
  ludy_email.webhook_drop_on_disable(),
  ludy_email.webhook_row_json(ludy_email.webhook_endpoint),
  ludy_email.contact_is_api_managed(uuid, uuid),
  ludy_email.webhook_enqueue_internal(uuid, text, uuid, text, timestamptz, uuid, uuid),
  ludy_email.webhook_list(),
  ludy_email.webhook_deliveries_list(uuid, integer),
  ludy_email.webhook_create(uuid, text, text[], boolean, text, text, text),
  ludy_email.webhook_update(uuid, text, text[], boolean),
  ludy_email.webhook_rotate_secret(uuid, text, text, text),
  ludy_email.webhook_delete(uuid),
  ludy_email.webhook_ping(uuid),
  ludy_email.webhook_enqueue_event(text, uuid, text, timestamptz, uuid, uuid),
  ludy_email.webhook_open(integer),
  ludy_email.webhook_delivery_get(uuid, uuid),
  ludy_email.webhook_target(uuid),
  ludy_email.webhook_touch(uuid),
  ludy_email.webhook_record(uuid, text, integer)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  r record;
  v_fns constant text :=
    'ludy_email.webhook_payload_ok(jsonb, uuid, uuid, text, uuid, uuid, text), ' ||
    'ludy_email.webhook_admin_caller(), ' ||
    'ludy_email.webhook_system_org(), ' ||
    'ludy_email.webhook_standing(uuid, uuid), ' ||
    'ludy_email.webhook_drop_queued(uuid, uuid), ' ||
    'ludy_email.webhook_drop_on_disable(), ' ||
    'ludy_email.webhook_row_json(ludy_email.webhook_endpoint), ' ||
    'ludy_email.contact_is_api_managed(uuid, uuid), ' ||
    'ludy_email.webhook_enqueue_internal(uuid, text, uuid, text, timestamptz, uuid, uuid), ' ||
    'ludy_email.webhook_list(), ' ||
    'ludy_email.webhook_deliveries_list(uuid, integer), ' ||
    'ludy_email.webhook_create(uuid, text, text[], boolean, text, text, text), ' ||
    'ludy_email.webhook_update(uuid, text, text[], boolean), ' ||
    'ludy_email.webhook_rotate_secret(uuid, text, text, text), ' ||
    'ludy_email.webhook_delete(uuid), ' ||
    'ludy_email.webhook_ping(uuid), ' ||
    'ludy_email.webhook_enqueue_event(text, uuid, text, timestamptz, uuid, uuid), ' ||
    'ludy_email.webhook_open(integer), ' ||
    'ludy_email.webhook_delivery_get(uuid, uuid), ' ||
    'ludy_email.webhook_target(uuid), ' ||
    'ludy_email.webhook_touch(uuid), ' ||
    'ludy_email.webhook_record(uuid, text, integer)';
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ' || v_fns || ' FROM %I', r.rolname);
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_email.webhook_list(),
  ludy_email.webhook_deliveries_list(uuid, integer),
  ludy_email.webhook_create(uuid, text, text[], boolean, text, text, text),
  ludy_email.webhook_update(uuid, text, text[], boolean),
  ludy_email.webhook_rotate_secret(uuid, text, text, text),
  ludy_email.webhook_delete(uuid),
  ludy_email.webhook_ping(uuid),
  ludy_email.webhook_enqueue_event(text, uuid, text, timestamptz, uuid, uuid)
TO ludy_app;

GRANT EXECUTE ON FUNCTION
  ludy_email.webhook_enqueue_event(text, uuid, text, timestamptz, uuid, uuid),
  ludy_email.webhook_open(integer),
  ludy_email.webhook_delivery_get(uuid, uuid),
  ludy_email.webhook_target(uuid),
  ludy_email.webhook_touch(uuid),
  ludy_email.webhook_record(uuid, text, integer)
TO ludy_worker;

-- ---------------------------------------------------------------------------
-- 7. Restate ludy_email.unsubscribe_apply to enqueue email.unsubscribed
--    (from 20270421050000_ludy_email_consent_followups.sql)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.unsubscribe_apply(
  p_org_id uuid,
  p_contact_point_id uuid,
  p_topic_id uuid,
  p_mail_id uuid,
  p_token_sha256 text,
  p_action text,
  p_opt_in_topic_ids uuid[],
  p_opt_out_topic_ids uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_org_name text;
  v_topic_name text;
  v_email_norm text;
  v_mail_to_hash text;
  v_mail_payload jsonb;
  v_to_hash text;
  v_suppressed boolean := false;
  v_target_topic_id uuid;
  v_target_pref_text text;
  v_sub_id uuid;
  v_sub_status text;
  v_event_id uuid;
  v_opt_in_ids uuid[] := COALESCE(p_opt_in_topic_ids, ARRAY[]::uuid[]);
  v_opt_out_ids uuid[] := COALESCE(p_opt_out_topic_ids, ARRAY[]::uuid[]);
  v_checked_opt_in_ids uuid[] := ARRAY[]::uuid[];
  v_expected_prefs_version text;
  v_actual_prefs_version text;
  v_topics jsonb := '[]'::jsonb;
  v_audit_changed boolean := false;
  v_sup_inserted integer := 0;
  v_sup_ts timestamptz;
  v_command_id uuid;
BEGIN
  IF p_org_id IS NULL OR p_contact_point_id IS NULL OR p_topic_id IS NULL OR p_mail_id IS NULL
     OR p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$'
     OR p_action IS NULL OR p_action NOT IN ('one_click', 'unsubscribe_all', 'preferences', 'mailto') THEN
    RETURN NULL;
  END IF;

  IF p_action = 'preferences' THEN
    -- Acquire shared per-org topic lock before contact_point FOR UPDATE to preserve topic -> cp order
    -- against emailTopicUpdate/signup_form_submit without blocking concurrent preference saves.
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended('ludy_email.topic:' || p_org_id::text, 0)
    );
  END IF;

  SELECT t.name, cp.value_norm, tp.name, m.to_hash, m.payload
    INTO v_org_name, v_email_norm, v_topic_name, v_mail_to_hash, v_mail_payload
    FROM ludy_kernel.tenant t
    JOIN ludy_kernel.mail_message m
      ON m.org_id = t.org_id AND m.id = p_mail_id AND m.stream = 'marketing'
    JOIN ludy_kernel.contact_point cp
      ON cp.org_id = t.org_id AND cp.id = p_contact_point_id
     AND cp.kind = 'email' AND cp.erased_at IS NULL AND cp.value_norm IS NOT NULL
    JOIN ludy_email.topic tp
      ON tp.org_id = t.org_id AND tp.id = p_topic_id
   WHERE t.org_id = p_org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'email')
   FOR UPDATE OF cp;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_mail_payload IS NULL
     OR (v_mail_payload->>'contactPointId') IS DISTINCT FROM p_contact_point_id::text
     OR (v_mail_payload->>'topicId') IS DISTINCT FROM p_topic_id::text THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM ludy_email.unsubscribe_revocation r
     WHERE r.org_id = p_org_id
       AND (r.token_sha256 = p_token_sha256 OR (r.mail_id IS NOT NULL AND r.mail_id = p_mail_id))
  ) THEN
    RETURN NULL;
  END IF;

  v_to_hash := ludy_kernel.mail_address_hash(v_email_norm);
  IF v_to_hash IS DISTINCT FROM v_mail_to_hash THEN
    RETURN NULL;
  END IF;

  IF p_action IN ('one_click', 'mailto') THEN
    SELECT s.id, s.status INTO v_sub_id, v_sub_status
      FROM ludy_email.subscription s
     WHERE s.org_id = p_org_id AND s.contact_point_id = p_contact_point_id AND s.topic_id = p_topic_id
     FOR UPDATE;
    IF v_sub_id IS NULL OR v_sub_status IS DISTINCT FROM 'unsubscribed' THEN
      INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
      VALUES (
        p_org_id,
        p_contact_point_id,
        p_topic_id,
        'opt_out',
        'api',
        CASE WHEN p_action = 'mailto' THEN 'unsubscribe:mailto' ELSE 'unsubscribe:one_click' END,
        pg_catalog.jsonb_build_object('mailId', p_mail_id),
        v_now
      )
      RETURNING id INTO v_event_id;

      IF v_sub_id IS NULL THEN
        INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
        VALUES (p_org_id, p_contact_point_id, p_topic_id, 'unsubscribed', v_event_id, v_now, v_now);
      ELSE
        UPDATE ludy_email.subscription
           SET status = 'unsubscribed', latest_event_id = v_event_id, updated_at = v_now
         WHERE org_id = p_org_id AND id = v_sub_id;
      END IF;
      PERFORM ludy_email.webhook_enqueue_internal(p_org_id, 'email.unsubscribed', NULL, NULL, v_now, p_contact_point_id, p_topic_id);
      v_audit_changed := true;
    END IF;

    UPDATE ludy_email.opt_in_token
       SET consumed_at = v_now
     WHERE org_id = p_org_id
       AND contact_point_id = p_contact_point_id
       AND topic_id = p_topic_id
       AND consumed_at IS NULL;
  ELSIF p_action = 'unsubscribe_all' THEN
    -- Serialize shared-address unsubscribe_all before writing any consent_event/opt_in_token rows so
    -- two concurrent calls on sibling contact_points sharing value_norm cannot deadlock.
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'ludy_kernel.mail_suppression:' || p_org_id::text || ':b' || ((('x' || pg_catalog.left(v_to_hash, 2))::bit(8)::int) & 31)::text,
        0
      )
    );
    FOR v_target_topic_id IN
      SELECT DISTINCT tp_id FROM (
        SELECT s.topic_id AS tp_id
          FROM ludy_email.subscription s
         WHERE s.org_id = p_org_id AND s.contact_point_id = p_contact_point_id AND s.status IS DISTINCT FROM 'unsubscribed'
        UNION ALL
        SELECT p_topic_id AS tp_id
      ) AS targets
    LOOP
      SELECT s.id, s.status INTO v_sub_id, v_sub_status
        FROM ludy_email.subscription s
       WHERE s.org_id = p_org_id AND s.contact_point_id = p_contact_point_id AND s.topic_id = v_target_topic_id
       FOR UPDATE;
      IF v_sub_id IS NULL OR v_sub_status IS DISTINCT FROM 'unsubscribed' THEN
        INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
        VALUES (
          p_org_id,
          p_contact_point_id,
          v_target_topic_id,
          'opt_out',
          'form',
          'unsubscribe:all',
          pg_catalog.jsonb_build_object('mailId', p_mail_id),
          v_now
        )
        RETURNING id INTO v_event_id;

        IF v_sub_id IS NULL THEN
          INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
          VALUES (p_org_id, p_contact_point_id, v_target_topic_id, 'unsubscribed', v_event_id, v_now, v_now);
        ELSE
          UPDATE ludy_email.subscription
             SET status = 'unsubscribed', latest_event_id = v_event_id, updated_at = v_now
           WHERE org_id = p_org_id AND id = v_sub_id;
        END IF;
        PERFORM ludy_email.webhook_enqueue_internal(p_org_id, 'email.unsubscribed', NULL, NULL, v_now, p_contact_point_id, v_target_topic_id);
        v_audit_changed := true;
      END IF;
    END LOOP;

    UPDATE ludy_email.opt_in_token ot
       SET consumed_at = v_now
     WHERE ot.org_id = p_org_id
       AND ot.consumed_at IS NULL
       AND (
         ot.contact_point_id = p_contact_point_id
         OR ot.to_hash = v_to_hash
         OR (
           ot.to_hash IS NULL
           AND ot.expires_at > v_now
           AND EXISTS (
             SELECT 1
               FROM ludy_kernel.contact_point cp2
              WHERE cp2.org_id = ot.org_id
                AND cp2.id = ot.contact_point_id
                AND cp2.value_norm IS NOT NULL
                AND ludy_kernel.mail_address_hash(cp2.value_norm) = v_to_hash
           )
         )
       );

    v_sup_ts := pg_catalog.clock_timestamp();
    INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason, source_message_id, created_at, last_unsubscribed_at)
    VALUES (p_org_id, v_to_hash, 'marketing', 'unsubscribe_all', p_mail_id, v_sup_ts, v_sup_ts)
    ON CONFLICT (org_id, to_hash, scope) WHERE lifted_at IS NULL DO UPDATE
      SET last_unsubscribed_at = GREATEST(
        COALESCE(ludy_kernel.mail_suppression.last_unsubscribed_at, ludy_kernel.mail_suppression.created_at),
        EXCLUDED.last_unsubscribed_at
      );
    GET DIAGNOSTICS v_sup_inserted = ROW_COUNT;
    IF v_sup_inserted > 0 THEN
      v_audit_changed := true;
    END IF;
  ELSIF p_action = 'preferences' THEN
    v_expected_prefs_version := NULLIF(pg_catalog.current_setting('ludy_email.expected_prefs_version', true), '');
    IF v_expected_prefs_version IS NOT NULL THEN
      SELECT pg_catalog.substr(
               pg_catalog.encode(
                 pg_catalog.sha256(
                   COALESCE(
                     (
                       SELECT pg_catalog.string_agg(
                                pg_catalog.convert_to(t_row.id::text, 'UTF8')
                                || '\x00'::bytea
                                || pg_catalog.convert_to(t_row.name, 'UTF8')
                                || '\x00'::bytea
                                || pg_catalog.convert_to(t_row.preference_text, 'UTF8')
                                || '\x0a'::bytea,
                                ''::bytea
                                ORDER BY t_row.id::text COLLATE "C"
                              )
                         FROM (
                           SELECT tp.id, tp.name, tp.preference_text
                             FROM ludy_email.topic tp
                            WHERE tp.org_id = p_org_id
                              AND tp.archived_at IS NULL
                            ORDER BY tp.is_default DESC, tp.created_at ASC, tp.id ASC
                            LIMIT 200
                            FOR SHARE
                         ) AS t_row
                     ),
                     ''::bytea
                   )
                 ),
                 'hex'
               ),
               1,
               32
             )
        INTO v_actual_prefs_version;
      IF v_expected_prefs_version IS DISTINCT FROM v_actual_prefs_version THEN
        RAISE EXCEPTION 'PREFS_VERSION_CHANGED' USING ERRCODE = 'P0001';
      END IF;
    END IF;

    FOR v_target_topic_id IN
      SELECT tp.id
        FROM ludy_email.topic tp
       WHERE tp.org_id = p_org_id
         AND tp.id = ANY (v_opt_out_ids)
       ORDER BY tp.id ASC
    LOOP
      SELECT s.id, s.status INTO v_sub_id, v_sub_status
        FROM ludy_email.subscription s
       WHERE s.org_id = p_org_id AND s.contact_point_id = p_contact_point_id AND s.topic_id = v_target_topic_id
       FOR UPDATE;
      IF (v_sub_id IS NOT NULL AND v_sub_status IS DISTINCT FROM 'unsubscribed') OR (v_sub_id IS NULL AND v_target_topic_id = p_topic_id) THEN
        INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
        VALUES (
          p_org_id,
          p_contact_point_id,
          v_target_topic_id,
          'opt_out',
          'form',
          'unsubscribe:preferences',
          pg_catalog.jsonb_build_object('mailId', p_mail_id),
          v_now
        )
        RETURNING id INTO v_event_id;

        IF v_sub_id IS NULL THEN
          INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
          VALUES (p_org_id, p_contact_point_id, v_target_topic_id, 'unsubscribed', v_event_id, v_now, v_now);
        ELSE
          UPDATE ludy_email.subscription
             SET status = 'unsubscribed', latest_event_id = v_event_id, updated_at = v_now
           WHERE org_id = p_org_id AND id = v_sub_id;
        END IF;
        PERFORM ludy_email.webhook_enqueue_internal(p_org_id, 'email.unsubscribed', NULL, NULL, v_now, p_contact_point_id, v_target_topic_id);
        v_audit_changed := true;
      END IF;
    END LOOP;

    IF pg_catalog.cardinality(v_opt_out_ids) > 0 THEN
      UPDATE ludy_email.opt_in_token
         SET consumed_at = v_now
       WHERE org_id = p_org_id
         AND contact_point_id = p_contact_point_id
         AND topic_id = ANY (v_opt_out_ids)
         AND consumed_at IS NULL;
    END IF;

    -- Do not lift or bypass an active complaint, erasure, hard_bounce, manual, or unsubscribe_all suppression via preference toggles.
    IF NOT EXISTS (
      SELECT 1
        FROM ludy_kernel.mail_suppression ms
       WHERE ms.org_id = p_org_id
         AND ms.to_hash = v_to_hash
         AND ms.lifted_at IS NULL
    ) THEN
      FOR v_target_topic_id, v_target_pref_text IN
        SELECT tp.id, COALESCE(tp.preference_text, '')
          FROM ludy_email.topic tp
         WHERE tp.org_id = p_org_id
           AND tp.archived_at IS NULL
           AND tp.id = ANY (v_opt_in_ids)
           AND NOT (tp.id = ANY (v_opt_out_ids))
         ORDER BY tp.id ASC
      LOOP
        SELECT s.id, s.status INTO v_sub_id, v_sub_status
          FROM ludy_email.subscription s
         WHERE s.org_id = p_org_id AND s.contact_point_id = p_contact_point_id AND s.topic_id = v_target_topic_id
         FOR UPDATE;
        IF v_sub_id IS NULL OR v_sub_status IS DISTINCT FROM 'subscribed' THEN
          INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
          VALUES (
            p_org_id,
            p_contact_point_id,
            v_target_topic_id,
            'opt_in',
            'form',
            'unsubscribe:preferences',
            pg_catalog.jsonb_build_object(
              'mailId', p_mail_id,
              'preferenceTextSha256', pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_target_pref_text, 'UTF8')), 'hex')
            ),
            v_now
          )
          RETURNING id INTO v_event_id;

          IF v_sub_id IS NULL THEN
            INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
            VALUES (p_org_id, p_contact_point_id, v_target_topic_id, 'subscribed', v_event_id, v_now, v_now);
          ELSE
            UPDATE ludy_email.subscription
               SET status = 'subscribed', latest_event_id = v_event_id, updated_at = v_now
             WHERE org_id = p_org_id AND id = v_sub_id;
          END IF;
          v_audit_changed := true;
        END IF;

        v_checked_opt_in_ids := pg_catalog.array_append(v_checked_opt_in_ids, v_target_topic_id);
      END LOOP;
      IF pg_catalog.cardinality(v_checked_opt_in_ids) > 0 THEN
        UPDATE ludy_email.opt_in_token
           SET consumed_at = v_now
         WHERE org_id = p_org_id
           AND contact_point_id = p_contact_point_id
           AND topic_id = ANY (v_checked_opt_in_ids)
           AND consumed_at IS NULL;
      END IF;
    END IF;
  END IF;

  IF v_audit_changed THEN
    v_command_id := pg_catalog.gen_random_uuid();
    INSERT INTO ludy_kernel.audit_event (
      org_id,
      occurred_at,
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
      p_org_id,
      v_now,
      'system',
      NULL,
      'email.unsubscribe.apply',
      v_command_id,
      'ok',
      'email.subscription',
      p_contact_point_id,
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_mail_id::text || ':' || p_action || ':' || p_token_sha256, 'UTF8')), 'hex'),
      pg_catalog.jsonb_build_object('action', p_action, 'mailId', p_mail_id, 'topicId', p_topic_id)
    );
  END IF;

  v_suppressed := EXISTS (
    SELECT 1
      FROM ludy_kernel.mail_suppression ms
     WHERE ms.org_id = p_org_id
       AND ms.to_hash = v_to_hash
       AND ms.lifted_at IS NULL
  );

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', row_data.id,
        'name', row_data.name,
        'preferenceText', row_data.preference_text,
        'subscribed', (row_data.status = 'subscribed' AND NOT v_suppressed)
      )
      ORDER BY row_data.is_default DESC, row_data.created_at ASC, row_data.id ASC
    ),
    '[]'::jsonb
  )
    INTO v_topics
    FROM (
      SELECT tp.id, tp.name, tp.preference_text, tp.is_default, tp.created_at, COALESCE(s.status, 'unsubscribed') AS status
        FROM ludy_email.topic tp
        LEFT JOIN ludy_email.subscription s
          ON s.org_id = tp.org_id
         AND s.contact_point_id = p_contact_point_id
         AND s.topic_id = tp.id
       WHERE tp.org_id = p_org_id
         AND tp.archived_at IS NULL
       ORDER BY tp.is_default DESC, tp.created_at ASC, tp.id ASC
       LIMIT 200
    ) AS row_data;

  RETURN pg_catalog.jsonb_build_object(
    'action', p_action,
    'orgName', v_org_name,
    'topicId', p_topic_id,
    'topicName', v_topic_name,
    'unsubscribedAll', v_suppressed,
    'canResubscribe', NOT v_suppressed,
    'topics', v_topics
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.unsubscribe_apply(uuid, uuid, uuid, uuid, text, text, uuid[], uuid[])
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.unsubscribe_apply(uuid, uuid, uuid, uuid, text, text, uuid[], uuid[]) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.unsubscribe_apply(uuid, uuid, uuid, uuid, text, text, uuid[], uuid[]) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 8. Restate ludy_email.api_v1_subscription_record to enqueue email.unsubscribed
--    (from 20270602220000_ludy_email_api_v1_slice2.sql)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.api_v1_subscription_record(
  p_key_sha256 text,
  p_idempotency_key text,
  p_request_hash text,
  p_contact_point_id uuid,
  p_email text,
  p_topic_id uuid,
  p_action text,
  p_basis text,
  p_evidence jsonb,
  p_consent_text_version text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_idem_key text := NULLIF(pg_catalog.btrim(COALESCE(p_idempotency_key, '')), '');
  v_idem_actor text;
  v_existing record;
  v_action text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_action, '')));
  v_basis text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_basis, '')));
  v_topic record;
  v_cp_id uuid;
  v_party_id uuid;
  v_email text;
  v_hash text;
  v_sup_reason text := NULL;
  v_version text;
  v_evidence jsonb;
  v_attested_origin text;
  v_consented_at text;
  v_meta_hash text;
  v_event_id uuid;
  v_sub_id uuid;
  v_sub_status text;
  v_prev_sub_status text := NULL;
  v_cur_sub record;
  v_doi_recent integer := 0;
  v_token_recent integer := 0;
  v_today date := (pg_catalog.now() AT TIME ZONE 'UTC')::date;
  v_daily_cap integer := 1000;
  v_sent_today integer := 0;
  v_msg_id uuid := NULL;
  v_msg_hdr text;
  v_clean_org text;
  v_clean_topic text;
  v_clean_pref text;
  v_audit_hash text;
  v_response jsonb;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.key_prefix,
    ak.scopes,
    t.name AS org_name,
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'email') AS app_on
  INTO v_ak
  FROM ludy_kernel.api_key ak
  JOIN ludy_kernel.tenant t ON t.org_id = ak.org_id
  WHERE ak.key_sha256 = p_key_sha256
    AND ak.revoked_at IS NULL
    AND (ak.expires_at IS NULL OR ak.expires_at > v_now);

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  IF v_ctx_org IS NOT NULL AND (ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' OR v_ctx_org IS DISTINCT FROM v_ak.org_id) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_ak.tenant_status IS DISTINCT FROM 'active' OR NOT v_ak.app_on THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF NOT ('email:contacts' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF v_action NOT IN ('opt_in', 'opt_out') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'action must be opt_in or opt_out');
  END IF;

  IF v_action = 'opt_in' AND v_basis NOT IN ('api', 'double_opt_in') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'opt_in basis must be api or double_opt_in');
  END IF;

  IF v_action = 'opt_out' THEN
    v_basis := 'api';
  END IF;

  IF p_contact_point_id IS NULL AND NULLIF(pg_catalog.btrim(COALESCE(p_email, '')), '') IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Either contactPointId or email is required');
  END IF;

  IF v_idem_key IS NOT NULL THEN
    IF pg_catalog.length(v_idem_key) > 128 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'IDEMPOTENCY_KEY_INVALID', 'httpStatus', 400, 'message', 'Idempotency-Key header must be 1 to 128 characters');
    END IF;
    IF p_request_hash IS NULL OR p_request_hash !~ '^[0-9a-f]{64}$' THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid request digest');
    END IF;

    v_idem_actor := 'api_key:' || v_ak.key_id::text || ':subscriptions';
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('email.api_v1.idem:' || v_ak.org_id::text || ':' || v_idem_actor || ':' || v_idem_key, 0)
    );

    SELECT ik.request_sha256, ik.response
    INTO v_existing
    FROM ludy_kernel.idempotency_key ik
    WHERE ik.org_id = v_ak.org_id
      AND ik.actor_key = v_idem_actor
      AND ik.key = v_idem_key;

    IF FOUND THEN
      IF v_existing.request_sha256 IS DISTINCT FROM p_request_hash THEN
        RETURN pg_catalog.jsonb_build_object('status', 'idempotency_conflict');
      END IF;
      RETURN pg_catalog.jsonb_build_object('status', 'ok', 'replayed', true, 'response', v_existing.response);
    END IF;
  END IF;

  -- Match shared topic -> party -> contact_point -> mail_suppression bucket lock order.
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(
    pg_catalog.hashtextextended('ludy_email.topic:' || v_ak.org_id::text, 0)
  );

  IF p_topic_id IS NOT NULL THEN
    SELECT tp.id, tp.name, tp.preference_text, tp.archived_at
    INTO v_topic
    FROM ludy_email.topic tp
    WHERE tp.org_id = v_ak.org_id
      AND tp.id = p_topic_id
    FOR SHARE;
  ELSE
    SELECT tp.id, tp.name, tp.preference_text, tp.archived_at
    INTO v_topic
    FROM ludy_email.topic tp
    WHERE tp.org_id = v_ak.org_id
      AND tp.is_default = true
      AND tp.archived_at IS NULL
    ORDER BY tp.created_at ASC, tp.id ASC
    LIMIT 1
    FOR SHARE;
  END IF;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'TOPIC_NOT_FOUND', 'httpStatus', 404, 'message', 'Email topic not found');
  END IF;

  IF v_action = 'opt_in' AND v_topic.archived_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'TOPIC_ARCHIVED', 'httpStatus', 409, 'message', 'Email topic is archived');
  END IF;

  IF p_contact_point_id IS NOT NULL THEN
    SELECT cp.id, cp.party_id, cp.value_norm
    INTO v_cp_id, v_party_id, v_email
    FROM ludy_kernel.contact_point cp
    JOIN ludy_kernel.party p ON p.org_id = cp.org_id AND p.id = cp.party_id
    WHERE cp.org_id = v_ak.org_id
      AND cp.id = p_contact_point_id
      AND cp.kind = 'email'
      AND cp.erased_at IS NULL
      AND p.duplicate_of IS NULL
      AND p.erased_at IS NULL;
  ELSE
    v_email := pg_catalog.lower(pg_catalog.btrim(p_email));
    IF pg_catalog.length(v_email) NOT BETWEEN 3 AND 254 OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'INVALID_EMAIL', 'httpStatus', 422, 'message', 'Invalid email address');
    END IF;
    SELECT cp.id, cp.party_id, cp.value_norm
    INTO v_cp_id, v_party_id, v_email
    FROM ludy_kernel.contact_point cp
    JOIN ludy_kernel.party p ON p.org_id = cp.org_id AND p.id = cp.party_id
    WHERE cp.org_id = v_ak.org_id
      AND cp.kind = 'email'
      AND cp.value_norm = v_email
      AND cp.erased_at IS NULL
      AND p.duplicate_of IS NULL
      AND p.erased_at IS NULL
    ORDER BY cp.created_at ASC, cp.id ASC
    LIMIT 1;
  END IF;

  IF v_cp_id IS NULL OR v_party_id IS NULL OR v_email IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CONTACT_NOT_FOUND', 'httpStatus', 404, 'message', 'Email contact not found');
  END IF;

  PERFORM 1
  FROM ludy_kernel.party p
  WHERE p.org_id = v_ak.org_id
    AND p.id = v_party_id
    AND p.duplicate_of IS NULL
    AND p.erased_at IS NULL
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CONTACT_NOT_FOUND', 'httpStatus', 404, 'message', 'Email contact not found');
  END IF;

  SELECT cp.value_norm
  INTO v_email
  FROM ludy_kernel.contact_point cp
  WHERE cp.org_id = v_ak.org_id
    AND cp.id = v_cp_id
    AND cp.kind = 'email'
    AND cp.erased_at IS NULL
  FOR UPDATE;

  IF NOT FOUND OR v_email IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CONTACT_NOT_FOUND', 'httpStatus', 404, 'message', 'Email contact not found');
  END IF;

  v_hash := ludy_kernel.mail_address_hash(v_email);
  IF v_hash IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'INVALID_EMAIL', 'httpStatus', 422, 'message', 'Invalid email address');
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'ludy_kernel.mail_suppression:' || v_ak.org_id::text || ':b' || ((('x' || pg_catalog.left(v_hash, 2))::bit(8)::int) & 31)::text,
      0
    )
  );

  v_version := ludy_email.normalize_consent_text_version(
    v_ak.org_id,
    COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_consent_text_version, '')), ''), 'v1')
  );
  v_meta_hash := NULLIF(pg_catalog.btrim(COALESCE(p_evidence ->> 'metaHash', '')), '');
  IF v_meta_hash IS NOT NULL AND v_meta_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid evidence metaHash');
  END IF;

  IF v_action = 'opt_in' THEN
    -- Strict assertNotSuppressedForOptIn priority: erasure -> complaint -> scope='all' -> any other active suppression.
    SELECT ms.reason
    INTO v_sup_reason
    FROM ludy_kernel.mail_suppression ms
    WHERE ms.org_id = v_ak.org_id
      AND ms.to_hash = v_hash
      AND ms.lifted_at IS NULL
    ORDER BY
      CASE
        WHEN ms.reason = 'erasure' THEN 1
        WHEN ms.reason = 'complaint' THEN 2
        WHEN ms.scope = 'all' THEN 3
        ELSE 4
      END ASC
    LIMIT 1;

    IF v_sup_reason = 'erasure' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'CONTACT_ERASED_SUPPRESSED',
        'httpStatus', 409,
        'message', 'This email address was erased under PDPL and cannot be opted in'
      );
    ELSIF v_sup_reason = 'complaint' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'MAIL_COMPLAINT_REQUIRES_DOI',
        'httpStatus', 409,
        'message', 'This email address reported spam and cannot be opted in via API'
      );
    ELSIF v_sup_reason IS NOT NULL THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'CONTACT_SUPPRESSED',
        'httpStatus', 409,
        'message', 'This email address is currently suppressed (' || v_sup_reason || ')'
      );
    END IF;

    IF v_basis = 'api' THEN
      v_attested_origin := NULLIF(pg_catalog.btrim(COALESCE(p_evidence ->> 'attestedOrigin', '')), '');
      v_consented_at := NULLIF(pg_catalog.btrim(COALESCE(p_evidence ->> 'consentedAt', '')), '');
      IF p_evidence IS NULL
         OR pg_catalog.jsonb_typeof(p_evidence) <> 'object'
         OR (p_evidence -> 'legalConfirmed') IS DISTINCT FROM 'true'::jsonb
         OR v_attested_origin IS NULL
         OR v_attested_origin NOT IN ('front_desk', 'trade_show', 'paper_form', 'phone_call', 'checkout', 'web_form', 'api', 'crm_sync', 'other') THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'CONSENT_ATTESTATION_REQUIRED',
          'httpStatus', 422,
          'message', 'basis=api opt_in requires structured attestation evidence (attestedOrigin and legalConfirmed=true)'
        );
      END IF;
      IF v_consented_at IS NOT NULL AND v_consented_at !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$' THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid consentedAt ISO-8601 timestamp');
      END IF;

      v_evidence := pg_catalog.jsonb_build_object(
        'channel', 'api',
        'attestedOrigin', v_attested_origin,
        'attestedBasis', 'api',
        'consentTextVersion', v_version,
        'legalConfirmed', true
      );
      IF v_consented_at IS NOT NULL THEN
        v_evidence := v_evidence || pg_catalog.jsonb_build_object('consentedAt', v_consented_at);
      END IF;
      IF v_meta_hash IS NOT NULL THEN
        v_evidence := v_evidence || pg_catalog.jsonb_build_object('metaHash', v_meta_hash);
      END IF;
      v_sub_status := 'subscribed';
    ELSE
      SELECT s.id, s.status, s.latest_event_id
      INTO v_cur_sub
      FROM ludy_email.subscription s
      WHERE s.org_id = v_ak.org_id
        AND s.contact_point_id = v_cp_id
        AND s.topic_id = v_topic.id
      FOR UPDATE;

      IF FOUND AND v_cur_sub.status = 'subscribed' THEN
        v_sub_id := v_cur_sub.id;
        v_event_id := v_cur_sub.latest_event_id;
        v_sub_status := 'subscribed';
      ELSE
        -- basis = 'double_opt_in': rate-limit DOI confirmation emails to 5/hour per (org, contact_point, topic).
        SELECT pg_catalog.count(*)::integer
        INTO v_doi_recent
        FROM ludy_email.consent_event ce
        WHERE ce.org_id = v_ak.org_id
          AND ce.contact_point_id = v_cp_id
          AND ce.topic_id = v_topic.id
          AND ce.action = 'opt_in'
          AND ce.basis = 'double_opt_in'
          AND ce.created_at > v_now - interval '1 hour';

        SELECT pg_catalog.count(*)::integer
        INTO v_token_recent
        FROM ludy_email.opt_in_token ot
        WHERE ot.org_id = v_ak.org_id
          AND ot.contact_point_id = v_cp_id
          AND ot.topic_id = v_topic.id
          AND ot.created_at > v_now - interval '1 hour';

        IF GREATEST(v_doi_recent, v_token_recent) >= 5 THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'RATE_LIMITED', 'httpStatus', 429, 'message', 'Too many double opt-in confirmation requests for this contact and topic');
        END IF;

        -- Count double opt-in confirmation mails against the org's atomic UTC-day API send cap.
        SELECT COALESCE(ms.api_daily_send_cap, 1000)
        INTO v_daily_cap
        FROM ludy_email.marketing_setting ms
        WHERE ms.org_id = v_ak.org_id;
        v_daily_cap := COALESCE(v_daily_cap, 1000);

        INSERT INTO ludy_email.api_daily_usage (org_id, day, sent_count, updated_at)
        VALUES (v_ak.org_id, v_today, 0, v_now)
        ON CONFLICT (org_id, day) DO NOTHING;

        UPDATE ludy_email.api_daily_usage u
        SET sent_count = u.sent_count + 1,
            updated_at = v_now
        WHERE u.org_id = v_ak.org_id
          AND u.day = v_today
          AND u.sent_count < v_daily_cap
        RETURNING u.sent_count INTO v_sent_today;

        IF NOT FOUND THEN
          RETURN pg_catalog.jsonb_build_object(
            'status', 'error',
            'code', 'DAILY_CAP_EXCEEDED',
            'httpStatus', 429,
            'message', 'Organization daily email API send cap (' || v_daily_cap::text || ') reached'
          );
        END IF;

        v_evidence := pg_catalog.jsonb_build_object(
          'channel', 'api',
          'consentTextVersion', v_version
        );
        IF v_meta_hash IS NOT NULL THEN
          v_evidence := v_evidence || pg_catalog.jsonb_build_object('metaHash', v_meta_hash);
        END IF;
        v_sub_status := 'pending';
      END IF;
    END IF;

    IF v_sub_id IS NULL THEN
      INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
      VALUES (v_ak.org_id, v_cp_id, v_topic.id, 'opt_in', v_basis, 'api', v_evidence, v_now)
      RETURNING id INTO v_event_id;

      INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
      VALUES (v_ak.org_id, v_cp_id, v_topic.id, v_sub_status, v_event_id, v_now, v_now)
      ON CONFLICT (org_id, contact_point_id, topic_id) DO UPDATE
        SET status = EXCLUDED.status,
            latest_event_id = EXCLUDED.latest_event_id,
            updated_at = EXCLUDED.updated_at
      RETURNING id INTO v_sub_id;

      IF v_basis = 'double_opt_in' THEN
        v_clean_org := pg_catalog.left(COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_ak.org_name, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 'Ludy'), 200);
        v_clean_topic := pg_catalog.left(COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_topic.name, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 'Email'), 120);
        v_clean_pref := pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_topic.preference_text, ''), '[[:cntrl:]]+', ' ', 'g')), 500);
        v_msg_id := ludy_kernel.uuid_v7();
        v_msg_hdr := '<' || v_msg_id::text || '@ludy.local>';
        INSERT INTO ludy_kernel.mail_message (
          org_id, id, stream, source, source_id, template_key, template_version,
          to_address, to_hash, subject, payload, message_id_header, status, created_by, created_at, updated_at
        )
        VALUES (
          v_ak.org_id,
          v_msg_id,
          'transactional',
          'email.api_v1.doi',
          v_event_id,
          'email.signup_confirm',
          1,
          v_email,
          v_hash,
          '[' || v_clean_org || '] Xác nhận đăng ký nhận email: ' || v_clean_topic,
          pg_catalog.jsonb_build_object(
            'contactPointId', v_cp_id,
            'topicId', v_topic.id,
            'orgName', v_clean_org,
            'topicName', v_clean_topic,
            'preferenceText', v_clean_pref,
            'source', 'api',
            'consentTextVersion', v_version
          ),
          v_msg_hdr,
          'queued',
          NULL,
          v_now,
          v_now
        );
      END IF;
    END IF;
  ELSE
    -- opt_out
    v_evidence := pg_catalog.jsonb_build_object(
      'channel', 'api',
      'consentTextVersion', v_version
    );
    IF v_meta_hash IS NOT NULL THEN
      v_evidence := v_evidence || pg_catalog.jsonb_build_object('metaHash', v_meta_hash);
    END IF;
    v_sub_status := 'unsubscribed';

    SELECT s.status
    INTO v_prev_sub_status
    FROM ludy_email.subscription s
    WHERE s.org_id = v_ak.org_id
      AND s.contact_point_id = v_cp_id
      AND s.topic_id = v_topic.id
    FOR UPDATE;

    INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
    VALUES (v_ak.org_id, v_cp_id, v_topic.id, 'opt_out', 'api', 'api', v_evidence, v_now)
    RETURNING id INTO v_event_id;

    INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
    VALUES (v_ak.org_id, v_cp_id, v_topic.id, 'unsubscribed', v_event_id, v_now, v_now)
    ON CONFLICT (org_id, contact_point_id, topic_id) DO UPDATE
      SET status = EXCLUDED.status,
          latest_event_id = EXCLUDED.latest_event_id,
          updated_at = EXCLUDED.updated_at
    RETURNING id INTO v_sub_id;

    IF v_prev_sub_status IS DISTINCT FROM 'unsubscribed' THEN
      PERFORM ludy_email.webhook_enqueue_internal(v_ak.org_id, 'email.unsubscribed', NULL, NULL, v_now, v_cp_id, v_topic.id);
    END IF;

    UPDATE ludy_email.opt_in_token
    SET consumed_at = v_now
    WHERE org_id = v_ak.org_id
      AND contact_point_id = v_cp_id
      AND topic_id = v_topic.id
      AND consumed_at IS NULL;
  END IF;

  v_audit_hash := COALESCE(
    CASE WHEN p_request_hash IS NOT NULL AND p_request_hash ~ '^[0-9a-f]{64}$' THEN p_request_hash ELSE NULL END,
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_ak.key_id::text || ':' || v_event_id::text, 'UTF8')), 'hex')
  );

  INSERT INTO ludy_kernel.audit_event (
    org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail
  )
  VALUES (
    v_ak.org_id,
    v_now,
    'system',
    NULL,
    'email.api_v1.subscriptions.record',
    ludy_kernel.uuid_v7(),
    'ok',
    NULL,
    v_sub_id,
    v_audit_hash,
    pg_catalog.jsonb_build_object(
      'apiKeyId', v_ak.key_id,
      'keyPrefix', v_ak.key_prefix,
      'contactPointId', v_cp_id,
      'topicId', v_topic.id,
      'action', v_action,
      'basis', v_basis,
      'status', v_sub_status,
      'eventId', v_event_id,
      'confirmationQueued', v_msg_id IS NOT NULL
    )
  );

  v_response := pg_catalog.jsonb_build_object(
    'subscriptionId', v_sub_id,
    'contactPointId', v_cp_id,
    'topicId', v_topic.id,
    'action', v_action,
    'basis', v_basis,
    'status', v_sub_status,
    'eventId', v_event_id,
    'confirmationQueued', v_msg_id IS NOT NULL,
    'confirmationMessageId', v_msg_id
  );

  IF v_idem_key IS NOT NULL THEN
    INSERT INTO ludy_kernel.idempotency_key (org_id, actor_key, key, command, request_sha256, response, created_at)
    VALUES (v_ak.org_id, v_idem_actor, v_idem_key, 'email.api_v1.subscriptions.record', p_request_hash, v_response, v_now)
    ON CONFLICT (org_id, actor_key, key) DO NOTHING;
  END IF;

  RETURN pg_catalog.jsonb_build_object('status', 'ok', 'replayed', false, 'response', v_response);
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_subscription_record(text, text, text, uuid, text, uuid, text, text, jsonb, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_subscription_record(text, text, text, uuid, text, uuid, text, text, jsonb, text) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_subscription_record(text, text, text, uuid, text, uuid, text, text, jsonb, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 9. pg-boss queues for External Email API outbound webhooks
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #10370 register pg-boss queue email-hook-deliver for External Email API outbound webhook delivery
SELECT ludy_jobs.create_queue('email-hook-deliver', '{"policy":"stately","deadLetter":"kernel-job.dlq"}'::jsonb);
-- migration-lint: cross-module #10370 register pg-boss queue email-hook-sweep for External Email API outbound webhook sweep
SELECT ludy_jobs.create_queue('email-hook-sweep', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);

-- ---------------------------------------------------------------------------
-- 10. ludy_kernel.org_purge(integer) restatement (#10370)
--     Deletes ludy_email.webhook_delivery and ludy_email.webhook_endpoint
--     before ludy_kernel.contact_point and ludy_kernel.mail_message.
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #10370 org_purge restates the full cross-module table list from 20270602210000_ludy_projects_scope_change_orders.sql to include ludy_email.webhook_delivery and ludy_email.webhook_endpoint ahead of ludy_kernel.contact_point and ludy_kernel.mail_message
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
    'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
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

-- migration-lint: cross-module #10370 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #10370 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #10370 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #10370 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
