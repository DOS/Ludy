// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained HTTP edge and PostgreSQL 17 security invariants for unified org API keys
// (`ludy_kernel.api_key`) and External Email API v1 (`/api/v1/email/*`, #10368):
//   - Edge-generated `ludy_ak_<base64url>` secrets via `/api/rpc/org/apiKeys/create`: owner/admin RBAC only,
//     fresh MFA (<= 5 min) required when aal2, SHA-256 stored in `ludy_kernel.api_key` (definer-only),
//     zero cleartext secret in Postgres, audit_event, or idempotency_key.
//   - Query-string `?token=`, `?api_key=`, `?apiKey=`, `?access_token=`, `?key=` rejected with
//     `400 EMAIL_QUERY_TOKEN_FORBIDDEN` before auth; `Cache-Control: no-store`, `Referrer-Policy: no-referrer`,
//     `X-Content-Type-Options: nosniff` on every response.
//   - Missing/malformed/unknown/revoked/expired Bearer key -> `401 UNAUTHENTICATED` + `WWW-Authenticate: Bearer`.
//   - Scope separation: `email:send` vs `email:read` (`403 FORBIDDEN` when missing required scope).
//   - App-off (`ludy_kernel.org_app_on('email') = false`, without touching `last_used_at`) and unentitled
//     billing -> opaque `404 NOT_FOUND`.
//   - `POST /api/v1/email/send`: custom transactional templates (`api_slug` and `templateId`), inline structured
//     `text` and `blocks`, zero raw HTML (`422 RAW_HTML_FORBIDDEN`), deterministic linting blocking `UNSAFE_URL`
//     and `PROMOTIONAL_IN_TRANSACTIONAL`, verified org sender domain enforcement in production, Idempotency-Key
//     deduplication (`202` + `Idempotency-Replayed: true`, `409 IDEMPOTENCY_CONFLICT`), suppression handling,
//     O(1) per-org daily send cap (`429 DAILY_CAP_EXCEEDED`), and HTML-escaped worker rendering.
//   - `GET /api/v1/email/messages/:id`: returns status + delivery events for owning org's `email.api_v1` rows,
//     `404` for foreign org rows, non-API rows, unknown UUIDs, and invalid UUIDs.
//   - Per-IP and per-key `RateLimiter` (`429 RATE_LIMITED` + `Retry-After`) and `ludy_kernel.org_purge` cleanup.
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
import { EMAIL_API_V1_TEMPLATE, emailApiV1MailTemplate } from '../../src/email-api-v1-mail.ts';
import { emailConfirmMailTemplate } from '../../src/email-confirm-mail.ts';
import { createHttpApp } from '../../src/http.ts';
import { orgPurgeCommand, runOrgPurge } from '../../src/org-purge.ts';
import { RateLimiter } from '../../src/rate-limit.ts';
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
const SECRET = 'test-only-jwt-secret-email-api-v1-inv-0123456789';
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

suite('External Email API v1 `/api/v1/email/*` and unified org API key invariants (#10368)', () => {
  const dbName = `ludy_test_email_api_v1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let tmpWebDist = '';
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let workerDb!: Db;
  let runtime!: Runtime;
  let workerRuntime!: Runtime;
  let app!: ReturnType<typeof createHttpApp>;
  let appProd!: ReturnType<typeof createHttpApp>;
  let appUnentitled!: ReturnType<typeof createHttpApp>;
  let appTightRate!: ReturnType<typeof createHttpApp>;
  let appTightIp!: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  const owner: Account = { subject: randomUUID(), email: 'owner@email-v1.test', session: randomUUID(), userId: '' };
  const adminUser: Account = { subject: randomUUID(), email: 'admin@email-v1.test', session: randomUUID(), userId: '' };
  const member: Account = { subject: randomUUID(), email: 'member@email-v1.test', session: randomUUID(), userId: '' };
  const viewer: Account = { subject: randomUUID(), email: 'viewer@email-v1.test', session: randomUUID(), userId: '' };
  const foreignOwner: Account = { subject: randomUUID(), email: 'foreign@email-v1.test', session: randomUUID(), userId: '' };

  let orgA = { orgId: '', slug: '' };
  let orgB = { orgId: '', slug: '' };

  let sendOnlySecret = '';
  let readOnlySecret = '';
  let fullScopeSecret = '';
  let fullScopeKeyId = '';
  let orgBFullSecret = '';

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
    ip = '198.51.100.40',
  ): Promise<Response> {
    const headers: Record<string, string> = { 'x-forwarded-for': ip, 'user-agent': 'EmailApiV1Inv/1.0' };
    if (bearer !== undefined) headers.authorization = bearer;
    return targetApp.request(path, { method: 'GET', headers });
  }

  async function apiPost(
    path: string,
    body: unknown,
    opts?: {
      bearer?: string;
      idempotencyKey?: string;
      targetApp?: ReturnType<typeof createHttpApp>;
      ip?: string;
    },
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-forwarded-for': opts?.ip ?? '198.51.100.40',
      'user-agent': 'EmailApiV1Inv/1.0',
    };
    if (opts?.bearer !== undefined) headers.authorization = opts.bearer;
    if (opts?.idempotencyKey !== undefined) headers['idempotency-key'] = opts.idempotencyKey;
    return (opts?.targetApp ?? app).request(path, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  }

  async function apiDelete(
    path: string,
    body: unknown,
    opts?: {
      bearer?: string;
      targetApp?: ReturnType<typeof createHttpApp>;
      ip?: string;
    },
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-forwarded-for': opts?.ip ?? '198.51.100.40',
      'user-agent': 'EmailApiV1Inv/1.0',
    };
    if (opts?.bearer !== undefined) headers.authorization = opts.bearer;
    return (opts?.targetApp ?? app).request(path, {
      method: 'DELETE',
      headers,
      body: JSON.stringify(body),
    });
  }

  beforeAll(async () => {
    tmpWebDist = mkdtempSync(join(tmpdir(), 'ludy-email-api-v1-'));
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
    await setActiveRolePasswords(adminUrl, { ludy_app: 'email-v1-app-pw', ludy_worker: 'email-v1-worker-pw' }, dbIds);

    const login = (u: string, pw: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(u) : u;
      url.password = pw;
      return url.toString();
    };

    const appUrl = login('ludy_app', 'email-v1-app-pw');
    const workerUrl = login('ludy_worker', 'email-v1-worker-pw');

    pool = createDbPool({ connectionString: appUrl, max: 6 }, dbIds);
    workerPool = createDbPool({ connectionString: workerUrl, max: 3 }, dbIds);

    const appDb = createDb(pool);
    workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: emailCommands, queries: emailQueries });

    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS })
      .register({ commands: [...kernelCommands, orgPurgeCommand({ store })], queries: kernelQueries({ inboundDomain: null }) })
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

    const prodConfig = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'db',
      PUBLIC_URL: 'https://api.example.com',
      MAIL_PROVIDER: 'smtp',
      SMTP_FROM: 'Ludy Prod <noreply@example.com>',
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

    appProd = createHttpApp({
      config: prodConfig,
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

    appTightRate = createHttpApp({
      config: localConfig,
      runtime,
      store,
      authenticate,
      pool,
      aiEnabled: false,
      billing: { entitlements: async () => ['full'] },
      emailApiV1Limits: {
        ip: new RateLimiter({ perMinute: 100 }),
        key: new RateLimiter({ perMinute: 1 }),
      },
    });

    appTightIp = createHttpApp({
      config: localConfig,
      runtime,
      store,
      authenticate,
      pool,
      aiEnabled: false,
      billing: { entitlements: async () => ['full'] },
      emailApiV1Limits: {
        ip: new RateLimiter({ perMinute: 1 }),
        key: new RateLimiter({ perMinute: 100 }),
      },
    });

    for (const acc of [owner, adminUser, member, viewer, foreignOwner]) {
      acc.userId = await upsertIdentity(appDb, {
        issuer: ISSUER,
        subject: acc.subject,
        email: acc.email,
        name: acc.email,
      });
    }

    orgA = await createOrg(runtime, asUser(owner), 'Cong ty Email API A');
    orgB = await createOrg(runtime, asUser(foreignOwner), 'Cong ty Email API B');

    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
        [orgA.orgId, adminUser.userId, member.userId, viewer.userId],
      ),
    );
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

  it('mints ludy_ak_* keys at the RPC edge for owners/admins with MFA step-up and zero cleartext secret persistence', async () => {
    for (const denied of [member, viewer]) {
      const createRes = await rpc('org/apiKeys/create', denied, { name: 'Denied Key', scopes: ['email:send'] });
      expect(createRes.status).toBe(403);
      const listRes = await rpc('org/apiKeys/list', denied, {});
      expect(listRes.status).toBe(403);
    }

    const sendCreated = await rpc<{ apiKey: { id: string; keyPrefix: string; scopes: string[] }; secret: string }>(
      'org/apiKeys/create',
      owner,
      { name: 'Send Only Key', scopes: ['email:send'] },
    );
    expect(sendCreated.status).toBe(200);
    expect(sendCreated.body.secret).toMatch(/^ludy_ak_[A-Za-z0-9_-]{32,64}$/);
    expect(sendCreated.body.apiKey.keyPrefix).toBe(sendCreated.body.secret.slice(0, 16));
    expect(sendCreated.body.apiKey.scopes).toEqual(['email:send']);
    sendOnlySecret = sendCreated.body.secret;

    const readCreated = await rpc<{ apiKey: { id: string }; secret: string }>(
      'org/apiKeys/create',
      adminUser,
      { name: 'Read Only Key', scopes: ['email:read'] },
    );
    expect(readCreated.status).toBe(200);
    readOnlySecret = readCreated.body.secret;

    const fullCreated = await rpc<{ apiKey: { id: string }; secret: string }>(
      'org/apiKeys/create',
      adminUser,
      { name: 'Full Email Key', scopes: ['email:send', 'email:read'] },
    );
    expect(fullCreated.status).toBe(200);
    fullScopeSecret = fullCreated.body.secret;
    fullScopeKeyId = fullCreated.body.apiKey.id;

    const orgBCreated = await rpc<{ apiKey: { id: string }; secret: string }>(
      'org/apiKeys/create',
      foreignOwner,
      { name: 'Org B Full Key', scopes: ['email:send', 'email:read'] },
      orgB.slug,
    );
    expect(orgBCreated.status).toBe(200);
    orgBFullSecret = orgBCreated.body.secret;

    await admin(async (c) => {
      const stored = await c.query<{ key_sha256: string }>(
        'SELECT key_sha256 FROM ludy_kernel.api_key WHERE org_id = $1 AND id = $2',
        [orgA.orgId, fullScopeKeyId],
      );
      expect(stored.rows[0]?.key_sha256).toBe(sha256Hex(fullScopeSecret));

      const auditLeak = await c.query(
        `SELECT 1 FROM ludy_kernel.audit_event WHERE org_id = $1 AND detail::text LIKE $2`,
        [orgA.orgId, `%${fullScopeSecret.slice(16)}%`],
      );
      expect(auditLeak.rowCount).toBe(0);

      const idemLeak = await c.query(
        `SELECT 1 FROM ludy_kernel.idempotency_key WHERE org_id = $1 AND response::text LIKE $2`,
        [orgA.orgId, `%${fullScopeSecret.slice(16)}%`],
      );
      expect(idemLeak.rowCount).toBe(0);
    });

    const listed = await rpc<{ items: Array<{ id: string; keyPrefix: string }> }>('org/apiKeys/list', owner, {});
    expect(listed.status).toBe(200);
    expect(listed.body.items).toHaveLength(3);
    expect(JSON.stringify(listed.body)).not.toContain(fullScopeSecret);
    expect(JSON.stringify(listed.body)).not.toContain(sha256Hex(fullScopeSecret));

    // Fresh MFA (<= 5 min) required when caller is aal2; revocation stays immediate even on stale aal2.
    const nowS = Math.floor(Date.now() / 1000);
    const staleMissingAmr = await rpc<{ code?: string }>(
      'org/apiKeys/create',
      owner,
      { name: 'Stale Missing AMR', scopes: ['email:read'] },
      orgA.slug,
      { aal: 'aal2', mfaAt: null },
    );
    expect(staleMissingAmr.status).toBe(403);
    expect(staleMissingAmr.body).toMatchObject({ code: 'STEP_UP_REQUIRED' });

    const staleExpiredMfa = await rpc<{ code?: string }>(
      'org/apiKeys/create',
      owner,
      { name: 'Stale Expired MFA', scopes: ['email:read'] },
      orgA.slug,
      { aal: 'aal2', mfaAt: nowS - 600 },
    );
    expect(staleExpiredMfa.status).toBe(403);
    expect(staleExpiredMfa.body).toMatchObject({ code: 'STEP_UP_REQUIRED' });

    const freshMfaCreated = await rpc<{ apiKey: { id: string }; secret: string }>(
      'org/apiKeys/create',
      owner,
      { name: 'Fresh MFA Key', scopes: ['email:read'] },
      orgA.slug,
      { aal: 'aal2', mfaAt: nowS },
    );
    expect(freshMfaCreated.status).toBe(200);

    const revokedImmediate = await rpc<{ id: string; revokedAt: string | null }>(
      'org/apiKeys/revoke',
      owner,
      { apiKeyId: freshMfaCreated.body.apiKey.id },
      orgA.slug,
      { aal: 'aal2', mfaAt: nowS - 600 },
    );
    expect(revokedImmediate.status).toBe(200);
    expect(revokedImmediate.body.revokedAt).toBeTruthy();

    // Revoked key is immediately rejected with 401.
    const revokedAuthRes = await apiGet(
      `/api/v1/email/messages/${randomUUID()}`,
      `Bearer ${freshMfaCreated.body.secret}`,
    );
    expect(revokedAuthRes.status).toBe(401);
    expect(revokedAuthRes.headers.get('www-authenticate')).toBe('Bearer');
    assertNoStoreHeaders(revokedAuthRes);
  });

  it('rejects query credentials, bad/expired tokens, wrong scopes, disabled app, and unentitled orgs cleanly', async () => {
    for (const q of ['token=abc', 'api_key=abc', 'apiKey=abc', 'access_token=abc', 'key=abc']) {
      const res = await apiGet(`/api/v1/email/messages/${randomUUID()}?${q}`, `Bearer ${fullScopeSecret}`);
      expect(res.status).toBe(400);
      assertNoStoreHeaders(res);
      expect(await res.json()).toMatchObject({ code: 'EMAIL_QUERY_TOKEN_FORBIDDEN' });
    }

    for (const badAuth of [undefined, 'Basic abc', 'Bearer ludy_sk_not_email_key', `Bearer ludy_ak_${'A'.repeat(43)}`]) {
      const res = await apiGet(`/api/v1/email/messages/${randomUUID()}`, badAuth);
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe('Bearer');
      assertNoStoreHeaders(res);
    }

    // Scope separation: email:read cannot send, email:send cannot read.
    const readTryingSend = await apiPost(
      '/api/v1/email/send',
      { to: 'buyer@example.com', subject: 'Scope test', text: 'Should fail' },
      { bearer: `Bearer ${readOnlySecret}`, idempotencyKey: 'scope-send-1' },
    );
    expect(readTryingSend.status).toBe(403);
    assertNoStoreHeaders(readTryingSend);

    const sendTryingRead = await apiGet(`/api/v1/email/messages/${randomUUID()}`, `Bearer ${sendOnlySecret}`);
    expect(sendTryingRead.status).toBe(403);
    assertNoStoreHeaders(sendTryingRead);

    // Unentitled billing -> opaque 404.
    const unentitledRes = await apiGet(
      `/api/v1/email/messages/${randomUUID()}`,
      `Bearer ${fullScopeSecret}`,
      appUnentitled,
    );
    expect(unentitledRes.status).toBe(404);
    assertNoStoreHeaders(unentitledRes);

    // App off -> opaque 404 without updating last_used_at.
    const tempKeyRes = await rpc<{ apiKey: { id: string }; secret: string }>(
      'org/apiKeys/create',
      owner,
      { name: 'App Off Check Key', scopes: ['email:read'] },
    );
    expect(tempKeyRes.status).toBe(200);

    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.tenant
            SET apps_off = ARRAY['email']::text[],
                apps_version = apps_version + 1
          WHERE org_id = $1`,
        [orgA.orgId],
      ),
    );
    try {
      const appOffRes = await apiGet(
        `/api/v1/email/messages/${randomUUID()}`,
        `Bearer ${tempKeyRes.body.secret}`,
      );
      expect(appOffRes.status).toBe(404);
      assertNoStoreHeaders(appOffRes);

      const lastUsed = await admin(async (c) =>
        (
          await c.query<{ last_used_at: Date | null }>(
            'SELECT last_used_at FROM ludy_kernel.api_key WHERE org_id = $1 AND id = $2',
            [orgA.orgId, tempKeyRes.body.apiKey.id],
          )
        ).rows[0]?.last_used_at,
      );
      expect(lastUsed).toBeNull();
    } finally {
      await admin((c) =>
        c.query(
          `UPDATE ludy_kernel.tenant
              SET apps_off = '{}'::text[],
                  apps_version = apps_version + 1
            WHERE org_id = $1`,
          [orgA.orgId],
        ),
      );
    }

    // Expired key -> 401.
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.api_key SET expires_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, tempKeyRes.body.apiKey.id],
      ),
    );
    const expiredRes = await apiGet(
      `/api/v1/email/messages/${randomUUID()}`,
      `Bearer ${tempKeyRes.body.secret}`,
    );
    expect(expiredRes.status).toBe(401);
  });

  it('enforces templates, linting, verified domain policy, idempotency, worker escaping, suppression, daily cap, and tenant isolation', async () => {
    // 1. Missing Idempotency-Key -> 400.
    const missingIdem = await apiPost(
      '/api/v1/email/send',
      { to: 'customer@example.com', subject: 'Hello', text: 'Order confirmed.' },
      { bearer: `Bearer ${fullScopeSecret}` },
    );
    expect(missingIdem.status).toBe(400);
    expect(await missingIdem.json()).toMatchObject({ code: 'IDEMPOTENCY_KEY_REQUIRED' });

    // 2. Raw HTML forbidden -> 422 RAW_HTML_FORBIDDEN.
    const rawHtmlRes = await apiPost(
      '/api/v1/email/send',
      { to: 'customer@example.com', subject: 'Bad', html: '<p>raw</p>' },
      { bearer: `Bearer ${fullScopeSecret}`, idempotencyKey: 'raw-html-1' },
    );
    expect(rawHtmlRes.status).toBe(422);
    expect(await rawHtmlRes.json()).toMatchObject({ code: 'RAW_HTML_FORBIDDEN' });

    // 3. Unsafe URL and promotional blocks rejected on transactional API.
    const unsafeUrlRes = await apiPost(
      '/api/v1/email/send',
      {
        to: 'customer@example.com',
        subject: 'Action required',
        blocks: [{ type: 'button', label: 'Verify', url: 'javascript:alert(1)' }],
      },
      { bearer: `Bearer ${fullScopeSecret}`, idempotencyKey: 'unsafe-url-1' },
    );
    expect(unsafeUrlRes.status).toBe(422);
    expect(await unsafeUrlRes.json()).toMatchObject({ code: 'UNSAFE_URL' });

    const placeholderUrlRes = await apiPost(
      '/api/v1/email/send',
      {
        to: 'customer@example.com',
        subject: 'Action required',
        blocks: [{ type: 'button', label: 'Verify', url: '{{verify_url}}' }],
      },
      { bearer: `Bearer ${fullScopeSecret}`, idempotencyKey: 'placeholder-url-1' },
    );
    expect(placeholderUrlRes.status).toBe(422);
    expect(await placeholderUrlRes.json()).toMatchObject({ code: 'UNSAFE_URL' });

    const promoBlockRes = await apiPost(
      '/api/v1/email/send',
      {
        to: 'customer@example.com',
        subject: 'Receipt',
        blocks: [
          { type: 'text', text: 'Thanks for your order.', tone: 'normal' },
          { type: 'promo', title: 'Flash sale', body: '50% off today' },
        ],
      },
      { bearer: `Bearer ${fullScopeSecret}`, idempotencyKey: 'promo-block-1' },
    );
    expect(promoBlockRes.status).toBe(422);
    expect(await promoBlockRes.json()).toMatchObject({ code: 'PROMOTIONAL_IN_TRANSACTIONAL' });

    // 4. Production deployment without a verified org sender domain -> 422 SENDER_DOMAIN_REQUIRED.
    const prodNoDomain = await apiPost(
      '/api/v1/email/send',
      { to: 'customer@example.com', subject: 'Prod check', text: 'Hello from prod' },
      { bearer: `Bearer ${fullScopeSecret}`, idempotencyKey: 'prod-nodomain-1', targetApp: appProd },
    );
    expect(prodNoDomain.status).toBe(422);
    expect(await prodNoDomain.json()).toMatchObject({ code: 'SENDER_DOMAIN_REQUIRED' });

    // 5. Local SMTP fallback queues a transactional mail_message and deduplicates via Idempotency-Key.
    // Literal {{keep_me}} tokens in inline text must survive worker rendering without double substitution.
    const inlinePayload = {
      to: 'customer@example.com',
      subject: 'Order #1001 confirmed',
      text: 'Your order #1001 has been confirmed. Ref {{keep_me}}.',
      replyTo: 'support@acme-test.example',
    };
    const sent1 = await apiPost('/api/v1/email/send', inlinePayload, {
      bearer: `Bearer ${fullScopeSecret}`,
      idempotencyKey: 'idem-order-1001',
    });
    expect(sent1.status).toBe(202);
    assertNoStoreHeaders(sent1);
    expect(sent1.headers.get('idempotency-replayed')).toBeNull();
    const body1 = (await sent1.json()) as { messageId: string; status: string; suppressed: boolean; queuedAt: string };
    expect(body1.status).toBe('queued');
    expect(body1.suppressed).toBe(false);
    expect(body1.messageId).toBeTruthy();

    const inlineQueuedRow = await admin(async (c) =>
      (
        await c.query<{ subject: string; payload: Record<string, unknown> }>(
          'SELECT subject, payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2',
          [orgA.orgId, body1.messageId],
        )
      ).rows[0]!,
    );
    const inlineRendered = await emailApiV1MailTemplate.render({
      orgId: orgA.orgId,
      messageId: body1.messageId,
      subject: inlineQueuedRow.subject,
      payload: inlineQueuedRow.payload,
      publicUrl: 'http://localhost:3000',
      inboundAddress: null,
      brand: 'Ludy',
      execute: async () => {
        throw new Error('Unexpected execute call during inline API v1 template render');
      },
    });
    expect(inlineRendered).not.toBeNull();
    expect(inlineRendered!.text).toContain('Ref {{keep_me}}.');
    expect(inlineRendered!.html).toContain('Ref {{keep_me}}.');

    // Exact replay -> 202 + Idempotency-Replayed: true + same messageId.
    const replay1 = await apiPost('/api/v1/email/send', inlinePayload, {
      bearer: `Bearer ${fullScopeSecret}`,
      idempotencyKey: 'idem-order-1001',
    });
    expect(replay1.status).toBe(202);
    expect(replay1.headers.get('idempotency-replayed')).toBe('true');
    const replayBody1 = (await replay1.json()) as { messageId: string };
    expect(replayBody1.messageId).toBe(body1.messageId);

    // Conflicting payload with same Idempotency-Key -> 409 IDEMPOTENCY_CONFLICT.
    const conflict1 = await apiPost(
      '/api/v1/email/send',
      { ...inlinePayload, subject: 'Different subject' },
      { bearer: `Bearer ${fullScopeSecret}`, idempotencyKey: 'idem-order-1001' },
    );
    expect(conflict1.status).toBe(409);
    expect(await conflict1.json()).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

    // 6. Custom transactional template (`api_slug`): unpublished -> 422, published -> 202 with variable escaping.
    const createdTpl = await runtime.execute<{ id: string }>(
      'email.template.create',
      {
        kind: 'transactional',
        apiSlug: 'order-receipt',
        locale: 'en',
        name: 'Order receipt API',
        subject: 'Receipt {{order_code}} for {{customer_name}}',
        preheader: 'Total {{amount}}',
        blocks: [
          { type: 'heading', text: 'Hi {{customer_name}}', level: 1 },
          { type: 'text', text: 'Order {{order_code}} total {{amount}}.', tone: 'normal' },
        ],
      },
      { actor: asUser(owner), orgId: orgA.orgId },
    );

    const unpublishedSend = await apiPost(
      '/api/v1/email/send',
      {
        to: 'buyer@example.com',
        templateSlug: 'order-receipt',
        variables: { order_code: 'ORD-9', customer_name: 'An', amount: '500000 VND' },
      },
      { bearer: `Bearer ${fullScopeSecret}`, idempotencyKey: 'tpl-unpub-1' },
    );
    expect(unpublishedSend.status).toBe(422);
    expect(await unpublishedSend.json()).toMatchObject({ code: 'EMAIL_TEMPLATE_NOT_PUBLISHED' });

    await runtime.execute(
      'email.template.publish',
      { id: createdTpl.id },
      { actor: asUser(owner), orgId: orgA.orgId },
    );

    // Custom API template whose body consists solely of a custom {{var}} must publish without CHECK violation.
    const varOnlyTpl = await runtime.execute<{ id: string }>(
      'email.template.create',
      {
        kind: 'transactional',
        apiSlug: 'var-only-notice',
        locale: 'en',
        name: 'Var-only notice',
        subject: '{{headline}}',
        preheader: '',
        blocks: [{ type: 'text', text: '{{only_var}}', tone: 'normal' }],
      },
      { actor: asUser(owner), orgId: orgA.orgId },
    );
    await runtime.execute(
      'email.template.publish',
      { id: varOnlyTpl.id },
      { actor: asUser(owner), orgId: orgA.orgId },
    );

    // Seed a verified sender domain for Org A (starts pending per b_sender_domain_guard, then verified)
    // and verify production send uses `<fromLocalPart>@<verifiedDomain>`.
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_email.sender_domain (
           org_id, domain, status, verify_token, dkim_selector, dkim_public_key, created_by
         )
         VALUES ($1, 'mail.acme-test.example', 'pending', $2, 'ludy1', $3, $4)`,
        [orgA.orgId, 'a'.repeat(32), 'A'.repeat(128), owner.userId],
      );
      await c.query('ALTER TABLE ludy_email.sender_domain DISABLE TRIGGER b_sender_domain_guard');
      try {
        await c.query(
          `UPDATE ludy_email.sender_domain
              SET status = 'verified',
                  txt_ok = true,
                  spf_ok = true,
                  dkim_ok = true,
                  dmarc_present = true,
                  verified_at = now(),
                  checked_at = now()
            WHERE org_id = $1 AND domain = 'mail.acme-test.example'`,
          [orgA.orgId],
        );
      } finally {
        await c.query('ALTER TABLE ludy_email.sender_domain ENABLE ALWAYS TRIGGER b_sender_domain_guard');
      }
    });

    const tplSent = await apiPost(
      '/api/v1/email/send',
      {
        to: 'buyer@example.com',
        fromLocalPart: 'billing',
        fromName: 'Acme Billing',
        templateSlug: 'order-receipt',
        variables: {
          order_code: 'ORD-42',
          customer_name: '<script>alert("xss")</script>',
          amount: '1,250,000 VND',
        },
      },
      { bearer: `Bearer ${fullScopeSecret}`, idempotencyKey: 'tpl-prod-1', targetApp: appProd },
    );
    expect(tplSent.status).toBe(202);
    const tplBody = (await tplSent.json()) as { messageId: string; status: string };
    expect(tplBody.status).toBe('queued');

    // Verify stored mail_message row and deterministic HTML-escaped worker rendering.
    const queuedRow = await admin(async (c) =>
      (
        await c.query<{
          source: string;
          template_key: string;
          subject: string;
          payload: Record<string, unknown>;
        }>(
          'SELECT source, template_key, subject, payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2',
          [orgA.orgId, tplBody.messageId],
        )
      ).rows[0]!,
    );
    expect(queuedRow.source).toBe('email.api_v1');
    expect(queuedRow.template_key).toBe(EMAIL_API_V1_TEMPLATE);
    expect(queuedRow.payload.fromAddress).toBe('billing@mail.acme-test.example');
    expect(queuedRow.payload.fromName).toBe('Acme Billing');

    const rendered = await emailApiV1MailTemplate.render({
      orgId: orgA.orgId,
      messageId: tplBody.messageId,
      subject: queuedRow.subject,
      payload: queuedRow.payload,
      publicUrl: 'https://api.example.com',
      inboundAddress: null,
      brand: 'Ludy',
      execute: async () => {
        throw new Error('Unexpected execute call during API v1 template render');
      },
    });
    expect(rendered).not.toBeNull();
    expect(rendered!.fromAddress).toBe('billing@mail.acme-test.example');
    expect(rendered!.html).not.toContain('<script>');
    expect(rendered!.html).toContain('&lt;script&gt;');
    expect(rendered!.text).toContain('ORD-42');

    // 7. Suppressed recipient returns 202 { status: 'suppressed', suppressed: true } without consuming daily cap.
    const suppressedEmail = 'bounced@example.com';
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
         VALUES ($1, ludy_kernel.mail_address_hash($2), 'all', 'hard_bounce')`,
        [orgA.orgId, suppressedEmail],
      ),
    );

    const usageBeforeSuppressed = await admin(async (c) =>
      Number(
        (
          await c.query<{ n: string }>(
            `SELECT COALESCE(SUM(sent_count), 0)::text AS n FROM ludy_email.api_daily_usage WHERE org_id = $1`,
            [orgA.orgId],
          )
        ).rows[0]!.n,
      ),
    );
    expect(usageBeforeSuppressed).toBe(2);

    const suppRes = await apiPost(
      '/api/v1/email/send',
      { to: suppressedEmail, subject: 'Suppressed check', text: 'Should be suppressed' },
      { bearer: `Bearer ${fullScopeSecret}`, idempotencyKey: 'supp-1' },
    );
    expect(suppRes.status).toBe(202);
    expect(await suppRes.json()).toMatchObject({ status: 'suppressed', suppressed: true });

    const usageAfterSuppressed = await admin(async (c) =>
      Number(
        (
          await c.query<{ n: string }>(
            `SELECT COALESCE(SUM(sent_count), 0)::text AS n FROM ludy_email.api_daily_usage WHERE org_id = $1`,
            [orgA.orgId],
          )
        ).rows[0]!.n,
      ),
    );
    expect(usageAfterSuppressed).toBe(2);

    // 8. Per-org daily send cap: lower cap to 3 -> 3rd send succeeds, 4th send returns 429 DAILY_CAP_EXCEEDED.
    await runtime.execute(
      'email.marketing_setting.update',
      { apiDailySendCap: 3 },
      { actor: asUser(owner), orgId: orgA.orgId },
    );

    const capOk = await apiPost(
      '/api/v1/email/send',
      { to: 'cap3@example.com', templateId: createdTpl.id, variables: { order_code: 'ORD-43', customer_name: 'Binh', amount: '100 VND' } },
      { bearer: `Bearer ${fullScopeSecret}`, idempotencyKey: 'cap-3' },
    );
    expect(capOk.status).toBe(202);

    const capExceeded = await apiPost(
      '/api/v1/email/send',
      { to: 'cap4@example.com', subject: 'Over cap', text: 'Should be 429' },
      { bearer: `Bearer ${fullScopeSecret}`, idempotencyKey: 'cap-4' },
    );
    expect(capExceeded.status).toBe(429);
    expect(capExceeded.headers.get('retry-after')).toBeTruthy();
    expect(await capExceeded.json()).toMatchObject({ code: 'DAILY_CAP_EXCEEDED' });

    // 9. GET /api/v1/email/messages/:id returns status + events for owning org's email.api_v1 row only.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.mail_event (org_id, message_id, provider, provider_event_id, kind, occurred_at, detail)
         VALUES ($1, $2, 'resend', 'evt-delivered-1', 'delivered', now(), '{}'::jsonb)`,
        [orgA.orgId, tplBody.messageId],
      ),
    );

    const statusOk = await apiGet(`/api/v1/email/messages/${tplBody.messageId}`, `Bearer ${readOnlySecret}`);
    expect(statusOk.status).toBe(200);
    assertNoStoreHeaders(statusOk);
    const statusBody = (await statusOk.json()) as {
      message: { id: string; status: string; events: Array<{ kind: string; occurredAt: string }> };
    };
    expect(statusBody.message.id).toBe(tplBody.messageId);
    expect(statusBody.message.status).toBe('queued');
    expect(statusBody.message.events).toHaveLength(1);
    expect(statusBody.message.events[0]!.kind).toBe('delivered');

    // Cross-tenant isolation: Org B key cannot read Org A's message.
    const crossTenant = await apiGet(`/api/v1/email/messages/${tplBody.messageId}`, `Bearer ${orgBFullSecret}`);
    expect(crossTenant.status).toBe(404);

    // Invalid UUID and unknown UUID -> 404.
    expect((await apiGet('/api/v1/email/messages/not-a-uuid', `Bearer ${readOnlySecret}`)).status).toBe(404);
    expect((await apiGet(`/api/v1/email/messages/${randomUUID()}`, `Bearer ${readOnlySecret}`)).status).toBe(404);

    // Non-email.api_v1 mail_message in same org -> 404 (cannot inspect internal auth/sign mail).
    const internalMsgId = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.mail_message (
             org_id, stream, source, template_key, to_address, to_hash, subject, payload, message_id_header, status
           )
           VALUES ($1, 'transactional', 'sign.envelope.send', 'sign.invite', 'internal@example.com',
                   ludy_kernel.mail_address_hash('internal@example.com'), 'Internal invite', '{}'::jsonb,
                   '<' || gen_random_uuid()::text || '@ludy.local>', 'queued')
           RETURNING id`,
          [orgA.orgId],
        )
      ).rows[0]!.id,
    );
    expect((await apiGet(`/api/v1/email/messages/${internalMsgId}`, `Bearer ${readOnlySecret}`)).status).toBe(404);
  });

  it('enforces Slice 2 email:contacts scope, contact upsert, consent/suppression refusal, static audiences, and sequence enroll (#10369)', async () => {
    const contactsCreated = await rpc<{ apiKey: { id: string }; secret: string }>(
      'org/apiKeys/create',
      owner,
      { name: 'Contacts Sync Key', scopes: ['email:contacts'] },
    );
    expect(contactsCreated.status).toBe(200);
    const contactsSecret = contactsCreated.body.secret;

    // Restore Org A daily send cap after Slice 1's cap-of-3 test so Slice 2 DOI emails are not immediately capped.
    await runtime.execute(
      'email.marketing_setting.update',
      { apiDailySendCap: 1000 },
      { actor: asUser(owner), orgId: orgA.orgId },
    );

    const orgBContactsCreated = await rpc<{ apiKey: { id: string }; secret: string }>(
      'org/apiKeys/create',
      foreignOwner,
      { name: 'Org B Contacts Key', scopes: ['email:contacts'] },
      orgB.slug,
    );
    expect(orgBContactsCreated.status).toBe(200);
    const orgBContactsSecret = orgBContactsCreated.body.secret;

    // 1. Scope separation, query-token rejection, unentitled 404, and app-off opaque 404 on Slice 2 routes.
    for (const badSecret of [sendOnlySecret, readOnlySecret]) {
      const r1 = await apiPost('/api/v1/email/contacts/upsert', { email: 'scope@example.com' }, { bearer: `Bearer ${badSecret}` });
      expect(r1.status).toBe(403);
      assertNoStoreHeaders(r1);
      const r2 = await apiPost(
        '/api/v1/email/subscriptions',
        { email: 'scope@example.com', action: 'opt_out' },
        { bearer: `Bearer ${badSecret}` },
      );
      expect(r2.status).toBe(403);
      const r3 = await apiPost(
        `/api/v1/email/audiences/${randomUUID()}/members`,
        { contactPointIds: [randomUUID()] },
        { bearer: `Bearer ${badSecret}` },
      );
      expect(r3.status).toBe(403);
      const r4 = await apiDelete(
        `/api/v1/email/audiences/${randomUUID()}/members`,
        { contactPointIds: [randomUUID()] },
        { bearer: `Bearer ${badSecret}` },
      );
      expect(r4.status).toBe(403);
      const r5 = await apiPost(
        `/api/v1/email/sequences/${randomUUID()}/enroll`,
        { email: 'scope@example.com' },
        { bearer: `Bearer ${badSecret}` },
      );
      expect(r5.status).toBe(403);
    }

    const queryTok = await apiPost(
      '/api/v1/email/contacts/upsert?api_key=leak',
      { email: 'q@example.com' },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(queryTok.status).toBe(400);
    expect(await queryTok.json()).toMatchObject({ code: 'EMAIL_QUERY_TOKEN_FORBIDDEN' });

    const unentitledUpsert = await apiPost(
      '/api/v1/email/contacts/upsert',
      { email: 'unentitled@example.com' },
      { bearer: `Bearer ${contactsSecret}`, targetApp: appUnentitled },
    );
    expect(unentitledUpsert.status).toBe(404);
    assertNoStoreHeaders(unentitledUpsert);

    // 2. POST /api/v1/email/contacts/upsert: HTML rejection, normalization, idempotency, update, cross-org isolation.
    const htmlReject = await apiPost(
      '/api/v1/email/contacts/upsert',
      { email: 'alice@example.com', name: '<b>Alice</b>' },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(htmlReject.status).toBe(422);

    const aliceCreate = await apiPost(
      '/api/v1/email/contacts/upsert',
      { email: '  Alice.API@Example.COM  ', name: 'Alice Nguyen', partyKind: 'person', phone: '+84 909 123 456' },
      { bearer: `Bearer ${contactsSecret}`, idempotencyKey: 'idem-c1' },
    );
    expect(aliceCreate.status).toBe(201);
    assertNoStoreHeaders(aliceCreate);
    const aliceBody = (await aliceCreate.json()) as {
      partyId: string;
      contactPointId: string;
      email: string;
      name: string;
      partyKind: string;
      phone: string | null;
      created: boolean;
      contactPointCreated: boolean;
    };
    expect(aliceBody).toMatchObject({
      email: 'alice.api@example.com',
      name: 'Alice Nguyen',
      partyKind: 'person',
      phone: '+84 909 123 456',
      created: true,
      contactPointCreated: true,
    });

    // Idempotency replay returns identical response + header; conflict returns 409.
    const aliceReplay = await apiPost(
      '/api/v1/email/contacts/upsert',
      { email: 'alice.api@example.com', name: 'Alice Nguyen', partyKind: 'person', phone: '+84 909 123 456' },
      { bearer: `Bearer ${contactsSecret}`, idempotencyKey: 'idem-c1' },
    );
    expect(aliceReplay.status).toBe(201);
    expect(aliceReplay.headers.get('idempotency-replayed')).toBe('true');
    expect((await aliceReplay.json()) as { contactPointId: string }).toMatchObject({
      contactPointId: aliceBody.contactPointId,
    });

    const aliceConflict = await apiPost(
      '/api/v1/email/contacts/upsert',
      { email: 'alice.api@example.com', name: 'Different Name' },
      { bearer: `Bearer ${contactsSecret}`, idempotencyKey: 'idem-c1' },
    );
    expect(aliceConflict.status).toBe(409);
    expect(await aliceConflict.json()).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

    // Verify idempotency_key.response stores zero PII at rest (IDs and flags only).
    const idemPiiCheck = await admin(async (c) =>
      (
        await c.query<{ response: Record<string, unknown> }>(
          `SELECT response FROM ludy_kernel.idempotency_key WHERE org_id = $1 AND key = 'idem-c1'`,
          [orgA.orgId],
        )
      ).rows[0]?.response,
    );
    expect(idemPiiCheck).toEqual({
      partyId: aliceBody.partyId,
      contactPointId: aliceBody.contactPointId,
      created: true,
      contactPointCreated: true,
    });

    // Upsert existing external-trust email updates name without duplicating party or contact_point, and bumps version.
    const aliceUpdate = await apiPost(
      '/api/v1/email/contacts/upsert',
      { email: 'ALICE.API@example.com', name: 'Alice Tran' },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(aliceUpdate.status).toBe(200);
    expect(await aliceUpdate.json()).toMatchObject({
      partyId: aliceBody.partyId,
      contactPointId: aliceBody.contactPointId,
      name: 'Alice Tran',
      created: false,
      contactPointCreated: false,
    });

    const aliceVersion = await admin(async (c) =>
      (await c.query<{ version: number }>('SELECT version FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [orgA.orgId, aliceBody.partyId])).rows[0]?.version,
    );
    expect(aliceVersion).toBe(2);

    // Trusted (human-entered) party must NOT have existing name/phone overwritten OR leaked back by external API upsert.
    const trustedParty = await runtime.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Trusted VIP', email: 'trusted.vip@example.com', phone: '+1 555 010 0101' },
      { actor: asUser(owner), orgId: orgA.orgId },
    );
    const trustedUpsert = await apiPost(
      '/api/v1/email/contacts/upsert',
      { email: 'trusted.vip@example.com', name: 'Attacker Overwrite', phone: '+1 555 010 0199' },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(trustedUpsert.status).toBe(200);
    expect(await trustedUpsert.json()).toMatchObject({
      partyId: trustedParty.partyId,
      name: null,
      phone: null,
      created: false,
    });
    const trustedDbRow = await admin(async (c) =>
      (await c.query<{ name: string; phone: string }>('SELECT name, phone FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [orgA.orgId, trustedParty.partyId])).rows[0],
    );
    expect(trustedDbRow).toEqual({ name: 'Trusted VIP', phone: '+1 555 010 0101' });

    // Cross-org upsert creates a separate org B contact_point.
    const orgBAliceRes = await apiPost(
      '/api/v1/email/contacts/upsert',
      { email: 'alice.api@example.com', name: 'Alice Org B' },
      { bearer: `Bearer ${orgBContactsSecret}` },
    );
    expect(orgBAliceRes.status).toBe(201);
    const orgBAlice = (await orgBAliceRes.json()) as { partyId: string; contactPointId: string };
    expect(orgBAlice.partyId).not.toBe(aliceBody.partyId);
    expect(orgBAlice.contactPointId).not.toBe(aliceBody.contactPointId);

    // Create additional contacts in Org A: Bob (for DOI), Erased, Complained.
    const bobRes = await apiPost(
      '/api/v1/email/contacts/upsert',
      { email: 'bob.doi@example.com', name: 'Bob DOI' },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(bobRes.status).toBe(201);
    const bobBody = (await bobRes.json()) as { contactPointId: string };

    const erasedRes = await apiPost(
      '/api/v1/email/contacts/upsert',
      { email: 'erased.pdpl@example.com', name: 'Erased User' },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(erasedRes.status).toBe(201);
    const erasedBody = (await erasedRes.json()) as { contactPointId: string };

    const complainedRes = await apiPost(
      '/api/v1/email/contacts/upsert',
      { email: 'complained.spam@example.com', name: 'Complained User' },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(complainedRes.status).toBe(201);
    const complainedBody = (await complainedRes.json()) as { contactPointId: string };

    // Seed Org A default topic + approved active topic_subscribed sequence so we verify z_sequence_subscription_sync.
    const topicA = await runtime.execute<{ id: string }>(
      'email.topic.create',
      { name: 'Tin tức API', preferenceText: 'Nhận tin sản phẩm hàng tháng', isDefault: true },
      { actor: asUser(owner), orgId: orgA.orgId },
    );

    const autoSeq = await runtime.execute<{ id: string; currentContentHash: string }>(
      'email.sequence.create',
      {
        name: 'Chuỗi chào mừng tự động',
        topicId: topicA.id,
        triggerKind: 'topic_subscribed',
        steps: [
          {
            stepOrder: 1,
            delayHours: 0,
            locale: 'vi',
            subject: 'Chào mừng bạn mới',
            blocks: [{ type: 'text', text: 'Cảm ơn bạn đã đăng ký nhận bản tin.' }],
          },
        ],
      },
      { actor: asUser(owner), orgId: orgA.orgId },
    );
    const autoSeqSubmitted = await runtime.execute<{ currentContentHash: string }>(
      'email.sequence.submit',
      { id: autoSeq.id },
      { actor: asUser(owner), orgId: orgA.orgId },
    );
    await runtime.execute(
      'email.sequence.decide',
      { id: autoSeq.id, decision: 'approve', expectedContentHash: autoSeqSubmitted.currentContentHash },
      { actor: asUser(owner), orgId: orgA.orgId },
    );

    // 3. POST /api/v1/email/subscriptions: attestation enforcement, attested api opt_in, DOI, opt_out, and suppression refusal.
    const missingAttest = await apiPost(
      '/api/v1/email/subscriptions',
      { contactPointId: aliceBody.contactPointId, action: 'opt_in', basis: 'api' },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(missingAttest.status).toBe(422);
    expect(await missingAttest.json()).toMatchObject({ code: 'CONSENT_ATTESTATION_REQUIRED' });

    const aliceOptIn = await apiPost(
      '/api/v1/email/subscriptions',
      {
        contactPointId: aliceBody.contactPointId,
        action: 'opt_in',
        basis: 'api',
        consentTextVersion: 'v1',
        evidence: { attestedOrigin: 'web_form', legalConfirmed: true },
      },
      { bearer: `Bearer ${contactsSecret}`, idempotencyKey: 'sub-alice-1' },
    );
    expect(aliceOptIn.status).toBe(200);
    assertNoStoreHeaders(aliceOptIn);
    expect(await aliceOptIn.json()).toMatchObject({
      contactPointId: aliceBody.contactPointId,
      topicId: topicA.id,
      action: 'opt_in',
      basis: 'api',
      status: 'subscribed',
      confirmationQueued: false,
      confirmationMessageId: null,
    });

    // Verify z_sequence_subscription_sync auto-enrolled Alice into autoSeq.
    const autoEnrAfterOptIn = await admin(async (c) =>
      (
        await c.query<{ status: string }>(
          `SELECT status FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND sequence_id = $2 AND contact_point_id = $3`,
          [orgA.orgId, autoSeq.id, aliceBody.contactPointId],
        )
      ).rows,
    );
    expect(autoEnrAfterOptIn).toEqual([{ status: 'active' }]);

    // DOI on already-subscribed Alice must NOT downgrade to pending or queue duplicate mail.
    const aliceAlreadySubDoi = await apiPost(
      '/api/v1/email/subscriptions',
      { contactPointId: aliceBody.contactPointId, action: 'opt_in', basis: 'double_opt_in' },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(aliceAlreadySubDoi.status).toBe(200);
    expect(await aliceAlreadySubDoi.json()).toMatchObject({
      status: 'subscribed',
      confirmationQueued: false,
      confirmationMessageId: null,
    });

    // DOI on unsubscribed Bob queues email.signup_confirm (source = email.api_v1.doi) and sets status = pending.
    const bobDoi = await apiPost(
      '/api/v1/email/subscriptions',
      { email: 'bob.doi@example.com', action: 'opt_in', basis: 'double_opt_in' },
      { bearer: `Bearer ${contactsSecret}`, idempotencyKey: 'sub-bob-doi-1' },
    );
    expect(bobDoi.status).toBe(202);
    const bobDoiBody = (await bobDoi.json()) as {
      status: string;
      confirmationQueued: boolean;
      confirmationMessageId: string | null;
    };
    expect(bobDoiBody.status).toBe('pending');
    expect(bobDoiBody.confirmationQueued).toBe(true);
    expect(bobDoiBody.confirmationMessageId).toBeTruthy();

    const doiMailRow = await admin(async (c) =>
      (
        await c.query<{ id: string; source: string; template_key: string; status: string; subject: string; payload: Record<string, unknown> }>(
          'SELECT id, source, template_key, status, subject, payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2',
          [orgA.orgId, bobDoiBody.confirmationMessageId],
        )
      ).rows[0],
    );
    expect(doiMailRow).toMatchObject({
      source: 'email.api_v1.doi',
      template_key: 'email.signup_confirm',
      status: 'queued',
    });

    // Verify worker emailConfirmMailTemplate renders email.api_v1.doi via email.opt_in_token.issue.
    const doiRendered = await emailConfirmMailTemplate.render({
      orgId: orgA.orgId,
      messageId: doiMailRow!.id,
      subject: doiMailRow!.subject,
      payload: doiMailRow!.payload,
      publicUrl: 'http://localhost:8080',
      inboundAddress: null,
      brand: 'Ludy',
      execute: (cmd, inp) => workerRuntime.execute(cmd, inp, { actor: { type: 'system', component: 'email' }, orgId: orgA.orgId }),
    });
    expect(doiRendered).not.toBeNull();
    expect(doiRendered!.text).toMatch(/\/-\/f\/confirm\/[A-Za-z0-9_-]+/);

    // Verify 5/hour DOI rate limit per (org, contact_point, topic) returns 429 RATE_LIMITED on the 6th request.
    for (let i = 0; i < 4; i++) {
      const nextDoi = await apiPost(
        '/api/v1/email/subscriptions',
        { email: 'bob.doi@example.com', action: 'opt_in', basis: 'double_opt_in' },
        { bearer: `Bearer ${contactsSecret}` },
      );
      expect(nextDoi.status).toBe(202);
    }
    const sixthDoi = await apiPost(
      '/api/v1/email/subscriptions',
      { email: 'bob.doi@example.com', action: 'opt_in', basis: 'double_opt_in' },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(sixthDoi.status).toBe(429);
    expect(await sixthDoi.json()).toMatchObject({ code: 'RATE_LIMITED' });

    // Verify DOI confirmations count against api_daily_send_cap (429 DAILY_CAP_EXCEEDED).
    const capContactRes = await apiPost(
      '/api/v1/email/contacts/upsert',
      { email: 'doi.cap@example.com', name: 'DOI Cap' },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(capContactRes.status).toBe(201);
    const prevCapRow = await admin(async (c) =>
      (await c.query<{ api_daily_send_cap: number }>('SELECT api_daily_send_cap FROM ludy_email.marketing_setting WHERE org_id = $1', [orgA.orgId])).rows[0],
    );
    const todaySent = await admin(async (c) =>
      (await c.query<{ sent_count: number }>(`SELECT sent_count FROM ludy_email.api_daily_usage WHERE org_id = $1 AND day = (now() AT TIME ZONE 'UTC')::date`, [orgA.orgId])).rows[0]?.sent_count ?? 0,
    );
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_email.marketing_setting (org_id, api_daily_send_cap) VALUES ($1, $2)
         ON CONFLICT (org_id) DO UPDATE SET api_daily_send_cap = EXCLUDED.api_daily_send_cap`,
        [orgA.orgId, Math.max(1, todaySent)],
      );
    });
    try {
      const doiCapHit = await apiPost(
        '/api/v1/email/subscriptions',
        { email: 'doi.cap@example.com', action: 'opt_in', basis: 'double_opt_in' },
        { bearer: `Bearer ${contactsSecret}` },
      );
      expect(doiCapHit.status).toBe(429);
      expect(await doiCapHit.json()).toMatchObject({ code: 'DAILY_CAP_EXCEEDED' });
    } finally {
      await admin(async (c) => {
        await c.query('UPDATE ludy_email.marketing_setting SET api_daily_send_cap = $2 WHERE org_id = $1', [orgA.orgId, prevCapRow?.api_daily_send_cap ?? 1000]);
      });
    }

    // opt_out transitions Alice to unsubscribed and stops her active enrollment in autoSeq.
    const aliceOptOut = await apiPost(
      '/api/v1/email/subscriptions',
      { contactPointId: aliceBody.contactPointId, action: 'opt_out' },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(aliceOptOut.status).toBe(200);
    expect(await aliceOptOut.json()).toMatchObject({ status: 'unsubscribed', action: 'opt_out' });

    const autoEnrAfterOptOut = await admin(async (c) =>
      (
        await c.query<{ status: string }>(
          `SELECT status FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND sequence_id = $2 AND contact_point_id = $3`,
          [orgA.orgId, autoSeq.id, aliceBody.contactPointId],
        )
      ).rows,
    );
    expect(autoEnrAfterOptOut).toEqual([{ status: 'stopped_unsubscribed' }]);

    // Strict suppression refusal: NEVER override PDPL erasure or spam complaint on either api or double_opt_in.
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
         VALUES ($1, ludy_kernel.mail_address_hash('erased.pdpl@example.com'), 'all', 'erasure'),
                ($1, ludy_kernel.mail_address_hash('complained.spam@example.com'), 'marketing', 'complaint')`,
        [orgA.orgId],
      );
    });

    for (const basis of ['api', 'double_opt_in'] as const) {
      const evidence = basis === 'api' ? { attestedOrigin: 'api', legalConfirmed: true } : undefined;
      const erasedOptIn = await apiPost(
        '/api/v1/email/subscriptions',
        { contactPointId: erasedBody.contactPointId, action: 'opt_in', basis, ...(evidence ? { evidence } : {}) },
        { bearer: `Bearer ${contactsSecret}` },
      );
      expect(erasedOptIn.status).toBe(409);
      expect(await erasedOptIn.json()).toMatchObject({ code: 'CONTACT_ERASED_SUPPRESSED' });

      const complainedOptIn = await apiPost(
        '/api/v1/email/subscriptions',
        { contactPointId: complainedBody.contactPointId, action: 'opt_in', basis, ...(evidence ? { evidence } : {}) },
        { bearer: `Bearer ${contactsSecret}` },
      );
      expect(complainedOptIn.status).toBe(409);
      expect(await complainedOptIn.json()).toMatchObject({ code: 'MAIL_COMPLAINT_REQUIRES_DOI' });
    }

    // 4. POST / DELETE /api/v1/email/audiences/:id/members: static list only + cross-org 404.
    const staticAudA = await runtime.execute<{ id: string }>(
      'email.audience.create',
      { kind: 'list', name: 'API Static List', description: 'Synced via API' },
      { actor: asUser(owner), orgId: orgA.orgId },
    );
    const segmentAudA = await runtime.execute<{ id: string }>(
      'email.audience.create',
      { kind: 'segment', name: 'API Dynamic Segment', filter: { partyKind: 'person' } },
      { actor: asUser(owner), orgId: orgA.orgId },
    );
    const staticAudB = await runtime.execute<{ id: string }>(
      'email.audience.create',
      { kind: 'list', name: 'Org B List', description: 'Foreign' },
      { actor: asUser(foreignOwner), orgId: orgB.orgId },
    );

    const addRes = await apiPost(
      `/api/v1/email/audiences/${staticAudA.id}/members`,
      { contactPointIds: [aliceBody.contactPointId, bobBody.contactPointId] },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(addRes.status).toBe(200);
    assertNoStoreHeaders(addRes);
    expect(await addRes.json()).toMatchObject({
      audienceId: staticAudA.id,
      op: 'add',
      requested: 2,
      changed: 2,
      totalMembers: 2,
    });

    const addDupRes = await apiPost(
      `/api/v1/email/audiences/${staticAudA.id}/members`,
      { contactPointIds: [aliceBody.contactPointId] },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(addDupRes.status).toBe(200);
    expect(await addDupRes.json()).toMatchObject({ changed: 0, totalMembers: 2 });

    const delRes = await apiDelete(
      `/api/v1/email/audiences/${staticAudA.id}/members`,
      { contactPointIds: [bobBody.contactPointId] },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(delRes.status).toBe(200);
    assertNoStoreHeaders(delRes);
    expect(await delRes.json()).toMatchObject({
      audienceId: staticAudA.id,
      op: 'remove',
      requested: 1,
      changed: 1,
      totalMembers: 1,
    });

    // Dynamic segment -> 422, foreign org audience -> 404, foreign org contact -> 404.
    const segAdd = await apiPost(
      `/api/v1/email/audiences/${segmentAudA.id}/members`,
      { contactPointIds: [aliceBody.contactPointId] },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(segAdd.status).toBe(422);
    expect(await segAdd.json()).toMatchObject({ code: 'AUDIENCE_LIST_REQUIRED' });

    const crossOrgAud = await apiPost(
      `/api/v1/email/audiences/${staticAudB.id}/members`,
      { contactPointIds: [aliceBody.contactPointId] },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(crossOrgAud.status).toBe(404);

    const foreignCpAdd = await apiPost(
      `/api/v1/email/audiences/${staticAudA.id}/members`,
      { contactPointIds: [orgBAlice.contactPointId] },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(foreignCpAdd.status).toBe(404);
    expect(await foreignCpAdd.json()).toMatchObject({ code: 'CONTACT_NOT_FOUND' });

    // 5. POST /api/v1/email/sequences/:id/enroll: happy path + refusal on unapproved/paused/unsubscribed/suppressed/cross-org.
    const topicEnroll = await runtime.execute<{ id: string }>(
      'email.topic.create',
      { name: 'Khóa học nâng cao', preferenceText: 'Nhận bài học hàng tuần', isDefault: false },
      { actor: asUser(owner), orgId: orgA.orgId },
    );

    // Subscribe Alice to topicEnroll BEFORE creating the sequence so she is not auto-enrolled yet.
    const aliceTopic2Sub = await apiPost(
      '/api/v1/email/subscriptions',
      {
        contactPointId: aliceBody.contactPointId,
        topicId: topicEnroll.id,
        action: 'opt_in',
        basis: 'api',
        evidence: { attestedOrigin: 'checkout', legalConfirmed: true },
      },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(aliceTopic2Sub.status).toBe(200);

    const draftSeq = await runtime.execute<{ id: string }>(
      'email.sequence.create',
      {
        name: 'Chuỗi bài học API',
        topicId: topicEnroll.id,
        triggerKind: 'topic_subscribed',
        steps: [
          {
            stepOrder: 1,
            delayHours: 2,
            locale: 'vi',
            subject: 'Bài học 1',
            blocks: [{ type: 'text', text: 'Nội dung bài học đầu tiên.' }],
          },
        ],
      },
      { actor: asUser(owner), orgId: orgA.orgId },
    );

    // Unapproved draft sequence -> 409 SEQUENCE_NOT_APPROVED.
    const enrollDraft = await apiPost(
      `/api/v1/email/sequences/${draftSeq.id}/enroll`,
      { contactPointId: aliceBody.contactPointId },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(enrollDraft.status).toBe(409);
    expect(await enrollDraft.json()).toMatchObject({ code: 'SEQUENCE_NOT_APPROVED' });

    // Approve then pause -> 409 SEQUENCE_NOT_ACTIVE.
    const draftSubmitted = await runtime.execute<{ currentContentHash: string }>(
      'email.sequence.submit',
      { id: draftSeq.id },
      { actor: asUser(owner), orgId: orgA.orgId },
    );
    await runtime.execute(
      'email.sequence.decide',
      { id: draftSeq.id, decision: 'approve', expectedContentHash: draftSubmitted.currentContentHash },
      { actor: asUser(owner), orgId: orgA.orgId },
    );
    await runtime.execute('email.sequence.pause', { id: draftSeq.id }, { actor: asUser(owner), orgId: orgA.orgId });

    const enrollPaused = await apiPost(
      `/api/v1/email/sequences/${draftSeq.id}/enroll`,
      { contactPointId: aliceBody.contactPointId },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(enrollPaused.status).toBe(409);
    expect(await enrollPaused.json()).toMatchObject({ code: 'SEQUENCE_NOT_ACTIVE' });

    // Resume sequence -> test unsubscribed, suppressed, happy path, idempotency, and cross-org.
    await runtime.execute('email.sequence.resume', { id: draftSeq.id }, { actor: asUser(owner), orgId: orgA.orgId });

    const enrollUnsub = await apiPost(
      `/api/v1/email/sequences/${draftSeq.id}/enroll`,
      { contactPointId: bobBody.contactPointId },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(enrollUnsub.status).toBe(409);
    expect(await enrollUnsub.json()).toMatchObject({ code: 'CONTACT_NOT_SUBSCRIBED' });

    const enrollErased = await apiPost(
      `/api/v1/email/sequences/${draftSeq.id}/enroll`,
      { contactPointId: erasedBody.contactPointId },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(enrollErased.status).toBe(409);
    expect(await enrollErased.json()).toMatchObject({ code: 'CONTACT_ERASED_SUPPRESSED' });

    const enrollOk = await apiPost(
      `/api/v1/email/sequences/${draftSeq.id}/enroll`,
      { email: 'alice.api@example.com' },
      { bearer: `Bearer ${contactsSecret}`, idempotencyKey: 'enroll-alice-seq-1' },
    );
    expect(enrollOk.status).toBe(201);
    assertNoStoreHeaders(enrollOk);
    const enrollBody = (await enrollOk.json()) as {
      enrollmentId: string;
      sequenceId: string;
      contactPointId: string;
      status: string;
      alreadyEnrolled: boolean;
    };
    expect(enrollBody).toMatchObject({
      sequenceId: draftSeq.id,
      contactPointId: aliceBody.contactPointId,
      status: 'active',
      alreadyEnrolled: false,
    });

    // Idempotent re-enroll without key -> 200 alreadyEnrolled: true.
    const enrollAgain = await apiPost(
      `/api/v1/email/sequences/${draftSeq.id}/enroll`,
      { contactPointId: aliceBody.contactPointId },
      { bearer: `Bearer ${contactsSecret}` },
    );
    expect(enrollAgain.status).toBe(200);
    expect(await enrollAgain.json()).toMatchObject({
      enrollmentId: enrollBody.enrollmentId,
      alreadyEnrolled: true,
    });

    // Cross-org key cannot enroll into Org A's sequence -> 404.
    const enrollCrossOrg = await apiPost(
      `/api/v1/email/sequences/${draftSeq.id}/enroll`,
      { email: 'alice.api@example.com' },
      { bearer: `Bearer ${orgBContactsSecret}` },
    );
    expect(enrollCrossOrg.status).toBe(404);

    // (#12195) A live suppression of the narrow scope `followup` (a stop reply to a follow-up email, #12178) is no bar to the public API v1's enroll and opt-in record; a `marketing` row still is.
    const suppressRow = (email: string, scope: 'all' | 'followup' | 'marketing', reason: 'manual' | 'hard_bounce' | 'unsubscribe_all') =>
      admin(async (c) => {
        await c.query(`INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, ludy_kernel.mail_address_hash($2), $3, $4)`, [orgA.orgId, email, scope, reason]);
      });
    const subscribed = (email: string) =>
      runtime.execute<{ id: string }>(
        'email.contact.create',
        { email, name: 'Khach API', topicIds: [topicEnroll.id], consentBasis: 'in_person', consentSource: 'front_desk' },
        { actor: asUser(owner), orgId: orgA.orgId },
      );
    // Enroll: both contacts are subscribed (so the topic-subscribed trigger enrolled them), then a suppression row lands; only the marketing one is refused.
    const fuEnroll = await subscribed('fu.enroll@example.com');
    // Must-drop rows: every non-follow-up scope and reason pairing still refuses (marketing+hard_bounce, all+manual, marketing+unsubscribe_all).
    const blocked = [
      { key: 'mk', scope: 'marketing', reason: 'hard_bounce' },
      { key: 'allman', scope: 'all', reason: 'manual' },
      { key: 'mkunsub', scope: 'marketing', reason: 'unsubscribe_all' },
    ] as const;
    const blockedEnroll = await Promise.all(blocked.map((b) => subscribed(`${b.key}.enroll@example.com`)));
    await suppressRow('fu.enroll@example.com', 'followup', 'manual');
    for (const b of blocked) await suppressRow(`${b.key}.enroll@example.com`, b.scope, b.reason);
    const enrollFollowup = await apiPost(`/api/v1/email/sequences/${draftSeq.id}/enroll`, { contactPointId: fuEnroll.id }, { bearer: `Bearer ${contactsSecret}` });
    expect(enrollFollowup.status).toBe(200);
    expect(await enrollFollowup.json()).toMatchObject({ contactPointId: fuEnroll.id, status: 'active', alreadyEnrolled: true });
    for (const [i, b] of blocked.entries()) {
      const enrollBlocked = await apiPost(`/api/v1/email/sequences/${draftSeq.id}/enroll`, { contactPointId: blockedEnroll[i]!.id }, { bearer: `Bearer ${contactsSecret}` });
      expect(enrollBlocked.status, `${b.scope}+${b.reason} must still refuse enroll`).toBe(409);
      expect(await enrollBlocked.json()).toMatchObject({ code: 'CONTACT_SUPPRESSED' });
    }
    // Opt-in record: a contact with only a follow-up stop gets its double opt-in mail queued (202 pending); the marketing one is refused.
    const fuSub = await apiPost('/api/v1/email/contacts/upsert', { email: 'fu.sub@example.com', name: 'Khach DOI' }, { bearer: `Bearer ${contactsSecret}` });
    expect(fuSub.status).toBe(201);
    for (const b of blocked) {
      const blockedSub = await apiPost('/api/v1/email/contacts/upsert', { email: `${b.key}.sub@example.com`, name: 'Khach chan' }, { bearer: `Bearer ${contactsSecret}` });
      expect(blockedSub.status).toBe(201);
    }
    await suppressRow('fu.sub@example.com', 'followup', 'manual');
    for (const b of blocked) await suppressRow(`${b.key}.sub@example.com`, b.scope, b.reason);
    const fuDoi = await apiPost('/api/v1/email/subscriptions', { email: 'fu.sub@example.com', action: 'opt_in', basis: 'double_opt_in' }, { bearer: `Bearer ${contactsSecret}` });
    expect(fuDoi.status).toBe(202);
    expect(await fuDoi.json()).toMatchObject({ status: 'pending', confirmationQueued: true });
    for (const b of blocked) {
      const blockedDoi = await apiPost('/api/v1/email/subscriptions', { email: `${b.key}.sub@example.com`, action: 'opt_in', basis: 'double_opt_in' }, { bearer: `Bearer ${contactsSecret}` });
      expect(blockedDoi.status, `${b.scope}+${b.reason} must still refuse opt-in`).toBe(409);
      expect(await blockedDoi.json()).toMatchObject({ code: 'CONTACT_SUPPRESSED' });
    }
  });

  it('supports External Email API v1.2 discovery endpoints (/templates, /templates/:id, /domains) with tenant isolation, scope checks, and secret omission (#10764)', async () => {
    // 1. Scope separation, query-token rejection, bad token, and unentitled/app-off opaque 404 across all 3 endpoints.
    for (const path of ['/api/v1/email/templates', `/api/v1/email/templates/${randomUUID()}`, '/api/v1/email/domains']) {
      const qRes = await apiGet(`${path}?api_key=leak`, `Bearer ${readOnlySecret}`);
      expect(qRes.status).toBe(400);
      assertNoStoreHeaders(qRes);
      expect(await qRes.json()).toMatchObject({ code: 'EMAIL_QUERY_TOKEN_FORBIDDEN' });

      const unauthRes = await apiGet(path, undefined);
      expect(unauthRes.status).toBe(401);
      expect(unauthRes.headers.get('www-authenticate')).toBe('Bearer');
      assertNoStoreHeaders(unauthRes);

      const wrongScopeRes = await apiGet(path, `Bearer ${sendOnlySecret}`);
      expect(wrongScopeRes.status).toBe(403);
      assertNoStoreHeaders(wrongScopeRes);

      const unentitledRes = await apiGet(path, `Bearer ${readOnlySecret}`, appUnentitled);
      expect(unentitledRes.status).toBe(404);
      assertNoStoreHeaders(unentitledRes);
    }

    // 2. Seed published vi template (with post-publish draft edit), draft-only template, campaign, built-in slot, archived published template, and Org B template.
    const viPubTpl = await runtime.execute<{ id: string }>(
      'email.template.create',
      {
        kind: 'transactional',
        apiSlug: 'vi-invoice-notice',
        locale: 'vi',
        name: 'Thong bao hoa don API',
        subject: 'Hoa don {{invoice_no}} tu {{company_name}}',
        preheader: 'So tien {{amount}}',
        blocks: [
          { type: 'heading', text: 'Xin chao {{customer_name}}', level: 1 },
          { type: 'text', text: 'Hoa don {{invoice_no}} tri gia {{amount}}.', tone: 'normal' },
          { type: 'button', label: 'Xem {{invoice_no}}', url: '{{invoice_url}}' },
        ],
      },
      { actor: asUser(owner), orgId: orgA.orgId },
    );
    await runtime.execute(
      'email.template.publish',
      { id: viPubTpl.id },
      { actor: asUser(owner), orgId: orgA.orgId },
    );
    // Edit draft after publishing: discovery endpoints must still return the published snapshot, never draft edits.
    await runtime.execute(
      'email.template.update',
      {
        id: viPubTpl.id,
        name: 'Thong bao hoa don API (draft edit)',
        subject: 'Draft edit {{unreleased_var}}',
        preheader: 'Draft preheader {{unreleased_var}}',
        blocks: [{ type: 'text', text: 'Draft body {{unreleased_var}}', tone: 'normal' }],
      },
      { actor: asUser(owner), orgId: orgA.orgId },
    );

    const draftOnlyTpl = await runtime.execute<{ id: string }>(
      'email.template.create',
      {
        kind: 'transactional',
        apiSlug: 'draft-only-v12',
        locale: 'en',
        name: 'Draft only v12',
        subject: 'Unpublished {{x}}',
        preheader: '',
        blocks: [{ type: 'text', text: 'Draft body', tone: 'normal' }],
      },
      { actor: asUser(owner), orgId: orgA.orgId },
    );

    const campaignTpl = await runtime.execute<{ id: string }>(
      'email.template.create',
      {
        kind: 'campaign',
        locale: 'vi',
        name: 'Campaign v12',
        subject: 'Campaign promo',
        preheader: '',
        blocks: [{ type: 'text', text: 'Campaign body', tone: 'normal' }],
      },
      { actor: asUser(owner), orgId: orgA.orgId },
    );
    await runtime.execute(
      'email.template.publish',
      { id: campaignTpl.id },
      { actor: asUser(owner), orgId: orgA.orgId },
    );

    const slotTpl = await runtime.execute<{ id: string }>(
      'email.template.create',
      {
        kind: 'transactional',
        slot: 'crm.quote',
        locale: 'vi',
        name: 'Slot override v12',
        subject: 'Quote ready',
        preheader: '',
        blocks: [{ type: 'text', text: 'Quote body', tone: 'normal' }],
      },
      { actor: asUser(owner), orgId: orgA.orgId },
    );
    await runtime.execute(
      'email.template.publish',
      { id: slotTpl.id },
      { actor: asUser(owner), orgId: orgA.orgId },
    );

    const archivedTpl = await runtime.execute<{ id: string }>(
      'email.template.create',
      {
        kind: 'transactional',
        apiSlug: 'archived-v12',
        locale: 'en',
        name: 'Archived v12',
        subject: 'Archived',
        preheader: '',
        blocks: [{ type: 'text', text: 'Archived body', tone: 'normal' }],
      },
      { actor: asUser(owner), orgId: orgA.orgId },
    );
    await runtime.execute(
      'email.template.publish',
      { id: archivedTpl.id },
      { actor: asUser(owner), orgId: orgA.orgId },
    );
    await runtime.execute(
      'email.template.archive',
      { id: archivedTpl.id },
      { actor: asUser(owner), orgId: orgA.orgId },
    );

    const orgBTpl = await runtime.execute<{ id: string }>(
      'email.template.create',
      {
        kind: 'transactional',
        apiSlug: 'org-b-receipt',
        locale: 'en',
        name: 'Org B receipt',
        subject: 'Org B {{ref}}',
        preheader: '',
        blocks: [{ type: 'text', text: 'Org B body', tone: 'normal' }],
      },
      { actor: asUser(foreignOwner), orgId: orgB.orgId },
    );
    await runtime.execute(
      'email.template.publish',
      { id: orgBTpl.id },
      { actor: asUser(foreignOwner), orgId: orgB.orgId },
    );

    // 3. GET /api/v1/email/templates returns only Org A's active published custom api_slug templates with extracted variables.
    const listAll = await apiGet('/api/v1/email/templates', `Bearer ${readOnlySecret}`);
    expect(listAll.status).toBe(200);
    assertNoStoreHeaders(listAll);
    const listBody = (await listAll.json()) as {
      templates: Array<{
        id: string;
        apiSlug: string;
        locale: string;
        subject: string;
        publishedVersion: number;
        variables: string[];
      }>;
      total: number;
      limit: number;
      offset: number;
    };
    expect(listBody.limit).toBe(25);
    expect(listBody.offset).toBe(0);
    const slugs = listBody.templates.map((t) => t.apiSlug);
    expect(slugs).toContain('order-receipt');
    expect(slugs).toContain('var-only-notice');
    expect(slugs).toContain('vi-invoice-notice');
    expect(slugs).not.toContain('draft-only-v12');
    expect(slugs).not.toContain('archived-v12');
    expect(slugs).not.toContain('org-b-receipt');
    expect(listBody.templates.some((t) => t.id === campaignTpl.id || t.id === slotTpl.id)).toBe(false);

    const viSummary = listBody.templates.find((t) => t.id === viPubTpl.id)!;
    expect(viSummary.subject).toBe('Hoa don {{invoice_no}} tu {{company_name}}');
    expect(viSummary.variables).toEqual(['invoice_no', 'company_name', 'amount', 'customer_name', 'invoice_url']);
    expect(viSummary.variables).not.toContain('unreleased_var');

    // Query filters & bounds validation
    const filteredSlug = await apiGet('/api/v1/email/templates?slug=vi-invoice-notice&locale=vi&limit=10&offset=0', `Bearer ${readOnlySecret}`);
    expect(filteredSlug.status).toBe(200);
    const filteredBody = (await filteredSlug.json()) as { templates: Array<{ id: string }>; total: number; limit: number; offset: number };
    expect(filteredBody.total).toBe(1);
    expect(filteredBody.templates).toHaveLength(1);
    expect(filteredBody.templates[0]!.id).toBe(viPubTpl.id);

    const badLimit = await apiGet('/api/v1/email/templates?limit=51', `Bearer ${readOnlySecret}`);
    expect(badLimit.status).toBe(422);
    const badLocale = await apiGet('/api/v1/email/templates?locale=fr', `Bearer ${readOnlySecret}`);
    expect(badLocale.status).toBe(422);

    // 4. GET /api/v1/email/templates/:id returns published detail (blocks, textBody, variables, contentSha256, publishedAt) and 404 for excluded targets.
    const detailRes = await apiGet(`/api/v1/email/templates/${viPubTpl.id}`, `Bearer ${readOnlySecret}`);
    expect(detailRes.status).toBe(200);
    assertNoStoreHeaders(detailRes);
    const detailBody = (await detailRes.json()) as {
      template: {
        id: string;
        apiSlug: string;
        publishedVersion: number;
        subject: string;
        blocks: unknown[];
        textBody: string;
        variables: string[];
        contentSha256: string;
        publishedAt: string;
      };
    };
    expect(detailBody.template.id).toBe(viPubTpl.id);
    expect(detailBody.template.apiSlug).toBe('vi-invoice-notice');
    expect(detailBody.template.publishedVersion).toBe(1);
    expect(detailBody.template.subject).toBe('Hoa don {{invoice_no}} tu {{company_name}}');
    expect(detailBody.template.blocks).toHaveLength(3);
    expect(detailBody.template.textBody).toContain('Hoa don [invoice_no] tri gia [amount].');
    expect(detailBody.template.variables).toEqual(['invoice_no', 'company_name', 'amount', 'customer_name', 'invoice_url']);
    expect(detailBody.template.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(detailBody.template.publishedAt).toBeTruthy();

    for (const badId of ['not-a-uuid', randomUUID(), draftOnlyTpl.id, campaignTpl.id, slotTpl.id, archivedTpl.id, orgBTpl.id]) {
      const notFoundRes = await apiGet(`/api/v1/email/templates/${badId}`, `Bearer ${readOnlySecret}`);
      expect(notFoundRes.status, `expected 404 for template ${badId}`).toBe(404);
      assertNoStoreHeaders(notFoundRes);
    }

    // Cross-org key cannot read Org A's published template.
    const crossOrgDetail = await apiGet(`/api/v1/email/templates/${viPubTpl.id}`, `Bearer ${orgBFullSecret}`);
    expect(crossOrgDetail.status).toBe(404);

    // 5. GET /api/v1/email/domains returns org sender domains ordered with default verified first, requireVerifiedDomain flag, and zero secrets.
    const pendingToken = 'd'.repeat(32);
    const pendingDkimPub = 'D'.repeat(128);
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_email.sender_domain (
           org_id, domain, status, verify_token, dkim_selector, dkim_public_key, created_by
         )
         VALUES ($1, 'pending.acme-test.example', 'pending', $2, 'ludy9', $3, $4)`,
        [orgA.orgId, pendingToken, pendingDkimPub, owner.userId],
      );
    });

    const domainsLocalRes = await apiGet('/api/v1/email/domains', `Bearer ${readOnlySecret}`);
    expect(domainsLocalRes.status).toBe(200);
    assertNoStoreHeaders(domainsLocalRes);
    const domainsLocalText = await domainsLocalRes.text();
    expect(domainsLocalText).not.toContain(pendingToken);
    expect(domainsLocalText).not.toContain(pendingDkimPub);
    expect(domainsLocalText).not.toContain('verifyToken');
    expect(domainsLocalText).not.toContain('verify_token');
    expect(domainsLocalText).not.toContain('dkimPublicKey');
    expect(domainsLocalText).not.toContain('dkim_public_key');

    const domainsLocal = JSON.parse(domainsLocalText) as {
      domains: Array<{
        id: string;
        domain: string;
        status: string;
        isDefault: boolean;
        dkimSelector: string;
        spfOk: boolean | null;
        dkimOk: boolean | null;
        dmarcPresent: boolean | null;
        marketingReady: boolean;
      }>;
      verifiedCount: number;
      requireVerifiedDomain: boolean;
    };
    expect(domainsLocal.requireVerifiedDomain).toBe(false);
    expect(domainsLocal.verifiedCount).toBeGreaterThanOrEqual(1);
    expect(domainsLocal.domains[0]).toMatchObject({
      domain: 'mail.acme-test.example',
      status: 'verified',
      isDefault: true,
      dkimSelector: 'ludy1',
      spfOk: true,
      dkimOk: true,
      dmarcPresent: true,
      marketingReady: true,
    });
    expect(domainsLocal.domains.find((d) => d.domain === 'pending.acme-test.example')).toMatchObject({
      status: 'pending',
      isDefault: false,
      marketingReady: false,
    });

    // Production app reports requireVerifiedDomain: true.
    const domainsProdRes = await apiGet('/api/v1/email/domains', `Bearer ${readOnlySecret}`, appProd);
    expect(domainsProdRes.status).toBe(200);
    expect(await domainsProdRes.json()).toMatchObject({ requireVerifiedDomain: true });

    // Org B sees zero of Org A's domains.
    const orgBDomainsRes = await apiGet('/api/v1/email/domains', `Bearer ${orgBFullSecret}`);
    expect(orgBDomainsRes.status).toBe(200);
    expect(await orgBDomainsRes.json()).toMatchObject({ domains: [], verifiedCount: 0 });
  });

  it('supports explicit fromDomain selection, default sender domain precedence, and 7-day API deliverability guard pause/resume (#10875)', async () => {
    const mailDomainId = await admin(async (c) => {
      const existing = await c.query<{ id: string }>(
        `SELECT id FROM ludy_email.sender_domain WHERE org_id = $1 AND domain = 'mail.acme-test.example'`,
        [orgA.orgId],
      );
      await c.query(
        `INSERT INTO ludy_email.sender_domain (
           org_id, domain, status, verify_token, dkim_selector, dkim_public_key, created_by
         )
         VALUES ($1, 'notify.acme-test.example', 'pending', $2, 'ludy2', $3, $4)`,
        [orgA.orgId, 'e'.repeat(32), 'E'.repeat(128), owner.userId],
      );
      await c.query(
        `INSERT INTO ludy_email.sender_domain (
           org_id, domain, status, verify_token, dkim_selector, dkim_public_key, created_by
         )
         VALUES ($1, 'orgb.acme-test.example', 'pending', $2, 'ludy3', $3, $4)`,
        [orgB.orgId, 'f'.repeat(32), 'F'.repeat(128), foreignOwner.userId],
      );
      await c.query('ALTER TABLE ludy_email.sender_domain DISABLE TRIGGER b_sender_domain_guard');
      try {
        await c.query(
          `UPDATE ludy_email.sender_domain
              SET status = 'verified',
                  txt_ok = true,
                  spf_ok = true,
                  dkim_ok = true,
                  dmarc_present = true,
                  dmarc_policy = 'reject',
                  verified_at = now() + interval '1 minute',
                  checked_at = now()
            WHERE org_id = $1 AND domain = 'notify.acme-test.example'`,
          [orgA.orgId],
        );
        await c.query(
          `UPDATE ludy_email.sender_domain
              SET status = 'verified',
                  txt_ok = true,
                  spf_ok = true,
                  dkim_ok = true,
                  dmarc_present = true,
                  dmarc_policy = 'quarantine',
                  verified_at = now(),
                  checked_at = now()
            WHERE org_id = $1 AND domain = 'orgb.acme-test.example'`,
          [orgB.orgId],
        );
      } finally {
        await c.query('ALTER TABLE ludy_email.sender_domain ENABLE ALWAYS TRIGGER b_sender_domain_guard');
      }
      return existing.rows[0]!.id;
    });

    // Pin older mail.acme-test.example as explicit default over newer notify.acme-test.example.
    const setDefaultRes = await rpc<{ id: string; isDefault: boolean }>(
      'email/setDefaultDomain',
      owner,
      { id: mailDomainId, idempotencyKey: randomUUID() },
    );
    expect(setDefaultRes.status).toBe(200);
    expect(setDefaultRes.body).toMatchObject({ id: mailDomainId, isDefault: true });

    const domainsAfterDefault = await apiGet('/api/v1/email/domains', `Bearer ${readOnlySecret}`);
    expect(domainsAfterDefault.status).toBe(200);
    const domainsBody = (await domainsAfterDefault.json()) as {
      domains: Array<{ domain: string; isDefault: boolean; dmarcPolicy: string | null }>;
    };
    expect(domainsBody.domains[0]).toMatchObject({ domain: 'mail.acme-test.example', isDefault: true });
    expect(domainsBody.domains[1]).toMatchObject({
      domain: 'notify.acme-test.example',
      isDefault: false,
      dmarcPolicy: 'reject',
    });

    // Omitting fromDomain uses the org's explicit default verified domain.
    const defaultSend = await apiPost(
      '/api/v1/email/send',
      { to: 'default-domain@example.com', subject: 'Default domain send', text: 'Uses default domain.' },
      { bearer: `Bearer ${fullScopeSecret}`, idempotencyKey: 'from-domain-default-1', targetApp: appProd },
    );
    expect(defaultSend.status).toBe(202);
    const defaultSendBody = (await defaultSend.json()) as { messageId: string };
    const defaultRow = await admin(async (c) =>
      (
        await c.query<{ payload: Record<string, unknown> }>(
          'SELECT payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2',
          [orgA.orgId, defaultSendBody.messageId],
        )
      ).rows[0]!,
    );
    expect(defaultRow.payload.fromAddress).toBe('noreply@mail.acme-test.example');

    // Explicit fromDomain (case-insensitive, trailing dot normalized) selects notify.acme-test.example.
    const explicitSend = await apiPost(
      '/api/v1/email/send',
      {
        to: 'explicit-domain@example.com',
        fromDomain: 'NOTIFY.acme-test.example.',
        fromLocalPart: 'alerts',
        subject: 'Explicit domain send',
        text: 'Uses secondary verified domain.',
      },
      { bearer: `Bearer ${fullScopeSecret}`, idempotencyKey: 'from-domain-explicit-1', targetApp: appProd },
    );
    expect(explicitSend.status).toBe(202);
    const explicitSendBody = (await explicitSend.json()) as { messageId: string };
    const explicitRow = await admin(async (c) =>
      (
        await c.query<{ payload: Record<string, unknown> }>(
          'SELECT payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2',
          [orgA.orgId, explicitSendBody.messageId],
        )
      ).rows[0]!,
    );
    expect(explicitRow.payload.fromAddress).toBe('alerts@notify.acme-test.example');

    // Pending, unknown, and cross-org fromDomain values all fail closed with 422 SENDER_DOMAIN_NOT_VERIFIED.
    for (const [idx, badDomain] of ['pending.acme-test.example', 'missing.acme-test.example', 'orgb.acme-test.example'].entries()) {
      const badRes = await apiPost(
        '/api/v1/email/send',
        { to: 'bad-domain@example.com', fromDomain: badDomain, subject: 'Bad domain', text: 'Should reject.' },
        { bearer: `Bearer ${fullScopeSecret}`, idempotencyKey: `from-domain-bad-${idx}`, targetApp: appProd },
      );
      expect(badRes.status, badDomain).toBe(422);
      assertNoStoreHeaders(badRes);
      expect(await badRes.json()).toMatchObject({ code: 'SENDER_DOMAIN_NOT_VERIFIED' });
    }

    // Pause the 7-day External API deliverability guard -> POST /api/v1/email/send fails with 422 API_SENDING_PAUSED_HEALTH_GUARD.
    await admin(async (c) => {
      await c.query('ALTER TABLE ludy_email.marketing_setting DISABLE TRIGGER b_marketing_setting_guard');
      try {
        await c.query(
          `INSERT INTO ludy_email.marketing_setting (org_id, api_guard_paused_at, api_guard_pause_reason, api_guard_complaint_rate, api_guard_bounce_rate)
           VALUES ($1, now(), 'hard_bounce_rate', 0, 0.08)
           ON CONFLICT (org_id) DO UPDATE
             SET api_guard_paused_at = EXCLUDED.api_guard_paused_at,
                 api_guard_pause_reason = EXCLUDED.api_guard_pause_reason,
                 api_guard_complaint_rate = EXCLUDED.api_guard_complaint_rate,
                 api_guard_bounce_rate = EXCLUDED.api_guard_bounce_rate`,
          [orgA.orgId],
        );
      } finally {
        await c.query('ALTER TABLE ludy_email.marketing_setting ENABLE ALWAYS TRIGGER b_marketing_setting_guard');
      }
    });

    const pausedRes = await apiPost(
      '/api/v1/email/send',
      { to: 'paused@example.com', subject: 'Guard paused', text: 'Should refuse.' },
      { bearer: `Bearer ${fullScopeSecret}`, idempotencyKey: 'guard-paused-1' },
    );
    expect(pausedRes.status).toBe(422);
    assertNoStoreHeaders(pausedRes);
    expect(await pausedRes.json()).toMatchObject({ code: 'API_SENDING_PAUSED_HEALTH_GUARD' });

    // Owner resumes the External API guard via authenticated RPC -> sends succeed again.
    const resumeRes = await rpc<{ resumed: boolean; resumedAt: string | null }>(
      'email/resumeApiGuard',
      owner,
      { idempotencyKey: randomUUID() },
    );
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.body.resumed).toBe(true);
    expect(resumeRes.body.resumedAt).toBeTruthy();

    const resumedSend = await apiPost(
      '/api/v1/email/send',
      { to: 'resumed@example.com', subject: 'Guard resumed', text: 'Accepted after resume.' },
      { bearer: `Bearer ${fullScopeSecret}`, idempotencyKey: 'guard-resumed-1' },
    );
    expect(resumedSend.status).toBe(202);
  });

  it('supports zero-downtime API key rotation with grace window, request_count telemetry, MFA step-up, and X-RateLimit-* headers (#10876)', async () => {
    const srcCreated = await rpc<{
      apiKey: { id: string; name: string; scopes: string[]; requestCount: number; rotatedFromId: string | null };
      secret: string;
    }>(
      'org/apiKeys/create',
      owner,
      { name: 'Rotation Lifecycle Key', scopes: ['email:read', 'email:send'] },
    );
    expect(srcCreated.status).toBe(200);
    expect(srcCreated.body.apiKey.requestCount).toBe(0);
    expect(srcCreated.body.apiKey.rotatedFromId).toBeNull();
    const oldKeyId = srcCreated.body.apiKey.id;
    const oldSecret = srcCreated.body.secret;

    // Member and viewer cannot rotate keys; MCP actor cannot invoke kernel.api_key.rotate.
    for (const denied of [member, viewer]) {
      const deniedRot = await rpc('org/apiKeys/rotate', denied, {
        apiKeyId: oldKeyId,
        graceWindow: '24h',
      });
      expect(deniedRot.status).toBe(403);
    }
    await expect(
      runtime.execute(
        'kernel.api_key.rotate',
        {
          apiKeyId: oldKeyId,
          keyPrefix: 'ludy_ak_mcpdenied',
          keySha256: 'a'.repeat(64),
          graceWindow: '24h',
          expiresAt: null,
        },
        {
          actor: {
            ...asUser(owner),
            mcp: { grantId: randomUUID(), clientId: 'mcp-test-client', clientName: 'MCP Test', scopes: ['email:write'] },
          },
          orgId: orgA.orgId,
        },
      ),
    ).rejects.toThrow();

    // Stale aal2 MFA is rejected with 403 STEP_UP_REQUIRED.
    const nowS = Math.floor(Date.now() / 1000);
    const staleRot = await rpc(
      'org/apiKeys/rotate',
      owner,
      { apiKeyId: oldKeyId, graceWindow: '24h' },
      orgA.slug,
      { aal: 'aal2', mfaAt: nowS - 600 },
    );
    expect(staleRot.status).toBe(403);

    // Fresh aal2 MFA rotates with 24h grace window.
    const rotated24h = await rpc<{
      apiKey: {
        id: string;
        name: string;
        keyPrefix: string;
        scopes: string[];
        requestCount: number;
        rotatedFromId: string | null;
      };
      previousKey: {
        id: string;
        name: string;
        revokedAt: string | null;
        expiresAt: string | null;
      };
      secret: string;
    }>(
      'org/apiKeys/rotate',
      owner,
      { apiKeyId: oldKeyId, graceWindow: '24h' },
      orgA.slug,
      { aal: 'aal2', mfaAt: nowS },
    );
    expect(rotated24h.status).toBe(200);
    expect(rotated24h.body.secret).toMatch(/^ludy_ak_[A-Za-z0-9_-]{32,64}$/);
    expect(rotated24h.body.secret).not.toBe(oldSecret);
    expect(rotated24h.body.apiKey.keyPrefix).toBe(rotated24h.body.secret.slice(0, 16));
    expect(rotated24h.body.apiKey.name).toBe('Rotation Lifecycle Key');
    expect(rotated24h.body.apiKey.scopes).toEqual(['email:read', 'email:send']);
    expect(rotated24h.body.apiKey.rotatedFromId).toBe(oldKeyId);
    expect(rotated24h.body.apiKey.requestCount).toBe(0);
    expect(rotated24h.body.previousKey.id).toBe(oldKeyId);
    expect(rotated24h.body.previousKey.name).toMatch(/^Rotation Lifecycle Key \(rotated \d{4}-\d{2}-\d{2}\)$/);
    expect(rotated24h.body.previousKey.revokedAt).toBeNull();
    expect(rotated24h.body.previousKey.expiresAt).toBeTruthy();

    const { id: newKeyId } = rotated24h.body.apiKey;
    const nextBearerTok = rotated24h.body.secret;

    // Zero cleartext rotated secret persisted anywhere in Postgres.
    const secretLeaks = await admin(async (c) =>
      Number(
        (
          await c.query<{ n: string }>(
            `SELECT (
               (SELECT count(*) FROM ludy_kernel.api_key WHERE org_id = $1 AND (name LIKE '%' || $2 || '%' OR key_prefix = $2 OR key_sha256 = $2))
               + (SELECT count(*) FROM ludy_kernel.audit_event WHERE org_id = $1 AND detail::text LIKE '%' || $2 || '%')
               + (SELECT count(*) FROM ludy_kernel.outbox_event WHERE org_id = $1 AND payload::text LIKE '%' || $2 || '%')
               + (SELECT count(*) FROM ludy_kernel.idempotency_key WHERE org_id = $1 AND response::text LIKE '%' || $2 || '%')
             )::text AS n`,
            [orgA.orgId, nextBearerTok],
          )
        ).rows[0]!.n,
      ),
    );
    expect(secretLeaks).toBe(0);

    // During 24h grace window, both old and new keys authenticate, emit X-RateLimit-* headers, and increment request_count.
    const oldCall = await apiGet('/api/v1/email/domains', `Bearer ${oldSecret}`, app, '198.51.100.81');
    expect(oldCall.status).toBe(200);
    assertNoStoreHeaders(oldCall);
    const oldLimit = Number(oldCall.headers.get('x-ratelimit-limit'));
    const oldRemaining = Number(oldCall.headers.get('x-ratelimit-remaining'));
    const oldReset = Number(oldCall.headers.get('x-ratelimit-reset'));
    expect(Number.isInteger(oldLimit) && oldLimit > 0).toBe(true);
    expect(Number.isInteger(oldRemaining) && oldRemaining >= 0 && oldRemaining < oldLimit).toBe(true);
    expect(Number.isInteger(oldReset) && oldReset >= Math.floor(Date.now() / 1000)).toBe(true);

    const newCall1 = await apiGet('/api/v1/email/domains', `Bearer ${nextBearerTok}`, app, '198.51.100.82');
    expect(newCall1.status).toBe(200);
    const newRem1 = Number(newCall1.headers.get('x-ratelimit-remaining'));

    const newCall2 = await apiGet('/api/v1/email/domains', `Bearer ${nextBearerTok}`, app, '198.51.100.82');
    expect(newCall2.status).toBe(200);
    const newRem2 = Number(newCall2.headers.get('x-ratelimit-remaining'));
    expect(newRem2).toBe(newRem1 - 1);

    const listedAfterCalls = await rpc<{
      items: Array<{ id: string; requestCount: number; rotatedFromId: string | null }>;
    }>('org/apiKeys/list', owner, {});
    expect(listedAfterCalls.status).toBe(200);
    expect(listedAfterCalls.body.items.find((k) => k.id === oldKeyId)?.requestCount).toBe(1);
    expect(listedAfterCalls.body.items.find((k) => k.id === newKeyId)?.requestCount).toBe(2);
    expect(listedAfterCalls.body.items.find((k) => k.id === newKeyId)?.rotatedFromId).toBe(oldKeyId);

    // Double-rotating the source key while it is still active in its 24h grace window returns 409 API_KEY_ALREADY_ROTATED.
    const doubleRotate = await rpc(
      'org/apiKeys/rotate',
      owner,
      { apiKeyId: oldKeyId, graceWindow: '24h' },
      orgA.slug,
      { aal: 'aal2', mfaAt: nowS },
    );
    expect(doubleRotate.status).toBe(409);

    // Expiring the old grace key rejects old secret with 401 while new secret continues working.
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.api_key SET expires_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, oldKeyId],
      ),
    );
    expect((await apiGet('/api/v1/email/domains', `Bearer ${oldSecret}`, app, '198.51.100.81')).status).toBe(401);
    expect((await apiGet('/api/v1/email/domains', `Bearer ${nextBearerTok}`, app, '198.51.100.82')).status).toBe(200);

    // Immediate rotation revokes the source key at once; rotating an already-revoked key returns 409.
    const rotatedImm = await rpc<{
      apiKey: { id: string; rotatedFromId: string | null };
      previousKey: { id: string; revokedAt: string | null };
      secret: string;
    }>(
      'org/apiKeys/rotate',
      owner,
      { apiKeyId: newKeyId, graceWindow: 'immediate' },
      orgA.slug,
      { aal: 'aal2', mfaAt: nowS },
    );
    expect(rotatedImm.status).toBe(200);
    expect(rotatedImm.body.previousKey.revokedAt).toBeTruthy();
    expect(rotatedImm.body.apiKey.rotatedFromId).toBe(newKeyId);
    expect((await apiGet('/api/v1/email/domains', `Bearer ${nextBearerTok}`, app, '198.51.100.82')).status).toBe(401);
    expect((await apiGet('/api/v1/email/domains', `Bearer ${rotatedImm.body.secret}`, app, '198.51.100.82')).status).toBe(200);

    const rotAlreadyRevoked = await rpc(
      'org/apiKeys/rotate',
      owner,
      { apiKeyId: newKeyId, graceWindow: '24h' },
      orgA.slug,
      { aal: 'aal2', mfaAt: nowS },
    );
    expect(rotAlreadyRevoked.status).toBe(409);
  });

  it('enforces per-key and per-IP rate limits with X-RateLimit-* headers and cleans up rotated api_key + api_daily_usage on org_purge', async () => {
    const k1 = await apiGet(`/api/v1/email/messages/${randomUUID()}`, `Bearer ${readOnlySecret}`, appTightRate, '198.51.100.71');
    expect(k1.status).toBe(404);
    expect(k1.headers.get('x-ratelimit-limit')).toBe('1');
    expect(k1.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(Number(k1.headers.get('x-ratelimit-reset'))).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000));
    const k2 = await apiGet(`/api/v1/email/messages/${randomUUID()}`, `Bearer ${readOnlySecret}`, appTightRate, '198.51.100.71');
    expect(k2.status).toBe(429);
    expect(k2.headers.get('retry-after')).toBeTruthy();
    expect(k2.headers.get('x-ratelimit-limit')).toBe('1');
    expect(k2.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(Number(k2.headers.get('x-ratelimit-reset'))).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000));
    expect(await k2.json()).toMatchObject({ code: 'RATE_LIMITED' });

    const ip1 = await apiGet(`/api/v1/email/messages/${randomUUID()}`, `Bearer ${readOnlySecret}`, appTightIp, '198.51.100.72');
    expect(ip1.status).toBe(404);
    expect(ip1.headers.get('x-ratelimit-limit')).toBe('1');
    expect(ip1.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(Number(ip1.headers.get('x-ratelimit-reset'))).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000));
    const ip2 = await apiGet(`/api/v1/email/messages/${randomUUID()}`, `Bearer ${readOnlySecret}`, appTightIp, '198.51.100.72');
    expect(ip2.status).toBe(429);
    expect(ip2.headers.get('retry-after')).toBeTruthy();
    expect(ip2.headers.get('x-ratelimit-limit')).toBe('1');
    expect(ip2.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(Number(ip2.headers.get('x-ratelimit-reset'))).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000));

    // Verify ludy_kernel.org_purge cleanly deletes an org holding rotated ludy_kernel.api_key and ludy_email.api_daily_usage rows.
    const purgeOrg = await createOrg(runtime, asUser(owner), 'Cong ty Purge Email API');
    const purgeKey = await rpc<{ apiKey: { id: string }; secret: string }>(
      'org/apiKeys/create',
      owner,
      { name: 'Purge Key', scopes: ['email:send'] },
      purgeOrg.slug,
    );
    expect(purgeKey.status).toBe(200);

    const purgeRotated = await rpc<{ apiKey: { id: string }; secret: string }>(
      'org/apiKeys/rotate',
      owner,
      { apiKeyId: purgeKey.body.apiKey.id, graceWindow: '24h' },
      purgeOrg.slug,
    );
    expect(purgeRotated.status).toBe(200);

    const purgeSend = await apiPost(
      '/api/v1/email/send',
      { to: 'purge@example.com', subject: 'Purge usage seed', text: 'Seed daily usage row' },
      { bearer: `Bearer ${purgeRotated.body.secret}`, idempotencyKey: 'purge-seed-1' },
    );
    expect(purgeSend.status).toBe(202);

    const dayMs = 24 * 60 * 60 * 1000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query("UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1", [purgeOrg.orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}'::jsonb)`,
        [
          purgeOrg.orgId,
          new Date(Date.now() - 40 * dayMs),
          owner.userId,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await c.query('COMMIT');
    });

    const purgeLogs: string[] = [];
    const purgeCode = await runOrgPurge(
      { runtime: workerRuntime, minDays: 30, log: (l) => purgeLogs.push(l), error: (l) => purgeLogs.push(l) },
      [purgeOrg.orgId, '--reason', 'Owner offboarded email api v1 test org'],
    );
    expect(purgeCode, purgeLogs.join('\n')).toBe(0);

    const remaining = await admin(async (c) => {
      const keys = Number(
        (await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.api_key WHERE org_id = $1', [purgeOrg.orgId]))
          .rows[0]!.n,
      );
      const usage = Number(
        (
          await c.query<{ n: string }>(
            'SELECT count(*)::text AS n FROM ludy_email.api_daily_usage WHERE org_id = $1',
            [purgeOrg.orgId],
          )
        ).rows[0]!.n,
      );
      return { keys, usage };
    });
    expect(remaining).toEqual({ keys: 0, usage: 0 });
  });
});
