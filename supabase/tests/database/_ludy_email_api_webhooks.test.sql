-- SPDX-License-Identifier: AGPL-3.0-only
-- pgTAP database invariants for External Email API v1.1 Slice 3 signed outbound
-- delivery webhooks (ludy_email.webhook_endpoint, ludy_email.webhook_delivery,
-- PII-minimal payload CHECK, source/contact isolation, 7-day circuit breaker, and
-- org_purge cleanup; issue #10370).
-- Protected gate file (`_*.test.sql`). Runs as superuser inside a rolled-back transaction.
SELECT plan(29);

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
INSERT INTO ludy_kernel.mail_message (org_id, id, stream, source, template_key, to_hash, subject, payload, message_id_header, status, sent_at)
VALUES
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000301', 'transactional', 'email.api_v1', 'email.api_v1', ludy_kernel.mail_address_hash('api-user@example.test'), 'Receipt', '{}'::jsonb, '<m301@example.test>', 'sent', now()),
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000302', 'marketing', 'email.campaign', 'email.campaign', ludy_kernel.mail_address_hash('camp-user@example.test'), 'Promo', '{}'::jsonb, '<m302@example.test>', 'sent', now()),
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000303', 'transactional', 'email.api_v1.doi', 'email.signup_confirm', ludy_kernel.mail_address_hash('doi-user@example.test'), 'Confirm', '{}'::jsonb, '<m303@example.test>', 'sent', now());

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
  'purged',
  'org_purge completes cleanly for org holding email webhook rows'
);

SELECT is(
  (SELECT count(*)::bigint FROM ludy_email.webhook_delivery WHERE org_id = current_setting('test.o_a')::uuid)
  + (SELECT count(*)::bigint FROM ludy_email.webhook_endpoint WHERE org_id = current_setting('test.o_a')::uuid),
  0::bigint,
  'org_purge cleanly deletes webhook_delivery and webhook_endpoint rows'
);

SELECT * FROM finish();
