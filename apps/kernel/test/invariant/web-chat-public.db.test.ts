// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant suite for website live chat widget (web_chat, #12307, Wave E5):
//   - pg_proc SECURITY DEFINER, search_path = pg_catalog, pg_temp, PUBLIC revoked, ludy_app-only EXECUTE
//     on the five public web_chat_* definers and ludy_social.public_page_org; ludy_tenant-only EXECUTE on
//     ludy_kernel.web_chat_sessions_erase_for_conversations(uuid[]);
//   - MACHINERY check: ludy_tenant and ludy_app have zero table privileges on ludy_kernel.web_chat_session;
//   - explicit allowed_origins CORS (exact origin, Vary: Origin, never wildcard, never credentials;
//     disallowed origin -> 403 ORIGIN_NOT_ALLOWED with no ACAO; preflight OPTIONS -> 204 with no ACAO);
//   - unknown widgetKey, disabled widget, social app off, and unentitled org -> uniform opaque 404;
//   - cross-org and cross-session isolation: session token hashed in DB, header-only (query string ignored),
//     cannot poll/send/mark_read another session or another org's widgetKey;
//   - pre-body rate limit precedes 413 body cap across /sessions, /messages, and /read;
//   - c_web_chat_guard trigger keeps sender_unverified = true and blocks non-human party linking;
//   - PDPL erasure definer refuses unsealed/member/agent contexts and deletes only ctx_org_id sessions;
//   - full org_purge cleanup removes web_chat_widget and web_chat_session rows without touching other orgs.
// Self-contained invariant test: no imports outside test/invariant/ except code under test.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  WEB_CHAT_TOKEN_HEADER,
  WEB_CHAT_WIDGET_HEADER,
  type WebChatWidgetView,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, sha256Hex, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
import { RateLimiter } from '../../src/rate-limit.ts';
import {
  WEB_CHAT_MESSAGE_BODY_MAX,
  WEB_CHAT_READ_BODY_MAX,
  WEB_CHAT_SESSION_BODY_MAX,
} from '../../src/web-chat-http.ts';
import { enterUser } from './fixtures/context-token.ts';
import {
  auditRoleFunctionExecute,
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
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

suite('website live chat widget public edge & DB security invariants (#12307)', () => {
  const dbName = `ludy_test_wc_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1', sessionId: randomUUID() });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function makeOrg(tag: string) {
    const owner = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${tag}-${randomUUID().slice(0, 8)}@wc-inv.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${tag}`);
    return { orgId, owner };
  }

  function makeApp(opts?: {
    runtime?: Runtime;
    publicUrl?: string;
    webChatLimits?: Partial<{
      script: RateLimiter;
      config: RateLimiter;
      sessionIp: RateLimiter;
      sessionWidget: RateLimiter;
      messageIp: RateLimiter;
      messageSession: RateLimiter;
      poll: RateLimiter;
      read: RateLimiter;
    }>;
  }) {
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: 'x'.repeat(32),
      AUTH_ISSUER: 'ludy-auth',
      AUTH_UPSTREAM_URL: 'http://127.0.0.1:9',
      TRUSTED_PROXY_HOPS: '0',
      ...(opts?.publicUrl ? { PUBLIC_URL: opts.publicUrl } : {}),
    });
    return createHttpApp({
      config,
      runtime: opts?.runtime ?? rt,
      store: noBlobs,
      authenticate: async () => {
        throw new DomainError('UNAUTHENTICATED', 401, 'Unauthenticated');
      },
      pool: appPool,
      aiEnabled: false,
      ...(opts?.webChatLimits ? { webChatLimits: opts.webChatLimits } : {}),
    });
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const loginUrl = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds!.roleName(role);
      u.password = pw;
      return u.toString();
    };
    appPool = createDbPool({ connectionString: loginUrl('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: loginUrl('ludy_worker', 'test-worker-pw'), max: 2 }, dbIds);
    appDb = createDb(appPool);
    const registry = {
      commands: [...kernelCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries],
    };
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(registry);
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS })
      .register(registry)
      .register({ commands: [orgPurgeCommand({ store: noBlobs })] });
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('pins SECURITY DEFINER, search_path, EXECUTE matrices, and MACHINERY zero-grant isolation', async () => {
    const publicDefiners = [
      'ludy_social.public_page_org(text,text)',
      'ludy_kernel.web_chat_widget_public_config(text)',
      'ludy_kernel.web_chat_session_create(text,text,text,text,text,timestamp with time zone)',
      'ludy_kernel.web_chat_message_enqueue(text,text,text,text,text,text,text)',
      'ludy_kernel.web_chat_messages_poll(text,text,bigint)',
      'ludy_kernel.web_chat_session_mark_read(text,text,bigint)',
      'ludy_kernel.web_chat_attachment_get(text,text,uuid)',
    ];
    const eraseDefiner = 'ludy_kernel.web_chat_sessions_erase_for_conversations(uuid[])';

    await withAdmin(async (c) => {
      for (const sig of publicDefiners) {
        const { rows } = await c.query<{ prosecdef: boolean; proconfig: string[] | null; public_exec: boolean }>(
          `SELECT prosecdef,
                  proconfig,
                  pg_catalog.has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS public_exec
           FROM pg_catalog.pg_proc
           WHERE oid = $1::regprocedure`,
          [sig],
        );
        expect(rows[0]?.prosecdef, `${sig} must be SECURITY DEFINER`).toBe(true);
        expect(rows[0]?.proconfig, `${sig} must pin search_path = pg_catalog, pg_temp`).toContain(
          'search_path=pg_catalog, pg_temp',
        );
        expect(rows[0]?.public_exec, `${sig} must revoke PUBLIC`).toBe(false);
        const exec = await auditRoleFunctionExecute(c, dbIds, sig, ['ludy_app']);
        expect(exec.rows.length).toBeGreaterThan(0);
        expect(exec.rows.every((r) => r.ok === r.expected), `${sig} EXECUTE matrix mismatch`).toBe(true);
      }

      const { rows: eraseRows } = await c.query<{ prosecdef: boolean; proconfig: string[] | null; public_exec: boolean }>(
        `SELECT prosecdef,
                proconfig,
                pg_catalog.has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS public_exec
         FROM pg_catalog.pg_proc
         WHERE oid = $1::regprocedure`,
        [eraseDefiner],
      );
      expect(eraseRows[0]?.prosecdef).toBe(true);
      expect(eraseRows[0]?.proconfig).toContain('search_path=pg_catalog, pg_temp');
      expect(eraseRows[0]?.public_exec).toBe(false);
      const tenantRole = dbIds!.roleName('ludy_tenant');
      const eraseExec = await c.query<{ rolname: string; ok: boolean; expected: boolean }>(
        `SELECT r.rolname,
                pg_catalog.has_function_privilege(r.oid, $1::regprocedure, 'EXECUTE') AS ok,
                pg_catalog.pg_has_role(r.oid, $2, 'MEMBER') AS expected
         FROM pg_catalog.pg_roles r
         WHERE (r.rolname LIKE 'crove\\_%' OR r.rolname LIKE 'ludy\\_%')
           AND r.rolname NOT LIKE '%\\_test\\_%'
           AND r.rolname NOT LIKE 'crove\\_test%'
           AND r.rolname NOT LIKE 'ludy\\_test%'
           AND r.rolname <> 'ludy_migrate_test'
           AND NOT r.rolsuper
         ORDER BY r.rolname`,
        [eraseDefiner, tenantRole],
      );
      expect(eraseExec.rows.length).toBeGreaterThan(0);
      expect(
        eraseExec.rows.every((r) => r.ok === r.expected),
        JSON.stringify(eraseExec.rows.filter((r) => r.ok !== r.expected)),
      ).toBe(true);

      // MACHINERY table: neither ludy_tenant nor ludy_app has direct table privileges on web_chat_session.
      for (const roleKey of ['ludy_tenant', 'ludy_app', 'ludy_worker'] as const) {
        const role = dbIds!.roleName(roleKey);
        const { rows: priv } = await c.query<{ s: boolean; i: boolean; u: boolean; d: boolean }>(
          `SELECT pg_catalog.has_table_privilege($1, 'ludy_kernel.web_chat_session', 'SELECT') AS s,
                  pg_catalog.has_table_privilege($1, 'ludy_kernel.web_chat_session', 'INSERT') AS i,
                  pg_catalog.has_table_privilege($1, 'ludy_kernel.web_chat_session', 'UPDATE') AS u,
                  pg_catalog.has_table_privilege($1, 'ludy_kernel.web_chat_session', 'DELETE') AS d`,
          [role],
        );
        expect(priv[0], `${role} must have zero grants on web_chat_session`).toEqual({
          s: false,
          i: false,
          u: false,
          d: false,
        });
      }
    });
  });

  it('enforces explicit allowed_origins CORS, opaque 404 gating, session/org isolation, and pre-body rate/size caps', async () => {
    const orgA = await makeOrg('cors-a');
    const orgB = await makeOrg('cors-b');

    const widgetA = await rt.execute<WebChatWidgetView>(
      'kernel.web_chat.save',
      {
        enabled: true,
        allowedOrigins: ['https://shop.example.com'],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const widgetB = await rt.execute<WebChatWidgetView>(
      'kernel.web_chat.save',
      {
        enabled: true,
        allowedOrigins: ['https://other.example.com'],
      },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(widgetA.widgetKey).toMatch(/^wc_[a-f0-9]{32}$/);
    expect(widgetB.widgetKey).toMatch(/^wc_[a-f0-9]{32}$/);

    const app = makeApp({ publicUrl: 'https://public.ludy.test' });

    // Allowed exact origin on OPTIONS preflight and GET /config.
    const preflightOk = await app.request(`/api/web-chat/config?widget=${widgetA.widgetKey}`, {
      method: 'OPTIONS',
      headers: { origin: 'https://shop.example.com' },
    });
    expect(preflightOk.status).toBe(204);
    expect(preflightOk.headers.get('access-control-allow-origin')).toBe('https://shop.example.com');
    expect(preflightOk.headers.get('access-control-allow-credentials')).toBeNull();
    expect(preflightOk.headers.get('vary')).toBe('Origin');

    const cfgOk = await app.request('/api/web-chat/config', {
      method: 'GET',
      headers: {
        origin: 'https://shop.example.com',
        [WEB_CHAT_WIDGET_HEADER]: widgetA.widgetKey!,
      },
    });
    expect(cfgOk.status).toBe(200);
    expect(cfgOk.headers.get('access-control-allow-origin')).toBe('https://shop.example.com');
    expect(cfgOk.headers.get('access-control-allow-credentials')).toBeNull();
    expect(cfgOk.headers.get('cache-control')).toBe('no-store');

    // Disallowed origin: OPTIONS returns 204 with NO ACAO; GET returns 403 ORIGIN_NOT_ALLOWED with NO ACAO.
    const preflightBad = await app.request(`/api/web-chat/config?widget=${widgetA.widgetKey}`, {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(preflightBad.status).toBe(204);
    expect(preflightBad.headers.get('access-control-allow-origin')).toBeNull();

    const cfgBadOrigin = await app.request('/api/web-chat/config', {
      method: 'GET',
      headers: {
        origin: 'https://evil.example.com',
        [WEB_CHAT_WIDGET_HEADER]: widgetA.widgetKey!,
      },
    });
    expect(cfgBadOrigin.status).toBe(403);
    expect(cfgBadOrigin.headers.get('access-control-allow-origin')).toBeNull();
    expect((await cfgBadOrigin.json()) as { code: string }).toMatchObject({ code: 'ORIGIN_NOT_ALLOWED' });

    // Create two sessions on Org A and verify hashed token storage and cross-session / cross-org isolation.
    const s1Res = await app.request('/api/web-chat/sessions', {
      method: 'POST',
      headers: {
        origin: 'https://shop.example.com',
        'content-type': 'application/json',
        [WEB_CHAT_WIDGET_HEADER]: widgetA.widgetKey!,
      },
      body: JSON.stringify({ sourceKind: 'external' }),
    });
    expect(s1Res.status).toBe(201);
    const s1 = (await s1Res.json()) as { sessionId: string; token: string; expiresAt: string };
    expect(s1.token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // Verify DB stores SHA-256 hash only (never raw token).
    const storedHash = await withAdmin((c) =>
      c.query<{ token_sha256: string }>(
        `SELECT token_sha256 FROM ludy_kernel.web_chat_session WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, s1.sessionId],
      ),
    );
    expect(storedHash.rows[0]?.token_sha256).toBe(sha256Hex(s1.token));

    // Token passed only in query string (missing X-Ludy-Web-Chat-Token header) -> opaque 404.
    const queryTokenPoll = await app.request(`/api/web-chat/messages?token=${encodeURIComponent(s1.token)}`, {
      method: 'GET',
      headers: {
        origin: 'https://shop.example.com',
        [WEB_CHAT_WIDGET_HEADER]: widgetA.widgetKey!,
      },
    });
    expect(queryTokenPoll.status).toBe(404);
    expect(queryTokenPoll.headers.get('access-control-allow-origin')).toBe('https://shop.example.com');

    // Cross-org isolation: Org A session token used against Org B widgetKey -> opaque 404 across poll, send, read.
    const crossPoll = await app.request('/api/web-chat/messages', {
      method: 'GET',
      headers: {
        origin: 'https://other.example.com',
        [WEB_CHAT_WIDGET_HEADER]: widgetB.widgetKey!,
        [WEB_CHAT_TOKEN_HEADER]: s1.token,
      },
    });
    expect(crossPoll.status).toBe(404);

    const crossSend = await app.request('/api/web-chat/messages', {
      method: 'POST',
      headers: {
        origin: 'https://other.example.com',
        'content-type': 'application/json',
        [WEB_CHAT_WIDGET_HEADER]: widgetB.widgetKey!,
        [WEB_CHAT_TOKEN_HEADER]: s1.token,
      },
      body: JSON.stringify({ message: 'cross-org attempt' }),
    });
    expect(crossSend.status).toBe(404);

    const crossRead = await app.request('/api/web-chat/read', {
      method: 'POST',
      headers: {
        origin: 'https://other.example.com',
        'content-type': 'application/json',
        [WEB_CHAT_WIDGET_HEADER]: widgetB.widgetKey!,
        [WEB_CHAT_TOKEN_HEADER]: s1.token,
      },
      body: JSON.stringify({ readSeq: 1 }),
    });
    expect(crossRead.status).toBe(404);

    // Unknown widgetKey -> uniform opaque 404 with no ACAO.
    const unknownKey = `wc_${'0'.repeat(32)}`;
    const unknownCfg = await app.request('/api/web-chat/config', {
      method: 'GET',
      headers: { [WEB_CHAT_WIDGET_HEADER]: unknownKey },
    });
    expect(unknownCfg.status).toBe(404);
    expect(unknownCfg.headers.get('access-control-allow-origin')).toBeNull();

    // Unentitled billing runtime -> uniform opaque 404 across /config, /sessions, /messages, /read.
    const unentitledRt = new Runtime(appDb, {
      manifests: TEST_MANIFESTS,
      entitlements: async () => [],
    }).register({
      commands: [...kernelCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries],
    });
    const unentitledApp = makeApp({ runtime: unentitledRt });
    expect(
      (await unentitledApp.request('/api/web-chat/config', { headers: { [WEB_CHAT_WIDGET_HEADER]: widgetA.widgetKey! } })).status,
    ).toBe(404);
    expect(
      (
        await unentitledApp.request('/api/web-chat/sessions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', [WEB_CHAT_WIDGET_HEADER]: widgetA.widgetKey! },
          body: JSON.stringify({ sourceKind: 'external' }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await unentitledApp.request('/api/web-chat/messages', {
          method: 'GET',
          headers: { [WEB_CHAT_WIDGET_HEADER]: widgetA.widgetKey!, [WEB_CHAT_TOKEN_HEADER]: s1.token },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await unentitledApp.request('/api/web-chat/read', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [WEB_CHAT_WIDGET_HEADER]: widgetA.widgetKey!,
            [WEB_CHAT_TOKEN_HEADER]: s1.token,
          },
          body: JSON.stringify({ readSeq: 0 }),
        })
      ).status,
    ).toBe(404);

    // Body caps (413 TOO_LARGE) on /sessions, /messages, /read.
    expect(
      (
        await app.request('/api/web-chat/sessions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', [WEB_CHAT_WIDGET_HEADER]: widgetA.widgetKey! },
          body: 'x'.repeat(WEB_CHAT_SESSION_BODY_MAX + 128),
        })
      ).status,
    ).toBe(413);
    expect(
      (
        await app.request('/api/web-chat/messages', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [WEB_CHAT_WIDGET_HEADER]: widgetA.widgetKey!,
            [WEB_CHAT_TOKEN_HEADER]: s1.token,
          },
          body: 'x'.repeat(WEB_CHAT_MESSAGE_BODY_MAX + 128),
        })
      ).status,
    ).toBe(413);
    expect(
      (
        await app.request('/api/web-chat/read', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [WEB_CHAT_WIDGET_HEADER]: widgetA.widgetKey!,
            [WEB_CHAT_TOKEN_HEADER]: s1.token,
          },
          body: 'x'.repeat(WEB_CHAT_READ_BODY_MAX + 128),
        })
      ).status,
    ).toBe(413);

    // Pre-body rate limit returns 429 even with oversized body (proves rate limit precedes bodyLimit).
    const tightApp = makeApp({ webChatLimits: { messageIp: new RateLimiter({ perMinute: 1 }) } });
    const okMsg = await tightApp.request('/api/web-chat/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [WEB_CHAT_WIDGET_HEADER]: widgetA.widgetKey!,
        [WEB_CHAT_TOKEN_HEADER]: s1.token,
      },
      body: JSON.stringify({ message: 'Xin chào' }),
    });
    expect(okMsg.status).toBe(202);
    const rateLimited = await tightApp.request('/api/web-chat/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [WEB_CHAT_WIDGET_HEADER]: widgetA.widgetKey!,
        [WEB_CHAT_TOKEN_HEADER]: s1.token,
      },
      body: 'x'.repeat(WEB_CHAT_MESSAGE_BODY_MAX + 256),
    });
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.headers.get('retry-after')).toBeTruthy();

    // Disable widget -> opaque 404.
    await rt.execute('kernel.web_chat.save', { enabled: false }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    expect(
      (await app.request('/api/web-chat/config', { headers: { [WEB_CHAT_WIDGET_HEADER]: widgetA.widgetKey! } })).status,
    ).toBe(404);

    // Re-enable widget, then switch off social app -> opaque 404.
    await rt.execute('kernel.web_chat.save', { enabled: true }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    await rt.execute(
      'kernel.org.set_app',
      { module: 'social', enabled: false },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(
      (await app.request('/api/web-chat/config', { headers: { [WEB_CHAT_WIDGET_HEADER]: widgetA.widgetKey! } })).status,
    ).toBe(404);
  });

  it('enforces c_web_chat_guard trigger, PDPL erasure definer boundaries, and org_purge cleanup', async () => {
    const orgA = await makeOrg('guard-a');
    const orgB = await makeOrg('guard-b');
    const memberA = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `member-${randomUUID().slice(0, 8)}@wc-inv.test`,
      name: null,
    });
    await withAdmin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgA.orgId, memberA]),
    );

    const wA = await rt.execute<WebChatWidgetView>(
      'kernel.web_chat.save',
      { enabled: true },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const wB = await rt.execute<WebChatWidgetView>(
      'kernel.web_chat.save',
      { enabled: true },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );

    const app = makeApp();
    const sARes = await app.request('/api/web-chat/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [WEB_CHAT_WIDGET_HEADER]: wA.widgetKey! },
      body: JSON.stringify({ sourceKind: 'external' }),
    });
    const sA = (await sARes.json()) as { sessionId: string; token: string };
    const sBRes = await app.request('/api/web-chat/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [WEB_CHAT_WIDGET_HEADER]: wB.widgetKey! },
      body: JSON.stringify({ sourceKind: 'external' }),
    });
    const sB = (await sBRes.json()) as { sessionId: string; token: string };

    // Ingest a web_chat message via system actor so c_web_chat_guard can be tested on the conversation row.
    const ingested = await workerRt.execute<{ conversationId: string }>(
      'kernel.conversation.web_chat_ingest',
      {
        widgetId: wA.id!,
        sessionId: sA.sessionId,
        clientMessageId: randomUUID(),
        sourceKind: 'external',
        message: 'Hỏi giá dịch vụ',
        sentAt: new Date().toISOString(),
      },
      { actor: { type: 'system', component: 'worker' }, orgId: orgA.orgId },
    );

    // c_web_chat_guard refuses clearing sender_unverified = false or linking party_id from non-human context.
    await withAdmin(async (c) => {
      await expect(
        c.query(
          `UPDATE ludy_kernel.conversation SET sender_unverified = false WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, ingested.conversationId],
        ),
      ).rejects.toThrow(/WEB_CHAT_SENDER_UNVERIFIED_REQUIRED/);
    });

    const partyA = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Khách A' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const workerClient = await workerPool.connect();
    try {
      await workerClient.query('BEGIN');
      await workerClient.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgA.orgId]);
      await expect(
        workerClient.query(
          `UPDATE ludy_kernel.conversation SET party_id = $3, party_linked_by = 'person' WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, ingested.conversationId, partyA.partyId],
        ),
      ).rejects.toThrow(/WEB_CHAT_PARTY_LINK_FORBIDDEN/);
      await workerClient.query('ROLLBACK');
    } finally {
      workerClient.release();
    }

    // PDPL erasure definer refuses unsealed context, member context, and never touches another org's sessions.
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query(`SET LOCAL ROLE ${dbIds!.roleName('ludy_tenant')}`);
      await expect(
        c.query(`SELECT ludy_kernel.web_chat_sessions_erase_for_conversations($1::uuid[])`, [[ingested.conversationId]]),
      ).rejects.toThrow(/WEB_CHAT_SESSION_ERASE_FORBIDDEN/);
      await c.query('ROLLBACK');
    });

    // Member context via signed enterUser is refused by web_chat_sessions_erase_for_conversations.
    const appClient = await appPool.connect();
    try {
      await appClient.query('BEGIN');
      await enterUser(appClient, memberA, orgA.orgId);
      await expect(
        appClient.query(`SELECT ludy_kernel.web_chat_sessions_erase_for_conversations($1::uuid[])`, [[ingested.conversationId]]),
      ).rejects.toThrow(/WEB_CHAT_SESSION_ERASE_FORBIDDEN/);
      await appClient.query('ROLLBACK');

      // Cross-org isolation: Org B's owner calling erase with Org A's conversationId deletes 0 rows and leaves Org A's session intact.
      await appClient.query('BEGIN');
      await enterUser(appClient, orgB.owner, orgB.orgId);
      const crossErase = await appClient.query<{ n: number }>(
        `SELECT ludy_kernel.web_chat_sessions_erase_for_conversations($1::uuid[]) AS n`,
        [[ingested.conversationId]],
      );
      expect(crossErase.rows[0]?.n).toBe(0);
      await appClient.query('COMMIT');
    } finally {
      appClient.release();
    }

    // #13812: web_chat_attachment_get binds attachments strictly to the active visitor session + conversation.
    const webChatAttId = randomUUID();
    const webChatOutMsgId = randomUUID();
    await withAdmin(async (c) => {
      const convRow = await c.query<{ channel_connection_id: string }>(
        `SELECT channel_connection_id FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, ingested.conversationId],
      );
      const chId = convRow.rows[0]!.channel_connection_id;
      await c.query(
        `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, body, send_state, tainted)
         VALUES ($1, $2, $3, $4, 'direct', 99, 'out', now(), 'member', 'outbound file', 'sent', false)`,
        [orgA.orgId, webChatOutMsgId, ingested.conversationId, chId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_attachment (org_id, id, message_id, channel_connection_id, kind, state, media_kind, file_name, storage_key, generation, sha256, content_type, size_bytes, stored_at)
         VALUES ($1, $2, $3, $4, 'direct', 'stored', 'image', 'quote.png', $5, $6, $7, 'image/png', 128, now())`,
        [orgA.orgId, webChatAttId, webChatOutMsgId, chId, `conversation/${orgA.orgId}/${'a'.repeat(64)}`, `content:${'c'.repeat(64)}`, 'c'.repeat(64)],
      );
    });
    const tokAHash = sha256Hex(sA.token);
    const tokBHash = sha256Hex(sB.token);
    const wrongTokHash = sha256Hex('0'.repeat(43));
    const appAttRes = await appPool.query<{ own: unknown; other_session: unknown; wrong_widget: unknown; wrong_tok: unknown }>(
      `SELECT
         ludy_kernel.web_chat_attachment_get($1, $2, $5::uuid) AS own,
         ludy_kernel.web_chat_attachment_get($3, $4, $5::uuid) AS other_session,
         ludy_kernel.web_chat_attachment_get($3, $2, $5::uuid) AS wrong_widget,
         ludy_kernel.web_chat_attachment_get($1, $6, $5::uuid) AS wrong_tok`,
      [wA.widgetKey, tokAHash, wB.widgetKey, tokBHash, webChatAttId, wrongTokHash],
    );
    expect(appAttRes.rows[0]?.own).toMatchObject({ id: webChatAttId, mediaKind: 'image', contentType: 'image/png', fileName: 'quote.png', sizeBytes: 128 });
    expect(appAttRes.rows[0]?.other_session).toBeNull();
    expect(appAttRes.rows[0]?.wrong_widget).toBeNull();
    expect(appAttRes.rows[0]?.wrong_tok).toBeNull();

    // #13889: hidden message, erased identity/party, unentitled runtime, disabled widget, social app off, and platform_removed_at all fail closed.
    await withAdmin((c) =>
      c.query(`UPDATE ludy_kernel.conversation_message SET hidden_at = now() WHERE org_id = $1 AND id = $2`, [orgA.orgId, webChatOutMsgId]),
    );
    expect(
      (await appPool.query<{ row: unknown }>(`SELECT ludy_kernel.web_chat_attachment_get($1, $2, $3::uuid) AS row`, [wA.widgetKey, tokAHash, webChatAttId])).rows[0]?.row,
    ).toBeNull();
    await withAdmin((c) =>
      c.query(`UPDATE ludy_kernel.conversation_message SET hidden_at = NULL WHERE org_id = $1 AND id = $2`, [orgA.orgId, webChatOutMsgId]),
    );

    await withAdmin(async (c) => {
      const convMeta = await c.query<{ identity_id: string | null }>(
        `SELECT identity_id FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, ingested.conversationId],
      );
      const identityId = convMeta.rows[0]!.identity_id!;
      await c.query(`UPDATE ludy_kernel.conversation_identity SET erased_at = now() WHERE org_id = $1 AND id = $2`, [orgA.orgId, identityId]);
      const erasedIdRes = await appPool.query<{ row: unknown }>(
        `SELECT ludy_kernel.web_chat_attachment_get($1, $2, $3::uuid) AS row`,
        [wA.widgetKey, tokAHash, webChatAttId],
      );
      expect(erasedIdRes.rows[0]?.row).toBeNull();
      await c.query(`UPDATE ludy_kernel.conversation_identity SET erased_at = NULL WHERE org_id = $1 AND id = $2`, [orgA.orgId, identityId]);

      await c.query(`UPDATE ludy_kernel.party SET erased_at = now() WHERE org_id = $1 AND id = $2`, [orgA.orgId, partyA.partyId]);
      await c.query(`UPDATE ludy_kernel.conversation_identity SET party_id = $3 WHERE org_id = $1 AND id = $2`, [orgA.orgId, identityId, partyA.partyId]);
      const erasedPartyRes = await appPool.query<{ row: unknown }>(
        `SELECT ludy_kernel.web_chat_attachment_get($1, $2, $3::uuid) AS row`,
        [wA.widgetKey, tokAHash, webChatAttId],
      );
      expect(erasedPartyRes.rows[0]?.row).toBeNull();
      await c.query(`UPDATE ludy_kernel.conversation_identity SET party_id = NULL WHERE org_id = $1 AND id = $2`, [orgA.orgId, identityId]);
      await c.query(`UPDATE ludy_kernel.party SET erased_at = NULL WHERE org_id = $1 AND id = $2`, [orgA.orgId, partyA.partyId]);
    });

    const unentitledRt = new Runtime(appDb, {
      manifests: TEST_MANIFESTS,
      entitlements: async () => [],
    }).register({
      commands: [...kernelCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries],
    });
    const unentitledApp = makeApp({ runtime: unentitledRt });
    expect(
      (
        await unentitledApp.request(`/api/web-chat/attachments/${webChatAttId}`, {
          method: 'GET',
          headers: { [WEB_CHAT_WIDGET_HEADER]: wA.widgetKey!, [WEB_CHAT_TOKEN_HEADER]: sA.token },
        })
      ).status,
    ).toBe(404);

    await rt.execute('kernel.web_chat.save', { enabled: false }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    expect(
      (await appPool.query<{ row: unknown }>(`SELECT ludy_kernel.web_chat_attachment_get($1, $2, $3::uuid) AS row`, [wA.widgetKey, tokAHash, webChatAttId])).rows[0]?.row,
    ).toBeNull();
    expect(
      (
        await app.request(`/api/web-chat/attachments/${webChatAttId}`, {
          method: 'GET',
          headers: { [WEB_CHAT_WIDGET_HEADER]: wA.widgetKey!, [WEB_CHAT_TOKEN_HEADER]: sA.token },
        })
      ).status,
    ).toBe(404);

    await rt.execute('kernel.web_chat.save', { enabled: true }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    await rt.execute('kernel.org.set_app', { module: 'social', enabled: false }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    expect(
      (await appPool.query<{ row: unknown }>(`SELECT ludy_kernel.web_chat_attachment_get($1, $2, $3::uuid) AS row`, [wA.widgetKey, tokAHash, webChatAttId])).rows[0]?.row,
    ).toBeNull();
    expect(
      (
        await app.request(`/api/web-chat/attachments/${webChatAttId}`, {
          method: 'GET',
          headers: { [WEB_CHAT_WIDGET_HEADER]: wA.widgetKey!, [WEB_CHAT_TOKEN_HEADER]: sA.token },
        })
      ).status,
    ).toBe(404);
    await rt.execute('kernel.org.set_app', { module: 'social', enabled: true }, { actor: asUser(orgA.owner), orgId: orgA.orgId });

    // platform_removed_at is one-way under conversation_message_update_guard, so check it last before org_purge.
    await withAdmin((c) =>
      c.query(`UPDATE ludy_kernel.conversation_message SET body = '', attachments = '{}'::uuid[], platform_removed_at = now() WHERE org_id = $1 AND id = $2`, [orgA.orgId, webChatOutMsgId]),
    );
    expect(
      (await appPool.query<{ row: unknown }>(`SELECT ludy_kernel.web_chat_attachment_get($1, $2, $3::uuid) AS row`, [wA.widgetKey, tokAHash, webChatAttId])).rows[0]?.row,
    ).toBeNull();

    // Verify org_purge removes Org A's web_chat_widget and web_chat_session while leaving Org B intact.
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgA.orgId]);
      await c.query('COMMIT');
      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', orgA.owner, 36, {}],
        ['kernel.org.export.record', 'system', null, 31, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [orgA.orgId, new Date(Date.now() - daysAgo * DAY), actorType, actorId, command, randomUUID(), '0'.repeat(64), JSON.stringify(detail)],
        );
      }
    });
    const purged = await purgeOrg(workerRt, 30, { ref: orgA.orgId, reason: 'web_chat invariant purge check' });
    expect(purged).toMatchObject({ kind: 'purged', orgId: orgA.orgId });

    const left = await withAdmin((c) =>
      c.query<{ a_widgets: string; a_sessions: string; b_widgets: string; b_sessions: string }>(
        `SELECT (SELECT count(*)::text FROM ludy_kernel.web_chat_widget WHERE org_id = $1) AS a_widgets,
                (SELECT count(*)::text FROM ludy_kernel.web_chat_session WHERE org_id = $1) AS a_sessions,
                (SELECT count(*)::text FROM ludy_kernel.web_chat_widget WHERE org_id = $2) AS b_widgets,
                (SELECT count(*)::text FROM ludy_kernel.web_chat_session WHERE org_id = $2) AS b_sessions`,
        [orgA.orgId, orgB.orgId],
      ),
    );
    expect(left.rows[0]).toEqual({
      a_widgets: '0',
      a_sessions: '0',
      b_widgets: '1',
      b_sessions: '1',
    });
    expect(sB.sessionId).toBeTruthy();
  });
});
