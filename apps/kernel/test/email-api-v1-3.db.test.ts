// SPDX-License-Identifier: AGPL-3.0-only
// External Email API v1.3 PostgreSQL 17 + HTTP integration tests (#11819):
//   1) POST /api/v1/email/send-batch (1..100 items, Idempotency-Key replay/conflict, per-item results,
//      published templates + inline + scheduled + tags + suppressed + invalid items, verified sender
//      domain enforcement, atomic daily quota, rate-limit headers, scope/auth/app-off refusals).
//   2) Scheduled sendAt (ISO-8601 up to 30 days ahead) + POST /api/v1/email/messages/:id/cancel
//      (atomic scheduled -> cancelled, 409 if already queued/sending/sent/delivered/cancelled,
//      mail_queued_due + kernel.mail.queue.begin skipping future/cancelled rows and dispatching due rows).
//   3) Custom safe ASCII tags (0..5 unique key-value pairs) persisted on mail_message, exposed via
//      GET /api/v1/email/messages/:id and email.message.list, and forwarded in signed outbound webhooks.
//   4) GET /api/v1/email/suppressions (scope email:read, paginated active org-scoped suppressions
//      with masked 12-hex recipientHashPrefix, zero raw PII or cross-tenant/lifted leakage).
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  EMAIL_API_MAX_SCHEDULE_DAYS,
  emailWebhookBody,
  type EmailMessageListResult,
  type EmailWebhookWithSecretResult,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  contentGeneration,
  generateVaultKey,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { configureEmail, emailCommands, emailQueries, setEmailWebhookBrokerAvailable } from '@ludy/mod-email';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const JWT_SECRET = 'test-only-jwt-secret-email-api-v1-3-0123456789';
const JWT_ISSUER = 'ludy-auth';
const SUITE = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return contentGeneration(sha256Hex(bytes));
  }
  async get(key: string) {
    const found = this.blobs.get(key);
    if (!found) throw new Error(`missing blob: ${key}`);
    return found;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

function assertNoStoreHeaders(res: Response) {
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
}

function futureIso(hoursAhead: number): string {
  return new Date(Date.now() + hoursAhead * 60 * 60 * 1000).toISOString();
}

SUITE('External Email API v1.3 (send-batch, sendAt/cancel, tags, GET suppressions) (#11819)', () => {
  const dbName = `ludy_test_email_api_v1_3_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let tmpWebDist = '';
  let adminUrl = '';
  let pool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let workerDb!: Db;
  let runtime!: Runtime;
  let workerRuntime!: Runtime;
  let app!: ReturnType<typeof createHttpApp>;
  let appProd!: ReturnType<typeof createHttpApp>;
  let appUnentitled!: ReturnType<typeof createHttpApp>;
  let vault!: CredentialVault;
  const store = new MemoryStore();

  const ownerA: Account = { subject: randomUUID(), email: 'owner-a@email-v13.test', session: randomUUID(), userId: '' };
  const ownerB: Account = { subject: randomUUID(), email: 'owner-b@email-v13.test', session: randomUUID(), userId: '' };

  let orgA = { orgId: '', slug: '' };
  let orgB = { orgId: '', slug: '' };

  let sendOnlySecret = '';
  let readOnlySecret = '';
  let fullSecretA = '';
  let fullSecretB = '';
  let publishedTemplateId = '';

  const asUser = (who: Account): UserActor => ({
    type: 'user',
    userId: who.userId,
    sessionId: who.session,
    aal: 'aal1',
  });

  async function adminClient<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function admin<T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    return adminClient(async (c) => (await c.query<T>(text, params)).rows);
  }

  async function jwtFor(
    who: Account,
    opts?: { aal?: 'aal1' | 'aal2'; mfaAt?: number | null },
  ): Promise<string> {
    const aal = opts?.aal ?? 'aal1';
    const payload: Record<string, unknown> = {
      role: 'authenticated',
      email: who.email,
      session_id: who.session,
      aal,
      is_anonymous: false,
    };
    if (typeof opts?.mfaAt === 'number') {
      payload.amr = [{ method: 'totp', timestamp: opts.mfaAt }];
    }
    return new SignJWT(payload)
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(JWT_ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(JWT_SECRET));
  }

  async function rpc<T = Record<string, unknown>>(
    path: string,
    who: Account,
    input: unknown,
    slug = orgA.slug,
    opts?: { aal?: 'aal1' | 'aal2'; mfaAt?: number | null },
  ): Promise<{ status: number; body: T }> {
    const res = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await jwtFor(who, opts)}`,
        'content-type': 'application/json',
        'x-ludy-org': slug,
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const raw = (await res.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: res.status, body: (raw && 'json' in raw ? raw.json : raw) as T };
  }

  async function apiGet(
    path: string,
    bearer?: string,
    targetApp = app,
    ip = '198.51.100.71',
  ): Promise<Response> {
    const headers: Record<string, string> = { 'x-forwarded-for': ip, 'user-agent': 'EmailApiV13Test/1.0' };
    if (bearer !== undefined) headers.authorization = bearer;
    return targetApp.request(path, { method: 'GET', headers });
  }

  async function apiPost(
    path: string,
    body?: unknown,
    opts?: {
      bearer?: string;
      idempotencyKey?: string;
      targetApp?: ReturnType<typeof createHttpApp>;
      ip?: string;
    },
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'x-forwarded-for': opts?.ip ?? '198.51.100.71',
      'user-agent': 'EmailApiV13Test/1.0',
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (opts?.bearer !== undefined) headers.authorization = opts.bearer;
    if (opts?.idempotencyKey !== undefined) headers['idempotency-key'] = opts.idempotencyKey;
    return (opts?.targetApp ?? app).request(path, {
      method: 'POST',
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  beforeAll(async () => {
    tmpWebDist = mkdtempSync(join(tmpdir(), 'ludy-email-api-v13-'));
    writeFileSync(join(tmpWebDist, 'index.html'), '<!doctype html><html><body>Ludy</body></html>', 'utf8');

    const root = new pg.Client({ connectionString: ADMIN as string });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.query(`REVOKE TEMPORARY ON DATABASE ${dbName} FROM PUBLIC`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'email-v13-app-pw', ludy_worker: 'email-v13-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'email-v13-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'email-v13-worker-pw';

    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 3 });

    const appDb = createDb(pool);
    workerDb = createDb(workerPool);

    configureEmail({ spfInclude: null, deploymentFrom: 'noreply@ludy-test.example', complaintsSupported: true });
    setEmailWebhookBrokerAvailable(true);
    vault = new CredentialVault([parseVaultKey(generateVaultKey())]);

    runtime = new Runtime(appDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: emailCommands, queries: emailQueries });

    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: emailCommands, queries: emailQueries });

    const localConfig = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: JWT_SECRET,
      AUTH_ISSUER: JWT_ISSUER,
      AUTH_SESSION_CHECK: 'off',
      PUBLIC_URL: 'http://localhost:8080',
      MAIL_PROVIDER: 'smtp',
      SMTP_FROM: 'Ludy Local <noreply@local.example>',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: tmpWebDist,
      TRUSTED_PROXY_HOPS: '1',
    });

    const prodConfig = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: JWT_SECRET,
      AUTH_ISSUER: JWT_ISSUER,
      AUTH_SESSION_CHECK: 'db',
      PUBLIC_URL: 'https://api.example.com',
      MAIL_PROVIDER: 'smtp',
      SMTP_FROM: 'Ludy Prod <noreply@example.com>',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: tmpWebDist,
      TRUSTED_PROXY_HOPS: '1',
    });

    const authenticate = createAuthenticator(localConfig, appDb);

    const channels = {
      broker: vault,
      sandbox: false,
      wakeResolve: async () => [{ address: '93.184.216.34', family: 4 as const }],
    };

    app = createHttpApp({
      config: localConfig,
      runtime,
      store,
      authenticate,
      pool,
      aiEnabled: false,
      billing: { entitlements: async () => ['full'] },
      channels,
    });

    appProd = createHttpApp({
      config: prodConfig,
      runtime,
      store,
      authenticate,
      pool,
      aiEnabled: false,
      billing: { entitlements: async () => ['full'] },
      channels,
    });

    appUnentitled = createHttpApp({
      config: localConfig,
      runtime,
      store,
      authenticate,
      pool,
      aiEnabled: false,
      billing: { entitlements: async () => [] },
      channels,
    });

    for (const acc of [ownerA, ownerB]) {
      acc.userId = await upsertIdentity(appDb, {
        issuer: JWT_ISSUER,
        subject: acc.subject,
        email: acc.email,
        name: acc.email,
      });
    }

    orgA = await createOrg(runtime, asUser(ownerA), 'DOS Billing Services', randomUUID());
    orgB = await createOrg(runtime, asUser(ownerB), 'Foreign Tenant Co', randomUUID());

    const sendKey = await rpc<{ secret: string }>('org/apiKeys/create', ownerA, {
      name: 'v1.3 Send Only',
      scopes: ['email:send'],
    });
    expect(sendKey.status).toBe(200);
    sendOnlySecret = sendKey.body.secret;

    const readKey = await rpc<{ secret: string }>('org/apiKeys/create', ownerA, {
      name: 'v1.3 Read Only',
      scopes: ['email:read'],
    });
    expect(readKey.status).toBe(200);
    readOnlySecret = readKey.body.secret;

    const fullA = await rpc<{ secret: string }>('org/apiKeys/create', ownerA, {
      name: 'v1.3 Full A',
      scopes: ['email:send', 'email:read'],
    });
    expect(fullA.status).toBe(200);
    fullSecretA = fullA.body.secret;

    const fullB = await rpc<{ secret: string }>(
      'org/apiKeys/create',
      ownerB,
      { name: 'v1.3 Full B', scopes: ['email:send', 'email:read'] },
      orgB.slug,
    );
    expect(fullB.status).toBe(200);
    fullSecretB = fullB.body.secret;

    // Create and publish one transactional API template for Org A.
    const createdTpl = await runtime.execute<{ id: string }>(
      'email.template.create',
      {
        kind: 'transactional',
        apiSlug: 'dos_invoice_notice',
        locale: 'en',
        name: 'DOS Invoice Notice',
        subject: 'Invoice {{invoice_no}} ready',
        preheader: 'Total {{amount}}',
        blocks: [
          { type: 'heading', level: 2, text: 'Invoice {{invoice_no}}' },
          { type: 'text', text: 'Amount due: {{amount}}' },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    publishedTemplateId = createdTpl.id;
    await runtime.execute(
      'email.template.publish',
      { id: publishedTemplateId },
      { actor: asUser(ownerA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
  }, 180_000);

  afterAll(async () => {
    setEmailWebhookBrokerAvailable(false);
    await pool?.end();
    await workerPool?.end();
    if (tmpWebDist) rmSync(tmpWebDist, { recursive: true, force: true });
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('supports scheduled sendAt, custom tags, atomic cancel vs dispatch, retention purge, and webhook tag propagation', async () => {
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const tooFarIso = futureIso((EMAIL_API_MAX_SCHEDULE_DAYS + 1) * 24);
    const validFutureIso = futureIso(48);
    const futureUtcDay = validFutureIso.slice(0, 10);

    // 1) Invalid sendAt (past and > 30 days) and invalid tags rejected with 422.
    const pastRes = await apiPost(
      '/api/v1/email/send',
      { to: 'buyer@example.com', subject: 'Past', text: 'Nope', sendAt: pastIso },
      { bearer: `Bearer ${fullSecretA}`, idempotencyKey: 'sched-past-1' },
    );
    expect(pastRes.status).toBe(422);
    expect((await pastRes.json()) as { code: string }).toMatchObject({ code: 'INVALID_SEND_AT' });

    const farRes = await apiPost(
      '/api/v1/email/send',
      { to: 'buyer@example.com', subject: 'Far', text: 'Nope', sendAt: tooFarIso },
      { bearer: `Bearer ${fullSecretA}`, idempotencyKey: 'sched-far-1' },
    );
    expect(farRes.status).toBe(422);
    expect((await farRes.json()) as { code: string }).toMatchObject({ code: 'INVALID_SEND_AT' });

    const badTagsRes = await apiPost(
      '/api/v1/email/send',
      {
        to: 'buyer@example.com',
        subject: 'Bad tags',
        text: 'Hello',
        tags: [
          { name: 'bad space', value: 'v1' },
        ],
      },
      { bearer: `Bearer ${fullSecretA}`, idempotencyKey: 'tags-bad-1' },
    );
    expect(badTagsRes.status).toBe(422);

    const dupTagsRes = await apiPost(
      '/api/v1/email/send',
      {
        to: 'buyer@example.com',
        subject: 'Dup tags',
        text: 'Hello',
        tags: [
          { name: 'service', value: 'a' },
          { name: 'service', value: 'b' },
        ],
      },
      { bearer: `Bearer ${fullSecretA}`, idempotencyKey: 'tags-dup-1' },
    );
    expect(dupTagsRes.status).toBe(422);

    const sixTagsRes = await apiPost(
      '/api/v1/email/send',
      {
        to: 'buyer@example.com',
        subject: 'Too many tags',
        text: 'Hello',
        tags: Array.from({ length: 6 }, (_, i) => ({ name: `k${i}`, value: `v${i}` })),
      },
      { bearer: `Bearer ${fullSecretA}`, idempotencyKey: 'tags-six-1' },
    );
    expect(sixTagsRes.status).toBe(422);

    // 2) Valid scheduled send with tags -> status = scheduled, persisted, NOT due yet.
    const tags = [
      { name: 'service', value: 'dos-billing' },
      { name: 'tenant_tier', value: 'sme/pro:v2' },
    ];
    const schedRes = await apiPost(
      '/api/v1/email/send',
      {
        to: 'sched-cancel@example.com',
        subject: 'Scheduled invoice',
        text: 'Will be cancelled before dispatch.',
        sendAt: validFutureIso,
        tags,
      },
      { bearer: `Bearer ${fullSecretA}`, idempotencyKey: 'sched-ok-cancel-1' },
    );
    expect(schedRes.status).toBe(202);
    assertNoStoreHeaders(schedRes);
    const schedBody = (await schedRes.json()) as {
      messageId: string;
      status: string;
      suppressed: boolean;
      scheduledAt?: string;
      tags?: Array<{ name: string; value: string }>;
    };
    expect(schedBody.status).toBe('scheduled');
    expect(schedBody.suppressed).toBe(false);
    expect(schedBody.scheduledAt).toBeTruthy();
    expect(schedBody.tags).toEqual(tags);

    // GET /api/v1/email/messages/:id exposes scheduledAt and tags.
    const detailRes = await apiGet(`/api/v1/email/messages/${schedBody.messageId}`, `Bearer ${readOnlySecret}`);
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as {
      message: { id: string; status: string; scheduledAt: string | null; tags: Array<{ name: string; value: string }> };
    };
    expect(detailBody.message.id).toBe(schedBody.messageId);
    expect(detailBody.message.status).toBe('scheduled');
    expect(detailBody.message.scheduledAt).toBeTruthy();
    expect(detailBody.message.tags).toEqual(tags);

    // email.message.list (internal UI panel) exposes scheduledAt and tags too.
    const uiLog = await runtime.query<EmailMessageListResult>(
      'email.message.list',
      { status: 'scheduled', limit: 20, offset: 0 },
      { actor: asUser(ownerA), orgId: orgA.orgId },
    );
    const uiMatch = uiLog.messages.find((m) => m.id === schedBody.messageId);
    expect(uiMatch).toBeDefined();
    expect(uiMatch?.scheduledAt).toBeTruthy();
    expect(uiMatch?.tags).toEqual(tags);

    // Worker sweep MUST NOT pick future scheduled message, and kernel.mail.queue.begin MUST return NOT_DUE.
    const dueBefore = await workerPool!.query<{ message_id: string }>(
      `SELECT message_id FROM ludy_kernel.mail_queued_due(100, 600, false)`,
    );
    expect(dueBefore.rows.some((r) => r.message_id === schedBody.messageId)).toBe(false);

    const earlyBegin = await workerRuntime.execute<{ action: string; reason?: string }>(
      'kernel.mail.queue.begin',
      { messageId: schedBody.messageId, provider: 'smtp', safety: 'never' },
      { actor: { type: 'system', component: 'mail-worker' }, orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(earlyBegin).toMatchObject({ action: 'none', reason: 'NOT_DUE' });

    // Scheduled message charges the target UTC day (futureUtcDay), not today's bucket.
    const futureUsageBeforeCancel = await admin<{ sent_count: number }>(
      `SELECT sent_count FROM ludy_email.api_daily_usage WHERE org_id = $1 AND day = $2::date`,
      [orgA.orgId, futureUtcDay],
    );
    expect(futureUsageBeforeCancel[0]?.sent_count).toBe(1);

    // 3) Scope, auth, and tenant checks on POST /api/v1/email/messages/:id/cancel.
    const cancelUnauth = await apiPost(`/api/v1/email/messages/${schedBody.messageId}/cancel`);
    expect(cancelUnauth.status).toBe(401);

    const cancelWrongScope = await apiPost(`/api/v1/email/messages/${schedBody.messageId}/cancel`, undefined, {
      bearer: `Bearer ${readOnlySecret}`,
    });
    expect(cancelWrongScope.status).toBe(403);

    const cancelForeignOrg = await apiPost(`/api/v1/email/messages/${schedBody.messageId}/cancel`, undefined, {
      bearer: `Bearer ${fullSecretB}`,
    });
    expect(cancelForeignOrg.status).toBe(404);

    // 4) Cancel succeeds atomically: scheduled -> cancelled.
    const cancelOk = await apiPost(`/api/v1/email/messages/${schedBody.messageId}/cancel`, undefined, {
      bearer: `Bearer ${sendOnlySecret}`,
    });
    expect(cancelOk.status).toBe(200);
    assertNoStoreHeaders(cancelOk);
    const cancelBody = (await cancelOk.json()) as {
      message: { id: string; status: string; scheduledAt: string | null; cancelledAt: string };
    };
    expect(cancelBody.message.id).toBe(schedBody.messageId);
    expect(cancelBody.message.status).toBe('cancelled');
    expect(cancelBody.message.scheduledAt).toBeTruthy();
    expect(cancelBody.message.cancelledAt).toBeTruthy();

    // Second cancel returns 409 MESSAGE_NOT_CANCELLABLE.
    const cancelAgain = await apiPost(`/api/v1/email/messages/${schedBody.messageId}/cancel`, undefined, {
      bearer: `Bearer ${sendOnlySecret}`,
    });
    expect(cancelAgain.status).toBe(409);
    expect((await cancelAgain.json()) as { code: string }).toMatchObject({ code: 'MESSAGE_NOT_CANCELLABLE' });

    // Cancelling releases the target UTC day's daily quota slot.
    const futureUsageAfterCancel = await admin<{ sent_count: number }>(
      `SELECT sent_count FROM ludy_email.api_daily_usage WHERE org_id = $1 AND day = $2::date`,
      [orgA.orgId, futureUtcDay],
    );
    expect(futureUsageAfterCancel[0]?.sent_count).toBe(0);

    // Cancelled message is never dispatched by worker even if scheduled_at passes.
    const beginCancelled = await workerRuntime.execute<{ action: string; reason?: string }>(
      'kernel.mail.queue.begin',
      { messageId: schedBody.messageId, provider: 'smtp', safety: 'never' },
      { actor: { type: 'system', component: 'mail-worker' }, orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(beginCancelled).toMatchObject({ action: 'none', reason: 'CANCELLED' });

    // Cancelled message payload is purged after 30 days by ludy_kernel.mail_retention_purge().
    await admin(
      `UPDATE ludy_kernel.mail_message SET updated_at = pg_catalog.now() - interval '31 days' WHERE org_id = $1 AND id = $2`,
      [orgA.orgId, schedBody.messageId],
    );
    await workerPool!.query(`SELECT * FROM ludy_kernel.mail_retention_purge(1000)`);
    const purgedCancelled = await admin<{ payload: unknown }>(
      `SELECT payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2`,
      [orgA.orgId, schedBody.messageId],
    );
    expect(purgedCancelled[0]?.payload).toBeNull();

    // 5) Due scheduled message IS picked by mail_queued_due, dispatched by kernel.mail.queue.begin,
    //    cannot be cancelled once sending/sent (409), and forwards tags to outbound webhooks!
    const schedDueRes = await apiPost(
      '/api/v1/email/send',
      {
        to: 'sched-due@example.com',
        subject: 'Due scheduled invoice',
        text: 'Dispatch when due.',
        sendAt: futureIso(1),
        tags,
      },
      { bearer: `Bearer ${fullSecretA}`, idempotencyKey: 'sched-due-1' },
    );
    expect(schedDueRes.status).toBe(202);
    const dueId = ((await schedDueRes.json()) as { messageId: string }).messageId;

    // Simulate wall clock reaching scheduled_at via superuser backfill (only bypassing immutability in test setup by setting a future timestamp in workerRuntime.now).
    // Verify via workerRuntime.execute with scheduled_at backdated? No: scheduled_at is immutable by trigger,
    // so test due dispatch by querying with a short-lived scheduled_at 1.5s ahead OR waiting 1.6s!
    const shortSendAt = new Date(Date.now() + 1500).toISOString();
    const shortPayload = {
      to: 'sched-short@example.com',
      subject: 'Short scheduled',
      text: 'Ready shortly.',
      sendAt: shortSendAt,
      tags,
    };
    const shortRes = await apiPost('/api/v1/email/send', shortPayload, {
      bearer: `Bearer ${fullSecretA}`,
      idempotencyKey: 'sched-short-1',
    });
    expect(shortRes.status).toBe(202);
    const shortBody = (await shortRes.json()) as { messageId: string; status: string };
    const shortId = shortBody.messageId;
    expect(dueId).toBeTruthy();

    await new Promise((resolve) => setTimeout(resolve, 1800));

    // Retrying the same Idempotency-Key AFTER sendAt has passed MUST replay 202 (never 422 INVALID_SEND_AT).
    const lateReplayRes = await apiPost('/api/v1/email/send', shortPayload, {
      bearer: `Bearer ${fullSecretA}`,
      idempotencyKey: 'sched-short-1',
    });
    expect(lateReplayRes.status).toBe(202);
    expect(lateReplayRes.headers.get('idempotency-replayed')).toBe('true');
    expect(await lateReplayRes.json()).toEqual(shortBody);

    const dueNow = await workerPool!.query<{ message_id: string }>(
      `SELECT message_id FROM ludy_kernel.mail_queued_due(100, 600, false)`,
    );
    expect(dueNow.rows.some((r) => r.message_id === shortId)).toBe(true);
    expect(dueNow.rows.some((r) => r.message_id === schedBody.messageId)).toBe(false);

    const beginDue = await workerRuntime.execute<{ action: string }>(
      'kernel.mail.queue.begin',
      { messageId: shortId, provider: 'smtp', safety: 'never' },
      { actor: { type: 'system', component: 'mail-worker' }, orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(beginDue.action).toBe('send');

    // Now status is 'sending' -> cancel MUST return 409 MESSAGE_NOT_CANCELLABLE.
    const cancelSending = await apiPost(`/api/v1/email/messages/${shortId}/cancel`, undefined, {
      bearer: `Bearer ${fullSecretA}`,
    });
    expect(cancelSending.status).toBe(409);
    expect((await cancelSending.json()) as { code: string }).toMatchObject({ code: 'MESSAGE_NOT_CANCELLABLE' });

    // Create an enabled webhook endpoint for Org A (requires fresh aal2 step-up) and enqueue email.delivered -> payload MUST include validated tags!
    const createdHook = await rpc<EmailWebhookWithSecretResult>(
      'email/webhooks/create',
      ownerA,
      {
        url: 'https://hooks.dos-internal.example/email-events',
        events: ['email.delivered', 'email.bounced'],
        enabled: true,
      },
      orgA.slug,
      { aal: 'aal2', mfaAt: Math.floor(Date.now() / 1000) },
    );
    expect(createdHook.status).toBe(200);
    const endpointId = createdHook.body.webhook.id;

    const enqueuedCount = await admin<{ cnt: number }>(
      `SELECT ludy_email.webhook_enqueue_internal($1::uuid, 'email.delivered', $2::uuid, NULL, pg_catalog.now(), NULL, NULL) AS cnt`,
      [orgA.orgId, shortId],
    );
    expect(enqueuedCount[0]?.cnt).toBe(1);

    const deliveries = await admin<{ payload_json: Record<string, unknown> }>(
      `SELECT payload_json FROM ludy_email.webhook_delivery WHERE org_id = $1 AND endpoint_id = $2 AND message_id = $3`,
      [orgA.orgId, endpointId, shortId],
    );
    expect(deliveries).toHaveLength(1);
    const hookPayload = deliveries[0]!.payload_json;
    expect(hookPayload['tags']).toEqual(tags);
    // Must pass canonical emailWebhookBody() contract validation cleanly.
    const canonicalBody = JSON.parse(emailWebhookBody(hookPayload)) as Record<string, unknown>;
    expect(canonicalBody['tags']).toEqual(tags);
    expect(canonicalBody['messageId']).toBe(shortId);

    // Send a message WITHOUT tags -> webhook payload omits tags key cleanly.
    const untaggedRes = await apiPost(
      '/api/v1/email/send',
      { to: 'no-tags@example.com', subject: 'No tags', text: 'Plain transactional mail.' },
      { bearer: `Bearer ${fullSecretA}`, idempotencyKey: 'no-tags-1' },
    );
    expect(untaggedRes.status).toBe(202);
    const untaggedId = ((await untaggedRes.json()) as { messageId: string }).messageId;
    await admin(
      `SELECT ludy_email.webhook_enqueue_internal($1::uuid, 'email.delivered', $2::uuid, NULL, pg_catalog.now(), NULL, NULL)`,
      [orgA.orgId, untaggedId],
    );
    const untaggedDeliveries = await admin<{ payload_json: Record<string, unknown> }>(
      `SELECT payload_json FROM ludy_email.webhook_delivery WHERE org_id = $1 AND endpoint_id = $2 AND message_id = $3`,
      [orgA.orgId, endpointId, untaggedId],
    );
    expect(untaggedDeliveries).toHaveLength(1);
    expect('tags' in untaggedDeliveries[0]!.payload_json).toBe(false);
    expect(() => emailWebhookBody(untaggedDeliveries[0]!.payload_json)).not.toThrow();

    // Dispatch-time re-check: if a scheduled API email's senderDomain is no longer verified when due,
    // kernel.mail.queue.begin MUST fail it with SENDER_DOMAIN_NOT_VERIFIED rather than sending.
    const domainId = randomUUID();
    await adminClient(async (c) => {
      await c.query(
        `INSERT INTO ludy_email.sender_domain (
           org_id, id, domain, status, verify_token, dkim_selector, dkim_public_key, created_by
         )
         VALUES ($1, $2, 'revoke-check.acme.example', 'pending', $3, 'ludy1', $4, $5)`,
        [orgA.orgId, domainId, 'a'.repeat(32), 'A'.repeat(120), ownerA.userId],
      );
      await c.query('ALTER TABLE ludy_email.sender_domain DISABLE TRIGGER b_sender_domain_guard');
      try {
        await c.query(
          `UPDATE ludy_email.sender_domain
              SET status = 'verified',
                  is_default = true,
                  txt_ok = true,
                  spf_ok = true,
                  dkim_ok = true,
                  dmarc_present = true,
                  verified_at = pg_catalog.now(),
                  checked_at = pg_catalog.now()
            WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, domainId],
        );
      } finally {
        await c.query('ALTER TABLE ludy_email.sender_domain ENABLE ALWAYS TRIGGER b_sender_domain_guard');
      }
    });
    const domainSchedSendAt = new Date(Date.now() + 1200).toISOString();
    const domainSchedRes = await apiPost(
      '/api/v1/email/send',
      {
        to: 'domain-revoke@example.com',
        fromDomain: 'revoke-check.acme.example',
        subject: 'Domain re-check',
        text: 'Must re-verify domain at dispatch.',
        sendAt: domainSchedSendAt,
      },
      { bearer: `Bearer ${fullSecretA}`, idempotencyKey: 'sched-domain-recheck-1', targetApp: appProd },
    );
    expect(domainSchedRes.status).toBe(202);
    const domainSchedId = ((await domainSchedRes.json()) as { messageId: string }).messageId;

    // Flip sender domain to failing before dispatch and wait until due.
    await adminClient(async (c) => {
      await c.query('ALTER TABLE ludy_email.sender_domain DISABLE TRIGGER b_sender_domain_guard');
      try {
        await c.query(
          `UPDATE ludy_email.sender_domain
              SET status = 'failing',
                  is_default = false,
                  failing_since = pg_catalog.now()
            WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, domainId],
        );
      } finally {
        await c.query('ALTER TABLE ludy_email.sender_domain ENABLE ALWAYS TRIGGER b_sender_domain_guard');
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 1400));

    const beginRevokedDomain = await workerRuntime.execute<{ action: string; reason?: string }>(
      'kernel.mail.queue.begin',
      { messageId: domainSchedId, provider: 'smtp', safety: 'never' },
      { actor: { type: 'system', component: 'mail-worker' }, orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(beginRevokedDomain).toMatchObject({ action: 'none', reason: 'SENDER_DOMAIN_NOT_VERIFIED' });

    // Ambiguous API mail with unverified domain or Email app disabled MUST transition to 'failed' and leave mail_queued_due.
    const ambigDomainId = randomUUID();
    const ambigAppOffId = randomUUID();
    const ambigHash = (
      await admin<{ h: string }>(`SELECT ludy_kernel.mail_address_hash('ambig@example.com') AS h`)
    )[0]!.h;
    for (const [id, payloadObj] of [
      [ambigDomainId, { subject: 'Ambig domain', senderDomainId: domainId }],
      [ambigAppOffId, { subject: 'Ambig app off' }],
    ] as const) {
      await admin(
        `INSERT INTO ludy_kernel.mail_message (
           org_id, id, stream, source, template_key, template_version, to_address, to_hash,
           subject, payload, message_id_header, status, attempts
         )
         VALUES ($1, $2, 'transactional', 'email.api_v1', 'email.api_v1', 1, 'ambig@example.com', $3,
                 'Ambig', $4::jsonb, $5, 'sending', 1)`,
        [orgA.orgId, id, ambigHash, JSON.stringify(payloadObj), `<${id}@ludy-test.example>`],
      );
      await admin(
        `INSERT INTO ludy_kernel.external_call (org_id, key, module, target, step, retry_safety, state, started_at)
         VALUES ($1, $2, 'kernel', 'resend', 'mail_send', 'idempotent', 'started', pg_catalog.now() - interval '10 minutes')`,
        [orgA.orgId, `mail:${id}:1`],
      );
      await admin(
        `UPDATE ludy_kernel.external_call
            SET state = 'ambiguous', updated_at = pg_catalog.now() - interval '10 minutes'
          WHERE org_id = $1 AND key = $2`,
        [orgA.orgId, `mail:${id}:1`],
      );
      await admin(
        `UPDATE ludy_kernel.mail_message
            SET status = 'ambiguous', updated_at = pg_catalog.now() - interval '10 minutes'
          WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, id],
      );
    }

    const beginAmbigDomain = await workerRuntime.execute<{ action: string; reason?: string }>(
      'kernel.mail.queue.begin',
      { messageId: ambigDomainId, provider: 'resend', safety: 'idempotent' },
      { actor: { type: 'system', component: 'mail-worker' }, orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(beginAmbigDomain).toMatchObject({ action: 'none', reason: 'SENDER_DOMAIN_NOT_VERIFIED' });

    // Temporarily disable Email app for Org A -> ambiguous API row transitions to 'failed' with MODULE_OFF.
    await admin(
      `UPDATE ludy_kernel.tenant
          SET apps_off = ARRAY['email']::text[],
              apps_version = apps_version + 1
        WHERE org_id = $1`,
      [orgA.orgId],
    );
    try {
      const beginAmbigAppOff = await workerRuntime.execute<{ action: string; reason?: string }>(
        'kernel.mail.queue.begin',
        { messageId: ambigAppOffId, provider: 'resend', safety: 'idempotent' },
        { actor: { type: 'system', component: 'mail-worker' }, orgId: orgA.orgId, idempotencyKey: randomUUID() },
      );
      expect(beginAmbigAppOff).toMatchObject({ action: 'none', reason: 'MODULE_OFF' });
    } finally {
      await admin(
        `UPDATE ludy_kernel.tenant
            SET apps_off = '{}'::text[],
                apps_version = apps_version + 1
          WHERE org_id = $1`,
        [orgA.orgId],
      );
    }

    const ambigRows = await admin<{ id: string; status: string; error_code: string | null }>(
      `SELECT id, status, error_code FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [orgA.orgId, [ambigDomainId, ambigAppOffId]],
    );
    expect(ambigRows.find((r) => r.id === ambigDomainId)).toMatchObject({
      status: 'failed',
      error_code: 'SENDER_DOMAIN_NOT_VERIFIED',
    });
    expect(ambigRows.find((r) => r.id === ambigAppOffId)).toMatchObject({
      status: 'failed',
      error_code: 'MODULE_OFF',
    });
    const dueAfterAmbig = await workerPool!.query<{ message_id: string }>(
      `SELECT message_id FROM ludy_kernel.mail_queued_due(100, 600, true)`,
    );
    expect(dueAfterAmbig.rows.some((r) => r.message_id === ambigDomainId || r.message_id === ambigAppOffId)).toBe(false);

    // Clean up test sender domain so prodNoDomainRes test below sees no verified domain.
    await admin(`DELETE FROM ludy_email.sender_domain WHERE org_id = $1 AND id = $2`, [orgA.orgId, domainId]);

    // Revoking a compromised API key atomically cancels its scheduled mail and refunds target UTC day quota,
    // while routine API key rotation (even with graceWindow='immediate') preserves legitimate scheduled mail.
    const revokeKeyCreated = await rpc<{ apiKey: { id: string }; secret: string }>('org/apiKeys/create', ownerA, {
      name: 'v1.3 Revoke Test Key',
      scopes: ['email:send', 'email:read'],
    });
    expect(revokeKeyCreated.status).toBe(200);
    const revokeSendAt = futureIso(72);
    const revokeDay = revokeSendAt.slice(0, 10);
    const revSchedRes = await apiPost(
      '/api/v1/email/send',
      {
        to: 'revoked-key-sched@example.com',
        subject: 'Must cancel on revoke',
        text: 'Scheduled by key that gets revoked.',
        sendAt: revokeSendAt,
      },
      { bearer: `Bearer ${revokeKeyCreated.body.secret}`, idempotencyKey: 'idem-rev-1' },
    );
    expect(revSchedRes.status).toBe(202);
    const revSchedId = ((await revSchedRes.json()) as { messageId: string }).messageId;
    const revQueuedRes = await apiPost(
      '/api/v1/email/send',
      {
        to: 'revoked-key-queued@example.com',
        subject: 'Queued before revoke',
        text: 'Dispatch re-check must stop revoked key.',
      },
      { bearer: `Bearer ${revokeKeyCreated.body.secret}`, idempotencyKey: 'idem-rev-2' },
    );
    expect(revQueuedRes.status).toBe(202);
    const revQueuedId = ((await revQueuedRes.json()) as { messageId: string }).messageId;

    const revUsageBefore = await admin<{ sent_count: number }>(
      `SELECT sent_count FROM ludy_email.api_daily_usage WHERE org_id = $1 AND day = $2::date`,
      [orgA.orgId, revokeDay],
    );
    expect(revUsageBefore[0]?.sent_count).toBe(1);

    const revokedResp = await rpc('org/apiKeys/revoke', ownerA, { apiKeyId: revokeKeyCreated.body.apiKey.id });
    expect(revokedResp.status).toBe(200);

    const revSchedRow = await admin<{ status: string }>(
      `SELECT status FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2`,
      [orgA.orgId, revSchedId],
    );
    expect(revSchedRow[0]?.status).toBe('cancelled');

    const revUsageAfter = await admin<{ sent_count: number }>(
      `SELECT sent_count FROM ludy_email.api_daily_usage WHERE org_id = $1 AND day = $2::date`,
      [orgA.orgId, revokeDay],
    );
    expect(revUsageAfter[0]?.sent_count).toBe(0);

    const beginRevokedKey = await workerRuntime.execute<{ action: string; reason?: string }>(
      'kernel.mail.queue.begin',
      { messageId: revQueuedId, provider: 'smtp', safety: 'never' },
      { actor: { type: 'system', component: 'mail-worker' }, orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(beginRevokedKey).toMatchObject({ action: 'none', reason: 'API_KEY_REVOKED' });

    const rotateKeyCreated = await rpc<{ apiKey: { id: string }; secret: string }>('org/apiKeys/create', ownerA, {
      name: 'v1.3 Rotate Test Key',
      scopes: ['email:send', 'email:read'],
    });
    expect(rotateKeyCreated.status).toBe(200);
    const rotSendAt = new Date(Date.now() + 1200).toISOString();
    const rotSchedRes = await apiPost(
      '/api/v1/email/send',
      {
        to: 'rotated-key-sched@example.com',
        subject: 'Survives key rotation',
        text: 'Legitimate scheduled mail survives immediate rotation.',
        sendAt: rotSendAt,
      },
      { bearer: `Bearer ${rotateKeyCreated.body.secret}`, idempotencyKey: 'idem-rot-1' },
    );
    expect(rotSchedRes.status).toBe(202);
    const rotSchedId = ((await rotSchedRes.json()) as { messageId: string }).messageId;

    const rotatedResp = await rpc<{ apiKey: { id: string } }>('org/apiKeys/rotate', ownerA, {
      apiKeyId: rotateKeyCreated.body.apiKey.id,
      graceWindow: 'immediate',
    });
    expect(rotatedResp.status).toBe(200);

    await new Promise((resolve) => setTimeout(resolve, 1400));
    const beginRotatedKey = await workerRuntime.execute<{ action: string }>(
      'kernel.mail.queue.begin',
      { messageId: rotSchedId, provider: 'smtp', safety: 'never' },
      { actor: { type: 'system', component: 'mail-worker' }, orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(beginRotatedKey.action).toBe('send');

    // Terminal revocation across a rotation chain (A -> B, then revoke B) cancels A's still-scheduled mail,
    // refunds its target UTC day quota, and blocks A's queued mail from dispatching.
    const chainKeyA = await rpc<{ apiKey: { id: string }; secret: string }>('org/apiKeys/create', ownerA, {
      name: 'v1.3 Chain Key A',
      scopes: ['email:send', 'email:read'],
    });
    expect(chainKeyA.status).toBe(200);
    const chainSendAt = futureIso(96);
    const chainDay = chainSendAt.slice(0, 10);
    const chainSchedRes = await apiPost(
      '/api/v1/email/send',
      {
        to: 'chain-sched@example.com',
        subject: 'Chain scheduled',
        text: 'Must cancel when rotated successor B is revoked.',
        sendAt: chainSendAt,
      },
      { bearer: `Bearer ${chainKeyA.body.secret}`, idempotencyKey: 'idem-chain-1' },
    );
    expect(chainSchedRes.status).toBe(202);
    const chainSchedId = ((await chainSchedRes.json()) as { messageId: string }).messageId;
    const chainQueuedRes = await apiPost(
      '/api/v1/email/send',
      {
        to: 'chain-queued@example.com',
        subject: 'Chain queued',
        text: 'Must fail dispatch when rotated successor B is revoked.',
      },
      { bearer: `Bearer ${chainKeyA.body.secret}`, idempotencyKey: 'idem-chain-2' },
    );
    expect(chainQueuedRes.status).toBe(202);
    const chainQueuedId = ((await chainQueuedRes.json()) as { messageId: string }).messageId;

    const chainKeyB = await rpc<{ apiKey: { id: string }; secret: string }>('org/apiKeys/rotate', ownerA, {
      apiKeyId: chainKeyA.body.apiKey.id,
      graceWindow: 'immediate',
    });
    expect(chainKeyB.status).toBe(200);

    // Revoking successor B terminates the chain -> A's scheduled mail cancels, quota refunds, and A's queued mail is blocked.
    const revokeB = await rpc('org/apiKeys/revoke', ownerA, { apiKeyId: chainKeyB.body.apiKey.id });
    expect(revokeB.status).toBe(200);

    const chainSchedAfter = await admin<{ status: string }>(
      `SELECT status FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2`,
      [orgA.orgId, chainSchedId],
    );
    expect(chainSchedAfter[0]?.status).toBe('cancelled');
    const chainUsageAfter = await admin<{ sent_count: number }>(
      `SELECT sent_count FROM ludy_email.api_daily_usage WHERE org_id = $1 AND day = $2::date`,
      [orgA.orgId, chainDay],
    );
    expect(chainUsageAfter[0]?.sent_count).toBe(0);

    const beginChainQueued = await workerRuntime.execute<{ action: string; reason?: string }>(
      'kernel.mail.queue.begin',
      { messageId: chainQueuedId, provider: 'smtp', safety: 'never' },
      { actor: { type: 'system', component: 'mail-worker' }, orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(beginChainQueued).toMatchObject({ action: 'none', reason: 'API_KEY_REVOKED' });
  });

  it('supports POST /api/v1/email/send-batch with per-item results, idempotency, verified domain, suppression, and atomic daily quota', async () => {
    // Seed an active org A suppression for suppressed-batch@example.com using the keyed mail_address_hash().
    const suppressedEmail = 'suppressed-batch@example.com';
    await admin(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
       VALUES ($1, ludy_kernel.mail_address_hash($2), 'all', 'hard_bounce')
       ON CONFLICT DO NOTHING`,
      [orgA.orgId, suppressedEmail],
    );

    // Auth, scope, missing Idempotency-Key, empty items, >100 items, unentitled checks.
    expect((await apiPost('/api/v1/email/send-batch', { items: [] })).status).toBe(401);
    expect(
      (
        await apiPost(
          '/api/v1/email/send-batch',
          { items: [{ to: 'a@example.com', subject: 'Hi', text: 'Hi' }] },
          { bearer: `Bearer ${readOnlySecret}`, idempotencyKey: 'batch-scope-1' },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await apiPost(
          '/api/v1/email/send-batch',
          { items: [{ to: 'a@example.com', subject: 'Hi', text: 'Hi' }] },
          { bearer: `Bearer ${fullSecretA}`, targetApp: appUnentitled, idempotencyKey: 'batch-unentitled-1' },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await apiPost(
          '/api/v1/email/send-batch',
          { items: [{ to: 'a@example.com', subject: 'Hi', text: 'Hi' }] },
          { bearer: `Bearer ${fullSecretA}` },
        )
      ).status,
    ).toBe(400);

    const emptyRes = await apiPost(
      '/api/v1/email/send-batch',
      { items: [] },
      { bearer: `Bearer ${fullSecretA}`, idempotencyKey: 'batch-empty-1' },
    );
    expect(emptyRes.status).toBe(422);
    expect((await emptyRes.json()) as { code: string }).toMatchObject({ code: 'BATCH_SIZE_INVALID' });

    const overRes = await apiPost(
      '/api/v1/email/send-batch',
      {
        items: Array.from({ length: 101 }, (_, i) => ({
          to: `u${i}@example.com`,
          subject: `Hi ${i}`,
          text: `Body ${i}`,
        })),
      },
      { bearer: `Bearer ${fullSecretA}`, idempotencyKey: 'batch-over-1' },
    );
    expect(overRes.status).toBe(422);
    expect((await overRes.json()) as { code: string }).toMatchObject({ code: 'BATCH_SIZE_INVALID' });

    // Mixed batch: [0] inline queued, [1] template by uppercase UUID queued, [2] scheduled with tags (short window),
    // [3] suppressed, [4] invalid raw HTML, [5] NUL-byte isolated per item, [6] lone UTF-16 surrogate isolated,
    // [7] NUL byte in template variable key isolated (sanitized errorMessage), [8] emoji straddling subject truncation boundary queued cleanly.
    const shortBatchSendAt = new Date(Date.now() + 1200).toISOString();
    const emojiBoundaryInvoice = `${'A'.repeat(230)}🎉🎉🎉🎉🎉`;
    const batchPayload = {
      items: [
        {
          to: 'batch-inline@example.com',
          subject: 'Inline batch item',
          text: 'Hello inline batch',
          tags: [{ name: 'batch', value: 'run-1' }],
        },
        {
          to: 'batch-tpl@example.com',
          templateId: publishedTemplateId.toUpperCase(),
          variables: { invoice_no: 'INV-88', amount: '500000' },
        },
        {
          to: 'batch-sched@example.com',
          subject: 'Scheduled batch item',
          text: 'Send later',
          sendAt: shortBatchSendAt,
          tags: [{ name: 'kind', value: 'reminder' }],
        },
        {
          to: suppressedEmail,
          subject: 'Should be suppressed',
          text: 'Blocked by suppression',
        },
        {
          to: 'batch-bad@example.com',
          subject: 'Bad raw html',
          html: '<p>Forbidden</p>',
        },
        {
          to: 'batch-nul@example.com',
          subject: 'Bad NUL byte',
          text: 'Null\u0000byte isolated per item',
        },
        {
          to: 'batch-surrogate@example.com',
          subject: 'Lone surrogate',
          text: 'Broken emoji \ud83d isolated',
        },
        {
          to: 'batch-nul-key@example.com',
          templateId: publishedTemplateId,
          variables: { 'bad\u0000key': 'val' },
        },
        {
          to: 'batch-emoji-cut@example.com',
          templateId: publishedTemplateId,
          variables: { invoice_no: emojiBoundaryInvoice, amount: '100' },
        },
      ],
    };

    const batchRes = await apiPost('/api/v1/email/send-batch', batchPayload, {
      bearer: `Bearer ${fullSecretA}`,
      idempotencyKey: 'batch-mixed-1',
    });
    expect(batchRes.status).toBe(202);
    assertNoStoreHeaders(batchRes);
    expect(batchRes.headers.get('x-ratelimit-limit')).toBeTruthy();
    expect(batchRes.headers.get('x-ratelimit-remaining')).toBeTruthy();
    expect(batchRes.headers.get('x-ratelimit-reset')).toBeTruthy();

    const batchBody = (await batchRes.json()) as {
      results: Array<{ index: number; id: string | null; status: string; error: { code: string; message: string } | null }>;
      total: number;
      accepted: number;
      scheduled: number;
      suppressed: number;
      failed: number;
      queuedAt: string;
    };
    expect(batchBody.total).toBe(9);
    expect(batchBody.accepted).toBe(4);
    expect(batchBody.scheduled).toBe(1);
    expect(batchBody.suppressed).toBe(1);
    expect(batchBody.failed).toBe(4);
    expect(batchBody.results[0]).toMatchObject({ index: 0, status: 'queued', error: null });
    expect(batchBody.results[0]?.id).toBeTruthy();
    expect(batchBody.results[1]).toMatchObject({ index: 1, status: 'queued', error: null });
    expect(batchBody.results[1]?.id).toBeTruthy();
    expect(batchBody.results[2]).toMatchObject({ index: 2, status: 'scheduled', error: null });
    expect(batchBody.results[2]?.id).toBeTruthy();
    expect(batchBody.results[3]).toMatchObject({ index: 3, status: 'suppressed', error: null });
    expect(batchBody.results[3]?.id).toBeTruthy();
    expect(batchBody.results[4]).toMatchObject({
      index: 4,
      id: null,
      status: 'error',
      error: { code: 'RAW_HTML_FORBIDDEN' },
    });
    expect(batchBody.results[5]).toMatchObject({
      index: 5,
      id: null,
      status: 'error',
      error: { code: 'VALIDATION' },
    });
    expect(batchBody.results[6]).toMatchObject({
      index: 6,
      id: null,
      status: 'error',
      error: { code: 'VALIDATION' },
    });
    expect(batchBody.results[7]).toMatchObject({
      index: 7,
      id: null,
      status: 'error',
      error: { code: 'VALIDATION' },
    });
    expect(batchBody.results[8]).toMatchObject({ index: 8, status: 'queued', error: null });
    expect(batchBody.results[8]?.id).toBeTruthy();

    // Wait past shortBatchSendAt -> idempotency replay MUST STILL return identical 202 body (never 409 conflict).
    await new Promise((resolve) => setTimeout(resolve, 1400));
    const replayRes = await apiPost('/api/v1/email/send-batch', batchPayload, {
      bearer: `Bearer ${fullSecretA}`,
      idempotencyKey: 'batch-mixed-1',
    });
    expect(replayRes.status).toBe(202);
    expect(replayRes.headers.get('idempotency-replayed')).toBe('true');
    expect(await replayRes.json()).toEqual(batchBody);

    // Same Idempotency-Key with different payload -> 409 IDEMPOTENCY_CONFLICT.
    const conflictRes = await apiPost(
      '/api/v1/email/send-batch',
      { items: [{ to: 'other@example.com', subject: 'Different', text: 'Different' }] },
      { bearer: `Bearer ${fullSecretA}`, idempotencyKey: 'batch-mixed-1' },
    );
    expect(conflictRes.status).toBe(409);
    expect((await conflictRes.json()) as { code: string }).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

    // Verified sender domain enforcement in production config (appProd): no verified domain -> per-item SENDER_DOMAIN_REQUIRED.
    const prodNoDomainRes = await apiPost(
      '/api/v1/email/send-batch',
      { items: [{ to: 'prod@example.com', subject: 'Prod', text: 'Needs verified domain' }] },
      { bearer: `Bearer ${fullSecretA}`, idempotencyKey: 'batch-prod-nodomain-1', targetApp: appProd },
    );
    expect(prodNoDomainRes.status).toBe(202);
    const prodNoDomainBody = (await prodNoDomainRes.json()) as {
      accepted: number;
      failed: number;
      results: Array<{ status: string; error: { code: string } | null }>;
    };
    expect(prodNoDomainBody.accepted).toBe(0);
    expect(prodNoDomainBody.failed).toBe(1);
    expect(prodNoDomainBody.results[0]).toMatchObject({
      status: 'error',
      error: { code: 'SENDER_DOMAIN_REQUIRED' },
    });

    // Atomic daily quota enforcement on batch: set org B daily cap = 2, send 3 items -> 2 queued + 1 DAILY_CAP_EXCEEDED;
    // then next batch of 2 items -> 429 DAILY_CAP_EXCEEDED + Retry-After.
    await admin(
      `INSERT INTO ludy_email.marketing_setting (org_id, api_daily_send_cap)
       VALUES ($1, 2)
       ON CONFLICT (org_id) DO UPDATE SET api_daily_send_cap = 2`,
      [orgB.orgId],
    );
    const partialCapRes = await apiPost(
      '/api/v1/email/send-batch',
      {
        items: [
          { to: 'cap1@example.com', subject: 'Cap 1', text: 'Body 1' },
          { to: 'cap2@example.com', subject: 'Cap 2', text: 'Body 2' },
          { to: 'cap3@example.com', subject: 'Cap 3', text: 'Body 3' },
        ],
      },
      { bearer: `Bearer ${fullSecretB}`, idempotencyKey: 'batch-cap-partial-1' },
    );
    expect(partialCapRes.status).toBe(202);
    const partialCapBody = (await partialCapRes.json()) as {
      accepted: number;
      failed: number;
      results: Array<{ status: string; error: { code: string } | null }>;
    };
    expect(partialCapBody.accepted).toBe(2);
    expect(partialCapBody.failed).toBe(1);
    expect(partialCapBody.results[2]).toMatchObject({
      status: 'error',
      error: { code: 'DAILY_CAP_EXCEEDED' },
    });

    const fullCapRes = await apiPost(
      '/api/v1/email/send-batch',
      {
        items: [
          { to: 'cap4@example.com', subject: 'Cap 4', text: 'Body 4' },
          { to: 'cap5@example.com', subject: 'Cap 5', text: 'Body 5' },
        ],
      },
      { bearer: `Bearer ${fullSecretB}`, idempotencyKey: 'batch-cap-full-1' },
    );
    expect(fullCapRes.status).toBe(429);
    expect(fullCapRes.headers.get('retry-after')).toBeTruthy();
    expect((await fullCapRes.json()) as { code: string }).toMatchObject({ code: 'DAILY_CAP_EXCEEDED' });
  });

  it('supports GET /api/v1/email/suppressions with pagination, filters, masked hash prefix, and strict tenant isolation', async () => {
    const emailA1 = 'complaint-pii-canary@example.com';
    const emailA2 = 'unsub-pii-canary@example.com';
    const emailALifted = 'lifted-pii-canary@example.com';
    const emailB = 'foreign-tenant-suppression@example.com';

    const hashes = await admin<{ h1: string; h2: string; hl: string; hb: string }>(
      `SELECT
         ludy_kernel.mail_address_hash($1) AS h1,
         ludy_kernel.mail_address_hash($2) AS h2,
         ludy_kernel.mail_address_hash($3) AS hl,
         ludy_kernel.mail_address_hash($4) AS hb`,
      [emailA1, emailA2, emailALifted, emailB],
    );
    const hashA1 = hashes[0]!.h1;
    const hashA2 = hashes[0]!.h2;
    const hashALifted = hashes[0]!.hl;
    const hashB = hashes[0]!.hb;

    await admin(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
       VALUES
         ($1, $2, 'all', 'complaint'),
         ($1, $3, 'marketing', 'unsubscribe_all'),
         ($1, $4, 'all', 'manual'),
         ($5, $6, 'all', 'hard_bounce')
       ON CONFLICT DO NOTHING`,
      [orgA.orgId, hashA1, hashA2, hashALifted, orgB.orgId, hashB],
    );
    // Lift emailALifted through the normal UPDATE lifecycle (mail_suppression_guard forbids inserting lifted rows directly).
    await admin(
      `UPDATE ludy_kernel.mail_suppression
          SET lifted_at = pg_catalog.now(),
              lifted_by = $3,
              lift_reason = 'test lift for v1.3 suppressions filter'
        WHERE org_id = $1 AND to_hash = $2 AND scope = 'all' AND lifted_at IS NULL`,
      [orgA.orgId, hashALifted, ownerA.userId],
    );

    // A row of the narrow scope `followup` (a stop reply to a follow-up email, #12178) is outside the documented v1 enum: it is left out of the list and its total.
    const hashFollowup = (await admin<{ h: string }>("SELECT ludy_kernel.mail_address_hash('followup-pii-canary@example.com') AS h"))[0]!.h;
    await admin("INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, $2, 'followup', 'manual')", [orgA.orgId, hashFollowup]);

    // Auth, scope, unentitled, and invalid query param checks.
    expect((await apiGet('/api/v1/email/suppressions')).status).toBe(401);
    expect((await apiGet('/api/v1/email/suppressions', `Bearer ${sendOnlySecret}`)).status).toBe(403);
    expect((await apiGet('/api/v1/email/suppressions', `Bearer ${readOnlySecret}`, appUnentitled)).status).toBe(404);
    expect((await apiGet('/api/v1/email/suppressions?scope=bogus', `Bearer ${readOnlySecret}`)).status).toBe(422);
    expect((await apiGet('/api/v1/email/suppressions?reason=bogus', `Bearer ${readOnlySecret}`)).status).toBe(422);
    expect((await apiGet('/api/v1/email/suppressions?limit=101', `Bearer ${readOnlySecret}`)).status).toBe(422);

    // Full active list for Org A: includes hard_bounce (from batch test) + complaint + unsubscribe_all,
    // excludes lifted row and Org B row, and NEVER exposes raw email or full 64-hex hash.
    const listRes = await apiGet('/api/v1/email/suppressions?limit=10&offset=0', `Bearer ${readOnlySecret}`);
    expect(listRes.status).toBe(200);
    assertNoStoreHeaders(listRes);
    const listBody = (await listRes.json()) as {
      suppressions: Array<{
        id: string;
        recipientHashPrefix: string;
        scope: string;
        reason: string;
        createdAt: string;
      }>;
      total: number;
      limit: number;
      offset: number;
    };
    expect(listBody.total).toBeGreaterThanOrEqual(3);
    expect(listBody.limit).toBe(10);
    expect(listBody.offset).toBe(0);

    for (const item of listBody.suppressions) {
      expect(Object.keys(item).sort()).toEqual(['createdAt', 'id', 'reason', 'recipientHashPrefix', 'scope']);
      expect(item.recipientHashPrefix).toMatch(/^[0-9a-f]{12}\.\.\.$/);
    }

    const orgScopedPrefix = (orgId: string, toHash: string) =>
      `${sha256Hex(`ludy.email.suppression.v1|${orgId}|${toHash}`).slice(0, 12)}...`;
    const prefixA1 = orgScopedPrefix(orgA.orgId, hashA1);
    const prefixA2 = orgScopedPrefix(orgA.orgId, hashA2);
    const prefixALifted = orgScopedPrefix(orgA.orgId, hashALifted);
    const prefixB = orgScopedPrefix(orgB.orgId, hashB);

    const prefixes = listBody.suppressions.map((s) => s.recipientHashPrefix);
    expect(prefixes).toContain(prefixA1);
    expect(prefixes).toContain(prefixA2);
    expect(prefixes).not.toContain(prefixALifted);
    expect(prefixes).not.toContain(prefixB);
    expect(prefixes).not.toContain(`${sha256Hex(`ludy.email.suppression.v1|${orgA.orgId}|${hashFollowup}`).slice(0, 12)}...`);
    expect(listBody.suppressions.map((item) => item.scope).every((scope) => scope === 'all' || scope === 'marketing')).toBe(true);
    // The total counts the same rows the list shows, and the scope filter still accepts only the two documented values.
    const shown = await admin<{ n: string }>("SELECT count(*)::text AS n FROM ludy_kernel.mail_suppression WHERE org_id = $1 AND lifted_at IS NULL AND scope <> 'followup'", [orgA.orgId]);
    expect(listBody.total).toBe(Number(shown[0]!.n));
    expect((await apiGet('/api/v1/email/suppressions?scope=followup', `Bearer ${readOnlySecret}`)).status).toBe(422);

    const rawText = JSON.stringify(listBody);
    for (const forbidden of [
      emailA1,
      emailA2,
      emailALifted,
      emailB,
      hashA1,
      hashA2,
      hashALifted,
      hashB,
      `${hashA1.slice(0, 12)}...`,
      `${hashA2.slice(0, 12)}...`,
    ]) {
      expect(rawText).not.toContain(forbidden);
    }

    // Filter by scope=marketing&reason=unsubscribe_all.
    const filteredRes = await apiGet(
      '/api/v1/email/suppressions?scope=marketing&reason=unsubscribe_all',
      `Bearer ${readOnlySecret}`,
    );
    expect(filteredRes.status).toBe(200);
    const filteredBody = (await filteredRes.json()) as {
      suppressions: Array<{ recipientHashPrefix: string; scope: string; reason: string }>;
      total: number;
    };
    expect(filteredBody.total).toBe(1);
    expect(filteredBody.suppressions[0]).toMatchObject({
      recipientHashPrefix: prefixA2,
      scope: 'marketing',
      reason: 'unsubscribe_all',
    });

    // Pagination check (limit=1, offset=1).
    const page1 = (await (
      await apiGet('/api/v1/email/suppressions?limit=1&offset=0', `Bearer ${readOnlySecret}`)
    ).json()) as { suppressions: Array<{ id: string }>; total: number };
    const page2 = (await (
      await apiGet('/api/v1/email/suppressions?limit=1&offset=1', `Bearer ${readOnlySecret}`)
    ).json()) as { suppressions: Array<{ id: string }>; total: number };
    expect(page1.total).toBe(page2.total);
    expect(page1.suppressions).toHaveLength(1);
    expect(page2.suppressions).toHaveLength(1);
    expect(page1.suppressions[0]!.id).not.toBe(page2.suppressions[0]!.id);

    // Org B sees ONLY its own suppression.
    const orgBRes = await apiGet('/api/v1/email/suppressions', `Bearer ${fullSecretB}`);
    expect(orgBRes.status).toBe(200);
    const orgBBody = (await orgBRes.json()) as {
      suppressions: Array<{ recipientHashPrefix: string }>;
      total: number;
    };
    expect(orgBBody.total).toBe(1);
    expect(orgBBody.suppressions[0]!.recipientHashPrefix).toBe(prefixB);
  });
});
