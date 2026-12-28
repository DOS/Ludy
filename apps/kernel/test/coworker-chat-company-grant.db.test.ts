// SPDX-License-Identifier: AGPL-3.0-only
// Database + HTTP relay tests for company-mode vs member-mode DOS Claw grants (#12695).
// Proves:
//   1. kernel.coworker.provision.record persists external_grant_mode = 'company' and all 4 chat relay routes
//      (createSession, sendMessage, listEvents, interruptRun) omit `member` on /v1/apps/oauth/token while
//      still enforcing resolveVerifiedMemberSubject fail-closed and cross-member thread RLS isolation.
//   2. Manual PUT without externalGrantMode defaults to 'member' on insert and passes member: verified.subject,
//      while omitting externalGrantMode on update preserves an existing 'company' grant mode.
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createExternalAgentHttpClient } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type CoworkerEntitlementView,
  type CoworkerThreadView,
} from '@ludy/kernel';
import { Runtime, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { memberMeter } from '../src/ai-meter.ts';
import { createAuthenticator, type AuthUser } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const JWT_SECRET = 'test-only-jwt-secret-for-company-grant-0123456789';
const ISSUER = 'ludy-oauth-company-grant-test';

const suite = ADMIN ? describe : describe.skip;

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

interface TokenRequestRecord {
  grantId: string | null;
  member: string | null;
}

suite('coworker chat company-mode vs member-mode grants (#12695)', () => {
  const dbName = `ludy_test_coworker_company_grant_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let appRuntime: Runtime;
  let workerRuntime: Runtime;
  let orgId = '';
  let app: ReturnType<typeof createHttpApp>;
  let unverifiedSubjectApp: ReturnType<typeof createHttpApp>;
  let gatewayPort: ReturnType<typeof createExternalAgentHttpClient>;

  const tokenRequests: TokenRequestRecord[] = [];
  const companyAgentId = randomUUID();
  const companyGrantId = randomUUID();
  const companySessionId = `ext-co-sess-${randomUUID().slice(0, 8)}`;
  const memberAgentId = randomUUID();
  const memberGrantId = randomUUID();
  const memberSessionId = `ext-mb-sess-${randomUUID().slice(0, 8)}`;

  const accounts: Record<'owner' | 'memberA' | 'memberB', Account> = {
    owner: { subject: randomUUID(), email: 'owner@company-grant.test', session: randomUUID(), userId: '' },
    memberA: { subject: randomUUID(), email: 'member-a@company-grant.test', session: randomUUID(), userId: '' },
    memberB: { subject: randomUUID(), email: 'member-b@company-grant.test', session: randomUUID(), userId: '' },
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
      const form = new URLSearchParams(body);
      const grantId = form.get('grant_id');
      const member = form.get('member');
      tokenRequests.push({ grantId, member });

      // Mirror live DOS Claw behavior: ModeCompany grants forbid `member`; member grants require `member`.
      if (grantId === companyGrantId && member !== null) {
        return new Response(JSON.stringify({ error: 'invalid_request' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (grantId === memberGrantId && member === null) {
        return new Response(JSON.stringify({ error: 'invalid_request' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      // Short expires_in (1s) falls inside the client's refresh skew so every relay route performs a token exchange.
      return new Response(JSON.stringify({ access_token: 'gw-test-token', expires_in: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    for (const pair of [
      { agentId: companyAgentId, sessionId: companySessionId },
      { agentId: memberAgentId, sessionId: memberSessionId },
    ]) {
      if (url.endsWith(`/v1/apps/agents/${pair.agentId}/sessions`) && method === 'POST') {
        return new Response(
          JSON.stringify({ session_id: pair.sessionId, agent_id: pair.agentId, status: 'active' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.endsWith(`/v1/apps/agents/${pair.agentId}/sessions/${pair.sessionId}/messages`) && method === 'POST') {
        const encoder = new TextEncoder();
        const frames = [
          `event: session.status_running\ndata: ${JSON.stringify({ type: 'session.status_running', session_id: pair.sessionId, run_id: 'run-1' })}\n\n`,
          `event: agent.message\ndata: ${JSON.stringify({ type: 'agent.message', session_id: pair.sessionId, message_id: 'msg-1', role: 'assistant', text: 'Xin chao', run_id: 'run-1', usage: { input_tokens: 10, output_tokens: 5 } })}\n\n`,
          `event: session.status_idle\ndata: ${JSON.stringify({ type: 'session.status_idle', session_id: pair.sessionId, run_id: 'run-1', usage: { input_tokens: 10, output_tokens: 5 } })}\n\n`,
        ];
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const frame of frames) controller.enqueue(encoder.encode(frame));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }

      if (url.includes(`/v1/apps/agents/${pair.agentId}/sessions/${pair.sessionId}/events`) && method === 'GET') {
        return new Response(
          JSON.stringify({
            events: [
              {
                type: 'agent.message',
                session_id: pair.sessionId,
                message_id: 'msg-1',
                role: 'assistant',
                text: 'Xin chao',
              },
            ],
            next_cursor: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.endsWith(`/v1/apps/agents/${pair.agentId}/sessions/${pair.sessionId}/interrupt`) && method === 'POST') {
        return new Response(
          JSON.stringify({ session_id: pair.sessionId, interrupted: true, run_id: 'run-1' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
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
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    const appUrl = login('ludy_app', 'test-app-pw');
    const workerUrl = login('ludy_worker', 'test-worker-pw');

    appPool = createPool({ connectionString: appUrl, max: 4 });
    workerPool = createPool({ connectionString: workerUrl, max: 4 });
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    for (const key of ['owner', 'memberA', 'memberB'] as const) {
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

    const created = await createOrg(appRuntime, asUser(accounts.owner.userId), 'Company Grant Org');
    orgId = created.orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
      [orgId, accounts.memberA.userId, accounts.memberB.userId],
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

    const authenticate = createAuthenticator(baseConfig, appDb);
    const aiMeter = (actor: UserActor) =>
      memberMeter(appRuntime, actor, {
        price: { inputPerMTok: '1.000000', outputPerMTok: '2.000000' },
      });

    app = createHttpApp({
      config: baseConfig,
      runtime: appRuntime,
      store: {} as BlobStore,
      authenticate,
      pool: appPool,
      aiEnabled: true,
      aiMeter,
      externalAgentChat: gatewayPort,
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
      runtime: appRuntime,
      store: {} as BlobStore,
      authenticate: unverifiedAuthenticate,
      pool: appPool,
      aiEnabled: true,
      aiMeter,
      externalAgentChat: gatewayPort,
    });
  }, 300_000);

  beforeEach(() => {
    tokenRequests.length = 0;
  });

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

  it('provisions gm in company mode, omits member on all 4 relay routes, and preserves OAuth + RLS guards', async () => {
    const recorded = await workerRuntime.execute<{ recorded: boolean }>(
      'kernel.coworker.provision.record',
      {
        outcome: 'provisioned',
        externalAgentId: companyAgentId,
        externalGrantId: companyGrantId,
      },
      { actor: { type: 'system', component: 'kernel.coworker_provision' }, orgId },
    );
    expect(recorded).toEqual({ recorded: true });

    const { entitlements } = await appRuntime.query<{ entitlements: CoworkerEntitlementView[] }>(
      'kernel.coworker.entitlement.list',
      { coworkerKey: 'gm' },
      { actor: asUser(accounts.owner.userId), orgId },
    );
    expect(entitlements).toHaveLength(1);
    expect(entitlements[0]).toMatchObject({
      coworkerKey: 'gm',
      status: 'active',
      externalAgentId: companyAgentId,
      externalGrantId: companyGrantId,
      externalGrantMode: 'company',
    });

    // Unverified member (missing OAuth issuer/subject) STILL fails closed on company-mode grants with zero upstream calls.
    const unverifiedCreate = await unverifiedSubjectApp.request(`/api/orgs/${orgId}/coworkers/gm/threads`, {
      method: 'POST',
      headers: { authorization: 'Bearer ignored', 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Unverified attempt' }),
    });
    expect(unverifiedCreate.status).toBe(403);
    expect(await unverifiedCreate.json()).toMatchObject({ code: 'OAUTH_IDENTITY_REQUIRED' });
    expect(tokenRequests).toEqual([]);

    const memberAToken = await tokenFor(accounts.memberA);
    const memberBToken = await tokenFor(accounts.memberB);

    // 1. createSession
    const createRes = await app.request(`/api/orgs/${orgId}/coworkers/gm/threads`, {
      method: 'POST',
      headers: { authorization: `Bearer ${memberAToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Company mode thread' }),
    });
    expect(createRes.status).toBe(201);
    const { thread } = (await createRes.json()) as { thread: CoworkerThreadView };

    // 2. sendMessage
    const sendRes = await app.request(`/api/orgs/${orgId}/coworkers/gm/threads/${thread.id}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${memberAToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Chao Vy' }),
    });
    expect(sendRes.status).toBe(200);
    const sseText = await sendRes.text();
    expect(sseText).toContain('event: agent.message');

    // 3. listEvents
    const eventsRes = await app.request(`/api/orgs/${orgId}/coworkers/gm/threads/${thread.id}/events`, {
      method: 'GET',
      headers: { authorization: `Bearer ${memberAToken}` },
    });
    expect(eventsRes.status).toBe(200);
    const eventsJson = (await eventsRes.json()) as { events: Array<{ type: string }> };
    expect(eventsJson.events).toHaveLength(1);

    // 4. interruptRun
    const interruptRes = await app.request(`/api/orgs/${orgId}/coworkers/gm/threads/${thread.id}/interrupt`, {
      method: 'POST',
      headers: { authorization: `Bearer ${memberAToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ runId: 'run-1' }),
    });
    expect(interruptRes.status).toBe(200);
    expect(await interruptRes.json()).toMatchObject({ interrupted: true });

    // All 4 routes exchanged tokens for companyGrantId WITHOUT `member`.
    expect(tokenRequests).toHaveLength(4);
    expect(tokenRequests).toEqual([
      { grantId: companyGrantId, member: null },
      { grantId: companyGrantId, member: null },
      { grantId: companyGrantId, member: null },
      { grantId: companyGrantId, member: null },
    ]);

    // Cross-member RLS isolation still holds in company mode: Member B cannot see or access Member A's thread.
    const memberBList = await app.request(`/api/orgs/${orgId}/coworkers/gm/threads`, {
      method: 'GET',
      headers: { authorization: `Bearer ${memberBToken}` },
    });
    expect(memberBList.status).toBe(200);
    expect(await memberBList.json()).toEqual({ threads: [] });

    const memberBEvents = await app.request(`/api/orgs/${orgId}/coworkers/gm/threads/${thread.id}/events`, {
      method: 'GET',
      headers: { authorization: `Bearer ${memberBToken}` },
    });
    expect(memberBEvents.status).toBe(404);

    const memberBInterrupt = await app.request(`/api/orgs/${orgId}/coworkers/gm/threads/${thread.id}/interrupt`, {
      method: 'POST',
      headers: { authorization: `Bearer ${memberBToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(memberBInterrupt.status).toBe(404);
  });

  it('defaults manual PUT without externalGrantMode to member, sends member on relay, and preserves company on update', async () => {
    const ownerToken = await tokenFor(accounts.owner);
    const memberAToken = await tokenFor(accounts.memberA);

    // Manual PUT on `sales` without externalGrantMode defaults to 'member'.
    const putSales = await app.request(`/api/orgs/${orgId}/coworkers/sales`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        status: 'active',
        externalAgentId: memberAgentId,
        externalGrantId: memberGrantId,
      }),
    });
    expect(putSales.status).toBe(200);
    const putSalesJson = (await putSales.json()) as { entitlement: CoworkerEntitlementView };
    expect(putSalesJson.entitlement.externalGrantMode).toBe('member');

    // Relay on `sales` sends `member: accounts.memberA.subject`.
    const createRes = await app.request(`/api/orgs/${orgId}/coworkers/sales/threads`, {
      method: 'POST',
      headers: { authorization: `Bearer ${memberAToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Member mode thread' }),
    });
    expect(createRes.status).toBe(201);
    expect(tokenRequests).toEqual([{ grantId: memberGrantId, member: accounts.memberA.subject }]);

    // Manual PUT update on `gm` keeping the same externalGrantId and omitting externalGrantMode preserves 'company'.
    const updateGmSameGrant = await app.request(`/api/orgs/${orgId}/coworkers/gm`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        status: 'active',
        externalAgentId: companyAgentId,
        externalGrantId: companyGrantId,
      }),
    });
    expect(updateGmSameGrant.status).toBe(200);
    const updateGmSameJson = (await updateGmSameGrant.json()) as { entitlement: CoworkerEntitlementView };
    expect(updateGmSameJson.entitlement.externalGrantMode).toBe('company');

    // Replacing externalGrantId without externalGrantMode resets mode to 'member' so a new manual grant is not mislabeled.
    const replaceGmGrant = await app.request(`/api/orgs/${orgId}/coworkers/gm`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        status: 'active',
        externalAgentId: memberAgentId,
        externalGrantId: memberGrantId,
      }),
    });
    expect(replaceGmGrant.status).toBe(200);
    const replaceGmJson = (await replaceGmGrant.json()) as { entitlement: CoworkerEntitlementView };
    expect(replaceGmJson.entitlement.externalGrantMode).toBe('member');

    // Explicit externalGrantMode: 'company' on PUT switches mode back to 'company'.
    const setGmCompany = await app.request(`/api/orgs/${orgId}/coworkers/gm`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        status: 'active',
        externalAgentId: companyAgentId,
        externalGrantId: companyGrantId,
        externalGrantMode: 'company',
      }),
    });
    expect(setGmCompany.status).toBe(200);
    const setGmCompanyJson = (await setGmCompany.json()) as { entitlement: CoworkerEntitlementView };
    expect(setGmCompanyJson.entitlement.externalGrantMode).toBe('company');

    // Disabling and running provision.record(removed) clears ids and resets external_grant_mode to 'member'.
    const disableGm = await app.request(`/api/orgs/${orgId}/coworkers/gm`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        status: 'disabled',
        externalAgentId: companyAgentId,
        externalGrantId: companyGrantId,
      }),
    });
    expect(disableGm.status).toBe(200);

    const removed = await workerRuntime.execute<{ recorded: boolean }>(
      'kernel.coworker.provision.record',
      { outcome: 'removed', externalAgentId: companyAgentId },
      { actor: { type: 'system', component: 'kernel.coworker_provision' }, orgId },
    );
    expect(removed).toEqual({ recorded: true });

    const { entitlements: afterRemove } = await appRuntime.query<{ entitlements: CoworkerEntitlementView[] }>(
      'kernel.coworker.entitlement.list',
      { coworkerKey: 'gm' },
      { actor: asUser(accounts.owner.userId), orgId },
    );
    expect(afterRemove[0]).toMatchObject({
      coworkerKey: 'gm',
      status: 'disabled',
      externalAgentId: null,
      externalGrantId: null,
      externalGrantMode: 'member',
    });
  });

  it('reports non-secret mcpConnected status on GET /api/orgs/:orgId/coworkers across approve and revoke (#13485)', async () => {
    const ownerToken = await tokenFor(accounts.owner);
    const memberAToken = await tokenFor(accounts.memberA);

    const beforeRes = await app.request(`/api/orgs/${orgId}/coworkers`, {
      method: 'GET',
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(beforeRes.status).toBe(200);
    const beforeJson = (await beforeRes.json()) as Record<string, unknown>;
    expect(beforeJson).toMatchObject({
      enabled: true,
      mcpConnected: false,
      mcpStatusScope: 'org',
    });

    // A personal member MCP grant must NOT falsely mark org-level Vy MCP as connected for the owner.
    const { grantId: memberGrantDbId } = await appRuntime.execute<{ grantId: string }>(
      'kernel.mcp.grant.approve',
      {
        clientId: `member-client-${randomUUID()}`,
        clientName: 'Personal MCP',
        clientHost: 'personal.example.com',
        scopes: ['ludy.read'],
        oauthGrantId: `member-og-${randomUUID()}`,
        kind: 'member',
      },
      { actor: asUser(accounts.owner.userId), orgId },
    );
    const ownerWithMemberGrantOnly = await app.request(`/api/orgs/${orgId}/coworkers`, {
      method: 'GET',
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(ownerWithMemberGrantOnly.status).toBe(200);
    expect(await ownerWithMemberGrantOnly.json()).toMatchObject({
      enabled: true,
      mcpConnected: false,
      mcpStatusScope: 'org',
    });
    await appRuntime.execute(
      'kernel.mcp.grant.revoke',
      { grantId: memberGrantDbId },
      { actor: asUser(accounts.owner.userId), orgId },
    );

    // Approve an org-scoped MCP grant as owner; response must flip to mcpConnected: true without leaking client/grant ids.
    const oauthGrantId = `oauth-grant-secret-${randomUUID()}`;
    const clientId = `client-secret-${randomUUID()}`;
    const { grantId } = await appRuntime.execute<{ grantId: string }>(
      'kernel.mcp.grant.approve',
      {
        clientId,
        clientName: 'DOS Claw MCP',
        clientHost: 'claw.example.com',
        scopes: ['ludy.read'],
        oauthGrantId,
        kind: 'company',
      },
      { actor: asUser(accounts.owner.userId), orgId },
    );

    const connectedOwnerRes = await app.request(`/api/orgs/${orgId}/coworkers`, {
      method: 'GET',
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(connectedOwnerRes.status).toBe(200);
    const connectedOwnerText = await connectedOwnerRes.text();
    expect(connectedOwnerText).not.toContain(oauthGrantId);
    expect(connectedOwnerText).not.toContain(clientId);
    expect(connectedOwnerText).not.toContain(grantId);
    expect(JSON.parse(connectedOwnerText)).toMatchObject({
      enabled: true,
      mcpConnected: true,
      mcpStatusScope: 'org',
    });

    // Non-admin member sees member-scoped status (cannot enumerate company grants owned by admins).
    const memberRes = await app.request(`/api/orgs/${orgId}/coworkers`, {
      method: 'GET',
      headers: { authorization: `Bearer ${memberAToken}` },
    });
    expect(memberRes.status).toBe(200);
    expect(await memberRes.json()).toMatchObject({
      enabled: true,
      mcpConnected: false,
      mcpStatusScope: 'member',
    });

    // Revoking the grant flips owner status back to mcpConnected: false.
    await appRuntime.execute(
      'kernel.mcp.grant.revoke',
      { grantId },
      { actor: asUser(accounts.owner.userId), orgId },
    );

    const afterRevokeRes = await app.request(`/api/orgs/${orgId}/coworkers`, {
      method: 'GET',
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(afterRevokeRes.status).toBe(200);
    expect(await afterRevokeRes.json()).toMatchObject({
      enabled: true,
      mcpConnected: false,
      mcpStatusScope: 'org',
    });
  });
});
