-- SPDX-License-Identifier: AGPL-3.0-only
-- pgTAP database invariants for unified org API keys (ludy_kernel.api_key) and
-- External Email API v1 (ludy_email.api_daily_usage, template.api_slug, and
-- orgless SECURITY DEFINER procedures, issue #10368).
-- Protected gate file (`_*.test.sql`). Runs as superuser inside a rolled-back transaction.
SELECT plan(24);

-- ---------------------------------------------------------------------------
-- 1. Machinery tables: structure, RLS enabled, zero policies, zero runtime grants
-- ---------------------------------------------------------------------------
SELECT has_table('ludy_kernel', 'api_key', 'ludy_kernel.api_key exists');
SELECT col_is_pk('ludy_kernel', 'api_key', ARRAY['org_id', 'id']::name[], 'api_key PK is (org_id, id)');
SELECT ok(
  (SELECT c.relrowsecurity FROM pg_catalog.pg_class c WHERE c.oid = 'ludy_kernel.api_key'::regclass),
  'ludy_kernel.api_key has RLS enabled'
);
SELECT is(
  (SELECT count(*)::bigint FROM pg_catalog.pg_policies WHERE schemaname = 'ludy_kernel' AND tablename = 'api_key'),
  0::bigint,
  'ludy_kernel.api_key has zero RLS policies (definer-only machinery)'
);
SELECT ok(
  NOT pg_catalog.has_table_privilege('public', 'ludy_kernel.api_key', 'SELECT, INSERT, UPDATE, DELETE')
  AND NOT pg_catalog.has_table_privilege('ludy_tenant', 'ludy_kernel.api_key', 'SELECT, INSERT, UPDATE, DELETE')
  AND NOT pg_catalog.has_table_privilege('ludy_app', 'ludy_kernel.api_key', 'SELECT, INSERT, UPDATE, DELETE')
  AND NOT pg_catalog.has_table_privilege('ludy_worker', 'ludy_kernel.api_key', 'SELECT, INSERT, UPDATE, DELETE'),
  'no runtime role holds direct table privileges on ludy_kernel.api_key'
);

SELECT has_table('ludy_email', 'api_daily_usage', 'ludy_email.api_daily_usage exists');
SELECT col_is_pk('ludy_email', 'api_daily_usage', ARRAY['org_id', 'id']::name[], 'api_daily_usage PK is (org_id, id)');
SELECT ok(
  (SELECT c.relrowsecurity FROM pg_catalog.pg_class c WHERE c.oid = 'ludy_email.api_daily_usage'::regclass),
  'ludy_email.api_daily_usage has RLS enabled'
);
SELECT ok(
  NOT pg_catalog.has_table_privilege('public', 'ludy_email.api_daily_usage', 'SELECT, INSERT, UPDATE, DELETE')
  AND NOT pg_catalog.has_table_privilege('ludy_tenant', 'ludy_email.api_daily_usage', 'SELECT, INSERT, UPDATE, DELETE')
  AND NOT pg_catalog.has_table_privilege('ludy_app', 'ludy_email.api_daily_usage', 'SELECT, INSERT, UPDATE, DELETE')
  AND NOT pg_catalog.has_table_privilege('ludy_worker', 'ludy_email.api_daily_usage', 'SELECT, INSERT, UPDATE, DELETE'),
  'no runtime role holds direct table privileges on ludy_email.api_daily_usage'
);

-- ---------------------------------------------------------------------------
-- 2. Seed two orgs and keys
-- ---------------------------------------------------------------------------
SELECT set_config('test.u_a', ludy_kernel.identity_upsert('pgtap', 'eapi-a', 'eapi-a@example.test', 'Email API A')::text, true);
SELECT set_config('test.u_b', ludy_kernel.identity_upsert('pgtap', 'eapi-b', 'eapi-b@example.test', 'Email API B')::text, true);
SELECT set_config('test.o_a', ludy_kernel.create_or_replay_org(current_setting('test.u_a')::uuid, 'pgtap-eapi-a', 'Email API Org A', NULL)::text, true);
SELECT set_config('test.o_b', ludy_kernel.create_or_replay_org(current_setting('test.u_b')::uuid, 'pgtap-eapi-b', 'Email API Org B', NULL)::text, true);

-- Constraints on ludy_kernel.api_key
SELECT throws_ok($$
  INSERT INTO ludy_kernel.api_key (org_id, name, key_prefix, key_sha256, scopes)
  VALUES (current_setting('test.o_a')::uuid, 'Bad Scope', 'ludy_ak_12345678', repeat('a', 64), ARRAY['admin:all']::text[])
$$, '23514', NULL, 'api_key rejects unknown scopes');

SELECT throws_ok($$
  INSERT INTO ludy_kernel.api_key (org_id, name, key_prefix, key_sha256, scopes)
  VALUES (current_setting('test.o_a')::uuid, 'Bad Prefix', 'ludy_sk_12345678', repeat('b', 64), ARRAY['email:send']::text[])
$$, '23514', NULL, 'api_key rejects non-ludy_ak_ prefix');

-- Custom transactional template api_slug constraints
SELECT lives_ok($$
  INSERT INTO ludy_email.template (org_id, kind, slot, api_slug, locale, name, subject, preheader, blocks, created_by)
  VALUES (current_setting('test.o_a')::uuid, 'transactional', NULL, 'order-receipt', 'en', 'Order Receipt', 'Order {{order_id}}', '', '[{"type":"text","text":"Hi"}]'::jsonb, current_setting('test.u_a')::uuid)
$$, 'transactional template accepts custom api_slug without built-in slot');

SELECT throws_ok($$
  INSERT INTO ludy_email.template (org_id, kind, slot, api_slug, locale, name, subject, preheader, blocks, created_by)
  VALUES (current_setting('test.o_a')::uuid, 'transactional', NULL, NULL, 'en', 'Neither', 'Subj', '', '[{"type":"text","text":"Hi"}]'::jsonb, current_setting('test.u_a')::uuid)
$$, '23514', NULL, 'transactional template requires either slot or api_slug');

SELECT throws_ok($$
  INSERT INTO ludy_email.template (org_id, kind, slot, api_slug, locale, name, subject, preheader, blocks, created_by)
  VALUES (current_setting('test.o_a')::uuid, 'transactional', NULL, 'order-receipt', 'en', 'Dup Slug', 'Subj', '', '[{"type":"text","text":"Hi"}]'::jsonb, current_setting('test.u_a')::uuid)
$$, '23505', NULL, 'active api_slug is unique per org');

SELECT lives_ok($$
  INSERT INTO ludy_email.template (org_id, kind, slot, api_slug, locale, name, subject, preheader, blocks, created_by)
  VALUES (current_setting('test.o_b')::uuid, 'transactional', NULL, 'order-receipt', 'en', 'Org B Receipt', 'Subj', '', '[{"type":"text","text":"Hi"}]'::jsonb, current_setting('test.u_b')::uuid)
$$, 'another org may reuse the same api_slug');

-- Seed active, send-only, expired, revoked, and foreign-org API keys
INSERT INTO ludy_kernel.api_key (org_id, id, name, key_prefix, key_sha256, scopes, created_by)
VALUES
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000101', 'Full A', 'ludy_ak_fulla001', repeat('1', 64), ARRAY['email:send', 'email:read']::text[], current_setting('test.u_a')::uuid),
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000102', 'Send Only A', 'ludy_ak_senda002', repeat('2', 64), ARRAY['email:send']::text[], current_setting('test.u_a')::uuid),
  (current_setting('test.o_b')::uuid, '00000000-0000-7000-8000-000000000105', 'Full B', 'ludy_ak_fullb005', repeat('5', 64), ARRAY['email:send', 'email:read']::text[], current_setting('test.u_b')::uuid);

INSERT INTO ludy_kernel.api_key (org_id, id, name, key_prefix, key_sha256, scopes, created_by, revoked_at)
VALUES (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000103', 'Revoked A', 'ludy_ak_revka003', repeat('3', 64), ARRAY['email:send']::text[], current_setting('test.u_a')::uuid, now() - interval '1 minute');

INSERT INTO ludy_kernel.api_key (org_id, id, name, key_prefix, key_sha256, scopes, created_by, expires_at)
VALUES (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000104', 'Expired A', 'ludy_ak_expra004', repeat('4', 64), ARRAY['email:send']::text[], current_setting('test.u_a')::uuid, now() - interval '1 minute');

-- Email app is on by default (tenant.apps_off = '{}'); set daily cap of 1 for org A.
INSERT INTO ludy_email.marketing_setting (org_id, api_daily_send_cap)
VALUES (current_setting('test.o_a')::uuid, 1)
ON CONFLICT (org_id) DO UPDATE SET api_daily_send_cap = 1;

-- ---------------------------------------------------------------------------
-- 3. Authentication, send, idempotency, cap, and status isolation
-- ---------------------------------------------------------------------------
SELECT is(
  (ludy_kernel.api_key_authenticate(repeat('1', 64), 'email') ->> 'status'),
  'ok',
  'api_key_authenticate accepts active key when email app is enabled'
);

SELECT is(
  (ludy_kernel.api_key_authenticate(repeat('3', 64), 'email') ->> 'status'),
  'unauthorized',
  'api_key_authenticate rejects revoked key'
);

SELECT is(
  (ludy_kernel.api_key_authenticate(repeat('4', 64), 'email') ->> 'status'),
  'unauthorized',
  'api_key_authenticate rejects expired key'
);

-- Disable email app on org A -> opaque not_found, then re-enable
UPDATE ludy_kernel.tenant
   SET apps_off = ARRAY['email']::text[],
       apps_version = apps_version + 1
 WHERE org_id = current_setting('test.o_a')::uuid;
SELECT is(
  (ludy_kernel.api_key_authenticate(repeat('1', 64), 'email') ->> 'status'),
  'not_found',
  'api_key_authenticate returns opaque not_found when email app is off'
);
UPDATE ludy_kernel.tenant
   SET apps_off = '{}'::text[],
       apps_version = apps_version + 1
 WHERE org_id = current_setting('test.o_a')::uuid;

-- Queue message #1 under cap=1
SELECT set_config(
  'test.send1',
  ludy_email.api_v1_send(
    repeat('1', 64),
    'idem-key-1',
    repeat('c', 64),
    'buyer@example.test',
    'Order 1001',
    'example.test',
    '{"subject":"Order 1001","preheader":"","locale":"en","blocks":[{"type":"text","text":"Confirmed"}],"fromName":"Org A","fromAddress":"noreply@example.test","orgName":"Org A"}'::jsonb,
    'email.api_v1'
  )::text,
  true
);

SELECT is(
  (current_setting('test.send1')::jsonb ->> 'status'),
  'ok',
  'api_v1_send queues transactional mail under daily cap'
);

-- Idempotent replay returns same messageId without consuming additional cap
SELECT is(
  (ludy_email.api_v1_send(
    repeat('1', 64),
    'idem-key-1',
    repeat('c', 64),
    'buyer@example.test',
    'Order 1001',
    'example.test',
    '{"subject":"Order 1001","preheader":"","locale":"en","blocks":[{"type":"text","text":"Confirmed"}],"fromName":"Org A","fromAddress":"noreply@example.test","orgName":"Org A"}'::jsonb,
    'email.api_v1'
  ) -> 'response' ->> 'messageId'),
  (current_setting('test.send1')::jsonb -> 'response' ->> 'messageId'),
  'api_v1_send replays identical Idempotency-Key with same messageId'
);

-- Conflicting payload with same Idempotency-Key returns idempotency_conflict
SELECT is(
  (ludy_email.api_v1_send(
    repeat('1', 64),
    'idem-key-1',
    repeat('d', 64),
    'buyer@example.test',
    'Order 1002',
    'example.test',
    '{"subject":"Order 1002","preheader":"","locale":"en","blocks":[{"type":"text","text":"Changed"}],"fromName":"Org A","fromAddress":"noreply@example.test","orgName":"Org A"}'::jsonb,
    'email.api_v1'
  ) ->> 'status'),
  'idempotency_conflict',
  'api_v1_send rejects mismatched payload for existing Idempotency-Key'
);

-- Second distinct send hits daily cap = 1
SELECT is(
  (ludy_email.api_v1_send(
    repeat('1', 64),
    'idem-key-2',
    repeat('e', 64),
    'buyer2@example.test',
    'Order 1002',
    'example.test',
    '{"subject":"Order 1002","preheader":"","locale":"en","blocks":[{"type":"text","text":"Second"}],"fromName":"Org A","fromAddress":"noreply@example.test","orgName":"Org A"}'::jsonb,
    'email.api_v1'
  ) ->> 'status'),
  'daily_cap_exceeded',
  'api_v1_send enforces atomic per-org daily cap'
);

-- Message status read: owning key with email:read succeeds, send-only key gets forbidden, foreign org gets message_not_found
SELECT is(
  (ludy_email.api_v1_message_get(repeat('1', 64), (current_setting('test.send1')::jsonb -> 'response' ->> 'messageId')::uuid) ->> 'status'),
  'ok',
  'api_v1_message_get returns status for owning org key with email:read'
);

SELECT is(
  (ludy_email.api_v1_message_get(repeat('2', 64), (current_setting('test.send1')::jsonb -> 'response' ->> 'messageId')::uuid) ->> 'status'),
  'forbidden',
  'api_v1_message_get rejects email:send-only key with forbidden'
);

SELECT is(
  (ludy_email.api_v1_message_get(repeat('5', 64), (current_setting('test.send1')::jsonb -> 'response' ->> 'messageId')::uuid) ->> 'status'),
  'message_not_found',
  'api_v1_message_get isolates messages across organizations'
);

SELECT * FROM finish();
