-- SPDX-License-Identifier: AGPL-3.0-only
-- pgTAP database invariants for External Email API v1.1 Slice 3 signed outbound
-- delivery webhooks (ludy_email.webhook_endpoint, ludy_email.webhook_delivery,
-- PII-minimal payload CHECK, source/contact isolation, 7-day circuit breaker, and
-- org_purge cleanup; issue #10370).
-- Protected gate file (`_*.test.sql`). Runs as superuser inside a rolled-back transaction.
SELECT plan(46);

-- ---------------------------------------------------------------------------
-- 1. Machinery tables: structure, RLS enabled, zero policies, zero runtime grants
-- ---------------------------------------------------------------------------
SELECT has_table('ludy_email', 'webhook_endpoint', 'ludy_email.webhook_endpoint exists');
SELECT col_is_pk('ludy_email', 'webhook_endpoint', ARRAY['org_id', 'id']::name[], 'webhook_endpoint PK is (org_id, id)');
SELECT ok(
  (SELECT c.relrowsecurity FROM pg_catalog.pg_class c WHERE c.oid = 'ludy_email.webhook_endpoint'::regclass),
  'ludy_email.webhook_endpoint has RLS enabled'
);
SELECT is(
  (SELECT count(*)::bigint FROM pg_catalog.pg_policies WHERE schemaname = 'ludy_email' AND tablename = 'webhook_endpoint'),
  0::bigint,
  'ludy_email.webhook_endpoint has zero RLS policies (definer-only machinery)'
);
SELECT ok(
  NOT pg_catalog.has_table_privilege('public', 'ludy_email.webhook_endpoint', 'SELECT, INSERT, UPDATE, DELETE')
  AND NOT pg_catalog.has_table_privilege('ludy_tenant', 'ludy_email.webhook_endpoint', 'SELECT, INSERT, UPDATE, DELETE')
  AND NOT pg_catalog.has_table_privilege('ludy_app', 'ludy_email.webhook_endpoint', 'SELECT, INSERT, UPDATE, DELETE')
  AND NOT pg_catalog.has_table_privilege('ludy_worker', 'ludy_email.webhook_endpoint', 'SELECT, INSERT, UPDATE, DELETE'),
  'no runtime role holds direct table privileges on ludy_email.webhook_endpoint'
);

SELECT has_table('ludy_email', 'webhook_delivery', 'ludy_email.webhook_delivery exists');
SELECT col_is_pk('ludy_email', 'webhook_delivery', ARRAY['org_id', 'id']::name[], 'webhook_delivery PK is (org_id, id)');
SELECT ok(
  (SELECT c.relrowsecurity FROM pg_catalog.pg_class c WHERE c.oid = 'ludy_email.webhook_delivery'::regclass),
  'ludy_email.webhook_delivery has RLS enabled'
);
SELECT is(
  (SELECT count(*)::bigint FROM pg_catalog.pg_policies WHERE schemaname = 'ludy_email' AND tablename = 'webhook_delivery'),
  0::bigint,
  'ludy_email.webhook_delivery has zero RLS policies (definer-only machinery)'
);
SELECT ok(
  NOT pg_catalog.has_table_privilege('public', 'ludy_email.webhook_delivery', 'SELECT, INSERT, UPDATE, DELETE')
  AND NOT pg_catalog.has_table_privilege('ludy_tenant', 'ludy_email.webhook_delivery', 'SELECT, INSERT, UPDATE, DELETE')
  AND NOT pg_catalog.has_table_privilege('ludy_app', 'ludy_email.webhook_delivery', 'SELECT, INSERT, UPDATE, DELETE')
  AND NOT pg_catalog.has_table_privilege('ludy_worker', 'ludy_email.webhook_delivery', 'SELECT, INSERT, UPDATE, DELETE'),
  'no runtime role holds direct table privileges on ludy_email.webhook_delivery'
);

-- Worker-only definers are executable ONLY by ludy_worker (never ludy_app or public)
SELECT ok(
  pg_catalog.has_function_privilege('ludy_worker', 'ludy_email.webhook_open(integer)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_app', 'ludy_email.webhook_open(integer)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('public', 'ludy_email.webhook_open(integer)', 'EXECUTE')
  AND pg_catalog.has_function_privilege('ludy_worker', 'ludy_email.webhook_target(uuid)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_app', 'ludy_email.webhook_target(uuid)', 'EXECUTE')
  AND pg_catalog.has_function_privilege('ludy_worker', 'ludy_email.webhook_delivery_get(uuid,uuid)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_app', 'ludy_email.webhook_delivery_get(uuid,uuid)', 'EXECUTE')
  AND pg_catalog.has_function_privilege('ludy_worker', 'ludy_email.webhook_touch(uuid)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_app', 'ludy_email.webhook_touch(uuid)', 'EXECUTE')
  AND pg_catalog.has_function_privilege('ludy_worker', 'ludy_email.webhook_record(uuid,text,integer)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_app', 'ludy_email.webhook_record(uuid,text,integer)', 'EXECUTE'),
  'worker-only email webhook definers are granted exclusively to ludy_worker'
);

-- ---------------------------------------------------------------------------
-- 2. Strict PII-minimal payload allowlist (ludy_email.webhook_payload_ok)
-- ---------------------------------------------------------------------------
SELECT ok(
  ludy_email.webhook_payload_ok(
    '{"eventId":"01950000-0000-7000-8000-000000000001","eventType":"email.delivered","occurredAt":"2026-12-20T00:00:00.000Z","orgId":"01950000-0000-7000-8000-000000000002","status":"delivered","messageId":"01950000-0000-7000-8000-000000000003"}'::jsonb,
    '01950000-0000-7000-8000-000000000001'::uuid,
    '01950000-0000-7000-8000-000000000002'::uuid,
    'email.delivered',
    '01950000-0000-7000-8000-000000000003'::uuid,
    NULL,
    'queued'
  ),
  'webhook_payload_ok accepts valid email.delivered payload'
);

SELECT ok(
  ludy_email.webhook_payload_ok(
    '{"eventId":"01950000-0000-7000-8000-000000000001","eventType":"email.bounced","occurredAt":"2026-12-20T00:00:00.000Z","orgId":"01950000-0000-7000-8000-000000000002","status":"bounced","messageId":"01950000-0000-7000-8000-000000000003","bounceType":"hard"}'::jsonb,
    '01950000-0000-7000-8000-000000000001'::uuid,
    '01950000-0000-7000-8000-000000000002'::uuid,
    'email.bounced',
    '01950000-0000-7000-8000-000000000003'::uuid,
    NULL,
    'queued'
  ),
  'webhook_payload_ok accepts valid email.bounced payload with bounceType'
);

SELECT ok(
  ludy_email.webhook_payload_ok(
    '{"eventId":"01950000-0000-7000-8000-000000000001","eventType":"email.unsubscribed","occurredAt":"2026-12-20T00:00:00.000Z","orgId":"01950000-0000-7000-8000-000000000002","status":"unsubscribed","contactId":"01950000-0000-7000-8000-000000000004","topicId":"01950000-0000-7000-8000-000000000005"}'::jsonb,
    '01950000-0000-7000-8000-000000000001'::uuid,
    '01950000-0000-7000-8000-000000000002'::uuid,
    'email.unsubscribed',
    NULL,
    '01950000-0000-7000-8000-000000000004'::uuid,
    'queued'
  ),
  'webhook_payload_ok accepts valid email.unsubscribed payload'
);

SELECT ok(
  ludy_email.webhook_payload_ok(
    '{"eventId":"01950000-0000-7000-8000-000000000001","eventType":"ping","occurredAt":"2026-12-20T00:00:00.000Z","orgId":"01950000-0000-7000-8000-000000000002","status":"ok"}'::jsonb,
    '01950000-0000-7000-8000-000000000001'::uuid,
    '01950000-0000-7000-8000-000000000002'::uuid,
    'ping',
    NULL,
    NULL,
    'queued'
  ),
  'webhook_payload_ok accepts valid ping payload'
);

SELECT ok(
  NOT ludy_email.webhook_payload_ok(
    '{"eventId":"01950000-0000-7000-8000-000000000001","eventType":"email.delivered","occurredAt":"2026-12-20T00:00:00.000Z","orgId":"01950000-0000-7000-8000-000000000002","status":"delivered","messageId":"01950000-0000-7000-8000-000000000003","email":"victim@example.test"}'::jsonb,
    '01950000-0000-7000-8000-000000000001'::uuid,
    '01950000-0000-7000-8000-000000000002'::uuid,
    'email.delivered',
    '01950000-0000-7000-8000-000000000003'::uuid,
    NULL,
    'queued'
  ),
  'webhook_payload_ok rejects payloads containing raw email address'
);

SELECT ok(
  NOT ludy_email.webhook_payload_ok(
    '{"eventId":"01950000-0000-7000-8000-000000000001","eventType":"email.delivered","occurredAt":"2026-12-20T00:00:00.000Z","orgId":"01950000-0000-7000-8000-000000000002","status":"delivered","messageId":"01950000-0000-7000-8000-000000000003","subject":"Secret","body":"Confidential"}'::jsonb,
    '01950000-0000-7000-8000-000000000001'::uuid,
    '01950000-0000-7000-8000-000000000002'::uuid,
    'email.delivered',
    '01950000-0000-7000-8000-000000000003'::uuid,
    NULL,
    'queued'
  ),
  'webhook_payload_ok rejects payloads containing subject or body'
);

SELECT ok(
  NOT ludy_email.webhook_payload_ok(
    '{"eventId":"01950000-0000-7000-8000-000000000001","eventType":"email.delivered","occurredAt":"2026-12-20T00:00:00.000Z","orgId":"01950000-0000-7000-8000-000000000002","status":"bounced","messageId":"01950000-0000-7000-8000-000000000003"}'::jsonb,
    '01950000-0000-7000-8000-000000000001'::uuid,
    '01950000-0000-7000-8000-000000000002'::uuid,
    'email.delivered',
    '01950000-0000-7000-8000-000000000003'::uuid,
    NULL,
    'queued'
  ),
  'webhook_payload_ok rejects mismatched eventType/status pair'
);

-- ---------------------------------------------------------------------------
-- 3. Seed org, endpoints, mail rows, and contacts
-- ---------------------------------------------------------------------------
SELECT set_config('test.u_a', ludy_kernel.identity_upsert('pgtap', 'ewh-a', 'ewh-a@example.test', 'Webhook Org A')::text, true);
SELECT set_config('test.o_a', ludy_kernel.create_or_replay_org(current_setting('test.u_a')::uuid, 'pgtap-ewh-a', 'Webhook Org A', NULL)::text, true);

SELECT throws_ok($$
  INSERT INTO ludy_email.webhook_endpoint (org_id, url, events, enabled, key_id, secret_envelope, secret_hint, created_by)
  VALUES (current_setting('test.o_a')::uuid, 'http://hooks.example.test/insecure', ARRAY['email.delivered']::text[], true, 'k1', repeat('A', 32), 'whk_00000001', current_setting('test.u_a')::uuid)
$$, '23514', NULL, 'webhook_endpoint rejects non-HTTPS URL');

INSERT INTO ludy_email.webhook_endpoint (org_id, id, url, events, enabled, key_id, secret_envelope, secret_hint, created_by)
VALUES (
  current_setting('test.o_a')::uuid,
  '00000000-0000-7000-8000-000000000201',
  'https://hooks.example.test/email',
  ARRAY['email.delivered', 'email.bounced', 'email.complained', 'email.unsubscribed']::text[],
  true,
  'k1',
  repeat('A', 32),
  'whk_00000002',
  current_setting('test.u_a')::uuid
);

SELECT throws_ok($$
  INSERT INTO ludy_email.webhook_delivery (org_id, id, endpoint_id, event_type, status, payload_json)
  VALUES (
    current_setting('test.o_a')::uuid,
    '01950000-0000-7000-8000-000000000001',
    '00000000-0000-7000-8000-000000000201',
    'ping',
    'queued',
    jsonb_build_object(
      'eventId', '01950000-0000-7000-8000-000000000001',
      'eventType', 'ping',
      'occurredAt', '2026-12-20T00:00:00.000Z',
      'orgId', current_setting('test.o_a'),
      'status', 'ok',
      'recipient', 'leak@example.test'
    )
  )
$$, '23514', NULL, 'webhook_delivery CHECK rejects extra PII keys in payload_json');

-- Trigger drops queued deliveries when endpoint is disabled
INSERT INTO ludy_email.webhook_delivery (org_id, id, endpoint_id, event_type, status, payload_json)
VALUES (
  current_setting('test.o_a')::uuid,
  '00000000-0000-7000-8000-000000000210',
  '00000000-0000-7000-8000-000000000201',
  'ping',
  'queued',
  jsonb_build_object(
    'eventId', '00000000-0000-7000-8000-000000000210',
    'eventType', 'ping',
    'occurredAt', '2026-12-20T00:00:00.000Z',
    'orgId', current_setting('test.o_a'),
    'status', 'ok'
  )
);

UPDATE ludy_email.webhook_endpoint
   SET enabled = false
 WHERE org_id = current_setting('test.o_a')::uuid
   AND id = '00000000-0000-7000-8000-000000000201';

SELECT is(
  (SELECT status FROM ludy_email.webhook_delivery WHERE org_id = current_setting('test.o_a')::uuid AND id = '00000000-0000-7000-8000-000000000210'),
  'dropped',
  'disabling webhook_endpoint automatically drops queued deliveries'
);

-- Re-enable endpoint for isolation tests
UPDATE ludy_email.webhook_endpoint
   SET enabled = true
 WHERE org_id = current_setting('test.o_a')::uuid
   AND id = '00000000-0000-7000-8000-000000000201';

-- ---------------------------------------------------------------------------
-- 4. Isolation: mail_message.source = 'email.api_v1' and API-managed contacts
-- ---------------------------------------------------------------------------
INSERT INTO ludy_kernel.mail_message (org_id, id, stream, source, template_key, to_hash, subject, payload, message_id_header, status)
VALUES
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000301', 'transactional', 'email.api_v1', 'email.api_v1', ludy_kernel.mail_address_hash('api-user@example.test'), 'Receipt', '{}'::jsonb, '<m301@example.test>', 'sending'),
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000302', 'marketing', 'email.campaign', 'email.campaign', ludy_kernel.mail_address_hash('camp-user@example.test'), 'Promo', '{}'::jsonb, '<m302@example.test>', 'sending'),
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000303', 'transactional', 'email.api_v1.doi', 'email.signup_confirm', ludy_kernel.mail_address_hash('doi-user@example.test'), 'Confirm', '{}'::jsonb, '<m303@example.test>', 'sending');

-- Enter sealed system context for Org A
SELECT ludy_kernel.enter_system_context(current_setting('test.o_a')::uuid);

SELECT is(
  ludy_email.webhook_enqueue_event('email.delivered', '00000000-0000-7000-8000-000000000301', NULL, now(), NULL, NULL),
  1,
  'webhook_enqueue_event enqueues delivery for source = email.api_v1'
);

SELECT is(
  ludy_email.webhook_enqueue_event('email.delivered', '00000000-0000-7000-8000-000000000302', NULL, now(), NULL, NULL),
  0,
  'webhook_enqueue_event ignores source = email.campaign'
);

SELECT is(
  ludy_email.webhook_enqueue_event('email.delivered', '00000000-0000-7000-8000-000000000303', NULL, now(), NULL, NULL),
  0,
  'webhook_enqueue_event ignores source = email.api_v1.doi'
);

-- Seed two contacts: one non-API CRM contact, one API-managed (matched by email.api_v1 mail_message)
INSERT INTO ludy_kernel.party (org_id, id, kind, name, source_trust)
VALUES
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000401', 'person', 'CRM Only', 'user'),
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000402', 'person', 'API Recipient', 'external');

INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust)
VALUES
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000411', '00000000-0000-7000-8000-000000000401', 'email', 'crm-only@example.test', 'user'),
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000412', '00000000-0000-7000-8000-000000000402', 'email', 'api-user@example.test', 'external');

SELECT is(
  ludy_email.webhook_enqueue_event('email.unsubscribed', NULL, NULL, now(), '00000000-0000-7000-8000-000000000411', NULL),
  0,
  'webhook_enqueue_event ignores email.unsubscribed for non-API contact'
);

SELECT is(
  ludy_email.webhook_enqueue_event('email.unsubscribed', NULL, NULL, now(), '00000000-0000-7000-8000-000000000412', NULL),
  1,
  'webhook_enqueue_event enqueues email.unsubscribed for API-managed contact'
);

-- ---------------------------------------------------------------------------
-- 5. 7-day consecutive failure circuit breaker
-- ---------------------------------------------------------------------------
UPDATE ludy_email.webhook_endpoint
   SET failing_since = now() - interval '8 days',
       consecutive_failures = 5
 WHERE org_id = current_setting('test.o_a')::uuid
   AND id = '00000000-0000-7000-8000-000000000201';

SELECT set_config(
  'test.fail_del_id',
  (SELECT id::text FROM ludy_email.webhook_delivery WHERE org_id = current_setting('test.o_a')::uuid AND status = 'queued' ORDER BY created_at DESC LIMIT 1),
  true
);

SELECT ludy_email.webhook_record(current_setting('test.fail_del_id')::uuid, 'failed', 503);

SELECT ok(
  (SELECT NOT enabled AND paused_reason = 'failing' FROM ludy_email.webhook_endpoint WHERE org_id = current_setting('test.o_a')::uuid AND id = '00000000-0000-7000-8000-000000000201'),
  '7-day consecutive failure circuit breaker auto-pauses endpoint with paused_reason = failing'
);

-- ---------------------------------------------------------------------------
-- 5b. Dead-letter status filtering and safe manual replay (#10876)
-- ---------------------------------------------------------------------------
SELECT has_column('ludy_email', 'webhook_delivery', 'replayed_from_id', 'ludy_email.webhook_delivery has replayed_from_id column');
SELECT has_column('ludy_email', 'webhook_delivery', 'is_replay', 'ludy_email.webhook_delivery has is_replay column');

SELECT ok(
  pg_catalog.has_function_privilege('ludy_app', 'ludy_email.webhook_deliveries_list(uuid, integer, text)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('public', 'ludy_email.webhook_deliveries_list(uuid, integer, text)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_tenant', 'ludy_email.webhook_deliveries_list(uuid, integer, text)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_worker', 'ludy_email.webhook_deliveries_list(uuid, integer, text)', 'EXECUTE')
  AND pg_catalog.has_function_privilege('ludy_app', 'ludy_email.webhook_replay(uuid)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('public', 'ludy_email.webhook_replay(uuid)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_tenant', 'ludy_email.webhook_replay(uuid)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_worker', 'ludy_email.webhook_replay(uuid)', 'EXECUTE'),
  'webhook_deliveries_list(3-arg) and webhook_replay are executable by ludy_app only'
);

-- Switch superuser context to Org A owner to verify admin definers
SELECT ludy_kernel.ctx_write(pg_catalog.jsonb_build_object(
  'v', 1,
  'org', current_setting('test.o_a')::uuid,
  'actor', 'user',
  'user', current_setting('test.u_a')::uuid,
  'role', 'owner',
  'le_scope', pg_catalog.jsonb_build_array('*'),
  'flags', '[]'::jsonb
));

SELECT ok(
  pg_catalog.jsonb_array_length(
    ludy_email.webhook_deliveries_list('00000000-0000-7000-8000-000000000201'::uuid, 50, 'failed')
  ) = 1
  AND (
    ludy_email.webhook_deliveries_list('00000000-0000-7000-8000-000000000201'::uuid, 50, 'failed') -> 0 ->> 'id'
  ) = current_setting('test.fail_del_id')
  AND (
    ludy_email.webhook_deliveries_list('00000000-0000-7000-8000-000000000201'::uuid, 50, 'failed') -> 0 ? 'replayedFromId'
  )
  AND (
    ludy_email.webhook_deliveries_list('00000000-0000-7000-8000-000000000201'::uuid, 50, 'failed') -> 0 ->> 'hasActiveReplay'
  )::boolean = false,
  'webhook_deliveries_list(3-arg) filters strictly to failed deliveries'
);

SELECT ok(
  pg_catalog.jsonb_array_length(
    ludy_email.webhook_deliveries_list('00000000-0000-7000-8000-000000000201'::uuid, 50, 'dropped')
  ) >= 1
  AND NOT EXISTS (
    SELECT 1
    FROM pg_catalog.jsonb_array_elements(
      ludy_email.webhook_deliveries_list('00000000-0000-7000-8000-000000000201'::uuid, 50, 'dropped')
    ) AS e
    WHERE e ->> 'status' <> 'dropped'
  ),
  'webhook_deliveries_list(3-arg) filters strictly to dropped deliveries'
);

SELECT throws_ok($$
  SELECT ludy_email.webhook_deliveries_list('00000000-0000-7000-8000-000000000201'::uuid, 50, 'bogus')
$$, '22023', 'EMAIL_WEBHOOK_INVALID', 'webhook_deliveries_list(3-arg) rejects unknown status');

-- Endpoint is currently circuit-broken/disabled -> replay refuses with EMAIL_WEBHOOK_DISABLED
SELECT throws_ok($$
  SELECT ludy_email.webhook_replay(current_setting('test.fail_del_id')::uuid)
$$, '22023', 'EMAIL_WEBHOOK_DISABLED', 'webhook_replay refuses disabled or circuit-broken endpoint');

-- Re-enable endpoint for replay tests
UPDATE ludy_email.webhook_endpoint
   SET enabled = true,
       paused_reason = NULL,
       failing_since = NULL,
       consecutive_failures = 0
 WHERE org_id = current_setting('test.o_a')::uuid
   AND id = '00000000-0000-7000-8000-000000000201';

SELECT set_config(
  'test.replay1',
  ludy_email.webhook_replay(current_setting('test.fail_del_id')::uuid)::text,
  true
);

SELECT ok(
  (current_setting('test.replay1')::jsonb ->> 'id') <> current_setting('test.fail_del_id')
  AND (current_setting('test.replay1')::jsonb ->> 'status') = 'queued'
  AND (current_setting('test.replay1')::jsonb ->> 'replayedFromId') = current_setting('test.fail_del_id')
  AND (current_setting('test.replay1')::jsonb ->> 'isReplay')::boolean = true
  AND (current_setting('test.replay1')::jsonb -> 'payload' ->> 'eventId') = (current_setting('test.replay1')::jsonb ->> 'id')
  AND (current_setting('test.replay1')::jsonb -> 'payload' ->> 'eventType') = 'email.unsubscribed',
  'webhook_replay enqueues a fresh queued delivery with new eventId, isReplay=true, and replayedFromId lineage'
);

SELECT throws_ok($$
  SELECT ludy_email.webhook_replay(current_setting('test.fail_del_id')::uuid)
$$, '22023', 'EMAIL_WEBHOOK_REPLAY_PENDING', 'webhook_replay refuses duplicate replay while a queued replay already exists');

SELECT ok(
  (
    ludy_email.webhook_deliveries_list('00000000-0000-7000-8000-000000000201'::uuid, 50, 'failed') -> 0 ->> 'hasActiveReplay'
  )::boolean = true,
  'webhook_deliveries_list(3-arg, failed) reports hasActiveReplay=true even when the queued replay is filtered out'
);

SELECT ok(
  (SELECT status = 'failed' AND replayed_from_id IS NULL FROM ludy_email.webhook_delivery WHERE org_id = current_setting('test.o_a')::uuid AND id = current_setting('test.fail_del_id')::uuid),
  'webhook_replay preserves the original failed delivery row unmutated'
);

SELECT throws_ok($$
  SELECT ludy_email.webhook_replay((current_setting('test.replay1')::jsonb ->> 'id')::uuid)
$$, '22023', 'EMAIL_WEBHOOK_REPLAY_NOT_FAILED', 'webhook_replay refuses non-failed delivery');

-- Insert a failed delivery with NULL payload_json to verify payload presence guard
INSERT INTO ludy_email.webhook_delivery (org_id, id, endpoint_id, event_type, status, payload_json)
VALUES (
  current_setting('test.o_a')::uuid,
  '00000000-0000-7000-8000-000000000299',
  '00000000-0000-7000-8000-000000000201',
  'ping',
  'failed',
  NULL
);

SELECT throws_ok($$
  SELECT ludy_email.webhook_replay('00000000-0000-7000-8000-000000000299'::uuid)
$$, '22023', 'EMAIL_WEBHOOK_REPLAY_NO_PAYLOAD', 'webhook_replay refuses failed delivery with NULL payload');

-- Chained replay: mark replay1 (B) failed and replay B -> C must normalize replayedFromId to root A
-- and block replaying A with EMAIL_WEBHOOK_REPLAY_PENDING while C is queued.
UPDATE ludy_email.webhook_delivery
   SET status = 'failed'
 WHERE org_id = current_setting('test.o_a')::uuid
   AND id = (current_setting('test.replay1')::jsonb ->> 'id')::uuid;

SELECT set_config(
  'test.replay2',
  ludy_email.webhook_replay((current_setting('test.replay1')::jsonb ->> 'id')::uuid)::text,
  true
);

SELECT ok(
  (current_setting('test.replay2')::jsonb ->> 'replayedFromId') = current_setting('test.fail_del_id')
  AND (current_setting('test.replay2')::jsonb ->> 'isReplay')::boolean = true,
  'chained webhook_replay normalizes replayedFromId to the original root delivery'
);

SELECT throws_ok($$
  SELECT ludy_email.webhook_replay(current_setting('test.fail_del_id')::uuid)
$$, '22023', 'EMAIL_WEBHOOK_REPLAY_PENDING', 'chained active replay blocks replaying the original root delivery');

-- Trigger 8 more replays (total 10 in 1 minute, marking each preceding replay failed so pending-replay guard
-- allows retry, and simulating retention prune nulling replayed_from_id on one row to prove is_replay enforces 10/min)
DO $$
DECLARE
  i integer;
  v_prev_id uuid := (current_setting('test.replay2')::jsonb ->> 'id')::uuid;
  v_res jsonb;
BEGIN
  UPDATE ludy_email.webhook_delivery
     SET status = 'failed',
         replayed_from_id = NULL
   WHERE org_id = current_setting('test.o_a')::uuid
     AND id = v_prev_id;

  FOR i IN 3..10 LOOP
    v_res := ludy_email.webhook_replay(current_setting('test.fail_del_id')::uuid);
    v_prev_id := (v_res ->> 'id')::uuid;
    UPDATE ludy_email.webhook_delivery
       SET status = 'failed'
     WHERE org_id = current_setting('test.o_a')::uuid
       AND id = v_prev_id;
  END LOOP;
END $$;

SELECT throws_ok($$
  SELECT ludy_email.webhook_replay(current_setting('test.fail_del_id')::uuid)
$$, '22023', 'EMAIL_WEBHOOK_REPLAY_RATE_LIMITED', 'webhook_replay enforces 10 replays per minute per org cap');

-- Agent context (ctx_agent_id IS NOT NULL) is rejected with 42501
SELECT ludy_kernel.ctx_write(pg_catalog.jsonb_build_object(
  'v', 1,
  'org', current_setting('test.o_a')::uuid,
  'actor', 'user',
  'user', current_setting('test.u_a')::uuid,
  'agent', '00000000-0000-7000-8000-000000000999'::uuid,
  'role', 'owner',
  'le_scope', pg_catalog.jsonb_build_array('*'),
  'flags', '[]'::jsonb
));

SELECT throws_ok($$
  SELECT ludy_email.webhook_replay(current_setting('test.fail_del_id')::uuid)
$$, '42501', 'EMAIL_WEBHOOK_FORBIDDEN', 'webhook_replay refuses agent callers');

-- Restore system context before org_purge
SELECT ludy_kernel.ctx_write(pg_catalog.jsonb_build_object(
  'v', 1,
  'org', current_setting('test.o_a')::uuid,
  'actor', 'system',
  'le_scope', pg_catalog.jsonb_build_array('*'),
  'flags', '[]'::jsonb
));

-- ---------------------------------------------------------------------------
-- 6. org_purge deletes webhook_delivery and webhook_endpoint cleanly
-- ---------------------------------------------------------------------------
SET LOCAL session_replication_role = replica;
UPDATE ludy_kernel.tenant
   SET status = 'offboarding'
 WHERE org_id = current_setting('test.o_a')::uuid;
INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
VALUES
  (current_setting('test.o_a')::uuid, now() - interval '40 days', 'user', current_setting('test.u_a')::uuid, 'kernel.org.offboard', '00000000-0000-7000-8000-000000000501', 'ok', repeat('0', 64), '{}'::jsonb),
  (current_setting('test.o_a')::uuid, now() - interval '31 days', 'system', NULL, 'kernel.org.export.record', '00000000-0000-7000-8000-000000000502', 'ok', repeat('0', 64), '{"format":"crove.org-export.v2","file_count":1}'::jsonb);
SET LOCAL session_replication_role = DEFAULT;

SELECT is(
  (SELECT outcome FROM ludy_kernel.org_purge(30)),
  'ok',
  'org_purge completes cleanly for org holding email webhook rows'
);

SELECT is(
  (SELECT count(*)::bigint FROM ludy_email.webhook_delivery WHERE org_id = current_setting('test.o_a')::uuid)
  + (SELECT count(*)::bigint FROM ludy_email.webhook_endpoint WHERE org_id = current_setting('test.o_a')::uuid),
  0::bigint,
  'org_purge cleanly deletes webhook_delivery and webhook_endpoint rows'
);

SELECT * FROM finish();
