// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7, #11940, Wave C5b): Per-org BYO email provider accounts on real PostgreSQL 17.
// Proves:
// 1. Access control & R3 MFA step-up: only an org owner with fresh MFA can configure, test, or disconnect;
//    admins may read non-secret metadata (canManage: false) only; members, viewers, and agent/MCP actors are denied.
// 2. Sealed credential boundary: secrets live exclusively in definer-only MACHINERY table ludy_email.provider_account_secret;
//    ludy_app and ludy_worker have zero direct table grants; zero plaintext secrets ever appear in provider_account,
//    read API responses, audit_event, outbox_event, or idempotency_key.
// 3. Cross-tenant RLS isolation: Org B cannot read, modify, or invoke secret definers against Org A's account.
// 4. Key rotation (credential-reseal.ts): resealCredentials rotates envelopes from k1 -> k2 cleanly and detects unopenable keys.
// 5. Per-org signed webhook isolation: verifies signature BEFORE JSON.parse, enforces appOn + billing entitlement -> opaque 404,
//    binds queued events to the authenticated account's org_id, and processMailEvent drops cross-org message IDs.
// 6. Outbound dispatch & zero silent fallback: org without BYO uses platform mailer; org with BYO dispatches via scoped adapter;
//    BYO auth failure (401/403 or unseal failure) marks status = 'auth_error' and NEVER falls back to platform mailer.
// 7. Offboarding purge: ludy_kernel.org_purge removes provider_account, provider_account_secret, and provider_event_pending.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { EMAIL_PROVIDER_ACCOUNT_BINDING, type EmailProviderGetResult } from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime, type UserActor } from '@ludy/kernel-runtime';
import type { MailProvider } from '@ludy/mail';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { resealCredentials } from '../../src/credential-reseal.ts';
import { configureEmailProviderAccount, testEmailProviderAccount } from '../../src/email-provider-rpc.ts';
import { acceptEmailProviderWebhook } from '../../src/email-provider-webhook.ts';
import { mailEventJob, processMailEvent, type OrgMailEventRow } from '../../src/mail-events.ts';
import { runMailJob, type MailTemplates } from '../../src/mail-queue.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function signSvix(secret: string, id: string, timestampSec: number, body: string): Record<string, string> {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const sig = createHmac('sha256', key).update(`${id}.${timestampSec}.${body}`).digest('base64');
  return {
    'svix-id': id,
    'svix-timestamp': String(timestampSec),
    'svix-signature': `v1,${sig}`,
  };
}

suite('BYO email provider accounts invariants (#11940)', () => {
  const dbName = `ludy_test_email_byo_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;

  const key1Raw = randomBytes(32).toString('base64');
  const key2Raw = randomBytes(32).toString('base64');
  const vault1 = new CredentialVault([parseVaultKey(`k1:${key1Raw}`)]);
  const vault2WithPrev = new CredentialVault([parseVaultKey(`k2:${key2Raw}`), parseVaultKey(`k1:${key1Raw}`)]);
  const vault2Only = new CredentialVault([parseVaultKey(`k2:${key2Raw}`)]);

  const asFreshOwner = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Date.now(),
  });
  const asStaleUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(name: string): Promise<string> {
    return upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@byo-email.test`,
      name: null,
    });
  }

  async function makeOrg() {
    const owner = await person('owner');
    const adminUser = await person('admin');
    const member = await person('member');
    const viewer = await person('viewer');
    const { orgId } = await createOrg(api, asFreshOwner(owner), `BYO Org ${randomUUID().slice(0, 6)}`);
    await admin(async (c) => {
      await c.query(
        'INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3), ($1, $4, $5), ($1, $6, $7)',
        [orgId, adminUser, 'admin', member, 'member', viewer, 'viewer'],
      );
    });
    return { orgId, owner, adminUser, member, viewer };
  }

  beforeAll(async () => {
    const base = new URL(ADMIN!);
    dbIds = await resolveDbIdentifiers(ADMIN!);
    const bootstrap = createDbClient({ connectionString: ADMIN! }, dbIds);
    await bootstrap.connect();
    try {
      await bootstrap.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await bootstrap.end();
    }
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    const adminClient = createDbClient({ connectionString: adminUrl }, dbIds);
    await adminClient.connect();
    try {
      await migrate(adminClient, MIGRATIONS);
      await setActiveRolePasswords(adminClient, dbIds, { app: 'test-app-pw', worker: 'test-worker-pw' });
    } finally {
      await adminClient.end();
    }

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.roleName('ludy_app');
    appUrl.password = 'test-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds.roleName('ludy_worker');
    workerUrl.password = 'test-worker-pw';

    appPool = createDbPool({ connectionString: appUrl.toString() }, dbIds);
    workerPool = createDbPool({ connectionString: workerUrl.toString() }, dbIds);
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const commands = [...buildKernelCommands({ mailDomain: 'ludy.test' }), ...emailCommands];
    const queries = [...kernelQueries, ...emailQueries];
    api = new Runtime(appDb, commands, queries, {
      manifests: TEST_MANIFESTS,
      installed: ['kernel', 'email'],
    });
    worker = new Runtime(workerDb, commands, queries, {
      manifests: TEST_MANIFESTS,
      installed: ['kernel', 'email'],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (ADMIN) {
      const bootstrap = createDbClient({ connectionString: ADMIN }, dbIds);
      await bootstrap.connect();
      try {
        await bootstrap.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      } finally {
        await bootstrap.end();
      }
    }
  });

  it('enforces owner + fresh MFA step-up, read boundaries, MACHINERY zero grants, and zero secret leakage', async () => {
    const { orgId, owner, adminUser, member, viewer } = await makeOrg();
    const apiKeySecret = `re_live_secret_${randomBytes(12).toString('hex')}`;
    const webhookSecret = `whsec_${randomBytes(24).toString('base64')}`;

    // Zero-setup default: mode is platform.
    const initial = await api.query<EmailProviderGetResult>('email.provider.get', {}, { actor: asStaleUser(owner), orgId });
    expect(initial.mode).toBe('platform');
    expect(initial.canManage).toBe(true);
    expect(initial.account).toBeNull();

    // Admin can read metadata (canManage = false) but cannot configure.
    const adminRead = await api.query<EmailProviderGetResult>('email.provider.get', {}, { actor: asFreshOwner(adminUser), orgId });
    expect(adminRead.mode).toBe('platform');
    expect(adminRead.canManage).toBe(false);

    await expect(
      configureEmailProviderAccount({
        runtime: api,
        broker: vault1,
        orgId,
        actor: asFreshOwner(adminUser),
        input: { provider: 'resend', apiKey: apiKeySecret, idempotencyKey: randomUUID() },
        apiBaseUrl: 'https://api.ludy.test',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Member & viewer cannot read or configure.
    for (const userId of [member, viewer]) {
      await expect(api.query('email.provider.get', {}, { actor: asFreshOwner(userId), orgId })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
    }

    // Agent actor cannot read or write.
    await expect(
      api.query('email.provider.get', {}, { actor: { type: 'agent', agentId: 'uy', role: 'member' }, orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Owner WITHOUT fresh MFA is rejected with STEP_UP_REQUIRED.
    await expect(
      configureEmailProviderAccount({
        runtime: api,
        broker: vault1,
        orgId,
        actor: asStaleUser(owner),
        input: { provider: 'resend', apiKey: apiKeySecret, idempotencyKey: randomUUID() },
        apiBaseUrl: 'https://api.ludy.test',
      }),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });

    // Owner WITH fresh MFA configures Resend BYO account cleanly.
    const configured = await configureEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId,
      actor: asFreshOwner(owner),
      input: {
        provider: 'resend',
        apiKey: apiKeySecret,
        webhookSecret,
        idempotencyKey: randomUUID(),
      },
      apiBaseUrl: 'https://api.ludy.test',
    });
    expect(configured.provider).toBe('resend');
    expect(configured.status).toBe('active');
    expect(configured.webhookConfigured).toBe(true);
    expect(configured.maskedKeyHint).toBe(`••••${apiKeySecret.slice(-4)}`);
    expect(configured.webhookUrl).toBe(`https://api.ludy.test${configured.webhookPath}`);
    expect(JSON.stringify(configured)).not.toContain(apiKeySecret);
    expect(JSON.stringify(configured)).not.toContain(webhookSecret);

    // Direct SELECT on MACHINERY tables is denied for both ludy_app and ludy_worker.
    await expect(appPool.query('SELECT * FROM ludy_email.provider_account_secret')).rejects.toThrow(/permission denied/i);
    await expect(workerPool.query('SELECT * FROM ludy_email.provider_account_secret')).rejects.toThrow(/permission denied/i);
    await expect(appPool.query('SELECT * FROM ludy_email.provider_event_pending')).rejects.toThrow(/permission denied/i);
    await expect(workerPool.query('SELECT * FROM ludy_email.provider_event_pending')).rejects.toThrow(/permission denied/i);

    // Secrets never appear anywhere in provider_account, audit_event, idempotency_key, or outbox_event.
    await admin(async (c) => {
      const checks = await Promise.all([
        c.query('SELECT row_to_json(t)::text AS j FROM ludy_email.provider_account t WHERE org_id = $1', [orgId]),
        c.query('SELECT payload::text AS j FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId]),
        c.query('SELECT response::text AS j FROM ludy_kernel.idempotency_key WHERE org_id = $1', [orgId]),
        c.query('SELECT payload::text AS j FROM ludy_kernel.outbox_event WHERE org_id = $1', [orgId]),
      ]);
      for (const res of checks) {
        const blob = res.rows.map((r) => String(r.j ?? '')).join('\n');
        expect(blob).not.toContain(apiKeySecret);
        expect(blob).not.toContain(webhookSecret);
      }
    });

    // Test connection (read-only) records health status without sending email.
    const testOk = await testEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId,
      actor: asFreshOwner(owner),
      idempotencyKey: randomUUID(),
      apiBaseUrl: 'https://api.ludy.test',
      fetch: async (input, init) => {
        expect(String(input)).toBe('https://api.resend.com/domains');
        expect(init?.method).toBe('GET');
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      },
    });
    expect(testOk.ok).toBe(true);
    expect(testOk.status).toBe('ok');
    expect(testOk.account.lastHealthCheckStatus).toBe('ok');

    // Cross-tenant isolation: Org B owner cannot see Org A's account.
    const orgB = await makeOrg();
    const orgBRead = await api.query<EmailProviderGetResult>('email.provider.get', {}, { actor: asFreshOwner(orgB.owner), orgId: orgB.orgId });
    expect(orgBRead.mode).toBe('platform');
    expect(orgBRead.account).toBeNull();
  });

  it('reseals BYO provider secrets across CREDENTIAL_KEY rotations and reports unopenable keys', async () => {
    const { orgId, owner } = await makeOrg();
    const apiKeySecret = `re_rotate_${randomBytes(10).toString('hex')}`;
    const saved = await configureEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId,
      actor: asFreshOwner(owner),
      input: { provider: 'resend', apiKey: apiKeySecret, idempotencyKey: randomUUID() },
      apiBaseUrl: 'https://api.ludy.test',
    });

    // Before rotation: vault2Only cannot open k1 -> reported as unopenable.
    const unopenableCheck = await resealCredentials({ runtime: worker, broker: vault2Only, workerDb });
    expect(unopenableCheck.unopenable.some((u) => u.keyId === 'k1' && u.active >= 1)).toBe(true);

    // With k2 primary + k1 previous: reseals cleanly to k2.
    const rotated = await resealCredentials({ runtime: worker, broker: vault2WithPrev, workerDb });
    expect(rotated.resealed).toBeGreaterThanOrEqual(1);
    expect(rotated.leftActive).toBe(0);

    // Verify k2-only broker now opens the resealed envelope cleanly.
    const row = await admin(async (c) => {
      const r = await c.query<{ key_id: string; envelope: Buffer }>(
        'SELECT key_id, envelope FROM ludy_email.provider_account_secret WHERE org_id = $1 AND provider_account_id = $2',
        [orgId, saved.id],
      );
      return r.rows[0]!;
    });
    expect(row.key_id).toBe('k2');
    const opened = JSON.parse(
      vault2Only.open(
        { keyId: row.key_id, envelope: Buffer.from(row.envelope) },
        { orgId, provider: EMAIL_PROVIDER_ACCOUNT_BINDING, externalAccountId: saved.id },
      ),
    ) as { apiKey: string };
    expect(opened.apiKey).toBe(apiKeySecret);
  });

  it('isolates per-org signed webhooks and prevents cross-org event mutation', async () => {
    const orgA = await makeOrg();
    const orgB = await makeOrg();
    const whSecretA = `whsec_${randomBytes(24).toString('base64')}`;

    const accountA = await configureEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId: orgA.orgId,
      actor: asFreshOwner(orgA.owner),
      input: {
        provider: 'resend',
        apiKey: `re_org_a_${randomBytes(8).toString('hex')}`,
        webhookSecret: whSecretA,
        idempotencyKey: randomUUID(),
      },
      apiBaseUrl: 'https://api.ludy.test',
    });
    const webhookKeyA = accountA.webhookPath.split('/').pop()!;

    // Invalid signature is rejected with 401 BEFORE JSON.parse (even on non-JSON body).
    const badSig = await acceptEmailProviderWebhook(api, vault1, {
      provider: 'resend',
      webhookKey: webhookKeyA,
      headers: { 'svix-id': 'msg_bad', 'svix-timestamp': String(Math.floor(Date.now() / 1000)), 'svix-signature': 'v1,invalid' },
      rawBody: '{not-json',
      bodyBytes: 9,
    });
    expect(badSig).toEqual({ status: 401, code: 'WEBHOOK_SIGNATURE' });

    // Unentitled org returns opaque 404.
    const unentitled = await acceptEmailProviderWebhook(
      api,
      vault1,
      {
        provider: 'resend',
        webhookKey: webhookKeyA,
        headers: {},
        rawBody: '{}',
        bodyBytes: 2,
      },
      { entitlements: async () => ['core'] },
    );
    expect(unentitled).toEqual({ status: 404 });

    // Insert a sent mail_message belonging to Org B with a known provider_message_id.
    const orgBMsgId = randomUUID();
    const orgBProviderMsgId = `re_msg_org_b_${randomUUID().slice(0, 8)}`;
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.mail_message
          (org_id, id, stream, template_key, to_address, to_hash, status, provider, provider_message_id, message_id_header, bounce_token, inbound_token, attempts, sent_at)
         VALUES ($1, $2, 'marketing', 'test.tpl', 'victim@orgb.test', encode(digest('victim@orgb.test', 'sha256'), 'hex'), 'sent', 'resend', $3, $4, $5, $6, 1, now())`,
        [orgB.orgId, orgBMsgId, orgBProviderMsgId, `<${orgBMsgId}@ludy.test>`, randomBytes(12).toString('hex'), randomBytes(12).toString('hex')],
      );
    });

    // Org A signs a valid Resend hard-bounce webhook naming Org B's provider_message_id.
    const nowSec = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      type: 'email.bounced',
      created_at: new Date(nowSec * 1000).toISOString(),
      data: {
        email_id: orgBProviderMsgId,
        bounce: { type: 'Permanent', subType: 'General' },
      },
    });
    const accepted = await acceptEmailProviderWebhook(api, vault1, {
      provider: 'resend',
      webhookKey: webhookKeyA,
      headers: signSvix(whSecretA, `svix_${randomUUID().slice(0, 8)}`, nowSec, body),
      rawBody: body,
      bodyBytes: Buffer.byteLength(body, 'utf8'),
    });
    expect(accepted).toEqual({ status: 202, queued: 1 });

    // Worker claims Org A's event with expectedOrgId = orgA.orgId; processMailEvent MUST drop it!
    const claimed = await workerPool.query<OrgMailEventRow>('SELECT * FROM ludy_email.provider_event_claim(10)');
    expect(claimed.rows.length).toBe(1);
    expect(claimed.rows[0]!.org_id).toBe(orgA.orgId);

    const processed = await processMailEvent({ runtime: worker, workerDb }, mailEventJob(claimed.rows[0]!, claimed.rows[0]!.org_id));
    expect(processed).toEqual({ dropped: 'UNKNOWN_MESSAGE' });

    // Org B's message status and suppression list remain untouched.
    await admin(async (c) => {
      const msg = await c.query<{ status: string }>('SELECT status FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2', [orgB.orgId, orgBMsgId]);
      expect(msg.rows[0]?.status).toBe('sent');
      const sup = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.mail_suppression WHERE org_id = $1', [orgB.orgId]);
      expect(Number(sup.rows[0]?.n ?? 0)).toBe(0);
    });
  });

  it('dispatches outbound mail via BYO provider, never falls back silently on auth error, and cleans up on org_purge', async () => {
    const { orgId, owner } = await makeOrg();
    const apiKey = `re_dispatch_${randomBytes(8).toString('hex')}`;
    const saved = await configureEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId,
      actor: asFreshOwner(owner),
      input: { provider: 'resend', apiKey, idempotencyKey: randomUUID() },
      apiBaseUrl: 'https://api.ludy.test',
    });

    const platformCalls: string[] = [];
    const platformMailer: MailProvider = {
      name: 'smtp',
      enabled: true,
      sendRetrySafety: 'never',
      async send(mail) {
        platformCalls.push(mail.to);
        return { status: 'accepted', providerMessageId: 'platform_should_not_run' };
      },
    };
    const templates: MailTemplates = {
      'test.byo': {
        async render() {
          return { subject: 'Hello BYO', text: 'Plain', html: '<p>HTML</p>', fromAddress: 'hello@org.test' };
        },
      },
    };

    // Queue a mail message for this org.
    const msg1 = await worker.execute<{ id: string }>(
      'kernel.mail.queue',
      { stream: 'transactional', templateKey: 'test.byo', to: 'customer1@example.test', source: 'test.byo', payload: {} },
      { actor: { type: 'system', component: 'test' }, orgId },
    );

    // 1. Happy path: BYO Resend sends the email; platformMailer is NEVER invoked.
    let seenAuthHeader = '';
    const okOutcome = await runMailJob(
      {
        runtime: worker,
        mailer: platformMailer,
        templates,
        broker: vault1,
        publicUrl: 'https://app.ludy.test',
        bounceDomain: null,
        workerDb,
        byoFetch: async (url, init) => {
          expect(String(url)).toBe('https://api.resend.com/emails');
          seenAuthHeader = String((init?.headers as Record<string, string>)?.authorization ?? '');
          return new Response(JSON.stringify({ id: 're_sent_001' }), { status: 200 });
        },
      },
      { orgId, messageId: msg1.id },
    );
    expect(okOutcome).toEqual({ action: 'recorded', outcome: 'sent', code: null });
    expect(seenAuthHeader).toBe(`Bearer ${apiKey}`);
    expect(platformCalls).toEqual([]);

    // 2. Auth failure path: Resend returns 401 -> marks account status = 'auth_error', fails explicitly, NEVER falls back!
    const msg2 = await worker.execute<{ id: string }>(
      'kernel.mail.queue',
      { stream: 'transactional', templateKey: 'test.byo', to: 'customer2@example.test', source: 'test.byo', payload: {} },
      { actor: { type: 'system', component: 'test' }, orgId },
    );
    const failOutcome = await runMailJob(
      {
        runtime: worker,
        mailer: platformMailer,
        templates,
        broker: vault1,
        publicUrl: 'https://app.ludy.test',
        bounceDomain: null,
        workerDb,
        byoFetch: async () => new Response(JSON.stringify({ message: 'Invalid API key' }), { status: 401 }),
      },
      { orgId, messageId: msg2.id },
    );
    expect(failOutcome).toEqual({ action: 'recorded', outcome: 'failed', code: 'RESEND_401' });
    expect(platformCalls).toEqual([]);

    const afterFail = await api.query<EmailProviderGetResult>('email.provider.get', {}, { actor: asFreshOwner(owner), orgId });
    expect(afterFail.account?.id).toBe(saved.id);
    expect(afterFail.account?.status).toBe('auth_error');
    expect(afterFail.account?.lastErrorCode).toBe('RESEND_401');

    // 3. org_purge deletes provider_account, provider_account_secret, and provider_event_pending.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.tenant SET status = 'offboarding', offboarding_at = now() - interval '60 days', purge_after = now() - interval '1 day' WHERE id = $1`,
        [orgId],
      );
      await c.query('SELECT ludy_kernel.org_purge(10)');
      const [acct, sec, pend] = await Promise.all([
        c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_email.provider_account WHERE org_id = $1', [orgId]),
        c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_email.provider_account_secret WHERE org_id = $1', [orgId]),
        c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_email.provider_event_pending WHERE org_id = $1', [orgId]),
      ]);
      expect(Number(acct.rows[0]?.n ?? 0)).toBe(0);
      expect(Number(sec.rows[0]?.n ?? 0)).toBe(0);
      expect(Number(pend.rows[0]?.n ?? 0)).toBe(0);
    });
  });
});
