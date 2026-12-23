// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained HTTP edge and PostgreSQL 17 security invariants for External Email API v1.3 (#11819):
//   - Auth (401 + WWW-Authenticate: Bearer), query-token refusal (400 EMAIL_QUERY_TOKEN_FORBIDDEN),
//     and no-store / no-referrer / nosniff security headers on POST /api/v1/email/send-batch,
//     POST /api/v1/email/messages/:id/cancel, and GET /api/v1/email/suppressions.
//   - Scope separation (403 FORBIDDEN): email:read cannot call send-batch or cancel;
//     email:send cannot call suppressions.
//   - Opaque 404 NOT_FOUND when unentitled or when the Email app is turned off (without updating last_used_at).
//   - Strict cross-tenant isolation: Org B cannot cancel or inspect Org A's scheduled messages or tags,
//     and GET /api/v1/email/suppressions returns only the caller's active org rows.
//   - Zero PII leakage on GET /api/v1/email/suppressions: only masked 12-hex recipientHashPrefix (`...`),
//     never raw email addresses, full 64-hex hashes, or lifted suppressions.
//   - Terminal API key revocation across a rotation chain (A -> B, revoke B) atomically cancels A's
//     scheduled mail, refunds target UTC day quota, and blocks worker dispatch with API_KEY_REVOKED.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  Runtime,
  contentGeneration,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { createAuthenticator } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-email-api-v1-3-inv-0123456789';
const ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;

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

suite('External Email API v1.3 security invariants (#11819)', () => {
  const dbName = `ludy_test_email_v13_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let tmpWebDist = '';
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let workerDb!: Db;
  let runtime!: Runtime;
  let workerRuntime!: Runtime;
  let app!: ReturnType<typeof createHttpApp>;
  let appUnentitled!: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  const ownerA: Account = { subject: randomUUID(), email: 'owner-a@v13-inv.test', session: randomUUID(), userId: '' };
  const ownerB: Account = { subject: randomUUID(), email: 'owner-b@v13-inv.test', session: randomUUID(), userId: '' };

  let orgA = { orgId: '', slug: '' };
  let orgB = { orgId: '', slug: '' };

  let sendOnlySecret = '';
  let readOnlySecret = '';
  let fullSecretA = '';
  let fullSecretB = '';

  const asUser = (who: Account): UserActor => ({
    type: 'user',
    userId: who.userId,
    sessionId: who.session,
    aal: 'aal1',
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function jwtFor(who: Account): Promise<string> {
    return new SignJWT({
      role: 'authenticated',
      email: who.email,
      session_id: who.session,
      aal: 'aal1',
      is_anonymous: false,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc<T = Record<string, unknown>>(
    path: string,
    who: Account,
    input: unknown,
    slug = orgA.slug,
  ): Promise<{ status: number; body: T }> {
    const res = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await jwtFor(who)}`,
        'content-type': 'application/json',
        'x-ludy-org': slug,
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const raw = (await res.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: res.status, body: (raw && 'json' in raw ? raw.json : raw) as T };
  }

  async function apiGet(path: string, bearer?: string, targetApp = app): Promise<Response> {
    const headers: Record<string, string> = {
      'x-forwarded-for': '198.51.100.81',
      'user-agent': 'EmailApiV13Inv/1.0',
    };
    if (bearer !== undefined) headers.authorization = bearer;
    return targetApp.request(path, { method: 'GET', headers });
  }

  async function apiPost(
    path: string,
    body?: unknown,
    opts?: { bearer?: string; idempotencyKey?: string; targetApp?: ReturnType<typeof createHttpApp> },
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'x-forwarded-for': '198.51.100.81',
      'user-agent': 'EmailApiV13Inv/1.0',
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
    tmpWebDist = mkdtempSync(join(tmpdir(), 'ludy-email-v13-inv-'));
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'email-v13-inv-app-pw', ludy_worker: 'email-v13-inv-worker-pw' }, dbIds);

    const login = (u: string, pw: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(u) : u;
      url.password = pw;
      return url.toString();
    };

    const appUrl = login('ludy_app', 'email-v13-inv-app-pw');
    const workerUrl = login('ludy_worker', 'email-v13-inv-worker-pw');

    pool = createDbPool({ connectionString: appUrl, max: 6 }, dbIds);
    workerPool = createDbPool({ connectionString: workerUrl, max: 3 }, dbIds);

    const appDb = createDb(pool);
    workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: emailCommands, queries: emailQueries });

    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: emailCommands, queries: emailQueries });

    const localConfig = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      PUBLIC_URL: 'http://localhost:8080',
      MAIL_PROVIDER: 'smtp',
      SMTP_FROM: 'Ludy Local <noreply@local.example>',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: tmpWebDist,
      TRUSTED_PROXY_HOPS: '1',
    });

    const authenticate = createAuthenticator(localConfig, appDb);

    app = createHttpApp({
      config: localConfig,
      runtime,
      store,
      authenticate,
      pool,
      aiEnabled: false,
      billing: { entitlements: async () => ['full'] },
    });

    appUnentitled = createHttpApp({
      config: localConfig,
      runtime,
      store,
      authenticate,
      pool,
      aiEnabled: false,
      billing: { entitlements: async () => [] },
    });

    for (const acc of [ownerA, ownerB]) {
      acc.userId = await upsertIdentity(appDb, {
        issuer: ISSUER,
        subject: acc.subject,
        email: acc.email,
        name: acc.email,
      });
    }

    orgA = await createOrg(runtime, asUser(ownerA), 'V13 Invariant Org A', randomUUID());
    orgB = await createOrg(runtime, asUser(ownerB), 'V13 Invariant Org B', randomUUID());

    sendOnlySecret = (await rpc<{ secret: string }>('org/apiKeys/create', ownerA, {
      name: 'Inv Send Only',
      scopes: ['email:send'],
    })).body.secret;
    readOnlySecret = (await rpc<{ secret: string }>('org/apiKeys/create', ownerA, {
      name: 'Inv Read Only',
      scopes: ['email:read'],
    })).body.secret;
    fullSecretA = (await rpc<{ secret: string }>('org/apiKeys/create', ownerA, {
      name: 'Inv Full A',
      scopes: ['email:send', 'email:read'],
    })).body.secret;
    fullSecretB = (await rpc<{ secret: string }>(
      'org/apiKeys/create',
      ownerB,
      { name: 'Inv Full B', scopes: ['email:send', 'email:read'] },
      orgB.slug,
    )).body.secret;
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (tmpWebDist) rmSync(tmpWebDist, { recursive: true, force: true });
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces auth, query-token refusal, scopes, opaque 404 app-off/unentitled, and cross-org isolation on v1.3 routes', async () => {
    const schedRes = await apiPost(
      '/api/v1/email/send',
      {
        to: 'tenant-a-secret@example.com',
        subject: 'Tenant A scheduled',
        text: 'Confidential payload',
        sendAt: futureIso(24),
        tags: [{ name: 'env', value: 'prod' }],
      },
      { bearer: `Bearer ${fullSecretA}`, idempotencyKey: 'inv-sched-1' },
    );
    expect(schedRes.status).toBe(202);
    const schedId = ((await schedRes.json()) as { messageId: string }).messageId;

    // 1) Query-string tokens refused with 400 EMAIL_QUERY_TOKEN_FORBIDDEN before auth.
    for (const res of [
      await apiPost('/api/v1/email/send-batch?api_key=leaked', { items: [] }),
      await apiPost(`/api/v1/email/messages/${schedId}/cancel?token=leaked`),
      await apiGet('/api/v1/email/suppressions?access_token=leaked'),
    ]) {
      expect(res.status).toBe(400);
      assertNoStoreHeaders(res);
      expect(await res.json()).toMatchObject({ code: 'EMAIL_QUERY_TOKEN_FORBIDDEN' });
    }

    // 2) Unauthenticated calls return 401 + WWW-Authenticate: Bearer.
    for (const res of [
      await apiPost('/api/v1/email/send-batch', { items: [] }),
      await apiPost(`/api/v1/email/messages/${schedId}/cancel`),
      await apiGet('/api/v1/email/suppressions'),
    ]) {
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe('Bearer');
      assertNoStoreHeaders(res);
    }

    // 3) Strict scope enforcement (403 FORBIDDEN).
    expect(
      (
        await apiPost(
          '/api/v1/email/send-batch',
          { items: [{ to: 'x@example.com', subject: 'Hi', text: 'Hi' }] },
          { bearer: `Bearer ${readOnlySecret}`, idempotencyKey: 'inv-scope-batch' },
        )
      ).status,
    ).toBe(403);
    expect(
      (await apiPost(`/api/v1/email/messages/${schedId}/cancel`, undefined, { bearer: `Bearer ${readOnlySecret}` }))
        .status,
    ).toBe(403);
    expect((await apiGet('/api/v1/email/suppressions', `Bearer ${sendOnlySecret}`)).status).toBe(403);

    // 4) Unentitled deployment returns opaque 404 NOT_FOUND on all v1.3 routes.
    expect(
      (
        await apiPost(
          '/api/v1/email/send-batch',
          { items: [{ to: 'x@example.com', subject: 'Hi', text: 'Hi' }] },
          { bearer: `Bearer ${fullSecretA}`, idempotencyKey: 'inv-unentitled-batch', targetApp: appUnentitled },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await apiPost(`/api/v1/email/messages/${schedId}/cancel`, undefined, {
          bearer: `Bearer ${fullSecretA}`,
          targetApp: appUnentitled,
        })
      ).status,
    ).toBe(404);
    expect((await apiGet('/api/v1/email/suppressions', `Bearer ${readOnlySecret}`, appUnentitled)).status).toBe(404);

    // 5) Email app disabled returns opaque 404 and does NOT touch api_key.last_used_at.
    const freshKey = await rpc<{ apiKey: { id: string }; secret: string }>('org/apiKeys/create', ownerA, {
      name: 'Inv AppOff Probe',
      scopes: ['email:send', 'email:read'],
    });
    expect(freshKey.status).toBe(200);
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['email']::text[], apps_version = apps_version + 1 WHERE org_id = $1`,
        [orgA.orgId],
      ),
    );
    try {
      expect(
        (
          await apiPost(
            '/api/v1/email/send-batch',
            { items: [{ to: 'x@example.com', subject: 'Hi', text: 'Hi' }] },
            { bearer: `Bearer ${freshKey.body.secret}`, idempotencyKey: 'inv-appoff-batch' },
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await apiPost(`/api/v1/email/messages/${schedId}/cancel`, undefined, {
            bearer: `Bearer ${freshKey.body.secret}`,
          })
        ).status,
      ).toBe(404);
      expect((await apiGet('/api/v1/email/suppressions', `Bearer ${freshKey.body.secret}`)).status).toBe(404);

      const lastUsed = await admin(
        async (c) =>
          (
            await c.query<{ last_used_at: string | null }>(
              'SELECT last_used_at FROM ludy_kernel.api_key WHERE org_id = $1 AND id = $2',
              [orgA.orgId, freshKey.body.apiKey.id],
            )
          ).rows[0]?.last_used_at ?? null,
      );
      expect(lastUsed).toBeNull();
    } finally {
      await admin((c) =>
        c.query(
          `UPDATE ludy_kernel.tenant SET apps_off = '{}'::text[], apps_version = apps_version + 1 WHERE org_id = $1`,
          [orgA.orgId],
        ),
      );
    }

    // 6) Cross-tenant isolation: Org B cannot inspect or cancel Org A's scheduled message.
    expect((await apiGet(`/api/v1/email/messages/${schedId}`, `Bearer ${fullSecretB}`)).status).toBe(404);
    expect(
      (await apiPost(`/api/v1/email/messages/${schedId}/cancel`, undefined, { bearer: `Bearer ${fullSecretB}` })).status,
    ).toBe(404);
  });

  it('prevents PII, full-hash, lifted-row, and cross-tenant fingerprint correlation on GET /api/v1/email/suppressions', async () => {
    const sharedEmail = 'inv-supp-shared@example.com';
    const emailALifted = 'inv-supp-lifted@example.com';

    const hashes = await admin(async (c) => {
      const r = await c.query<{ hs: string; hl: string }>(
        `SELECT
           ludy_kernel.mail_address_hash($1) AS hs,
           ludy_kernel.mail_address_hash($2) AS hl`,
        [sharedEmail, emailALifted],
      );
      return r.rows[0]!;
    });

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
         VALUES
           ($1, $2, 'all', 'complaint'),
           ($1, $3, 'all', 'manual'),
           ($4, $2, 'all', 'hard_bounce')
         ON CONFLICT DO NOTHING`,
        [orgA.orgId, hashes.hs, hashes.hl, orgB.orgId],
      );
      await c.query(
        `UPDATE ludy_kernel.mail_suppression
            SET lifted_at = pg_catalog.now(),
                lifted_by = $3,
                lift_reason = 'inv test lift'
          WHERE org_id = $1 AND to_hash = $2 AND scope = 'all' AND lifted_at IS NULL`,
        [orgA.orgId, hashes.hl, ownerA.userId],
      );
    });

    const expectedPrefixA = `${sha256Hex(`ludy.email.suppression.v1|${orgA.orgId}|${hashes.hs}`).slice(0, 12)}...`;
    const expectedPrefixB = `${sha256Hex(`ludy.email.suppression.v1|${orgB.orgId}|${hashes.hs}`).slice(0, 12)}...`;
    expect(expectedPrefixA).not.toBe(expectedPrefixB);

    const resA = await apiGet('/api/v1/email/suppressions', `Bearer ${readOnlySecret}`);
    expect(resA.status).toBe(200);
    assertNoStoreHeaders(resA);
    const bodyA = (await resA.json()) as {
      suppressions: Array<{
        id: string;
        recipientHashPrefix: string;
        scope: string;
        reason: string;
        createdAt: string;
      }>;
      total: number;
    };
    expect(bodyA.total).toBe(1);
    expect(bodyA.suppressions).toHaveLength(1);
    expect(Object.keys(bodyA.suppressions[0]!).sort()).toEqual([
      'createdAt',
      'id',
      'reason',
      'recipientHashPrefix',
      'scope',
    ]);
    expect(bodyA.suppressions[0]!.recipientHashPrefix).toBe(expectedPrefixA);

    const rawA = JSON.stringify(bodyA);
    for (const secret of [sharedEmail, emailALifted, hashes.hs, hashes.hl, `${hashes.hs.slice(0, 12)}...`, expectedPrefixB]) {
      expect(rawA).not.toContain(secret);
    }

    const resB = await apiGet('/api/v1/email/suppressions', `Bearer ${fullSecretB}`);
    expect(resB.status).toBe(200);
    assertNoStoreHeaders(resB);
    const bodyB = (await resB.json()) as {
      suppressions: Array<{ recipientHashPrefix: string }>;
      total: number;
    };
    expect(bodyB.total).toBe(1);
    expect(bodyB.suppressions[0]!.recipientHashPrefix).toBe(expectedPrefixB);
    // Same suppressed recipient in Org A and Org B MUST produce distinct org-domain-separated prefixes.
    expect(bodyB.suppressions[0]!.recipientHashPrefix).not.toBe(bodyA.suppressions[0]!.recipientHashPrefix);
    expect(JSON.stringify(bodyB)).not.toContain(expectedPrefixA);
    expect(JSON.stringify(bodyB)).not.toContain(`${hashes.hs.slice(0, 12)}...`);
  });

  it('enforces terminal API key revocation across rotation chains (cancels scheduled mail, refunds quota, stops dispatch)', async () => {
    const keyA = await rpc<{ apiKey: { id: string }; secret: string }>('org/apiKeys/create', ownerA, {
      name: 'Inv Chain A',
      scopes: ['email:send', 'email:read'],
    });
    expect(keyA.status).toBe(200);

    const sendAt = futureIso(120);
    const targetDay = sendAt.slice(0, 10);

    const schedRes = await apiPost(
      '/api/v1/email/send',
      {
        to: 'inv-chain-sched@example.com',
        subject: 'Chain scheduled',
        text: 'Must cancel on terminal revoke',
        sendAt,
      },
      { bearer: `Bearer ${keyA.body.secret}`, idempotencyKey: 'inv-chain-sched-1' },
    );
    expect(schedRes.status).toBe(202);
    const schedId = ((await schedRes.json()) as { messageId: string }).messageId;

    const queuedRes = await apiPost(
      '/api/v1/email/send',
      {
        to: 'inv-chain-queued@example.com',
        subject: 'Chain queued',
        text: 'Must stop dispatch on terminal revoke',
      },
      { bearer: `Bearer ${keyA.body.secret}`, idempotencyKey: 'inv-chain-queued-1' },
    );
    expect(queuedRes.status).toBe(202);
    const queuedId = ((await queuedRes.json()) as { messageId: string }).messageId;

    const keyB = await rpc<{ apiKey: { id: string }; secret: string }>('org/apiKeys/rotate', ownerA, {
      apiKeyId: keyA.body.apiKey.id,
      graceWindow: 'immediate',
    });
    expect(keyB.status).toBe(200);

    // While successor B is active, A's scheduled mail remains scheduled and A's queued mail is NOT treated as revoked.
    const revokedWhileLive = await workerPool!.query<{ r: boolean }>(
      'SELECT ludy_kernel.api_key_revoked_without_rotation($1::uuid, $2::uuid) AS r',
      [orgA.orgId, keyA.body.apiKey.id],
    );
    expect(revokedWhileLive.rows[0]?.r).toBe(false);

    // Revoking B terminates the rotation chain -> A's scheduled mail cancels, quota refunds, and dispatch stops.
    const revokeB = await rpc('org/apiKeys/revoke', ownerA, { apiKeyId: keyB.body.apiKey.id });
    expect(revokeB.status).toBe(200);

    const schedStatus = await admin(
      async (c) =>
        (
          await c.query<{ status: string }>(
            'SELECT status FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2',
            [orgA.orgId, schedId],
          )
        ).rows[0]?.status,
    );
    expect(schedStatus).toBe('cancelled');

    const usageAfter = await admin(
      async (c) =>
        (
          await c.query<{ sent_count: number }>(
            'SELECT sent_count FROM ludy_email.api_daily_usage WHERE org_id = $1 AND day = $2::date',
            [orgA.orgId, targetDay],
          )
        ).rows[0]?.sent_count ?? 0,
    );
    expect(usageAfter).toBe(0);

    const beginBlocked = await workerRuntime.execute<{ action: string; reason?: string }>(
      'kernel.mail.queue.begin',
      { messageId: queuedId, provider: 'smtp', safety: 'never' },
      { actor: { type: 'system', component: 'mail-worker' }, orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(beginBlocked).toMatchObject({ action: 'none', reason: 'API_KEY_REVOKED' });
  });
});
