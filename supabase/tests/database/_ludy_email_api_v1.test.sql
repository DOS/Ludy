-- SPDX-License-Identifier: AGPL-3.0-only
-- pgTAP database invariants for unified org API keys (ludy_kernel.api_key) and
-- External Email API v1 (ludy_email.api_daily_usage, template.api_slug, and
-- orgless SECURITY DEFINER procedures, issue #10368).
-- Protected gate file (`_*.test.sql`). Runs as superuser inside a rolled-back transaction.
SELECT plan(63);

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

-- ---------------------------------------------------------------------------
-- 4. External Email API v1.2 discovery definers (#10764)
-- ---------------------------------------------------------------------------
SELECT ok(
  pg_catalog.has_function_privilege('ludy_app', 'ludy_email.api_v1_templates_list(text, text, text, integer, integer)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('public', 'ludy_email.api_v1_templates_list(text, text, text, integer, integer)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_tenant', 'ludy_email.api_v1_templates_list(text, text, text, integer, integer)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_worker', 'ludy_email.api_v1_templates_list(text, text, text, integer, integer)', 'EXECUTE'),
  'api_v1_templates_list is executable by ludy_app only'
);

SELECT ok(
  pg_catalog.has_function_privilege('ludy_app', 'ludy_email.api_v1_template_get(text, uuid)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('public', 'ludy_email.api_v1_template_get(text, uuid)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_tenant', 'ludy_email.api_v1_template_get(text, uuid)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_worker', 'ludy_email.api_v1_template_get(text, uuid)', 'EXECUTE'),
  'api_v1_template_get is executable by ludy_app only'
);

SELECT ok(
  pg_catalog.has_function_privilege('ludy_app', 'ludy_email.api_v1_domains_list(text)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('public', 'ludy_email.api_v1_domains_list(text)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_tenant', 'ludy_email.api_v1_domains_list(text)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_worker', 'ludy_email.api_v1_domains_list(text)', 'EXECUTE'),
  'api_v1_domains_list is executable by ludy_app only'
);

-- Publish org A's order-receipt template with version 1, then edit draft subject so we verify published snapshot isolation.
SELECT set_config(
  'test.tpl_pub_id',
  (SELECT id::text FROM ludy_email.template WHERE org_id = current_setting('test.o_a')::uuid AND api_slug = 'order-receipt' LIMIT 1),
  true
);
INSERT INTO ludy_email.template_version (org_id, template_id, version, subject, preheader, blocks, text_body, content_sha256, published_by)
VALUES (
  current_setting('test.o_a')::uuid,
  current_setting('test.tpl_pub_id')::uuid,
  1,
  'Published Order {{order_id}}',
  'For {{customer_name}}',
  '[{"type":"text","text":"Hi {{customer_name}}, order {{order_id}} confirmed."}]'::jsonb,
  'Hi {{customer_name}}, order {{order_id}} confirmed.',
  repeat('f', 64),
  current_setting('test.u_a')::uuid
);
UPDATE ludy_email.template
   SET published_version = 1,
       subject = 'Unpublished Draft Edit {{secret_draft}}'
 WHERE org_id = current_setting('test.o_a')::uuid
   AND id = current_setting('test.tpl_pub_id')::uuid;

-- Seed excluded templates in org A: unpublished draft, campaign, built-in slot override, and archived published template.
INSERT INTO ludy_email.template (org_id, id, kind, slot, api_slug, locale, name, subject, preheader, blocks, created_by)
VALUES
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000201', 'transactional', NULL, 'draft-only', 'vi', 'Draft Only', 'Draft', '', '[{"type":"text","text":"Draft"}]'::jsonb, current_setting('test.u_a')::uuid),
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000202', 'campaign', NULL, NULL, 'vi', 'Promo Campaign', 'Promo', '', '[{"type":"text","text":"Promo"}]'::jsonb, current_setting('test.u_a')::uuid),
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000203', 'transactional', 'org.invite', NULL, 'vi', 'Built-in Invite', 'Invite', '', '[{"type":"text","text":"Invite"}]'::jsonb, current_setting('test.u_a')::uuid),
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000204', 'transactional', NULL, 'archived-tpl', 'en', 'Archived Published', 'Old', '', '[{"type":"text","text":"Old"}]'::jsonb, current_setting('test.u_a')::uuid);

INSERT INTO ludy_email.template_version (org_id, template_id, version, subject, preheader, blocks, text_body, content_sha256, published_by)
VALUES
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000202', 1, 'Promo', '', '[{"type":"text","text":"Promo"}]'::jsonb, 'Promo', repeat('2', 64), current_setting('test.u_a')::uuid),
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000203', 1, 'Invite', '', '[{"type":"text","text":"Invite"}]'::jsonb, 'Invite', repeat('3', 64), current_setting('test.u_a')::uuid),
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000204', 1, 'Old', '', '[{"type":"text","text":"Old"}]'::jsonb, 'Old', repeat('4', 64), current_setting('test.u_a')::uuid);

UPDATE ludy_email.template
   SET published_version = 1
 WHERE org_id = current_setting('test.o_a')::uuid
   AND id IN ('00000000-0000-7000-8000-000000000202', '00000000-0000-7000-8000-000000000203', '00000000-0000-7000-8000-000000000204');
UPDATE ludy_email.template
   SET archived_at = now()
 WHERE org_id = current_setting('test.o_a')::uuid
   AND id = '00000000-0000-7000-8000-000000000204';

SELECT ok(
  (ludy_email.api_v1_templates_list(repeat('1', 64), NULL, NULL, 25, 0) ->> 'status') = 'ok'
  AND (ludy_email.api_v1_templates_list(repeat('1', 64), NULL, NULL, 25, 0) ->> 'total')::integer = 1
  AND (ludy_email.api_v1_templates_list(repeat('1', 64), NULL, NULL, 25, 0) -> 'templates' -> 0 ->> 'apiSlug') = 'order-receipt'
  AND (ludy_email.api_v1_templates_list(repeat('1', 64), NULL, NULL, 25, 0) -> 'templates' -> 0 ->> 'subject') = 'Published Order {{order_id}}',
  'api_v1_templates_list returns only active published custom api_slug templates using published_version snapshot'
);

SELECT ok(
  (ludy_email.api_v1_templates_list(repeat('1', 64), 'order-receipt', 'en', 25, 0) ->> 'total')::integer = 1
  AND (ludy_email.api_v1_templates_list(repeat('1', 64), 'order-receipt', 'vi', 25, 0) ->> 'total')::integer = 0,
  'api_v1_templates_list filters by slug and locale'
);

SELECT is(
  (ludy_email.api_v1_templates_list(repeat('2', 64), NULL, NULL, 25, 0) ->> 'status'),
  'forbidden',
  'api_v1_templates_list rejects email:send-only key with forbidden'
);

UPDATE ludy_kernel.tenant
   SET apps_off = ARRAY['email']::text[],
       apps_version = apps_version + 1
 WHERE org_id = current_setting('test.o_a')::uuid;
SELECT is(
  (ludy_email.api_v1_templates_list(repeat('1', 64), NULL, NULL, 25, 0) ->> 'status'),
  'not_found',
  'api_v1_templates_list returns opaque not_found when email app is off'
);
UPDATE ludy_kernel.tenant
   SET apps_off = '{}'::text[],
       apps_version = apps_version + 1
 WHERE org_id = current_setting('test.o_a')::uuid;

SELECT ok(
  (ludy_email.api_v1_template_get(repeat('1', 64), current_setting('test.tpl_pub_id')::uuid) ->> 'status') = 'ok'
  AND (ludy_email.api_v1_template_get(repeat('1', 64), current_setting('test.tpl_pub_id')::uuid) -> 'template' ->> 'contentSha256') = repeat('f', 64)
  AND (ludy_email.api_v1_template_get(repeat('1', 64), current_setting('test.tpl_pub_id')::uuid) -> 'template' ->> 'textBody') = 'Hi {{customer_name}}, order {{order_id}} confirmed.',
  'api_v1_template_get returns published detail for owning org key with email:read'
);

SELECT is(
  (ludy_email.api_v1_template_get(repeat('5', 64), current_setting('test.tpl_pub_id')::uuid) ->> 'status'),
  'template_not_found',
  'api_v1_template_get isolates templates across organizations'
);

SELECT ok(
  (ludy_email.api_v1_template_get(repeat('1', 64), '00000000-0000-7000-8000-000000000201'::uuid) ->> 'status') = 'template_not_found'
  AND (ludy_email.api_v1_template_get(repeat('1', 64), '00000000-0000-7000-8000-000000000202'::uuid) ->> 'status') = 'template_not_found'
  AND (ludy_email.api_v1_template_get(repeat('1', 64), '00000000-0000-7000-8000-000000000203'::uuid) ->> 'status') = 'template_not_found'
  AND (ludy_email.api_v1_template_get(repeat('1', 64), '00000000-0000-7000-8000-000000000204'::uuid) ->> 'status') = 'template_not_found',
  'api_v1_template_get excludes draft, campaign, built-in slot, and archived templates'
);

-- Seed sender domains in org A (2 verified + 1 pending) with non-empty verify_token and dkim_public_key.
INSERT INTO ludy_email.sender_domain (org_id, id, domain, status, verify_token, dkim_selector, dkim_public_key)
VALUES
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000301', 'older.acme-v12.test', 'pending', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'ludy1', repeat('A', 120)),
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000302', 'newest.acme-v12.test', 'pending', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'ludy2', repeat('B', 120)),
  (current_setting('test.o_a')::uuid, '00000000-0000-7000-8000-000000000303', 'pending.acme-v12.test', 'pending', 'cccccccccccccccccccccccccccccccc', 'ludy3', repeat('C', 120));

ALTER TABLE ludy_email.sender_domain DISABLE TRIGGER b_sender_domain_guard;
UPDATE ludy_email.sender_domain
   SET status = 'verified',
       txt_ok = true,
       spf_ok = true,
       dkim_ok = true,
       dmarc_present = true,
       verified_at = now() - interval '2 days',
       checked_at = now()
 WHERE org_id = current_setting('test.o_a')::uuid
   AND id = '00000000-0000-7000-8000-000000000301';
UPDATE ludy_email.sender_domain
   SET status = 'verified',
       txt_ok = true,
       spf_ok = true,
       dkim_ok = true,
       dmarc_present = false,
       verified_at = now() - interval '1 hour',
       checked_at = now()
 WHERE org_id = current_setting('test.o_a')::uuid
   AND id = '00000000-0000-7000-8000-000000000302';
ALTER TABLE ludy_email.sender_domain ENABLE ALWAYS TRIGGER b_sender_domain_guard;

SELECT ok(
  (ludy_email.api_v1_domains_list(repeat('1', 64)) ->> 'status') = 'ok'
  AND (ludy_email.api_v1_domains_list(repeat('1', 64)) ->> 'verifiedCount')::integer = 2
  AND (ludy_email.api_v1_domains_list(repeat('1', 64)) -> 'domains' -> 0 ->> 'domain') = 'newest.acme-v12.test'
  AND (ludy_email.api_v1_domains_list(repeat('1', 64)) -> 'domains' -> 0 ->> 'isDefault')::boolean = true
  AND (ludy_email.api_v1_domains_list(repeat('1', 64)) -> 'domains' -> 1 ->> 'isDefault')::boolean = false,
  'api_v1_domains_list orders default verified domain first and counts verified domains'
);

SELECT ok(
  ludy_email.api_v1_domains_list(repeat('1', 64))::text NOT LIKE '%aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa%'
  AND ludy_email.api_v1_domains_list(repeat('1', 64))::text NOT LIKE '%' || repeat('A', 120) || '%'
  AND NOT (ludy_email.api_v1_domains_list(repeat('1', 64)) -> 'domains' -> 0 ? 'verifyToken')
  AND NOT (ludy_email.api_v1_domains_list(repeat('1', 64)) -> 'domains' -> 0 ? 'verify_token')
  AND NOT (ludy_email.api_v1_domains_list(repeat('1', 64)) -> 'domains' -> 0 ? 'dkimPublicKey')
  AND NOT (ludy_email.api_v1_domains_list(repeat('1', 64)) -> 'domains' -> 0 ? 'dkim_public_key'),
  'api_v1_domains_list strictly omits verify_token and dkim_public_key'
);

SELECT is(
  (ludy_email.api_v1_domains_list(repeat('2', 64)) ->> 'status'),
  'forbidden',
  'api_v1_domains_list rejects email:send-only key with forbidden'
);

SELECT ok(
  (ludy_email.api_v1_domains_list(repeat('5', 64)) ->> 'status') = 'ok'
  AND (ludy_email.api_v1_domains_list(repeat('5', 64)) ->> 'verifiedCount')::integer = 0
  AND pg_catalog.jsonb_array_length(ludy_email.api_v1_domains_list(repeat('5', 64)) -> 'domains') = 0,
  'api_v1_domains_list isolates sender domains across organizations'
);

-- ---------------------------------------------------------------------------
-- 5. Multi-domain default, explicit fromDomain, and 7-day API guard (#10875)
-- ---------------------------------------------------------------------------
SELECT ok(
  pg_catalog.has_function_privilege('ludy_app', 'ludy_email.api_v1_resolve_send_context(text, text, uuid, text)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('public', 'ludy_email.api_v1_resolve_send_context(text, text, uuid, text)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_tenant', 'ludy_email.api_v1_resolve_send_context(text, text, uuid, text)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_worker', 'ludy_email.api_v1_resolve_send_context(text, text, uuid, text)', 'EXECUTE'),
  '4-arg api_v1_resolve_send_context is executable by ludy_app only'
);

SELECT ok(
  pg_catalog.has_function_privilege('ludy_worker', 'ludy_email.api_guard_pause(timestamptz, text, numeric, numeric)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('public', 'ludy_email.api_guard_pause(timestamptz, text, numeric, numeric)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_tenant', 'ludy_email.api_guard_pause(timestamptz, text, numeric, numeric)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_app', 'ludy_email.api_guard_pause(timestamptz, text, numeric, numeric)', 'EXECUTE'),
  'api_guard_pause is executable by ludy_worker only'
);

SELECT ok(
  pg_catalog.has_function_privilege('ludy_app', 'ludy_email.api_guard_resume(timestamptz)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('public', 'ludy_email.api_guard_resume(timestamptz)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_tenant', 'ludy_email.api_guard_resume(timestamptz)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_worker', 'ludy_email.api_guard_resume(timestamptz)', 'EXECUTE'),
  'api_guard_resume is executable by ludy_app only'
);

SELECT ok(
  NOT pg_catalog.has_column_privilege('ludy_tenant', 'ludy_email.marketing_setting', 'api_guard_paused_at', 'UPDATE')
  AND NOT pg_catalog.has_column_privilege('ludy_tenant', 'ludy_email.marketing_setting', 'api_guard_pause_reason', 'UPDATE')
  AND NOT pg_catalog.has_column_privilege('ludy_tenant', 'ludy_email.marketing_setting', 'api_guard_resumed_at', 'UPDATE')
  AND NOT pg_catalog.has_column_privilege('ludy_tenant', 'ludy_email.marketing_setting', 'api_guard_complaint_rate', 'UPDATE')
  AND NOT pg_catalog.has_column_privilege('ludy_tenant', 'ludy_email.marketing_setting', 'api_guard_bounce_rate', 'UPDATE'),
  'ludy_tenant has zero UPDATE privilege on api_guard_* columns'
);

ALTER TABLE ludy_email.sender_domain DISABLE TRIGGER b_sender_domain_guard;
SELECT throws_ok($$
  UPDATE ludy_email.sender_domain
     SET is_default = true
   WHERE org_id = current_setting('test.o_a')::uuid
     AND id = '00000000-0000-7000-8000-000000000303'
$$, '23514', NULL, 'sender_domain_default_verified_ck rejects is_default = true on pending domain');

UPDATE ludy_email.sender_domain
   SET is_default = true,
       dmarc_policy = 'quarantine'
 WHERE org_id = current_setting('test.o_a')::uuid
   AND id = '00000000-0000-7000-8000-000000000301';

SELECT throws_ok($$
  UPDATE ludy_email.sender_domain
     SET is_default = true
   WHERE org_id = current_setting('test.o_a')::uuid
     AND id = '00000000-0000-7000-8000-000000000302'
$$, '23505', NULL, 'sender_domain_org_default_uidx enforces at most one default domain per org');
ALTER TABLE ludy_email.sender_domain ENABLE ALWAYS TRIGGER b_sender_domain_guard;

SELECT ok(
  (ludy_email.api_v1_domains_list(repeat('1', 64)) -> 'domains' -> 0 ->> 'domain') = 'older.acme-v12.test'
  AND (ludy_email.api_v1_domains_list(repeat('1', 64)) -> 'domains' -> 0 ->> 'isDefault')::boolean = true
  AND (ludy_email.api_v1_domains_list(repeat('1', 64)) -> 'domains' -> 0 ->> 'dmarcPolicy') = 'quarantine'
  AND (ludy_email.api_v1_domains_list(repeat('1', 64)) -> 'domains' -> 1 ->> 'isDefault')::boolean = false
  AND (ludy_email.api_v1_resolve_send_context(repeat('1', 64), NULL, NULL) -> 'senderDomain' ->> 'domain') = 'older.acme-v12.test',
  'explicit is_default overrides newest verified domain in api_v1_domains_list and 3-arg resolve_send_context'
);

SELECT ok(
  (ludy_email.api_v1_resolve_send_context(repeat('1', 64), NULL, NULL, 'NEWEST.acme-v12.test.') -> 'senderDomain' ->> 'domain') = 'newest.acme-v12.test'
  AND (ludy_email.api_v1_resolve_send_context(repeat('1', 64), NULL, NULL, 'pending.acme-v12.test') ->> 'status') = 'sender_domain_not_verified'
  AND (ludy_email.api_v1_resolve_send_context(repeat('1', 64), NULL, NULL, 'unknown.acme-v12.test') ->> 'status') = 'sender_domain_not_verified'
  AND (ludy_email.api_v1_resolve_send_context(repeat('5', 64), NULL, NULL, 'older.acme-v12.test') ->> 'status') = 'sender_domain_not_verified',
  '4-arg api_v1_resolve_send_context picks verified fromDomain and rejects pending, unknown, or cross-org domains'
);

ALTER TABLE ludy_email.marketing_setting DISABLE TRIGGER b_marketing_setting_guard;
UPDATE ludy_email.marketing_setting
   SET api_daily_send_cap = 10,
       api_guard_paused_at = now(),
       api_guard_pause_reason = 'hard_bounce_rate',
       api_guard_complaint_rate = 0,
       api_guard_bounce_rate = 0.08
 WHERE org_id = current_setting('test.o_a')::uuid;
ALTER TABLE ludy_email.marketing_setting ENABLE ALWAYS TRIGGER b_marketing_setting_guard;

SELECT ok(
  (ludy_email.api_v1_send(
    repeat('1', 64),
    'idem-key-guard-blocked',
    repeat('9', 64),
    'buyer3@example.test',
    'Blocked Order',
    'older.acme-v12.test',
    '{"subject":"Blocked Order","preheader":"","locale":"en","blocks":[{"type":"text","text":"Blocked"}],"fromName":"Org A","fromAddress":"noreply@older.acme-v12.test","orgName":"Org A"}'::jsonb,
    'email.api_v1'
  ) ->> 'status') = 'api_sending_paused_health_guard'
  AND (SELECT sent_count FROM ludy_email.api_daily_usage WHERE org_id = current_setting('test.o_a')::uuid AND day = (now() AT TIME ZONE 'UTC')::date) = 1
  AND (ludy_email.api_v1_send(
    repeat('1', 64),
    'idem-key-1',
    repeat('c', 64),
    'buyer@example.test',
    'Order 1001',
    'example.test',
    '{"subject":"Order 1001","preheader":"","locale":"en","blocks":[{"type":"text","text":"Confirmed"}],"fromName":"Org A","fromAddress":"noreply@example.test","orgName":"Org A"}'::jsonb,
    'email.api_v1'
  ) ->> 'status') = 'ok',
  'api_v1_send refuses new sends with api_sending_paused_health_guard without consuming daily cap while replaying prior idempotent sends'
);

-- ---------------------------------------------------------------------------
-- 6. Zero-downtime API key rotation & request_count telemetry (#10876)
-- ---------------------------------------------------------------------------
SELECT has_column('ludy_kernel', 'api_key', 'request_count', 'ludy_kernel.api_key has request_count column');
SELECT has_column('ludy_kernel', 'api_key', 'rotated_from_id', 'ludy_kernel.api_key has rotated_from_id column');

SELECT ok(
  pg_catalog.has_function_privilege('ludy_app', 'ludy_kernel.api_key_rotate(uuid, uuid, text, text, text, timestamptz)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('public', 'ludy_kernel.api_key_rotate(uuid, uuid, text, text, text, timestamptz)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_tenant', 'ludy_kernel.api_key_rotate(uuid, uuid, text, text, text, timestamptz)', 'EXECUTE')
  AND NOT pg_catalog.has_function_privilege('ludy_worker', 'ludy_kernel.api_key_rotate(uuid, uuid, text, text, text, timestamptz)', 'EXECUTE'),
  'api_key_rotate is executable by ludy_app only'
);

SELECT set_config(
  'test.rc_before',
  (SELECT request_count::text FROM ludy_kernel.api_key WHERE org_id = current_setting('test.o_a')::uuid AND id = '00000000-0000-7000-8000-000000000101'),
  true
);
SELECT ludy_kernel.api_key_authenticate(repeat('1', 64), 'email');
SELECT is(
  (SELECT request_count FROM ludy_kernel.api_key WHERE org_id = current_setting('test.o_a')::uuid AND id = '00000000-0000-7000-8000-000000000101'),
  current_setting('test.rc_before')::bigint + 1,
  'api_key_authenticate atomically increments request_count on active key'
);

UPDATE ludy_kernel.tenant
   SET apps_off = ARRAY['email']::text[],
       apps_version = apps_version + 1
 WHERE org_id = current_setting('test.o_a')::uuid;
SELECT ludy_kernel.api_key_authenticate(repeat('1', 64), 'email');
UPDATE ludy_kernel.tenant
   SET apps_off = '{}'::text[],
       apps_version = apps_version + 1
 WHERE org_id = current_setting('test.o_a')::uuid;
SELECT is(
  (SELECT request_count FROM ludy_kernel.api_key WHERE org_id = current_setting('test.o_a')::uuid AND id = '00000000-0000-7000-8000-000000000101'),
  current_setting('test.rc_before')::bigint + 1,
  'api_key_authenticate does not increment request_count when email app is off'
);

-- Enter sealed owner context for org A to test ludy_kernel.api_key_rotate
SELECT ludy_kernel.enter_context(current_setting('test.u_a')::uuid, current_setting('test.o_a')::uuid);

SELECT set_config(
  'test.rot_24h',
  ludy_kernel.api_key_rotate(
    '00000000-0000-7000-8000-000000000101'::uuid,
    '00000000-0000-7000-8000-000000000111'::uuid,
    'ludy_ak_rot10001',
    repeat('a', 64),
    '24h',
    NULL
  )::text,
  true
);

SELECT ok(
  (current_setting('test.rot_24h')::jsonb -> 'key' ->> 'id') = '00000000-0000-7000-8000-000000000111'
  AND (current_setting('test.rot_24h')::jsonb -> 'key' ->> 'name') = 'Full A'
  AND (current_setting('test.rot_24h')::jsonb -> 'key' ->> 'rotatedFromId') = '00000000-0000-7000-8000-000000000101'
  AND (current_setting('test.rot_24h')::jsonb -> 'key' ->> 'requestCount')::bigint = 0
  AND (current_setting('test.rot_24h')::jsonb -> 'previousKey' ->> 'name') LIKE 'Full A (rotated %)'
  AND (current_setting('test.rot_24h')::jsonb -> 'previousKey' ->> 'revokedAt') IS NULL
  AND (current_setting('test.rot_24h')::jsonb -> 'previousKey' ->> 'expiresAt') IS NOT NULL,
  'api_key_rotate with 24h grace keeps old key active with rotated suffix and links new key via rotatedFromId'
);

-- Clear user context briefly via superuser to authenticate both keys (api_key_authenticate rejects user context)
SELECT set_config('ludy.ctx', '', true), set_config('ludy.ctx_seal', '', true);
SELECT ok(
  (ludy_kernel.api_key_authenticate(repeat('1', 64), 'email') ->> 'status') = 'ok'
  AND (ludy_kernel.api_key_authenticate(repeat('a', 64), 'email') ->> 'status') = 'ok',
  'api_key_authenticate accepts both old key (during 24h grace) and new rotated key'
);

-- Re-seal owner context via ctx_write for second rotation same UTC date + immediate rotation + error guards
SELECT ludy_kernel.ctx_write(pg_catalog.jsonb_build_object(
  'v', 1,
  'org', current_setting('test.o_a')::uuid,
  'actor', 'user',
  'user', current_setting('test.u_a')::uuid,
  'role', 'owner',
  'le_scope', pg_catalog.jsonb_build_array('*'),
  'flags', '[]'::jsonb
));

SELECT throws_ok($$
  SELECT ludy_kernel.api_key_rotate(
    '00000000-0000-7000-8000-000000000101'::uuid,
    '00000000-0000-7000-8000-000000000117'::uuid,
    'ludy_ak_rot70007',
    repeat('9', 64),
    '24h',
    NULL
  )
$$, '22023', 'API_KEY_ALREADY_ROTATED', 'api_key_rotate rejects already-rotated key still in grace window');

SELECT set_config(
  'test.rot_second',
  ludy_kernel.api_key_rotate(
    '00000000-0000-7000-8000-000000000111'::uuid,
    '00000000-0000-7000-8000-000000000112'::uuid,
    'ludy_ak_rot20002',
    repeat('b', 64),
    '72h',
    NULL
  )::text,
  true
);

SELECT ok(
  (current_setting('test.rot_second')::jsonb -> 'key' ->> 'name') = 'Full A'
  AND (current_setting('test.rot_second')::jsonb -> 'previousKey' ->> 'name') LIKE 'Full A (rotated % #2)',
  'second rotation on the same UTC date appends #2 suffix without unique name collision'
);

SELECT set_config(
  'test.rot_imm',
  ludy_kernel.api_key_rotate(
    '00000000-0000-7000-8000-000000000102'::uuid,
    '00000000-0000-7000-8000-000000000113'::uuid,
    'ludy_ak_rot30003',
    repeat('c', 64),
    'immediate',
    NULL
  )::text,
  true
);

SELECT ok(
  (current_setting('test.rot_imm')::jsonb -> 'key' ->> 'id') = '00000000-0000-7000-8000-000000000113'
  AND (current_setting('test.rot_imm')::jsonb -> 'previousKey' ->> 'revokedAt') IS NOT NULL,
  'api_key_rotate with immediate grace revokes source key immediately'
);

SELECT set_config('ludy.ctx', '', true), set_config('ludy.ctx_seal', '', true);
SELECT is(
  (ludy_kernel.api_key_authenticate(repeat('2', 64), 'email') ->> 'status'),
  'unauthorized',
  'api_key_authenticate rejects immediately-rotated source key'
);

SELECT ludy_kernel.ctx_write(pg_catalog.jsonb_build_object(
  'v', 1,
  'org', current_setting('test.o_a')::uuid,
  'actor', 'user',
  'user', current_setting('test.u_a')::uuid,
  'role', 'owner',
  'le_scope', pg_catalog.jsonb_build_array('*'),
  'flags', '[]'::jsonb
));

SELECT throws_ok($$
  SELECT ludy_kernel.api_key_rotate(
    '00000000-0000-7000-8000-000000000103'::uuid,
    '00000000-0000-7000-8000-000000000114'::uuid,
    'ludy_ak_rot40004',
    repeat('d', 64),
    '24h',
    NULL
  )
$$, '22023', 'API_KEY_ALREADY_REVOKED', 'api_key_rotate rejects already-revoked source key');

SELECT throws_ok($$
  SELECT ludy_kernel.api_key_rotate(
    '00000000-0000-7000-8000-000000000104'::uuid,
    '00000000-0000-7000-8000-000000000115'::uuid,
    'ludy_ak_rot50005',
    repeat('e', 64),
    '24h',
    NULL
  )
$$, '22023', 'API_KEY_EXPIRED', 'api_key_rotate rejects expired source key');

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
  SELECT ludy_kernel.api_key_rotate(
    '00000000-0000-7000-8000-000000000112'::uuid,
    '00000000-0000-7000-8000-000000000116'::uuid,
    'ludy_ak_rot60006',
    repeat('f', 64),
    '24h',
    NULL
  )
$$, '42501', 'API_KEY_FORBIDDEN', 'api_key_rotate rejects agent callers');
SELECT * FROM finish();
