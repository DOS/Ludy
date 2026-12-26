// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (#5682, Refs #5673): authenticated coworker chat relay, server-side OAuth (issuer, subject)
// binding, cross-member thread isolation, all 4 kill-switch scopes, AI budget exhaustion fail-closed checks,
// off-by-default behavior when AGENT_GATEWAY_URL is unset, admin-only entitlement RBAC, and zero R2/R3 bypass.
// Keep this directory self-contained: no imports from outside test/invariant/ besides package/app code under test.
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createExternalAgentHttpClient } from '@ludy/agent';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  coworkerChatCommands,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type CoworkerThreadView,
} from '@ludy/kernel';
import { Runtime, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { memberMeter } from '../../src/ai-meter.ts';
import { createAuthenticator, type AuthUser } from '../../src/auth.ts';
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
const JWT_SECRET = 'test-only-jwt-secret-for-coworker-chat-0123456789';
const ISSUER = 'ludy-oauth-test';

const suite = ADMIN ? describe : describe.skip;

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

interface RecordedFetchCall {
  url: string;
  method: string;
  body: string;
}

suite('coworker chat relay security invariants (#5682)', () => {
  const dbName = `ludy_test_coworker_relay_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let db: Db;
  let runtime: Runtime;
  let orgId = '';
  let app: ReturnType<typeof createHttpApp>;
  let unconfiguredApp: ReturnType<typeof createHttpApp>;
  let unverifiedSubjectApp: ReturnType<typeof createHttpApp>;
  let gatewayPort: ReturnType<typeof createExternalAgentHttpClient>;

  const recordedCalls: RecordedFetchCall[] = [];
  const tokenMembers: string[] = [];
  const externalAgentId = randomUUID();
  const externalGrantId = randomUUID();
  const externalSessionId = `ext-sess-${randomUUID().slice(0, 8)}`;

  const accounts: Record<'owner' | 'memberA' | 'memberB' | 'viewer', Account> = {
    owner: { subject: randomUUID(), email: 'owner@coworker-relay.test', session: randomUUID(), userId: '' },
    memberA: { subject: randomUUID(), email: 'member-a@coworker-relay.test', session: randomUUID(), userId: '' },
    memberB: { subject: randomUUID(), email: 'member-b@coworker-relay.test', session: randomUUID(), userId: '' },
    viewer: { subject: randomUUID(), email: 'viewer@coworker-relay.test', session: randomUUID(), userId: '' },
  };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const sqlAdmin = (text: string, params: unknown[] = []) => admin((c) => c.query(text, params));
  const asUser = (userId: string, sessionId = randomUUID()): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId,
  });

  async function tokenFor(
    account: Pick<Account, 'subject' | 'email' | 'session'>,
    options: { mfaAgeS?: number } = {},
  ): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const mfa =
      options.mfaAgeS === undefined
        ? {}
        : { aal: 'aal2', amr: [{ method: 'totp', timestamp: now - options.mfaAgeS }] };
    return new SignJWT({
      role: 'authenticated',
      email: account.email,
      session_id: account.session,
      aal: 'aal1',
      is_anonymous: false,
      ...mfa,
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
    recordedCalls.push({ url, method, body });

    if (url.endsWith('/v1/apps/oauth/token')) {
      const form = new URLSearchParams(body);
      const member = form.get('member');
      if (member !== null) tokenMembers.push(member);
      return new Response(JSON.stringify({ access_token: 'gw-test-token', expires_in: 300 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.endsWith(`/v1/apps/agents/${externalAgentId}/sessions`) && method === 'POST') {
      return new Response(
        JSON.stringify({ session_id: externalSessionId, agent_id: externalAgentId, status: 'active' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (url.endsWith(`/v1/apps/agents/${externalAgentId}/sessions/${externalSessionId}/messages`) && method === 'POST') {
      const encoder = new TextEncoder();
      const frames = [
        `event: session.status_running\ndata: ${JSON.stringify({ type: 'session.status_running', session_id: externalSessionId, run_id: 'run-1' })}\n\n`,
        `event: agent.message_delta\ndata: ${JSON.stringify({ type: 'agent.message_delta', session_id: externalSessionId, delta: 'Xin \u202Echào ', run_id: 'run-1' })}\n\n`,
        `event: agent.message\ndata: ${JSON.stringify({ type: 'agent.message', session_id: externalSessionId, message_id: 'msg-1', role: 'assistant', text: 'Xin \u202Echào bạn', run_id: 'run-1', usage: { input_tokens: 120, output_tokens: 45 } })}\n\n`,
        `event: session.status_idle\ndata: ${JSON.stringify({ type: 'session.status_idle', session_id: externalSessionId, run_id: 'run-1', usage: { input_tokens: 120, output_tokens: 45 } })}\n\n`,
      ];
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const frame of frames) controller.enqueue(encoder.encode(frame));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }

    if (url.includes(`/v1/apps/agents/${externalAgentId}/sessions/${externalSessionId}/events`) && method === 'GET') {
      return new Response(
        JSON.stringify({
          events: [
            {
              type: 'agent.message',
              session_id: externalSessionId,
              message_id: 'msg-1',
              role: 'assistant',
              text: 'Xin \u202Echào bạn',
            },
          ],
          next_cursor: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (url.endsWith(`/v1/apps/agents/${externalAgentId}/sessions/${externalSessionId}/interrupt`) && method === 'POST') {
      return new Response(
        JSON.stringify({ session_id: externalSessionId, interrupted: true, run_id: 'run-1' }),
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const appDbUrlObj = new URL(adminUrl);
    appDbUrlObj.username = dbIds.roleName('ludy_app');
    appDbUrlObj.password = 'test-app-pw';
    appUrl = appDbUrlObj.toString();

    pool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds);
    db = createDb(pool);

    for (const key of ['owner', 'memberA', 'memberB', 'viewer'] as const) {
      const account = accounts[key];
      account.userId = await upsertIdentity(db, {
        issuer: ISSUER,
        subject: account.subject,
        email: account.email,
        name: null,
      });
    }

    runtime = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required',
    }).register({
      commands: kernelCommands,
      queries: kernelQueries({ inboundDomain: null }),
    });

    const created = await createOrg(runtime, asUser(accounts.owner.userId), 'Coworker Relay Org');
    orgId = created.orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, accounts.memberA.userId, accounts.memberB.userId, accounts.viewer.userId],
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

    const authenticate = createAuthenticator(baseConfig, db);
    const aiMeter = (actor: UserActor) =>
      memberMeter(runtime, actor, {
        price: { inputPerMTok: '1.000000', outputPerMTok: '2.000000' },
      });

    app = createHttpApp({
      config: baseConfig,
      runtime,
      store: {} as BlobStore,
      authenticate,
      pool,
      aiEnabled: true,
      aiMeter,
      externalAgentChat: gatewayPort,
    });

    unconfiguredApp = createHttpApp({
      config: baseConfig,
      runtime,
      store: {} as BlobStore,
      authenticate,
      pool,
      aiEnabled: false,
      aiMeter,
    });

    const unverifiedAuthenticate = async (): Promise<AuthUser> => ({
      userId: accounts.memberA.userId,
      email: accounts.memberA.email,
      name: null,
      aal: 'aal1',
      sessionId: accounts.memberA.session,
      mfaAt: null,
    });
    unverifiedSubjectApp = createHttpApp({
      config: baseConfig,
      runtime,
      store: {} as BlobStore,
      authenticate: unverifiedAuthenticate,
      pool,
      aiEnabled: true,
      aiMeter,
      externalAgentChat: gatewayPort,
    });
  });

  beforeEach(() => {
    recordedCalls.length = 0;
    tokenMembers.length = 0;
  });

  afterAll(async () => {
    gatewayPort?.close?.();
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('refuses non-admin member on kernel.coworker.entitlement.set and activates via owner', async () => {
    const memberToken = await tokenFor(accounts.memberA);
    const memberPut = await app.request(`/api/orgs/${orgId}/coworkers/gm`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${memberToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        status: 'active',
        externalAgentId,
        externalGrantId,
      }),
    });
    expect(memberPut.status).toBe(403);

    await expect(
      runtime.execute(
        'kernel.coworker.entitlement.set',
        { coworkerKey: 'gm', status: 'active', externalAgentId, externalGrantId },
        { actor: asUser(accounts.memberA.userId), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const ownerToken = await tokenFor(accounts.owner);
    const ownerPut = await app.request(`/api/orgs/${orgId}/coworkers/gm`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        status: 'active',
        externalAgentId,
        externalGrantId,
      }),
    });
    expect(ownerPut.status).toBe(200);
    const putJson = (await ownerPut.json()) as { entitlement: { coworkerKey: string; status: string } };
    expect(putJson.entitlement).toMatchObject({ coworkerKey: 'gm', status: 'active' });
  });

  it('binds server-derived OAuth subject, ignores forged body claims, and enforces cross-member isolation', async () => {
    const memberAToken = await tokenFor(accounts.memberA);
    const memberBToken = await tokenFor(accounts.memberB);
    const viewerToken = await tokenFor(accounts.viewer);

    // 1. Viewer without vy.use is refused with zero upstream calls.
    const viewerCreate = await app.request(`/api/orgs/${orgId}/coworkers/gm/threads`, {
      method: 'POST',
      headers: { authorization: `Bearer ${viewerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Viewer attempt' }),
    });
    expect(viewerCreate.status).toBe(403);
    expect(await viewerCreate.json()).toMatchObject({ code: 'VY_NOT_ALLOWED' });
    expect(recordedCalls).toEqual([]);

    // 2. Unverified member (missing OAuth issuer/subject) fails closed with zero upstream calls.
    const unverifiedCreate = await unverifiedSubjectApp.request(`/api/orgs/${orgId}/coworkers/gm/threads`, {
      method: 'POST',
      headers: { authorization: 'Bearer ignored', 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Unverified', subject: accounts.memberA.subject, memberId: accounts.memberA.subject }),
    });
    expect(unverifiedCreate.status).toBe(403);
    expect(await unverifiedCreate.json()).toMatchObject({ code: 'OAUTH_IDENTITY_REQUIRED' });
    expect(recordedCalls).toEqual([]);

    // 3. Member A creates a thread while sending forged subject/memberId/orgRef in body:
    //    server must ignore forged fields, bind Member A's verified subject, and strip stealth controls from title.
    const createRes = await app.request(`/api/orgs/${orgId}/coworkers/gm/threads`, {
      method: 'POST',
      headers: { authorization: `Bearer ${memberAToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Chào \u202EVy',
        subject: 'forged-victim-subject',
        memberId: 'forged-victim-member',
        member: 'forged-member',
        orgRef: 'forged-org',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { thread: CoworkerThreadView };
    expect(created.thread.title).toBe('Chào Vy');
    expect(tokenMembers).toEqual([accounts.memberA.subject]);

    // 4. Member A sends a message turn and receives sanitized SSE events; usage is recorded in org_usage.
    recordedCalls.length = 0;
    const msgRes = await app.request(`/api/orgs/${orgId}/coworkers/gm/threads/${created.thread.id}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${memberAToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Secret prompt text never audited',
        subject: 'forged-victim-subject',
        memberId: 'forged-victim-member',
      }),
    });
    expect(msgRes.status).toBe(200);
    expect(msgRes.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(msgRes.headers.get('cache-control')).toBe('no-store');
    expect(msgRes.headers.get('x-accel-buffering')).toBe('no');
    const sseText = await msgRes.text();
    expect(sseText).toContain('event: session.status_running');
    expect(sseText).toContain('event: agent.message_delta');
    expect(sseText).toContain('event: agent.message');
    expect(sseText).toContain('event: session.status_idle');
    expect(sseText).not.toContain('\u202E');
    expect(tokenMembers.every((m) => m === accounts.memberA.subject)).toBe(true);

    const audits = await sqlAdmin(
      `SELECT command, detail FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command LIKE 'kernel.coworker.%'
       ORDER BY occurred_at`,
      [orgId],
    );
    expect(JSON.stringify(audits.rows)).not.toContain('Secret prompt text never audited');
    expect(JSON.stringify(audits.rows)).not.toContain('Chào Vy');

    const usage = await sqlAdmin(
      `SELECT feature, input_tokens, output_tokens FROM ludy_kernel.org_usage
       WHERE org_id = $1 AND feature = 'kernel.coworker_chat'`,
      [orgId],
    );
    expect(usage.rows).toEqual([{ feature: 'kernel.coworker_chat', input_tokens: 120, output_tokens: 45 }]);

    // 5. Member B cannot list, stream, read events, or interrupt Member A's thread (zero upstream calls).
    recordedCalls.length = 0;
    const listB = await app.request(`/api/orgs/${orgId}/coworkers/gm/threads`, {
      method: 'GET',
      headers: { authorization: `Bearer ${memberBToken}` },
    });
    expect(listB.status).toBe(200);
    expect(await listB.json()).toEqual({ threads: [] });

    for (const [method, path, body] of [
      ['POST', `/api/orgs/${orgId}/coworkers/gm/threads/${created.thread.id}/messages`, JSON.stringify({ text: 'hijack' })],
      ['GET', `/api/orgs/${orgId}/coworkers/gm/threads/${created.thread.id}/events`, undefined],
      ['POST', `/api/orgs/${orgId}/coworkers/gm/threads/${created.thread.id}/interrupt`, JSON.stringify({})],
    ] as const) {
      const res = await app.request(path, {
        method,
        headers: {
          authorization: `Bearer ${memberBToken}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    expect(recordedCalls).toEqual([]);

    // 6. Member A can read events and interrupt their own thread.
    const eventsA = await app.request(`/api/orgs/${orgId}/coworkers/gm/threads/${created.thread.id}/events`, {
      method: 'GET',
      headers: { authorization: `Bearer ${memberAToken}` },
    });
    expect(eventsA.status).toBe(200);
    const eventsJson = (await eventsA.json()) as { events: Array<{ text?: string }> };
    expect(eventsJson.events[0]?.text).toBe('Xin chào bạn');

    const interruptA = await app.request(`/api/orgs/${orgId}/coworkers/gm/threads/${created.thread.id}/interrupt`, {
      method: 'POST',
      headers: { authorization: `Bearer ${memberAToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ runId: 'run-1' }),
    });
    expect(interruptA.status).toBe(200);
    expect(await interruptA.json()).toMatchObject({ sessionId: externalSessionId, interrupted: true });
  });

  it('fails closed with zero upstream calls on all 4 kill-switch scopes and AI budget exhaustion', async () => {
    const memberAToken = await tokenFor(accounts.memberA);
    const listRes = await app.request(`/api/orgs/${orgId}/coworkers/gm/threads`, {
      method: 'GET',
      headers: { authorization: `Bearer ${memberAToken}` },
    });
    const { threads } = (await listRes.json()) as { threads: CoworkerThreadView[] };
    const threadId = threads[0]?.id;
    expect(threadId).toBeTruthy();

    const assertBlocked = async (expectedStatus: number, expectedCode: string) => {
      recordedCalls.length = 0;
      const createRes = await app.request(`/api/orgs/${orgId}/coworkers/gm/threads`, {
        method: 'POST',
        headers: { authorization: `Bearer ${memberAToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Blocked' }),
      });
      expect(createRes.status).toBe(expectedStatus);
      expect(await createRes.json()).toMatchObject({ code: expectedCode });

      const msgRes = await app.request(`/api/orgs/${orgId}/coworkers/gm/threads/${threadId}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${memberAToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'Blocked turn' }),
      });
      expect(msgRes.status).toBe(expectedStatus);
      expect(await msgRes.json()).toMatchObject({ code: expectedCode });
      expect(recordedCalls).toEqual([]);
    };

    // 1. Global 'ai' kill switch
    await sqlAdmin(`SELECT ludy_kernel.global_kill_switch_set('ai', true, 'invariant test', 'test')`);
    try {
      await assertBlocked(403, 'KILL_SWITCH_ON');
    } finally {
      await sqlAdmin(`SELECT ludy_kernel.global_kill_switch_set('ai', false, 'invariant test done', 'test')`);
    }

    // 2. Org-wide kill switch
    const orgSwitch = await runtime.execute<{ killSwitchId: string }>(
      'kernel.agent.kill_switch.engage',
      { scope: 'org', target: '*' },
      { actor: asUser(accounts.owner.userId), orgId },
    );
    try {
      await assertBlocked(403, 'KILL_SWITCH_ON');
    } finally {
      await sqlAdmin(
        `UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $1 WHERE org_id = $2 AND id = $3`,
        [accounts.owner.userId, orgId, orgSwitch.killSwitchId],
      );
    }

    // 3. Module 'kernel' kill switch
    const moduleSwitch = await runtime.execute<{ killSwitchId: string }>(
      'kernel.agent.kill_switch.engage',
      { scope: 'module', target: 'kernel' },
      { actor: asUser(accounts.owner.userId), orgId },
    );
    try {
      await assertBlocked(403, 'KILL_SWITCH_ON');
    } finally {
      await sqlAdmin(
        `UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $1 WHERE org_id = $2 AND id = $3`,
        [accounts.owner.userId, orgId, moduleSwitch.killSwitchId],
      );
    }

    // 4. Agent-scoped kill switch targeting externalAgentId (including pre-existing thread after entitlement rotation)
    const agentSwitchRow = await sqlAdmin(
      `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
       VALUES ($1, 'agent', $2, 'invariant test', $3)
       RETURNING id`,
      [orgId, externalAgentId, accounts.owner.userId],
    );
    const agentSwitchId = agentSwitchRow.rows[0]?.id as string;
    const rotatedAgentId = randomUUID();
    try {
      await assertBlocked(403, 'KILL_SWITCH_ON');

      // Rotate entitlement to a new external_agent_id; pre-existing thread still carries externalAgentId and must fail closed.
      await runtime.execute(
        'kernel.coworker.entitlement.set',
        { coworkerKey: 'gm', status: 'active', externalAgentId: rotatedAgentId, externalGrantId },
        { actor: asUser(accounts.owner.userId), orgId },
      );
      recordedCalls.length = 0;
      const rotatedMsgRes = await app.request(`/api/orgs/${orgId}/coworkers/gm/threads/${threadId}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${memberAToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'Blocked after rotation' }),
      });
      expect(rotatedMsgRes.status).toBe(403);
      expect(await rotatedMsgRes.json()).toMatchObject({ code: 'KILL_SWITCH_ON' });

      const rotatedEventsRes = await app.request(`/api/orgs/${orgId}/coworkers/gm/threads/${threadId}/events`, {
        method: 'GET',
        headers: { authorization: `Bearer ${memberAToken}` },
      });
      expect(rotatedEventsRes.status).toBe(403);
      expect(await rotatedEventsRes.json()).toMatchObject({ code: 'KILL_SWITCH_ON' });
      expect(recordedCalls).toEqual([]);
    } finally {
      await runtime.execute(
        'kernel.coworker.entitlement.set',
        { coworkerKey: 'gm', status: 'active', externalAgentId, externalGrantId },
        { actor: asUser(accounts.owner.userId), orgId },
      );
      await sqlAdmin(
        `UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $1 WHERE org_id = $2 AND id = $3`,
        [accounts.owner.userId, orgId, agentSwitchId],
      );
    }

    // Malformed non-empty JSON on optional-body routes must fail with 422 INVALID while empty body succeeds validation.
    const malformedThread = await app.request(`/api/orgs/${orgId}/coworkers/gm/threads`, {
      method: 'POST',
      headers: { authorization: `Bearer ${memberAToken}`, 'content-type': 'application/json' },
      body: '{bad json',
    });
    expect(malformedThread.status).toBe(422);
    expect(await malformedThread.json()).toMatchObject({ code: 'INVALID' });

    const malformedInterrupt = await app.request(`/api/orgs/${orgId}/coworkers/gm/threads/${threadId}/interrupt`, {
      method: 'POST',
      headers: { authorization: `Bearer ${memberAToken}`, 'content-type': 'application/json' },
      body: '{bad json',
    });
    expect(malformedInterrupt.status).toBe(422);
    expect(await malformedInterrupt.json()).toMatchObject({ code: 'INVALID' });
    expect(recordedCalls).toEqual([]);

    // 5. Hard-stop AI budget exhaustion
    await sqlAdmin(
      `INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, hard_stop, updated_by)
       VALUES ($1, 'org', '*', 0, true, $2)
       ON CONFLICT (org_id, scope, target) DO UPDATE SET monthly_limit = 0, hard_stop = true`,
      [orgId, accounts.owner.userId],
    );
    try {
      await assertBlocked(422, 'AI_BUDGET_EXHAUSTED');
    } finally {
      await sqlAdmin(`DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1`, [orgId]);
    }
  });

  it('stays off by default when AGENT_GATEWAY_URL is unset while rest of kernel keeps working', async () => {
    const memberAToken = await tokenFor(accounts.memberA);
    const statusRes = await unconfiguredApp.request(`/api/orgs/${orgId}/coworkers`, {
      method: 'GET',
      headers: { authorization: `Bearer ${memberAToken}` },
    });
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({ enabled: false });

    const createRes = await unconfiguredApp.request(`/api/orgs/${orgId}/coworkers/gm/threads`, {
      method: 'POST',
      headers: { authorization: `Bearer ${memberAToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Disabled gateway' }),
    });
    expect(createRes.status).toBe(503);
    expect(await createRes.json()).toMatchObject({ code: 'EXTERNAL_AGENT_NOT_CONFIGURED' });
    expect(recordedCalls).toEqual([]);

    const meRes = await unconfiguredApp.request('/api/rpc/me/get', {
      method: 'POST',
      headers: { authorization: `Bearer ${memberAToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(meRes.status).toBe(200);
  });

  it('grants zero R2/R3 or ledger write authority to coworker chat commands', async () => {
    for (const cmd of coworkerChatCommands) {
      expect(cmd.risk).toBe('R1');
      expect(cmd.sideEffect).toBe('internal');
      const tables = (cmd.writes ?? []).map((w) => w.table);
      expect(
        tables.every(
          (t) =>
            t === 'ludy_kernel.org_coworker_entitlement' ||
            t === 'ludy_kernel.member_coworker_thread' ||
            t === 'ludy_kernel.member_coworker_attachment',
        ),
      ).toBe(true);
    }

    const ledgerOrProposalAudits = await sqlAdmin(
      `SELECT command FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND (command LIKE 'finance.%' OR command LIKE 'kernel.proposal.%')`,
      [orgId],
    );
    expect(ledgerOrProposalAudits.rows).toEqual([]);
  });
});
