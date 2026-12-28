// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL DB + HTTP relay tests for member_coworker_thread.cached_events (#13553):
//   1. Schema CHECK constraints (array type, <= 200 items, <= 524,288 bytes) and column UPDATE grants.
//   2. Cross-member, owner, cross-org, and system RLS isolation on cached_events.
//   3. kernel.coworker.thread.cache_events append/replace, CAS stale-refresh protection, and zero-PII auditing.
//   4. End-to-end HTTP cold backfill -> instant Postgres cache hit (0 upstream calls) -> write-through turn -> ?fresh=1.
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createExternalAgentHttpClient } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type CoworkerCachedEvent,
  type CoworkerThreadView,
} from '@ludy/kernel';
import { Runtime, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { memberMeter } from '../src/ai-meter.ts';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import {
  FIRST_PARTY_ORG_CONTEXT_CLOSE,
  FIRST_PARTY_ORG_CONTEXT_HEADER,
  FIRST_PARTY_ORG_CONTEXT_OPEN,
} from '../src/coworker-chat-org-context.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { contextToken } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const JWT_SECRET = 'test-only-jwt-secret-for-event-cache-0123456789';
const ISSUER = 'ludy-oauth-event-cache-test';
const suite = ADMIN ? describe : describe.skip;

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

suite('coworker thread Postgres event cache & RLS isolation (#13553)', () => {
  const dbName = `ludy_test_coworker_event_cache_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let appRuntime: Runtime;
  let workerRuntime: Runtime;
  let orgAId = '';
  let orgBId = '';
  let app: ReturnType<typeof createHttpApp>;
  let gatewayPort: ReturnType<typeof createExternalAgentHttpClient>;

  const agentId = randomUUID();
  const grantId = randomUUID();
  const sessionId = `ext-cache-sess-${randomUUID().slice(0, 8)}`;

  let upstreamListEventsCalls = 0;
  let upstreamListEventsPayload: Array<Record<string, unknown>> = [];
  const capturedGatewayPrompts: string[] = [];

  const accounts: Record<'ownerA' | 'memberA' | 'memberB' | 'ownerB', Account> = {
    ownerA: { subject: randomUUID(), email: 'owner-a@event-cache.test', session: randomUUID(), userId: '' },
    memberA: { subject: randomUUID(), email: 'member-a@event-cache.test', session: randomUUID(), userId: '' },
    memberB: { subject: randomUUID(), email: 'member-b@event-cache.test', session: randomUUID(), userId: '' },
    ownerB: { subject: randomUUID(), email: 'owner-b@event-cache.test', session: randomUUID(), userId: '' },
  };

  async function sqlAdmin<T extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await client.query<T>(text, params);
    } finally {
      await client.end();
    }
  }

  async function inUrl<T>(
    url: string,
    setup: (c: pg.Client) => Promise<unknown>,
    fn: (c: pg.Client) => Promise<T>,
  ): Promise<T> {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await client.query('BEGIN');
      await setup(client);
      return await fn(client);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      await client.end();
    }
  }

  const asAppSql = <T>(orgId: string, userId: string, fn: (c: pg.Client) => Promise<T>) =>
    inUrl(
      appUrl,
      (c) => c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]),
      fn,
    );

  const asSystemSql = <T>(orgId: string, fn: (c: pg.Client) => Promise<T>) =>
    inUrl(workerUrl, (c) => c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]), fn);

  const asUser = (userId: string, sessionId = randomUUID()): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId,
  });

  async function tokenFor(account: Pick<Account, 'subject' | 'email' | 'session'>): Promise<string> {
    return new SignJWT({
      role: 'authenticated',
      email: account.email,
      session_id: account.session,
      aal: 'aal1',
      is_anonymous: false,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(account.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(JWT_SECRET));
  }

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : '';

    if (url.endsWith('/v1/apps/oauth/token')) {
      return new Response(JSON.stringify({ access_token: 'gw-cache-token', expires_in: 300 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.endsWith(`/v1/apps/agents/${agentId}/sessions`) && method === 'POST') {
      return new Response(JSON.stringify({ session_id: sessionId, agent_id: agentId, status: 'active' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.endsWith(`/v1/apps/agents/${agentId}/sessions/${sessionId}/messages`) && method === 'POST') {
      const parsed = JSON.parse(body) as {
        text?: string;
        content?: Array<{ type?: string; text?: string }>;
      };
      const textPart =
        typeof parsed.text === 'string'
          ? parsed.text
          : parsed.content?.find((part) => part.type === 'text' && typeof part.text === 'string')?.text;
      if (typeof textPart === 'string') {
        capturedGatewayPrompts.push(textPart);
      }
      const encoder = new TextEncoder();
      const frames = [
        `event: session.status_running\ndata: ${JSON.stringify({ type: 'session.status_running', session_id: sessionId, run_id: 'run-wt' })}\n\n`,
        `event: agent.message\ndata: ${JSON.stringify({ type: 'agent.message', session_id: sessionId, message_id: 'msg-wt-2', role: 'assistant', text: 'Phan hoi ghi truc tiep vao cache', run_id: 'run-wt', usage: { input_tokens: 15, output_tokens: 8 } })}\n\n`,
        `event: session.status_idle\ndata: ${JSON.stringify({ type: 'session.status_idle', session_id: sessionId, run_id: 'run-wt', usage: { input_tokens: 15, output_tokens: 8 } })}\n\n`,
      ];
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const frame of frames) controller.enqueue(encoder.encode(frame));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }

    if (url.includes(`/v1/apps/agents/${agentId}/sessions/${sessionId}/events`) && method === 'GET') {
      upstreamListEventsCalls += 1;
      return new Response(
        JSON.stringify({ events: upstreamListEventsPayload, next_cursor: null }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    return new Response(JSON.stringify({ error: 'unexpected_url' }), { status: 404 });
  };

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    appUrl = login('ludy_app', 'test-app-pw');
    workerUrl = login('ludy_worker', 'test-worker-pw');

    appPool = createPool({ connectionString: appUrl, max: 4 });
    workerPool = createPool({ connectionString: workerUrl, max: 4 });
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    for (const key of ['ownerA', 'memberA', 'memberB', 'ownerB'] as const) {
      const account = accounts[key];
      account.userId = await upsertIdentity(appDb, {
        issuer: ISSUER,
        subject: account.subject,
        email: account.email,
        name: null,
      });
    }

    const registry = {
      commands: kernelCommands,
      queries: kernelQueries({ inboundDomain: null }),
    };

    appRuntime = new Runtime(appDb, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required',
    }).register(registry);

    workerRuntime = new Runtime(workerDb, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required',
    }).register(registry);

    const orgA = await createOrg(appRuntime, asUser(accounts.ownerA.userId), 'Cache Org A');
    orgAId = orgA.orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
      [orgAId, accounts.memberA.userId, accounts.memberB.userId],
    );

    const orgB = await createOrg(appRuntime, asUser(accounts.ownerB.userId), 'Cache Org B');
    orgBId = orgB.orgId;

    await workerRuntime.execute(
      'kernel.coworker.provision.record',
      { outcome: 'provisioned', externalAgentId: agentId, externalGrantId: grantId },
      { actor: { type: 'system', component: 'kernel.coworker_provision' }, orgId: orgAId },
    );

    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    gatewayPort = createExternalAgentHttpClient(
      {
        gatewayUrl: 'https://gateway.example.test',
        clientId: 'ludy-test-client',
        keyId: 'kid-1',
        privateKeyPem,
      },
      { fetch: fakeFetch },
    );

    const baseConfig = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: JWT_SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });

    app = createHttpApp({
      config: baseConfig,
      runtime: appRuntime,
      store: {} as BlobStore,
      authenticate: createAuthenticator(baseConfig, appDb),
      pool: appPool,
      aiEnabled: true,
      aiMeter: (actor) =>
        memberMeter(appRuntime, actor, {
          price: { inputPerMTok: '1.000000', outputPerMTok: '2.000000' },
        }),
      externalAgentChat: gatewayPort,
    });
  }, 300_000);

  afterAll(async () => {
    gatewayPort?.close?.();
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces CHECK constraints, RLS isolation, CAS guard, zero-PII audit, and end-to-end instant cache hits', async () => {
    const memberAToken = await tokenFor(accounts.memberA);
    const memberBToken = await tokenFor(accounts.memberB);

    const createRes = await app.request(`/api/orgs/${orgAId}/coworkers/gm/threads`, {
      method: 'POST',
      headers: { authorization: `Bearer ${memberAToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Instant Cache Thread' }),
    });
    expect(createRes.status).toBe(201);
    const { thread } = (await createRes.json()) as { thread: CoworkerThreadView };

    // 1. CHECK constraints reject non-array, > 200 items, and > 524,288 bytes.
    await expect(
      asAppSql(orgAId, accounts.memberA.userId, (c) =>
        c.query(
          `UPDATE ludy_kernel.member_coworker_thread SET cached_events = '{}'::jsonb WHERE id = $1`,
          [thread.id],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });

    const tooMany = Array.from({ length: 201 }, (_, i) => ({ id: i }));
    await expect(
      asAppSql(orgAId, accounts.memberA.userId, (c) =>
        c.query(
          `UPDATE ludy_kernel.member_coworker_thread SET cached_events = $2::jsonb WHERE id = $1`,
          [thread.id, JSON.stringify(tooMany)],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });

    const oversize = [{ text: 'x'.repeat(530_000) }];
    await expect(
      asAppSql(orgAId, accounts.memberA.userId, (c) =>
        c.query(
          `UPDATE ludy_kernel.member_coworker_thread SET cached_events = $2::jsonb WHERE id = $1`,
          [thread.id, JSON.stringify(oversize)],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });

    // 2. Cold miss on GET /events backfills Postgres cache and strips internal org framing.
    upstreamListEventsCalls = 0;
    upstreamListEventsPayload = [
      {
        type: 'agent.message',
        session_id: sessionId,
        message_id: 'hist-u-1',
        role: 'user',
        text: `Cau hoi ban dau\n\n${FIRST_PARTY_ORG_CONTEXT_OPEN}\n${FIRST_PARTY_ORG_CONTEXT_HEADER}\n<ludy_org_live_data>\n{"cash":"100"}\n</ludy_org_live_data>\n${FIRST_PARTY_ORG_CONTEXT_CLOSE}`,
      },
      {
        type: 'agent.message',
        session_id: sessionId,
        message_id: 'hist-a-1',
        role: 'assistant',
        text: 'Tra loi ban dau tu gateway',
      },
    ];

    const coldRes = await app.request(`/api/orgs/${orgAId}/coworkers/gm/threads/${thread.id}/events`, {
      method: 'GET',
      headers: { authorization: `Bearer ${memberAToken}` },
    });
    expect(coldRes.status).toBe(200);
    const coldJson = (await coldRes.json()) as { events: CoworkerCachedEvent[]; cached?: boolean };
    expect(coldJson.cached).toBeUndefined();
    expect(coldJson.events).toHaveLength(2);
    expect(coldJson.events[0]).toMatchObject({ role: 'user', text: 'Cau hoi ban dau' });
    expect(upstreamListEventsCalls).toBe(1);

    // 3. Second GET /events hits Postgres cache instantaneously with ZERO upstream calls.
    const hitRes = await app.request(`/api/orgs/${orgAId}/coworkers/gm/threads/${thread.id}/events`, {
      method: 'GET',
      headers: { authorization: `Bearer ${memberAToken}` },
    });
    expect(hitRes.status).toBe(200);
    const hitJson = (await hitRes.json()) as { events: CoworkerCachedEvent[]; cached?: boolean };
    expect(hitJson.cached).toBe(true);
    expect(hitJson.events).toHaveLength(2);
    expect(upstreamListEventsCalls).toBe(1);

    // 4. Subsequent POST /messages grounds with first-party live org data and writes through clean user + assistant messages.
    const sendRes = await app.request(`/api/orgs/${orgAId}/coworkers/gm/threads/${thread.id}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${memberAToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Du bao dong tien 30 ngay toi' }),
    });
    expect(sendRes.status).toBe(200);
    await sendRes.text();
    expect(capturedGatewayPrompts[0]).toContain('Du bao dong tien 30 ngay toi');
    expect(capturedGatewayPrompts[0]).toContain('<ludy_org_live_data>');

    // Instant cache hit now contains all 4 messages (2 historical + 2 write-through) with ZERO framing leaked.
    const afterTurnRes = await app.request(`/api/orgs/${orgAId}/coworkers/gm/threads/${thread.id}/events`, {
      method: 'GET',
      headers: { authorization: `Bearer ${memberAToken}` },
    });
    expect(afterTurnRes.status).toBe(200);
    const afterTurnJson = (await afterTurnRes.json()) as { events: CoworkerCachedEvent[]; cached?: boolean };
    expect(afterTurnJson.cached).toBe(true);
    expect(afterTurnJson.events).toHaveLength(4);
    expect(afterTurnJson.events[2]).toMatchObject({ role: 'user', text: 'Du bao dong tien 30 ngay toi' });
    expect(afterTurnJson.events[3]).toMatchObject({ role: 'assistant', text: 'Phan hoi ghi truc tiep vao cache' });
    expect(JSON.stringify(afterTurnJson.events)).not.toContain('ludy_org_live_data');
    expect(upstreamListEventsCalls).toBe(1);

    // 5. CAS guard prevents a stale background refresh from overwriting the newer cached_events.
    const staleOverwrite = await appRuntime.execute<{ saved: boolean; eventCount: number }>(
      'kernel.coworker.thread.cache_events',
      {
        threadId: thread.id,
        mode: 'replace',
        events: [{ type: 'agent.message', sessionId, messageId: 'stale', role: 'assistant', text: 'Stale' }],
        expectedCachedEventsAt: '2020-01-01T00:00:00.000Z',
      },
      { actor: asUser(accounts.memberA.userId), orgId: orgAId },
    );
    expect(staleOverwrite).toEqual({ saved: false, eventCount: 4 });

    // 6. ?fresh=1 forces an upstream sync and updates Postgres cache.
    upstreamListEventsPayload = [
      ...upstreamListEventsPayload,
      { type: 'agent.message', session_id: sessionId, message_id: 'fresh-3', role: 'assistant', text: 'Fresh upstream' },
    ];
    const freshRes = await app.request(`/api/orgs/${orgAId}/coworkers/gm/threads/${thread.id}/events?fresh=1`, {
      method: 'GET',
      headers: { authorization: `Bearer ${memberAToken}` },
    });
    expect(freshRes.status).toBe(200);
    const freshJson = (await freshRes.json()) as { events: CoworkerCachedEvent[]; cached?: boolean };
    expect(freshJson.cached).toBeUndefined();
    expect(freshJson.events).toHaveLength(3);
    expect(upstreamListEventsCalls).toBe(2);

    // 7. Cross-member, cross-org, and system RLS isolation on cached_events.
    await expect(
      appRuntime.execute(
        'kernel.coworker.thread.cache_events',
        {
          threadId: thread.id,
          mode: 'replace',
          events: [{ type: 'agent.message', sessionId, messageId: 'hijack', role: 'assistant', text: 'Hijacked' }],
        },
        { actor: asUser(accounts.memberB.userId), orgId: orgAId },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await expect(
      appRuntime.execute(
        'kernel.coworker.thread.cache_events',
        {
          threadId: thread.id,
          mode: 'replace',
          events: [{ type: 'agent.message', sessionId, messageId: 'hijack', role: 'assistant', text: 'Hijacked' }],
        },
        { actor: asUser(accounts.ownerB.userId), orgId: orgBId },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    const memberBHttp = await app.request(`/api/orgs/${orgAId}/coworkers/gm/threads/${thread.id}/events`, {
      method: 'GET',
      headers: { authorization: `Bearer ${memberBToken}` },
    });
    expect(memberBHttp.status).toBe(404);

    await asAppSql(orgAId, accounts.ownerA.userId, async (c) => {
      const read = await c.query('SELECT cached_events FROM ludy_kernel.member_coworker_thread WHERE id = $1', [
        thread.id,
      ]);
      expect(read.rows).toEqual([]);
      const upd = await c.query(
        `UPDATE ludy_kernel.member_coworker_thread SET cached_events = '[]'::jsonb WHERE id = $1`,
        [thread.id],
      );
      expect(upd.rowCount).toBe(0);
    });

    await asSystemSql(orgAId, async (c) => {
      const read = await c.query('SELECT cached_events FROM ludy_kernel.member_coworker_thread WHERE id = $1', [
        thread.id,
      ]);
      expect(read.rows).toEqual([]);
    });

    // 8. Audit privacy invariant: zero message text appears in audit_event.
    const audits = await sqlAdmin(
      `SELECT command, detail FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'kernel.coworker.thread.cache_events'`,
      [orgAId],
    );
    expect(audits.rows.length).toBeGreaterThanOrEqual(3);
    const serializedAudits = JSON.stringify(audits.rows);
    expect(serializedAudits).not.toContain('Du bao dong tien 30 ngay toi');
    expect(serializedAudits).not.toContain('Phan hoi ghi truc tiep vao cache');
    expect(serializedAudits).not.toContain('Cau hoi ban dau');
  });
});
