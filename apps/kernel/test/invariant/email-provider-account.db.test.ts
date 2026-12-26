// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7, #11940, Wave C5b): Per-org BYO email provider accounts on real PostgreSQL 17.
// Proves:
// 1. Access control & R3 MFA step-up: only an org owner with fresh MFA can configure, test, or disconnect;
//    admins may read non-secret metadata (canManage: false) only; members, viewers, and agent/MCP actors are denied.
// 2. Sealed credential boundary & purpose separation: secrets live exclusively in definer-only MACHINERY table
//    ludy_email.provider_account_secret with separate purpose IN ('outbound', 'webhook') rows and strict AAD
//    (orgId, provider, providerAccountId, purpose); cross-purpose AAD replay fails; ludy_app and ludy_worker have
//    zero direct table grants; zero plaintext secrets ever appear in provider_account, read API responses,
//    audit_event, outbox_event, or idempotency_key; idempotent retries with random AEAD nonces replay cleanly.
// 3. Cross-tenant RLS isolation: Org B cannot read, modify, or invoke secret definers against Org A's account.
// 4. Key rotation (credential-reseal.ts): resealCredentials rotates BOTH outbound and webhook envelopes from k1 -> k2
//    cleanly and detects unopenable keys.
// 5. Per-org signed webhook isolation & HTTP pre-body guards: provider_account_webhook_lookup returns ONLY
//    purpose = 'webhook' material (never outbound API keys; NULL envelope for SES), HTTP route enforces
//    404/413/429 + Cache-Control: no-store before body/auth, signature fails closed BEFORE JSON.parse,
//    appOn + billing entitlement -> opaque 404, events bind strictly to the authenticated account's org_id,
//    and processMailEvent drops cross-org message IDs.
// 6. Outbound dispatch, non-email.* isolation, mail_queued_due non-starvation, and zero silent fallback:
//    non-email.* mail stays on platform mailer; email.* mail dispatches via BYO provider; BYO auth failure
//    (401/403 or unseal failure) marks status = 'auth_error', pauses subsequent email.* mail without platform
//    fallback; BYO SES ambiguous mail neither starves mail_queued_due nor replays under another account/provider.
// 7. Offboarding purge: ludy_kernel.org_purge removes provider_account, provider_account_secret, and provider_event_pending.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import type { ExtractClient } from '@ludy/extract-contract';
import { buildKernelCommands, createMailMessage, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { emailProviderSecretBinding, type EmailProviderGetResult } from '@ludy/kernel-contract';
import { CredentialVault, defineCommand, parseVaultKey, Runtime, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import type { MailProvider } from '@ludy/mail';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { loadConfig } from '../../src/config.ts';
import { resealCredentials } from '../../src/credential-reseal.ts';
import { configureEmailProviderAccount, testEmailProviderAccount } from '../../src/email-provider-rpc.ts';
import { acceptEmailProviderWebhook } from '../../src/email-provider-webhook.ts';
import { createHttpApp } from '../../src/http.ts';
import { mailEventJob, processMailEvent, type OrgMailEventRow } from '../../src/mail-events.ts';
import { runMailJob, sweepMail, type MailJob, type MailTemplates } from '../../src/mail-queue.ts';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
import { RateLimiter } from '../../src/rate-limit.ts';
import { startWorker } from '../../src/worker.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const DAY = 24 * 60 * 60 * 1000;
const suite = ADMIN ? describe : describe.skip;

const noBlobs: BlobStore = {
  put: async () => {
    throw new Error('not used');
  },
  get: async () => {
    throw new Error('not used');
  },
  delete: async () => {},
};

const queueTestMail = defineCommand({
  sideEffect: 'none',
  name: 'kernel.byo_test.queue',
  input: z.object({
    to: z.string(),
    stream: z.enum(['system', 'transactional', 'marketing']),
    templateKey: z.string(),
    source: z.string().optional(),
  }),
  risk: 'R1',
  access: 'system',
  handler: async (ctx, input) =>
    createMailMessage(ctx, {
      stream: input.stream,
      source: input.source ?? input.templateKey,
      templateKey: input.templateKey,
      to: input.to,
      subject: 'BYO test subject',
      payload: {},
      status: 'queued',
    }),
});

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
  let workerConnUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;

  const key1Raw = randomBytes(32).toString('base64');
  const key2Raw = randomBytes(32).toString('base64');
  const key1 = parseVaultKey(key1Raw);
  const key2 = parseVaultKey(key2Raw);
  const vault1 = new CredentialVault([key1]);
  const vault2WithPrev = new CredentialVault([key2, key1]);
  const vault2Only = new CredentialVault([key2]);

  const asFreshOwner = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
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

  async function seedVerifiedDomain(
    orgId: string,
    owner: string,
    domain: string,
    options?: { setDefault?: boolean },
  ): Promise<string> {
    const inserted = await admin((c) =>
      c.query<{ id: string }>(
        `INSERT INTO ludy_email.sender_domain (org_id, domain, status, is_default, verify_token, dkim_selector, dkim_public_key)
         VALUES ($1, $2, 'pending', false, $3, 's1', $4)
         RETURNING id`,
        [orgId, domain, randomBytes(16).toString('hex'), 'A'.repeat(120)],
      ),
    );
    const id = inserted.rows[0]!.id;
    await worker.execute(
      'email.sender_domain.record_check',
      { id, txtOk: true, spfOk: true, dkimOk: true, dmarcPresent: true, dmarcPolicy: 'none', unavailable: false },
      { actor: { type: 'system', component: 'email.domain_check' }, orgId },
    );
    if (options?.setDefault !== false) {
      await api.execute('email.sender_domain.set_default', { id }, { actor: asFreshOwner(owner), orgId });
    }
    return id;
  }

  async function makeOrg(options?: { skipVerifiedDomain?: boolean }) {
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
    const domain = `byo-${orgId.slice(-12)}.example.test`;
    if (!options?.skipVerifiedDomain) {
      await seedVerifiedDomain(orgId, owner, domain, { setDefault: true });
    }
    return { orgId, owner, adminUser, member, viewer, domain };
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }
    const base = new URL(ADMIN!);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.roleName('ludy_app');
    appUrl.password = 'test-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds.roleName('ludy_worker');
    workerUrl.password = 'test-worker-pw';
    workerConnUrl = workerUrl.toString();

    appPool = createDbPool({ connectionString: appUrl.toString() }, dbIds);
    workerPool = createDbPool({ connectionString: workerUrl.toString() }, dbIds);
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const commands = [...buildKernelCommands({ shippedModules: ['kernel', 'email'] }), ...emailCommands, queueTestMail];
    const queries = [...kernelQueries({ inboundDomain: null }), ...emailQueries];
    api = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({ commands, queries });
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS })
      .register({ commands, queries })
      .register({ commands: [orgPurgeCommand({ store: noBlobs })] });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      try {
        await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      } finally {
        await root.end();
      }
    }
  });

  it('enforces owner + fresh MFA step-up, read boundaries, MACHINERY zero grants, idempotency, and zero secret leakage', async () => {
    const { orgId, owner, adminUser, member, viewer, domain } = await makeOrg();
    const apiKeySecret = `re_live_secret_${randomBytes(12).toString('hex')}`;
    const webhookSecret = `whsec_${randomBytes(24).toString('base64')}`;

    // Zero-setup default: mode is platform.
    const initial = await api.query<EmailProviderGetResult>('email.provider.get', {}, { actor: asStaleUser(owner), orgId });
    expect(initial.mode).toBe('platform');
    expect(initial.canManage).toBe(true);
    expect(initial.account).toBeNull();

    // Connecting BYO without a verified sender domain must be refused with SENDER_DOMAIN_REQUIRED (422).
    const noDomainOrg = await makeOrg({ skipVerifiedDomain: true });
    await expect(
      configureEmailProviderAccount({
        runtime: api,
        broker: vault1,
        orgId: noDomainOrg.orgId,
        actor: asFreshOwner(noDomainOrg.owner),
        input: { provider: 'resend', apiKey: apiKeySecret, idempotencyKey: randomUUID() },
        apiBaseUrl: 'https://api.ludy.test',
      }),
    ).rejects.toMatchObject({ code: 'SENDER_DOMAIN_REQUIRED', status: 422 });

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
      api.query('email.provider.get', {}, { actor: { type: 'agent', agentId: randomUUID(), runId: randomUUID() }, orgId }),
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

    // Malformed Resend webhook secret (bare whsec_ or non-base64) is rejected with 422 before storage.
    await expect(
      configureEmailProviderAccount({
        runtime: api,
        broker: vault1,
        orgId,
        actor: asFreshOwner(owner),
        input: {
          provider: 'resend',
          apiKey: apiKeySecret,
          webhookSecret: 'whsec_',
          idempotencyKey: randomUUID(),
        },
        apiBaseUrl: 'https://api.ludy.test',
      }),
    ).rejects.toMatchObject({ code: 'EMAIL_PROVIDER_INVALID', status: 422 });

    // Owner WITH fresh MFA configures Resend BYO account cleanly; retrying with same idempotencyKey replays cleanly
    // even though AEAD sealing generates fresh random nonces on each call.
    const cfgIdem = randomUUID();
    const configured = await configureEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId,
      actor: asFreshOwner(owner),
      input: {
        provider: 'resend',
        apiKey: apiKeySecret,
        webhookSecret,
        idempotencyKey: cfgIdem,
      },
      apiBaseUrl: 'https://api.ludy.test',
    });
    const replayed = await configureEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId,
      actor: asFreshOwner(owner),
      input: {
        provider: 'resend',
        apiKey: apiKeySecret,
        webhookSecret,
        idempotencyKey: cfgIdem,
      },
      apiBaseUrl: 'https://api.ludy.test',
    });
    expect(replayed.id).toBe(configured.id);
    expect(configured.provider).toBe('resend');
    expect(configured.status).toBe('active');
    expect(configured.webhookConfigured).toBe(true);
    expect(configured.maskedKeyHint).toBe(`••••${apiKeySecret.slice(-4)}`);
    expect(configured.webhookUrl).toBe(`https://api.ludy.test${configured.webhookPath}`);
    expect(JSON.stringify(configured)).not.toContain(apiKeySecret);
    expect(JSON.stringify(configured)).not.toContain(webhookSecret);

    // Plain members cannot read provider_account directly, yet email.marketing.status reflects the org's BYO
    // webhook complaintsSupported state via ludy_email.marketing_setting.byo_complaints_supported.
    const memberMktStatus = await api.query<{ metrics: { complaintsSupported: boolean } }>(
      'email.marketing.status',
      {},
      { actor: asStaleUser(member), orgId },
    );
    expect(memberMktStatus.metrics.complaintsSupported).toBe(true);

    // Direct SELECT on MACHINERY tables is denied for both ludy_app and ludy_worker.
    await expect(appPool.query('SELECT * FROM ludy_email.provider_account_secret')).rejects.toThrow(/permission denied/i);
    await expect(workerPool.query('SELECT * FROM ludy_email.provider_account_secret')).rejects.toThrow(/permission denied/i);
    await expect(appPool.query('SELECT * FROM ludy_email.provider_event_pending')).rejects.toThrow(/permission denied/i);
    await expect(workerPool.query('SELECT * FROM ludy_email.provider_event_pending')).rejects.toThrow(/permission denied/i);

    // Purpose separation & cross-purpose AAD replay refusal.
    const secretRows = await admin(async (c) => {
      const r = await c.query<{ purpose: 'outbound' | 'webhook'; key_id: string; envelope: Buffer }>(
        'SELECT purpose, key_id, envelope FROM ludy_email.provider_account_secret WHERE org_id = $1 AND provider_account_id = $2 ORDER BY purpose',
        [orgId, configured.id],
      );
      return r.rows;
    });
    expect(secretRows.map((r) => r.purpose)).toEqual(['outbound', 'webhook']);
    const outboundRow = secretRows.find((r) => r.purpose === 'outbound')!;
    const webhookRow = secretRows.find((r) => r.purpose === 'webhook')!;
    expect(() =>
      vault1.open(
        { keyId: outboundRow.key_id, envelope: Buffer.from(outboundRow.envelope) },
        emailProviderSecretBinding(orgId, 'resend', configured.id, 'webhook'),
      ),
    ).toThrow();
    expect(() =>
      vault1.open(
        { keyId: webhookRow.key_id, envelope: Buffer.from(webhookRow.envelope) },
        emailProviderSecretBinding(orgId, 'resend', configured.id, 'outbound'),
      ),
    ).toThrow();

    // provider_account_webhook_lookup returns ONLY the webhook envelope (never the outbound API key).
    const webhookKey = configured.webhookPath.split('/').pop()!;
    const lookupRes = await appPool.query<{ key_id: string | null; envelope: Buffer | null }>(
      'SELECT key_id, envelope FROM ludy_email.provider_account_webhook_lookup($1, $2)',
      ['resend', webhookKey],
    );
    expect(lookupRes.rows.length).toBe(1);
    const lookupPlaintext = vault1.open(
      { keyId: lookupRes.rows[0]!.key_id!, envelope: Buffer.from(lookupRes.rows[0]!.envelope!) },
      emailProviderSecretBinding(orgId, 'resend', configured.id, 'webhook'),
    );
    expect(lookupPlaintext).toContain(webhookSecret);
    expect(lookupPlaintext).not.toContain(apiKeySecret);

    // Secrets never appear anywhere in provider_account, audit_event, idempotency_key, or outbox_event.
    await admin(async (c) => {
      const checks = await Promise.all([
        c.query('SELECT row_to_json(t)::text AS j FROM ludy_email.provider_account t WHERE org_id = $1', [orgId]),
        c.query('SELECT detail::text AS j FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId]),
        c.query('SELECT response::text AS j FROM ludy_kernel.idempotency_key WHERE org_id = $1', [orgId]),
        c.query('SELECT payload::text AS j FROM ludy_kernel.outbox_event WHERE org_id = $1', [orgId]),
      ]);
      for (const res of checks) {
        const blob = res.rows.map((r) => String(r.j ?? '')).join('\n');
        expect(blob).not.toContain(apiKeySecret);
        expect(blob).not.toContain(webhookSecret);
      }
    });

    // Test connection (read-only) checks both API key and that the org's default sender domain is verified in Resend.
    const testMissingDomain = await testEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId,
      actor: asFreshOwner(owner),
      idempotencyKey: randomUUID(),
      apiBaseUrl: 'https://api.ludy.test',
      fetch: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
    });
    expect(testMissingDomain.ok).toBe(false);
    expect(testMissingDomain.status).toBe('error');
    expect(testMissingDomain.code).toBe('RESEND_DOMAIN_NOT_VERIFIED');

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
        return new Response(
          JSON.stringify({ data: [{ name: domain, status: 'verified' }] }),
          { status: 200 },
        );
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

  it('reseals BOTH outbound and webhook BYO provider secrets across CREDENTIAL_KEY rotations and reports unopenable keys', async () => {
    const { orgId, owner } = await makeOrg();
    const apiKeySecret = `re_rotate_${randomBytes(10).toString('hex')}`;
    const webhookSecret = `whsec_${randomBytes(24).toString('base64')}`;
    const saved = await configureEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId,
      actor: asFreshOwner(owner),
      input: { provider: 'resend', apiKey: apiKeySecret, webhookSecret, idempotencyKey: randomUUID() },
      apiBaseUrl: 'https://api.ludy.test',
    });

    // Before rotation: vault2Only cannot open key1 -> reported as unopenable.
    const unopenableCheck = await resealCredentials({ runtime: worker, broker: vault2Only, workerDb });
    expect(unopenableCheck.unopenable.some((u) => u.keyId === vault1.keyId && u.active >= 2)).toBe(true);

    // With key2 primary + key1 previous: reseals BOTH outbound and webhook rows cleanly to key2.
    const rotated = await resealCredentials({ runtime: worker, broker: vault2WithPrev, workerDb });
    expect(rotated.resealed).toBeGreaterThanOrEqual(2);
    expect(rotated.leftActive).toBe(0);

    // Verify key2-only broker now opens BOTH resealed envelopes under their purpose-specific AAD bindings.
    const rows = await admin(async (c) => {
      const r = await c.query<{ purpose: 'outbound' | 'webhook'; key_id: string; envelope: Buffer }>(
        'SELECT purpose, key_id, envelope FROM ludy_email.provider_account_secret WHERE org_id = $1 AND provider_account_id = $2 ORDER BY purpose',
        [orgId, saved.id],
      );
      return r.rows;
    });
    expect(rows.length).toBe(2);
    for (const row of rows) {
      expect(row.key_id).toBe(vault2Only.keyId);
      const opened = JSON.parse(
        vault2Only.open(
          { keyId: row.key_id, envelope: Buffer.from(row.envelope) },
          emailProviderSecretBinding(orgId, 'resend', saved.id, row.purpose),
        ),
      ) as { apiKey?: string; webhookSecret?: string };
      if (row.purpose === 'outbound') {
        expect(opened.apiKey).toBe(apiKeySecret);
        expect(opened.webhookSecret).toBeUndefined();
      } else {
        expect(opened.webhookSecret).toBe(webhookSecret);
        expect(opened.apiKey).toBeUndefined();
      }
    }
  });

  it('enforces HTTP pre-body guard order (404/413/429 + Cache-Control: no-store), isolates per-org webhooks, and drops cross-org events', async () => {
    const orgA = await makeOrg();
    const orgB = await makeOrg();
    const orgSes = await makeOrg();
    const whSecretA = `whsec_${randomBytes(24).toString('base64')}`;

    // HTTP-layer pre-body guard test on POST /webhooks/mail/org/:provider/:webhookKey.
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: 'x'.repeat(32),
      AUTH_ISSUER: 'ludy-auth',
      WEB_DIST: '/nonexistent',
    });
    const http = createHttpApp({
      config,
      runtime: api,
      store: noBlobs,
      authenticate: (async () => {
        throw new Error('org mail webhook must never call authenticate');
      }) as never,
      pool: appPool,
      aiEnabled: false,
      broker: vault1,
      emailProviderWebhookLimit: new RateLimiter({ perMinute: 2 }),
    });

    // Invalid provider / malformed webhookKey -> 404 + no-store without spending rate-limit tokens.
    for (let i = 0; i < 4; i++) {
      const badProvider = await http.request('/webhooks/mail/org/smtp/0123456789abcdef0123456789abcdef', { method: 'POST', body: '{}' });
      expect(badProvider.status).toBe(404);
      expect(badProvider.headers.get('cache-control')).toBe('no-store');
      const badKey = await http.request('/webhooks/mail/org/resend/not-32-hex', { method: 'POST', body: '{}' });
      expect(badKey.status).toBe(404);
      expect(badKey.headers.get('cache-control')).toBe('no-store');
    }

    // Valid-format unknown webhookKey: 1st -> 404 (spends token 1), oversized (>512 KiB) -> 413 (spends token 2), 3rd -> 429!
    const unknownWebhookSlug = randomBytes(16).toString('hex');
    const missRes = await http.request(`/webhooks/mail/org/resend/${unknownWebhookSlug}`, { method: 'POST', body: '{}' });
    expect(missRes.status).toBe(404);
    expect(missRes.headers.get('cache-control')).toBe('no-store');

    const tooLarge = await http.request(`/webhooks/mail/org/resend/${unknownWebhookSlug}`, {
      method: 'POST',
      body: 'x'.repeat(512 * 1024 + 64),
    });
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.headers.get('cache-control')).toBe('no-store');

    const limited = await http.request(`/webhooks/mail/org/resend/${unknownWebhookSlug}`, { method: 'POST', body: '{}' });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('cache-control')).toBe('no-store');

    // A peer org's webhookKey on the same shared ESP egress IP is NOT starved by the first key's 429 bucket.
    const peerWebhookSlug = randomBytes(16).toString('hex');
    const peerMiss = await http.request(`/webhooks/mail/org/resend/${peerWebhookSlug}`, { method: 'POST', body: '{}' });
    expect(peerMiss.status).toBe(404);
    expect(peerMiss.headers.get('cache-control')).toBe('no-store');

    // Verify SES webhook lookup returns NULL secret envelope (AWS IAM keys never leave DB on webhook path).
    const sesAccount = await configureEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId: orgSes.orgId,
      actor: asFreshOwner(orgSes.owner),
      input: {
        provider: 'ses',
        sesRegion: 'ap-southeast-1',
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        sesSnsTopicArn: 'arn:aws:sns:ap-southeast-1:123456789012:ludy-ses-events',
        idempotencyKey: randomUUID(),
      },
      apiBaseUrl: 'https://api.ludy.test',
    });
    const sesWebhookKey = sesAccount.webhookPath.split('/').pop()!;
    const sesLookup = await appPool.query<{ org_id: string; key_id: string | null; envelope: Buffer | null; ses_sns_topic_arn: string | null }>(
      'SELECT org_id, key_id, envelope, ses_sns_topic_arn FROM ludy_email.provider_account_webhook_lookup($1, $2)',
      ['ses', sesWebhookKey],
    );
    expect(sesLookup.rows.length).toBe(1);
    expect(sesLookup.rows[0]!.org_id).toBe(orgSes.orgId);
    expect(sesLookup.rows[0]!.key_id).toBeNull();
    expect(sesLookup.rows[0]!.envelope).toBeNull();
    expect(sesLookup.rows[0]!.ses_sns_topic_arn).toBe('arn:aws:sns:ap-southeast-1:123456789012:ludy-ses-events');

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
    expect(badSig).toEqual({ status: 401, code: 'WEBHOOK_SIGNATURE', knownAccount: true });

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

    // Create a sent mail_message belonging to Org B with a known provider_message_id via the real queue lifecycle.
    const orgBProviderMsgId = `re_msg_org_b_${randomUUID().slice(0, 8)}`;
    const orgBMsg = await worker.execute<{ id: string }>(
      'kernel.byo_test.queue',
      { stream: 'marketing', templateKey: 'email.test_byo', to: 'victim@orgb.test' },
      { actor: { type: 'system', component: 'test.mail' }, orgId: orgB.orgId },
    );
    const begunB = await worker.execute<{ action: string; attempt: number }>(
      'kernel.mail.queue.begin',
      { messageId: orgBMsg.id, provider: 'resend', safety: 'idempotent' },
      { actor: { type: 'system', component: 'mail-worker' }, orgId: orgB.orgId },
    );
    expect(begunB.action).toBe('send');
    await worker.execute(
      'kernel.mail.queue.record',
      { messageId: orgBMsg.id, attempt: begunB.attempt, outcome: 'sent', providerMessageId: orgBProviderMsgId },
      { actor: { type: 'system', component: 'mail-worker' }, orgId: orgB.orgId },
    );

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
      const msg = await c.query<{ status: string }>('SELECT status FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2', [orgB.orgId, orgBMsg.id]);
      expect(msg.rows[0]?.status).toBe('sent');
      const sup = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.mail_suppression WHERE org_id = $1', [orgB.orgId]);
      expect(Number(sup.rows[0]?.n ?? 0)).toBe(0);
    });
  });

  it('scopes BYO strictly to email.*, pauses on auth_error without platform fallback, avoids sweep starvation, and cleans up on org_purge', async () => {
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
      name: 'resend',
      enabled: true,
      sendRetrySafety: 'idempotent',
      async send(mail) {
        platformCalls.push(mail.to);
        return { status: 'accepted', providerMessageId: `platform_${randomUUID().slice(0, 8)}` };
      },
    };
    const templates: MailTemplates = {
      'email.test_byo': {
        async render() {
          return { subject: 'Hello BYO', text: 'Plain', html: '<p>HTML</p>', fromAddress: 'hello@org.test' };
        },
      },
      'kernel.test_system': {
        async render() {
          return { subject: 'System Auth', text: 'System', html: '<p>System</p>', fromAddress: 'auth@ludy.test' };
        },
      },
    };

    // 1. Non-email.* template stays strictly on platformMailer even when org has BYO configured!
    const nonEmailMsg = await worker.execute<{ id: string }>(
      'kernel.byo_test.queue',
      { stream: 'system', templateKey: 'kernel.test_system', to: 'auth-user@example.test' },
      { actor: { type: 'system', component: 'test.mail' }, orgId },
    );
    let byoCalls = 0;
    const nonEmailOutcome = await runMailJob(
      {
        runtime: worker,
        mailer: platformMailer,
        templates,
        broker: vault1,
        publicUrl: 'https://app.ludy.test',
        bounceDomain: null,
        workerDb,
        byoFetch: async () => {
          byoCalls += 1;
          return new Response(JSON.stringify({ id: 'should_not_be_called' }), { status: 200 });
        },
      },
      { orgId, messageId: nonEmailMsg.id },
    );
    expect(nonEmailOutcome).toEqual({ action: 'recorded', outcome: 'sent', code: null });
    expect(platformCalls).toEqual(['auth-user@example.test']);
    expect(byoCalls).toBe(0);

    // 2. email.* message dispatches via BYO Resend; platformMailer is NOT invoked.
    const msg1 = await worker.execute<{ id: string }>(
      'kernel.byo_test.queue',
      { stream: 'transactional', templateKey: 'email.test_byo', to: 'customer1@example.test' },
      { actor: { type: 'system', component: 'test.mail' }, orgId },
    );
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
    expect(platformCalls).toEqual(['auth-user@example.test']);

    // 3. Auth failure path: Resend 401 -> marks status = 'auth_error', fails explicitly, NEVER falls back!
    const msg2 = await worker.execute<{ id: string }>(
      'kernel.byo_test.queue',
      { stream: 'transactional', templateKey: 'email.test_byo', to: 'customer2@example.test' },
      { actor: { type: 'system', component: 'test.mail' }, orgId },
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
    expect(platformCalls).toEqual(['auth-user@example.test']);

    const afterFail = await api.query<EmailProviderGetResult>('email.provider.get', {}, { actor: asFreshOwner(owner), orgId });
    expect(afterFail.account?.id).toBe(saved.id);
    expect(afterFail.account?.status).toBe('auth_error');
    expect(afterFail.account?.lastErrorCode).toBe('RESEND_401');

    // 4. While status = 'auth_error', subsequent email.* mail is paused (excluded from sweepMail & skipped in runMailJob
    //    without calling vendor API or falling back to platformMailer).
    const msg3 = await worker.execute<{ id: string }>(
      'kernel.byo_test.queue',
      { stream: 'transactional', templateKey: 'email.test_byo', to: 'customer3@example.test' },
      { actor: { type: 'system', component: 'test.mail' }, orgId },
    );
    const sweptWhilePaused: MailJob[] = [];
    await sweepMail(
      {
        send: async (_q, data) => {
          sweptWhilePaused.push(data);
        },
      },
      workerDb,
      worker,
      platformMailer,
      vault1,
    );
    expect(sweptWhilePaused.some((j) => j.messageId === msg3.id)).toBe(false);

    let fetchWhilePaused = 0;
    const pausedOutcome = await runMailJob(
      {
        runtime: worker,
        mailer: platformMailer,
        templates,
        broker: vault1,
        publicUrl: 'https://app.ludy.test',
        bounceDomain: null,
        workerDb,
        byoFetch: async () => {
          fetchWhilePaused += 1;
          return new Response(JSON.stringify({ id: 'should_not_run' }), { status: 200 });
        },
      },
      { orgId, messageId: msg3.id },
    );
    expect(pausedOutcome).toEqual({ action: 'none', reason: 'BYO_AUTH_PAUSED' });
    expect(fetchWhilePaused).toBe(0);
    expect(platformCalls).toEqual(['auth-user@example.test']);

    // 5. Cross-tenant mail_queued_due non-starvation + account pinning:
    //    Org with BYO SES (sendRetrySafety = 'never') leaves an ambiguous mail on 503; mail_queued_due MUST NOT
    //    re-return that SES ambiguous row even though platformMailer is idempotent Resend.
    const sesOrg = await makeOrg();
    await configureEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId: sesOrg.orgId,
      actor: asFreshOwner(sesOrg.owner),
      input: {
        provider: 'ses',
        sesRegion: 'ap-southeast-1',
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        idempotencyKey: randomUUID(),
      },
      apiBaseUrl: 'https://api.ludy.test',
    });
    const sesMsg = await worker.execute<{ id: string }>(
      'kernel.byo_test.queue',
      { stream: 'transactional', templateKey: 'email.test_byo', to: 'ses-ambig@example.test' },
      { actor: { type: 'system', component: 'test.mail' }, orgId: sesOrg.orgId },
    );
    const sesAmbig = await runMailJob(
      {
        runtime: worker,
        mailer: platformMailer,
        templates,
        broker: vault1,
        publicUrl: 'https://app.ludy.test',
        bounceDomain: null,
        workerDb,
        byoFetch: async () => new Response(JSON.stringify({ message: 'Unavailable' }), { status: 503 }),
      },
      { orgId: sesOrg.orgId, messageId: sesMsg.id },
    );
    expect(sesAmbig).toEqual({ action: 'recorded', outcome: 'ambiguous', code: 'SES_503' });

    // Backdate updated_at past the 5-minute ambiguous retry threshold so mail_queued_due would normally return
    // repeatable ambiguous rows; the SES row (retry_safety = 'never') must remain excluded and never starve the sweep.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.mail_message SET updated_at = now() - interval '10 minutes' WHERE org_id = $1 AND id = $2`,
        [sesOrg.orgId, sesMsg.id],
      );
    });

    const sweptAfterSesAmbig: MailJob[] = [];
    await sweepMail(
      {
        send: async (_q, data) => {
          sweptAfterSesAmbig.push(data);
        },
      },
      workerDb,
      worker,
      platformMailer,
      vault1,
    );
    expect(sweptAfterSesAmbig.some((j) => j.messageId === sesMsg.id)).toBe(false);

    // 5b. Unentitled BYO org settles mail as failed (EMAIL_UNENTITLED) rather than leaving rows queued forever
    //     or falling back to platform credentials.
    const unentitledRuntime = new Runtime(workerDb, {
      manifests: TEST_MANIFESTS,
      entitlements: async () => ['core'],
    }).register({
      commands: [...buildKernelCommands({ shippedModules: ['kernel', 'email'] }), ...emailCommands, queueTestMail],
      queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries],
    });
    const unentitledMsg = await worker.execute<{ id: string }>(
      'kernel.byo_test.queue',
      { stream: 'transactional', templateKey: 'email.test_byo', to: 'lapsed@example.test' },
      { actor: { type: 'system', component: 'test.mail' }, orgId: sesOrg.orgId },
    );
    const unentitledOutcome = await runMailJob(
      {
        runtime: unentitledRuntime,
        mailer: platformMailer,
        templates,
        broker: vault1,
        publicUrl: 'https://app.ludy.test',
        bounceDomain: null,
        workerDb,
        byoFetch: async () => new Response(JSON.stringify({ MessageId: 'should_not_run' }), { status: 200 }),
      },
      { orgId: sesOrg.orgId, messageId: unentitledMsg.id },
    );
    expect(unentitledOutcome).toEqual({ action: 'recorded', outcome: 'failed', code: 'EMAIL_UNENTITLED' });
    expect(platformCalls).toEqual(['auth-user@example.test']);

    // 5c. Missing worker broker or unknown sealing key (rotation skew) are server-side faults -> pause BYO
    //     dispatch without failing the mail, corrupting status to auth_error, or starving mail_queued_due.
    const brokerMissingMsg = await worker.execute<{ id: string }>(
      'kernel.byo_test.queue',
      { stream: 'transactional', templateKey: 'email.test_byo', to: 'broker-missing@example.test' },
      { actor: { type: 'system', component: 'test.mail' }, orgId: sesOrg.orgId },
    );
    const sweptWithoutBroker: MailJob[] = [];
    await sweepMail(
      {
        send: async (_q, data) => {
          sweptWithoutBroker.push(data);
        },
      },
      workerDb,
      worker,
      platformMailer,
      null,
    );
    expect(sweptWithoutBroker.some((j) => j.messageId === brokerMissingMsg.id)).toBe(false);

    const brokerPausedOutcome = await runMailJob(
      {
        runtime: worker,
        mailer: platformMailer,
        templates,
        publicUrl: 'https://app.ludy.test',
        bounceDomain: null,
        workerDb,
      },
      { orgId: sesOrg.orgId, messageId: brokerMissingMsg.id },
    );
    expect(brokerPausedOutcome).toEqual({ action: 'none', reason: 'BYO_BROKER_UNAVAILABLE' });

    const sweptWithUnknownKey: MailJob[] = [];
    await sweepMail(
      {
        send: async (_q, data) => {
          sweptWithUnknownKey.push(data);
        },
      },
      workerDb,
      worker,
      platformMailer,
      vault2Only,
    );
    expect(sweptWithUnknownKey.some((j) => j.messageId === brokerMissingMsg.id)).toBe(false);

    const sweptWithValidKey: MailJob[] = [];
    await sweepMail(
      {
        send: async (_q, data) => {
          sweptWithValidKey.push(data);
        },
      },
      workerDb,
      worker,
      platformMailer,
      vault1,
    );
    expect(sweptWithValidKey.some((j) => j.messageId === brokerMissingMsg.id)).toBe(true);

    const unknownKeyOutcome = await runMailJob(
      {
        runtime: worker,
        mailer: platformMailer,
        templates,
        broker: vault2Only,
        publicUrl: 'https://app.ludy.test',
        bounceDomain: null,
        workerDb,
      },
      { orgId: sesOrg.orgId, messageId: brokerMissingMsg.id },
    );
    expect(unknownKeyOutcome).toEqual({ action: 'none', reason: 'BYO_KEY_UNKNOWN' });

    const sesAfterMissingBroker = await api.query<EmailProviderGetResult>(
      'email.provider.get',
      {},
      { actor: asFreshOwner(sesOrg.owner), orgId: sesOrg.orgId },
    );
    expect(sesAfterMissingBroker.account?.status).toBe('active');

    // Verify removing all verified sender domains pauses BYO dispatch & sweep without substituting platform From,
    // and restoring domains prioritizes is_default = true over an older verified domain.
    await admin(async (c) => {
      await c.query('DELETE FROM ludy_email.sender_domain WHERE org_id = $1', [sesOrg.orgId]);
    });
    const sweptWithoutDomain: MailJob[] = [];
    await sweepMail(
      {
        send: async (_q, data) => {
          sweptWithoutDomain.push(data);
        },
      },
      workerDb,
      worker,
      platformMailer,
      vault1,
    );
    expect(sweptWithoutDomain.some((j) => j.messageId === brokerMissingMsg.id)).toBe(false);
    const noDomainOutcome = await runMailJob(
      {
        runtime: worker,
        mailer: platformMailer,
        templates,
        broker: vault1,
        publicUrl: 'https://app.ludy.test',
        bounceDomain: null,
        workerDb,
      },
      { orgId: sesOrg.orgId, messageId: brokerMissingMsg.id },
    );
    expect(noDomainOutcome).toEqual({ action: 'none', reason: 'BYO_SENDER_DOMAIN_REQUIRED' });

    await seedVerifiedDomain(sesOrg.orgId, sesOrg.owner, 'older.example.test', { setDefault: false });
    await seedVerifiedDomain(sesOrg.orgId, sesOrg.owner, 'default.example.test', { setDefault: true });
    const workerLookupDomain = await workerPool.query<{ default_sender_domain: string | null }>(
      'SELECT default_sender_domain FROM ludy_email.provider_account_worker_for_mail($1, $2)',
      [sesOrg.orgId, brokerMissingMsg.id],
    );
    expect(workerLookupDomain.rows[0]?.default_sender_domain).toBe('default.example.test');

    // API key-rotation skew (unknown vault key on API node) returns 503 SERVICE_UNAVAILABLE
    // without flipping provider_account.status to auth_error.
    await expect(
      testEmailProviderAccount({
        runtime: api,
        broker: vault2Only,
        orgId: sesOrg.orgId,
        actor: asFreshOwner(sesOrg.owner),
        idempotencyKey: randomUUID(),
        apiBaseUrl: 'https://api.ludy.test',
      }),
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', status: 503 });
    const sesAfterSkew = await api.query<EmailProviderGetResult>(
      'email.provider.get',
      {},
      { actor: asFreshOwner(sesOrg.owner), orgId: sesOrg.orgId },
    );
    expect(sesAfterSkew.account?.status).toBe('active');
    expect(sesAfterSkew.account?.lastErrorCode).toBeNull();

    // Verify send-only SES test while paused in auth_error preserves status + original lastErrorCode and asks to re-save.
    const sesAccRow = sesAfterSkew;
    await worker.execute(
      'email.provider.record_auth_failure',
      { accountId: sesAccRow.account!.id, code: 'SES_403' },
      { actor: { type: 'system', component: 'test.mail' }, orgId: sesOrg.orgId },
    );
    const sendOnlyWhilePaused = await testEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId: sesOrg.orgId,
      actor: asFreshOwner(sesOrg.owner),
      idempotencyKey: randomUUID(),
      apiBaseUrl: 'https://api.ludy.test',
      fetch: async () =>
        new Response(JSON.stringify({ message: 'User is not authorized to perform: ses:GetAccount' }), {
          status: 403,
          headers: { 'x-amzn-errortype': 'AccessDeniedException' },
        }),
    });
    expect(sendOnlyWhilePaused.ok).toBe(false);
    expect(sendOnlyWhilePaused.status).toBe('auth_error');
    expect(sendOnlyWhilePaused.code).toBe('SES_SEND_ONLY_RESAVE_REQUIRED');
    expect(sendOnlyWhilePaused.account.status).toBe('auth_error');
    expect(sendOnlyWhilePaused.account.lastErrorCode).toBe('SES_403');

    // Reject partial SES credential updates (only accessKeyId without secretAccessKey) instead of pairing new+old.
    await expect(
      configureEmailProviderAccount({
        runtime: api,
        broker: vault1,
        orgId: sesOrg.orgId,
        actor: asFreshOwner(sesOrg.owner),
        input: {
          provider: 'ses',
          sesRegion: 'ap-southeast-1',
          accessKeyId: 'AKIAIOSFODNN7NEWKEY1',
          idempotencyKey: randomUUID(),
        },
        apiBaseUrl: 'https://api.ludy.test',
      }),
    ).rejects.toMatchObject({ code: 'EMAIL_PROVIDER_INVALID', status: 422 });

    // Verify SES unverified-sender code (SES_400_MessageRejected) stays paused even when GetAccount returns SES_OK,
    // and record_auth_failure still persists after a concurrent health check bumps updated_at.
    await worker.execute(
      'email.provider.record_auth_failure',
      { accountId: sesAccRow.account!.id, code: 'SES_400_MessageRejected', expectedCredentialGeneration: 1 },
      { actor: { type: 'system', component: 'test.mail' }, orgId: sesOrg.orgId },
    );
    // Verify transient HTTP 500 during health test does NOT erase SES_400_MessageRejected pause cause,
    // so a subsequent GetAccount SES_OK still keeps the account paused.
    const sesTransientWhilePaused = await testEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId: sesOrg.orgId,
      actor: asFreshOwner(sesOrg.owner),
      idempotencyKey: randomUUID(),
      apiBaseUrl: 'https://api.ludy.test',
      fetch: async () => new Response('upstream error', { status: 500 }),
    });
    expect(sesTransientWhilePaused.ok).toBe(false);
    expect(sesTransientWhilePaused.status).toBe('error');
    expect(sesTransientWhilePaused.account.status).toBe('auth_error');
    expect(sesTransientWhilePaused.account.lastErrorCode).toBe('SES_400_MessageRejected');

    const sesUnverifiedWhilePaused = await testEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId: sesOrg.orgId,
      actor: asFreshOwner(sesOrg.owner),
      idempotencyKey: randomUUID(),
      apiBaseUrl: 'https://api.ludy.test',
      fetch: async () => new Response(JSON.stringify({ ProductionAccessEnabled: true, SendingEnabled: true }), { status: 200 }),
    });
    expect(sesUnverifiedWhilePaused.ok).toBe(false);
    expect(sesUnverifiedWhilePaused.status).toBe('auth_error');
    expect(sesUnverifiedWhilePaused.code).toBe('UNVERIFIED_SENDER_RESAVE_REQUIRED');
    expect(sesUnverifiedWhilePaused.account.lastErrorCode).toBe('SES_400_MessageRejected');

    // Concurrent updated_at bump from record_health must NOT block record_auth_failure for the same credential generation.
    const sameGenFail = await worker.execute<{ recorded: boolean }>(
      'email.provider.record_auth_failure',
      { accountId: sesAccRow.account!.id, code: 'SES_403', expectedCredentialGeneration: 1 },
      { actor: { type: 'system', component: 'test.mail' }, orgId: sesOrg.orgId },
    );
    expect(sameGenFail.recorded).toBe(true);
    const staleGenFail = await worker.execute<{ recorded: boolean }>(
      'email.provider.record_auth_failure',
      { accountId: sesAccRow.account!.id, code: 'SES_401_STALE', expectedCredentialGeneration: 99 },
      { actor: { type: 'system', component: 'test.mail' }, orgId: sesOrg.orgId },
    );
    expect(staleGenFail.recorded).toBe(false);

    // SES keeps no webhook secret, so its webhook edit is the SNS topic: that keeps the pause, an unchanged save resumes (#12233).
    const reconfigureSes = (input: { sesSnsTopicArn?: string }) =>
      configureEmailProviderAccount({
        runtime: api,
        broker: vault1,
        orgId: sesOrg.orgId,
        actor: asFreshOwner(sesOrg.owner),
        input: { provider: 'ses', sesRegion: 'ap-southeast-1', ...input, idempotencyKey: randomUUID() },
        apiBaseUrl: 'https://api.ludy.test',
      });
    expect(await reconfigureSes({ sesSnsTopicArn: 'arn:aws:sns:ap-southeast-1:123456789012:ludy-events' })).toMatchObject({
      status: 'auth_error',
      lastErrorCode: 'SES_403',
    });
    expect(await reconfigureSes({})).toMatchObject({ status: 'active', lastErrorCode: null });

    // Verify send-only Resend test while paused in auth_error also preserves status + original lastErrorCode.
    const resendPausedOrg = await makeOrg();
    const resendPausedCfg = await configureEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId: resendPausedOrg.orgId,
      actor: asFreshOwner(resendPausedOrg.owner),
      input: { provider: 'resend', apiKey: `re_sendonly_${randomBytes(8).toString('hex')}`, idempotencyKey: randomUUID() },
      apiBaseUrl: 'https://api.ludy.test',
    });
    await worker.execute(
      'email.provider.record_auth_failure',
      { accountId: resendPausedCfg.id, code: 'RESEND_403' },
      { actor: { type: 'system', component: 'test.mail' }, orgId: resendPausedOrg.orgId },
    );
    const resendSendOnlyWhilePaused = await testEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId: resendPausedOrg.orgId,
      actor: asFreshOwner(resendPausedOrg.owner),
      idempotencyKey: randomUUID(),
      apiBaseUrl: 'https://api.ludy.test',
      fetch: async () =>
        new Response(JSON.stringify({ name: 'restricted_api_key', message: 'This API key is restricted to only send emails' }), {
          status: 401,
        }),
    });
    expect(resendSendOnlyWhilePaused.ok).toBe(false);
    expect(resendSendOnlyWhilePaused.status).toBe('auth_error');
    expect(resendSendOnlyWhilePaused.code).toBe('RESEND_SEND_ONLY_RESAVE_REQUIRED');
    expect(resendSendOnlyWhilePaused.account.status).toBe('auth_error');
    expect(resendSendOnlyWhilePaused.account.lastErrorCode).toBe('RESEND_403');

    // Verify Resend multi-domain check rejects un-pausing when a secondary verified Ludy domain is not verified on Resend.
    const secondResendDomain = `secondary-${resendPausedOrg.orgId.slice(-12)}.example.test`;
    await seedVerifiedDomain(resendPausedOrg.orgId, resendPausedOrg.owner, secondResendDomain, { setDefault: false });
    const resendMissingSecond = await testEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId: resendPausedOrg.orgId,
      actor: asFreshOwner(resendPausedOrg.owner),
      idempotencyKey: randomUUID(),
      apiBaseUrl: 'https://api.ludy.test',
      fetch: async () =>
        new Response(JSON.stringify({ data: [{ name: resendPausedOrg.domain, status: 'verified' }] }), {
          status: 200,
        }),
    });
    expect(resendMissingSecond.ok).toBe(false);
    expect(resendMissingSecond.code).toBe('RESEND_DOMAIN_NOT_VERIFIED');
    expect(resendMissingSecond.account.status).toBe('auth_error');

    // A webhook-only edit changes nothing about sending, so it keeps the auth_error pause and its cause (#12233).
    const reconfigureResend = (input: { apiKey?: string; webhookSecret?: string; clearWebhookSecret?: boolean }) =>
      configureEmailProviderAccount({
        runtime: api,
        broker: vault1,
        orgId: resendPausedOrg.orgId,
        actor: asFreshOwner(resendPausedOrg.owner),
        input: { provider: 'resend', ...input, idempotencyKey: randomUUID() },
        apiBaseUrl: 'https://api.ludy.test',
      });
    const pausedView = {
      status: 'auth_error',
      lastErrorCode: resendMissingSecond.account.lastErrorCode,
      lastErrorAt: resendMissingSecond.account.lastErrorAt,
      lastHealthCheckAt: resendMissingSecond.account.lastHealthCheckAt,
      lastHealthCheckStatus: resendMissingSecond.account.lastHealthCheckStatus,
    };
    expect(pausedView.lastErrorCode).not.toBeNull();
    const webhookSet = await reconfigureResend({ webhookSecret: `whsec_${randomBytes(24).toString('base64')}` });
    expect(webhookSet).toMatchObject({ ...pausedView, webhookConfigured: true });
    const webhookCleared = await reconfigureResend({ clearWebhookSecret: true });
    expect(webhookCleared).toMatchObject({ ...pausedView, webhookConfigured: false });
    // Saving again with nothing changed is the owner's resume (*_RESAVE_REQUIRED), and so is a new key, with a webhook edit too.
    expect(await reconfigureResend({})).toMatchObject({ status: 'active', lastErrorCode: null });
    await worker.execute(
      'email.provider.record_auth_failure',
      { accountId: resendPausedCfg.id, code: 'RESEND_403' },
      { actor: { type: 'system', component: 'test.mail' }, orgId: resendPausedOrg.orgId },
    );
    expect(
      await reconfigureResend({
        apiKey: `re_rotated_${randomBytes(8).toString('hex')}`,
        webhookSecret: `whsec_${randomBytes(24).toString('base64')}`,
      }),
    ).toMatchObject({ status: 'active', lastErrorCode: null, webhookConfigured: true });

    // Reject partial Postmark Basic Auth updates (username without password) instead of pairing new+old.
    await expect(
      configureEmailProviderAccount({
        runtime: api,
        broker: vault1,
        orgId: resendPausedOrg.orgId,
        actor: asFreshOwner(resendPausedOrg.owner),
        input: {
          provider: 'postmark',
          serverToken: `pm_partial_${randomBytes(8).toString('hex')}`,
          webhookUsername: 'only-user',
          idempotencyKey: randomUUID(),
        },
        apiBaseUrl: 'https://api.ludy.test',
      }),
    ).rejects.toMatchObject({ code: 'EMAIL_PROVIDER_INVALID', status: 422 });

    // 5d. Rotating a Resend API key on the same account increments credential_generation so an ambiguous
    //     Resend send from generation 1 is never double-sent under the new key/team (ACCOUNT_CHANGED).
    const rotOrg = await makeOrg();
    await configureEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId: rotOrg.orgId,
      actor: asFreshOwner(rotOrg.owner),
      input: { provider: 'resend', apiKey: `re_gen1_${randomBytes(8).toString('hex')}`, idempotencyKey: randomUUID() },
      apiBaseUrl: 'https://api.ludy.test',
    });
    const rotMsg = await worker.execute<{ id: string }>(
      'kernel.byo_test.queue',
      { stream: 'transactional', templateKey: 'email.test_byo', to: 'rot-ambig@example.test' },
      { actor: { type: 'system', component: 'test.mail' }, orgId: rotOrg.orgId },
    );
    const rotAmbig = await runMailJob(
      {
        runtime: worker,
        mailer: platformMailer,
        templates,
        broker: vault1,
        publicUrl: 'https://app.ludy.test',
        bounceDomain: null,
        workerDb,
        byoFetch: async () => new Response(JSON.stringify({ message: 'Upstream 503' }), { status: 503 }),
      },
      { orgId: rotOrg.orgId, messageId: rotMsg.id },
    );
    expect(rotAmbig).toEqual({ action: 'recorded', outcome: 'ambiguous', code: 'RESEND_503' });
    await configureEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId: rotOrg.orgId,
      actor: asFreshOwner(rotOrg.owner),
      input: { provider: 'resend', apiKey: `re_gen2_${randomBytes(8).toString('hex')}`, idempotencyKey: randomUUID() },
      apiBaseUrl: 'https://api.ludy.test',
    });
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.mail_message SET updated_at = now() - interval '10 minutes' WHERE org_id = $1 AND id = $2`,
        [rotOrg.orgId, rotMsg.id],
      );
    });
    const sweptAfterKeyRot: MailJob[] = [];
    await sweepMail(
      {
        send: async (_q, data) => {
          sweptAfterKeyRot.push(data);
        },
      },
      workerDb,
      worker,
      platformMailer,
      vault1,
    );
    expect(sweptAfterKeyRot.some((j) => j.messageId === rotMsg.id)).toBe(false);
    const retryAfterKeyRot = await runMailJob(
      {
        runtime: worker,
        mailer: platformMailer,
        templates,
        broker: vault1,
        publicUrl: 'https://app.ludy.test',
        bounceDomain: null,
        workerDb,
        byoFetch: async () => new Response(JSON.stringify({ id: 'should_not_resend' }), { status: 200 }),
      },
      { orgId: rotOrg.orgId, messageId: rotMsg.id },
    );
    expect(retryAfterKeyRot).toEqual({ action: 'none', reason: 'ACCOUNT_CHANGED' });

    // 5e. End-to-end startWorker wiring: broker provided ONLY in deps.channels (matching kernel.ts in production,
    //     never on deps.mail) must sweep and dispatch queued BYO email.* mail without touching platformMailer.
    const workerWireOrg = await makeOrg();
    await configureEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId: workerWireOrg.orgId,
      actor: asFreshOwner(workerWireOrg.owner),
      input: { provider: 'resend', apiKey: `re_worker_${randomBytes(8).toString('hex')}`, idempotencyKey: randomUUID() },
      apiBaseUrl: 'https://api.ludy.test',
    });
    const workerWireMsg = await worker.execute<{ id: string }>(
      'kernel.byo_test.queue',
      { stream: 'transactional', templateKey: 'email.test_byo', to: 'worker-wire@example.test' },
      { actor: { type: 'system', component: 'test.mail' }, orgId: workerWireOrg.orgId },
    );
    const workerByoRecipients: string[] = [];
    const workerPlatformRecipients: string[] = [];
    const stopWorker = await startWorker({
      connectionString: workerConnUrl,
      workerDb,
      runtime: worker,
      store: noBlobs,
      extractor: null,
      extract: {} as ExtractClient,
      inboundDomain: null,
      channels: { broker: vault1, publishers: {} },
      mail: {
        mailer: {
          name: 'platform-worker-test',
          enabled: true,
          sendRetrySafety: 'idempotent',
          send: async (msg) => {
            workerPlatformRecipients.push(msg.to);
            return { status: 'accepted', providerMessageId: 'plat-should-not-send' };
          },
        },
        templates,
        bounceDomain: null,
        byoFetch: async (url, init) => {
          const href = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
          if (href.startsWith('https://api.resend.com/')) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { to?: string[] };
            if (body.to?.[0]) workerByoRecipients.push(body.to[0]);
            return new Response(JSON.stringify({ id: 're_worker_wire_ok' }), { status: 200 });
          }
          return new Response(JSON.stringify({ MessageId: 'ses_worker_wire_other' }), { status: 200 });
        },
      },
    });
    try {
      const deadline = Date.now() + 30_000;
      let status = 'queued';
      while (status !== 'sent' && Date.now() < deadline) {
        const check = await admin((c) =>
          c.query<{ status: string }>('SELECT status FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2', [
            workerWireOrg.orgId,
            workerWireMsg.id,
          ]),
        );
        status = check.rows[0]?.status ?? 'queued';
        if (status === 'sent') break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(status).toBe('sent');
      expect(workerByoRecipients).toEqual(['worker-wire@example.test']);
      expect(workerPlatformRecipients).toEqual([]);
    } finally {
      await stopWorker();
    }

    // 5f. Unverified sender domain rejection on Resend (403 validation_error) fails ONLY the offending
    //     message (never falling back to platform) and does NOT pause the org's whole BYO account, so a
    //     subsequent queued message on a verified domain is still swept and sent via BYO.
    const unverifiedOrg = await makeOrg();
    await configureEmailProviderAccount({
      runtime: api,
      broker: vault1,
      orgId: unverifiedOrg.orgId,
      actor: asFreshOwner(unverifiedOrg.owner),
      input: { provider: 'resend', apiKey: `re_unver_${randomBytes(8).toString('hex')}`, idempotencyKey: randomUUID() },
      apiBaseUrl: 'https://api.ludy.test',
    });
    const unverMsg1 = await worker.execute<{ id: string }>(
      'kernel.byo_test.queue',
      { stream: 'marketing', templateKey: 'email.test_byo', to: 'unver-1@example.test' },
      { actor: { type: 'system', component: 'test.mail' }, orgId: unverifiedOrg.orgId },
    );
    const unverMsg2 = await worker.execute<{ id: string }>(
      'kernel.byo_test.queue',
      { stream: 'marketing', templateKey: 'email.test_byo', to: 'unver-2@example.test' },
      { actor: { type: 'system', component: 'test.mail' }, orgId: unverifiedOrg.orgId },
    );
    let unverFetchCalls = 0;
    const platformCountBeforeUnver = platformCalls.length;
    const unverOutcome1 = await runMailJob(
      {
        runtime: worker,
        mailer: platformMailer,
        templates,
        broker: vault1,
        publicUrl: 'https://app.ludy.test',
        bounceDomain: null,
        workerDb,
        byoFetch: async () => {
          unverFetchCalls += 1;
          return new Response(
            JSON.stringify({ statusCode: 403, name: 'validation_error', message: 'The domain is not verified.' }),
            { status: 403 },
          );
        },
      },
      { orgId: unverifiedOrg.orgId, messageId: unverMsg1.id },
    );
    expect(unverOutcome1).toEqual({ action: 'recorded', outcome: 'failed', code: 'RESEND_DOMAIN_NOT_VERIFIED' });
    expect(unverFetchCalls).toBe(1);
    expect(platformCalls.length).toBe(platformCountBeforeUnver);
    const sweptAfterUnverified: MailJob[] = [];
    await sweepMail(
      {
        send: async (_q, data) => {
          sweptAfterUnverified.push(data);
        },
      },
      workerDb,
      worker,
      platformMailer,
      vault1,
    );
    expect(sweptAfterUnverified.some((j) => j.messageId === unverMsg2.id)).toBe(true);
    const unverOutcome2 = await runMailJob(
      {
        runtime: worker,
        mailer: platformMailer,
        templates,
        broker: vault1,
        publicUrl: 'https://app.ludy.test',
        bounceDomain: null,
        workerDb,
        byoFetch: async () => {
          unverFetchCalls += 1;
          return new Response(JSON.stringify({ id: 're_verified_domain_ok' }), { status: 200 });
        },
      },
      { orgId: unverifiedOrg.orgId, messageId: unverMsg2.id },
    );
    expect(unverOutcome2).toEqual({ action: 'recorded', outcome: 'sent', code: null });
    expect(unverFetchCalls).toBe(2);
    expect(platformCalls.length).toBe(platformCountBeforeUnver);

    // 6. org_purge deletes provider_account, provider_account_secret, and provider_event_pending.
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_email.provider_event_pending
          (org_id, provider, provider_event_id, provider_message_id, kind, occurred_at, detail)
         VALUES ($1, 'resend', 'evt_purge_test', 're_msg_purge', 'delivered', now(), '{}'::jsonb)`,
        [orgId],
      );
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgId]);
      await c.query('COMMIT');
      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', owner, 40, {}],
        ['kernel.org.export.record', 'system', null, 35, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [orgId, new Date(Date.now() - daysAgo * DAY), actorType, actorId, command, randomUUID(), '0'.repeat(64), JSON.stringify(detail)],
        );
      }
    });

    await expect(purgeOrg(worker, 30, { ref: orgId, reason: 'byo-email-purge-test' })).resolves.toMatchObject({ kind: 'purged', orgId });

    await admin(async (c) => {
      const [acct, sec, pend] = await Promise.all([
        c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_email.provider_account WHERE org_id = $1', [orgId]),
        c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_email.provider_account_secret WHERE org_id = $1', [orgId]),
        c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_email.provider_event_pending WHERE org_id = $1', [orgId]),
      ]);
      expect(Number(acct.rows[0]?.n ?? 0)).toBe(0);
      expect(Number(sec.rows[0]?.n ?? 0)).toBe(0);
      expect(Number(pend.rows[0]?.n ?? 0)).toBe(0);
    });
  }, 60_000);
});
