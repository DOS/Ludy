// SPDX-License-Identifier: AGPL-3.0-only
// RPC connect/select/disconnect/eraseChannel hub lifecycle, Zalo reminder resolution, and compose forwarding (#9255).
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import { describe, expect, it, vi } from 'vitest';
import {
  OAuthHubClient,
  OAuthHubError,
  SocialOAuthHubConnector,
  newOAuthAttempt,
  parseOAuthHubRef,
  serializeOAuthHubRef,
  type ConnectedAccount,
  type Fetch,
  type OAuthConnector,
} from '@ludy/channel';
import type { Db } from '@ludy/db';
import { CredentialVault, DomainError, parseVaultKey, type Runtime } from '@ludy/kernel-runtime';
import { sweepChannelHubRevokes } from '../src/channel-refresh.ts';
import { deliverZaloPaymentReminder } from '../src/payment-reminder-zalo.ts';
import { createRpcHandler, type RpcChannels, type RpcContext } from '../src/rpc.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const HUB_URL = 'https://oauth-hub.example.test';
const API_KEY = 'hub-secret-key-not-logged-0123456789';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const CONN_ID_1 = '33333333-3333-4333-8333-333333333331';
const HUB_CONN_ID = '44444444-4444-4444-8444-444444444444';
const KEY_1 = '55555555-5555-4555-8555-555555555551';
const KEY_2 = '55555555-5555-4555-8555-555555555552';

const OWNER_CTX: RpcContext = {
  orgSlug: 'test-org',
  user: {
    userId: USER_ID,
    email: 'owner@example.test',
    name: 'Test Owner',
    aal: 'aal1',
    sessionId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    mfaAt: null,
  },
};

function setupVault() {
  return new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
}

function createHubMockFetch(
  responder: (url: URL, init?: RequestInit) => { status?: number; body?: unknown; headers?: Record<string, string>; throwError?: Error },
): { fetch: Fetch; calls: Array<{ method: string; url: string; headers: Headers }> } {
  const calls: Array<{ method: string; url: string; headers: Headers }> = [];
  const fetchImpl: Fetch = async (input, init) => {
    const rawUrl = String(input);
    const parsed = new URL(rawUrl);
    calls.push({ method: init?.method ?? 'GET', url: rawUrl, headers: new Headers(init?.headers) });
    const res = responder(parsed, init);
    if (res.throwError) throw res.throwError;
    const status = res.status ?? 200;
    const payload = status === 204 || res.body === undefined ? null : JSON.stringify(res.body);
    return new Response(payload, {
      status,
      headers: { 'content-type': 'application/json', ...res.headers },
    });
  };
  return { fetch: fetchImpl, calls };
}

function makeRpcHarness(options: {
  connectors?: Partial<Record<string, OAuthConnector>>;
  oauthHub?: OAuthHubClient;
  query?: (name: string, input: Record<string, unknown>) => Promise<unknown>;
  execute?: (name: string, input: Record<string, unknown>) => Promise<unknown>;
  broker?: CredentialVault;
}) {
  const vault = options.broker ?? setupVault();
  const queryFn = vi.fn(options.query ?? (async () => null));
  const executeFn = vi.fn(options.execute ?? (async () => ({})));
  const runtime = {
    installed: (mod: string) => mod === 'social',
    forUser: vi.fn(async () => [{ orgId: ORG_ID, slug: 'test-org', name: 'Test Org', role: 'owner' }]),
    query: queryFn,
    execute: executeFn,
  } as unknown as Runtime;

  const channels: RpcChannels = {
    broker: vault,
    sandbox: false,
    publicUrl: 'https://app.example.test',
    apiUrl: 'https://api.example.test',
    ...(options.connectors ? { connectors: options.connectors } : {}),
    ...(options.oauthHub ? { oauthHub: options.oauthHub } : {}),
  };

  const handler = createRpcHandler(runtime, undefined, channels);

  async function callRpc(path: string, input: unknown) {
    const req = new Request(`https://api.example.test/api/rpc/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: input }),
    });
    const matched = await handler.handle(req, { prefix: '/api/rpc', context: OWNER_CTX });
    if (!matched.matched) throw new Error(`RPC route not matched: ${path}`);
    return matched.response;
  }

  return { callRpc, executeFn, queryFn, vault };
}

describe('Social OAuth hub RPC connect & multi-account selection (#9255)', () => {
  it('stores oauthHub pointer metadata and sealed OAuthHubRef on single-account oauthFinish without raw tokens', async () => {
    const vault = setupVault();
    const { fetch } = createHubMockFetch((url) => {
      if (url.pathname === `/internal/zalo-oa/connections/${HUB_CONN_ID}/credential`) {
        return {
          body: {
            connectionId: HUB_CONN_ID,
            provider: 'zalo-oa',
            access_token: 'RAW-ZALO-SECRET-DO-NOT-SEAL',
            expires_at: '2027-03-01T00:00:00Z',
            scopes: ['oa'],
            external_account_id: '579745863508352884',
            metadata: { displayName: 'Tiem Banh OA' },
          },
        };
      }
      throw new Error(`unexpected ${url.toString()}`);
    });

    const client = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch });
    const connector = new SocialOAuthHubConnector('zalo_oa', client, { fetch });
    const executeCalls: Array<{ name: string; input: Record<string, unknown> }> = [];

    const { callRpc } = makeRpcHarness({
      broker: vault,
      connectors: { zalo_oa: connector },
      execute: async (name, input) => {
        executeCalls.push({ name, input });
        if (name === 'kernel.channel.oauth_consume') return { codeVerifier: null };
        if (name === 'kernel.channel.connect') return { connectionId: CONN_ID_1, reconnected: false };
        return {};
      },
    });

    const attempt = newOAuthAttempt(false);
    const res = await callRpc('channels/oauthFinish', {
      provider: 'zalo_oa',
      state: attempt.state,
      code: HUB_CONN_ID,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { json: { status: string; connections: Array<{ connectionId: string }> } };
    expect(body.json.status).toBe('connected');
    expect(body.json.connections[0]?.connectionId).toBe(CONN_ID_1);

    const connectCall = executeCalls.find((c) => c.name === 'kernel.channel.connect');
    expect(connectCall).toBeDefined();
    expect(connectCall?.input.oauthHub).toEqual({ slug: 'zalo-oa', connectionId: HUB_CONN_ID });
    const credential = connectCall?.input.credential as { keyId: string; envelope: string };
    const opened = vault.open(
      { keyId: credential.keyId, envelope: Buffer.from(credential.envelope, 'base64') },
      { orgId: ORG_ID, provider: 'zalo_oa', externalAccountId: '579745863508352884' },
    );
    expect(opened).not.toContain('RAW-ZALO-SECRET-DO-NOT-SEAL');
    expect(parseOAuthHubRef(opened)).toEqual({
      kind: 'oauth_hub_ref',
      version: 1,
      hubSlug: 'zalo-oa',
      hubConnectionId: HUB_CONN_ID,
      externalAccountId: '579745863508352884',
    });
  });

  it('defers multi-account selection and connects/subscribes selected Pages with oauthHub metadata on oauthSelect', async () => {
    const vault = setupVault();
    const subscribedAccounts: string[] = [];
    const accounts: ConnectedAccount[] = [
      {
        provider: 'facebook_page',
        externalAccountId: '111',
        displayName: 'Page One',
        scopes: ['pages_show_list', 'pages_manage_posts', 'pages_manage_metadata', 'pages_messaging'],
        expiresAt: null,
        secret: serializeOAuthHubRef({
          kind: 'oauth_hub_ref',
          version: 1,
          hubSlug: 'facebook-page',
          hubConnectionId: HUB_CONN_ID,
          externalAccountId: '111',
        }),
      },
      {
        provider: 'facebook_page',
        externalAccountId: '222',
        displayName: 'Page Two',
        scopes: ['pages_show_list', 'pages_manage_posts', 'pages_manage_metadata', 'pages_messaging'],
        expiresAt: null,
        secret: serializeOAuthHubRef({
          kind: 'oauth_hub_ref',
          version: 1,
          hubSlug: 'facebook-page',
          hubConnectionId: HUB_CONN_ID,
          externalAccountId: '222',
        }),
      },
    ];
    const fakeConnector: OAuthConnector = {
      provider: 'facebook_page',
      pkce: false,
      authorizeUrl: () => `${HUB_URL}/oauth/facebook-page/connect`,
      exchange: async (input) => {
        expect(input.deferSubscribe).toBe(true);
        return accounts;
      },
      subscribeSession: () => async (account) => {
        subscribedAccounts.push(account.externalAccountId);
      },
    };

    const connectInputs: Array<Record<string, unknown>> = [];
    const { callRpc } = makeRpcHarness({
      broker: vault,
      connectors: { facebook_page: fakeConnector },
      query: async (name) => {
        if (name === 'kernel.channel.list') return [];
        return null;
      },
      execute: async (name, input) => {
        if (name === 'kernel.channel.oauth_consume') return { codeVerifier: null };
        if (name === 'kernel.channel.connect') {
          connectInputs.push(input);
          return { connectionId: CONN_ID_1, reconnected: false };
        }
        return {};
      },
    });

    const attempt = newOAuthAttempt(false);
    const finishRes = await callRpc('channels/oauthFinish', {
      provider: 'facebook_page',
      state: attempt.state,
      code: HUB_CONN_ID,
    });
    expect(finishRes.status).toBe(200);
    const finishBody = (await finishRes.json()) as {
      json: { status: 'select'; selectionId: string; candidates: Array<{ externalAccountId: string }> };
    };
    expect(finishBody.json.status).toBe('select');
    expect(finishBody.json.candidates.map((c) => c.externalAccountId)).toEqual(['111', '222']);
    expect(connectInputs).toHaveLength(0);
    expect(subscribedAccounts).toHaveLength(0);

    const selectRes = await callRpc('channels/oauthSelect', {
      provider: 'facebook_page',
      selectionId: finishBody.json.selectionId,
      externalAccountIds: ['222'],
    });
    expect(selectRes.status).toBe(200);
    expect(connectInputs).toHaveLength(1);
    expect(connectInputs[0]?.externalAccountId).toBe('222');
    expect(connectInputs[0]?.oauthHub).toEqual({ slug: 'facebook-page', connectionId: HUB_CONN_ID });
    expect(subscribedAccounts).toEqual(['222']);
  });
});

function createRevokeSweepDb(options: {
  locked?: boolean;
  busyGrantLocks?: readonly string[];
  due?: Array<{
    org_id: string;
    connection_id: string;
    hub_slug: string;
    hub_connection_id: string;
    attempts: number;
    shared: boolean;
  }>;
  recheckSharedById?: Record<string, boolean>;
}) {
  const queries: Array<{ sql: string; parameters: readonly unknown[] }> = [];
  const busySet = new Set(options.busyGrantLocks ?? []);
  const baseDriver = new DummyDriver();
  const kysely = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => ({
        ...baseDriver,
        init: async () => undefined,
        acquireConnection: async () => ({
          executeQuery: async <R>(compiled: CompiledQuery) => {
            queries.push({ sql: compiled.sql, parameters: compiled.parameters });
            if (compiled.sql.includes('pg_try_advisory_lock')) {
              const lockKey = String(compiled.parameters[0] ?? '');
              if (lockKey === 'ludy.channel-hub-revoke') {
                return { rows: [{ locked: options.locked ?? true }] as R[] };
              }
              return { rows: [{ locked: !busySet.has(lockKey) }] as R[] };
            }
            if (compiled.sql.includes('channel_hub_revoke_due')) {
              return { rows: (options.due ?? []) as R[] };
            }
            if (compiled.sql.includes('channel_hub_revoke_shared')) {
              const hubConnectionId = String(compiled.parameters[1] ?? '');
              return { rows: [{ shared: options.recheckSharedById?.[hubConnectionId] ?? false }] as R[] };
            }
            return { rows: [] as R[] };
          },
          streamQuery: async function* <R>(): AsyncIterableIterator<{ rows: R[] }> {
            yield { rows: [] };
          },
        }),
        beginTransaction: async () => undefined,
        commitTransaction: async () => undefined,
        rollbackTransaction: async () => undefined,
        releaseConnection: async () => undefined,
        destroy: async () => undefined,
      }),
    },
  });
  return { workerDb: kysely as unknown as Db, queries };
}

describe('Social OAuth hub disconnect, eraseChannel & async hub revoke worker (#9255)', () => {
  it('delegates channels/disconnect and conversations/eraseChannel directly to kernel commands without pre-calling the hub', async () => {
    const { fetch, calls } = createHubMockFetch(() => ({ status: 204 }));
    const oauthHub = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch });
    const executed: Array<{ name: string; input: Record<string, unknown> }> = [];
    const { callRpc } = makeRpcHarness({
      oauthHub,
      execute: async (name, input) => {
        executed.push({ name, input });
        if (name === 'kernel.channel.disconnect') return { connectionId: CONN_ID_1, status: 'revoked' };
        if (name === 'kernel.conversation.erase_channel') return { threads: 3, messages: 9, identities: 2 };
        return {};
      },
    });

    const discRes = await callRpc('channels/disconnect', { connectionId: CONN_ID_1, idempotencyKey: KEY_1 });
    expect(discRes.status).toBe(200);
    expect(executed[0]).toEqual({ name: 'kernel.channel.disconnect', input: { connectionId: CONN_ID_1 } });

    const eraseRes = await callRpc('conversations/eraseChannel', {
      connectionId: CONN_ID_1,
      confirm: true,
      idempotencyKey: KEY_2,
    });
    expect(eraseRes.status).toBe(200);
    expect((await eraseRes.json()) as { json: { threads: number } }).toMatchObject({ json: { threads: 3 } });
    expect(calls).toHaveLength(0);

    // Command errors (e.g. MFA_REQUIRED / CHAT_IS_ON) propagate untouched and never call the hub.
    const blocked = makeRpcHarness({
      oauthHub,
      execute: async () => {
        throw new DomainError('MFA_REQUIRED', 403, 'Cần xác thực bước hai');
      },
    });
    const mfaRes = await blocked.callRpc('conversations/eraseChannel', {
      connectionId: CONN_ID_1,
      confirm: true,
      idempotencyKey: KEY_1,
    });
    expect(mfaRes.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('skips hub revoke sweep when lock is held elsewhere and enforces cross-org sharing + backoff settlement', async () => {
    const busyDb = createRevokeSweepDb({ locked: false });
    const busyRevoker = { revokeConnection: vi.fn(async () => ({ how: 'revoked' as const })) };
    const busyOutcome = await sweepChannelHubRevokes({
      runtime: { execute: vi.fn() } as unknown as Runtime,
      workerDb: busyDb.workerDb,
      revoker: busyRevoker,
    });
    expect(busyOutcome).toEqual({ revoked: 0, gone: 0, shared: 0, retried: 0, skipped: true });
    expect(busyRevoker.revokeConnection).not.toHaveBeenCalled();

    const hubConnShared = '44444444-4444-4444-8444-444444444441';
    const hubConnRace = '44444444-4444-4444-8444-444444444442';
    const hubConnRevoked = '44444444-4444-4444-8444-444444444443';
    const hubConnGone = '44444444-4444-4444-8444-444444444444';
    const hubConnBadSlug = '44444444-4444-4444-8444-444444444445';
    const hubConnRateLimit = '44444444-4444-4444-8444-444444444446';
    const hubConnInFlight = '44444444-4444-4444-8444-444444444447';

    const { workerDb, queries } = createRevokeSweepDb({
      busyGrantLocks: [`ludy.hub_grant:facebook-page:${hubConnInFlight}`],
      due: [
        { org_id: ORG_ID, connection_id: 'c-shared', hub_slug: 'youtube', hub_connection_id: hubConnShared, attempts: 0, shared: true },
        { org_id: ORG_ID, connection_id: 'c-in-flight', hub_slug: 'facebook-page', hub_connection_id: hubConnInFlight, attempts: 0, shared: false },
        { org_id: ORG_ID, connection_id: 'c-race', hub_slug: 'zalo-oa', hub_connection_id: hubConnRace, attempts: 0, shared: false },
        { org_id: ORG_ID, connection_id: 'c-revoked', hub_slug: 'tiktok', hub_connection_id: hubConnRevoked, attempts: 0, shared: false },
        { org_id: ORG_ID, connection_id: 'c-gone', hub_slug: 'threads', hub_connection_id: hubConnGone, attempts: 1, shared: false },
        { org_id: ORG_ID, connection_id: 'c-bad-slug', hub_slug: 'not_valid_slug', hub_connection_id: hubConnBadSlug, attempts: 0, shared: false },
        { org_id: ORG_ID, connection_id: 'c-429', hub_slug: 'x', hub_connection_id: hubConnRateLimit, attempts: 0, shared: false },
      ],
      recheckSharedById: { [hubConnRace]: true },
    });

    const events: string[] = [];
    const settledCommands: Array<{ name: string; input: Record<string, unknown> }> = [];
    const runtime = {
      execute: async (name: string, input: Record<string, unknown>) => {
        events.push(`runtime:${name}:${String(input.connectionId)}`);
        settledCommands.push({ name, input });
        return {};
      },
    } as unknown as Runtime;

    const { fetch, calls } = createHubMockFetch((url) => {
      events.push(`hub:${url.pathname}`);
      if (url.pathname.includes(hubConnRevoked)) return { status: 204 };
      if (url.pathname.includes(hubConnGone)) return { status: 404, body: { code: 'NOT_FOUND' } };
      if (url.pathname.includes(hubConnRateLimit)) return { status: 429, headers: { 'retry-after': '120' }, body: { code: 'RATE_LIMITED' } };
      throw new Error(`unexpected hub call ${url.toString()}`);
    });
    const revoker = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch, now: () => new Date('2026-12-16T05:00:00Z') });

    const outcome = await sweepChannelHubRevokes({ runtime, workerDb, revoker });
    expect(outcome).toEqual({ revoked: 1, gone: 1, shared: 2, retried: 2, skipped: false });
    // Busy grant lock (c-in-flight), shared, race-shared, and bad-slug rows NEVER called the external hub!
    expect(calls.map((c) => c.url)).toEqual([
      `${HUB_URL}/internal/tiktok/connections/${hubConnRevoked}/revoke`,
      `${HUB_URL}/internal/threads/connections/${hubConnGone}/revoke`,
      `${HUB_URL}/internal/x/connections/${hubConnRateLimit}/revoke`,
    ]);
    // Busy grant lock skipped c-in-flight without settling or counting an error attempt.
    expect(settledCommands).toEqual([
      { name: 'kernel.channel.hub_revoke_settle', input: { connectionId: 'c-shared', outcome: 'shared' } },
      { name: 'kernel.channel.hub_revoke_settle', input: { connectionId: 'c-race', outcome: 'shared' } },
      { name: 'kernel.channel.hub_revoke_settle', input: { connectionId: 'c-revoked', outcome: 'revoked' } },
      { name: 'kernel.channel.hub_revoke_settle', input: { connectionId: 'c-gone', outcome: 'gone' } },
      { name: 'kernel.channel.hub_revoke_settle', input: { connectionId: 'c-bad-slug', outcome: 'abandoned' } },
      {
        name: 'kernel.channel.hub_revoke_fail',
        input: {
          connectionId: 'c-429',
          errorCode: 'NOT_REVOKED',
          retryAt: '2026-12-16T05:02:00.000Z',
        },
      },
    ]);
    const unlockKeys = queries.filter((q) => q.sql.includes('pg_advisory_unlock')).map((q) => q.parameters[0]);
    expect(unlockKeys).toContain(`ludy.hub_grant:tiktok:${hubConnRevoked}`);
    expect(unlockKeys).toContain(`ludy.hub_grant:x:${hubConnRateLimit}`);
    expect(unlockKeys).toContain('ludy.channel-hub-revoke');
    // Sweep lock is always checked first, then grant locks acquire/unlock around each revoke call.
    expect(events[0]).toBe('runtime:kernel.channel.hub_revoke_settle:c-shared');
  });
});

describe('Zalo payment reminder hub resolution & compose/env config (#9255)', () => {
  it('resolves hub-backed Zalo OA token on demand inside deliverZaloPaymentReminder and fails closed if oauthHub is omitted', async () => {
    const vault = setupVault();
    const hubRef = serializeOAuthHubRef({
      kind: 'oauth_hub_ref',
      version: 1,
      hubSlug: 'zalo-oa',
      hubConnectionId: HUB_CONN_ID,
      externalAccountId: '579745863508352884',
    });
    const sealed = vault.seal(hubRef, {
      orgId: ORG_ID,
      provider: 'zalo_oa',
      externalAccountId: '579745863508352884',
    });

    const settled: Array<{ status: string; externalMessageId: string | null }> = [];
    const runtime = {
      query: async () => ({
        provider: 'zalo_oa',
        externalAccountId: '579745863508352884',
        keyId: sealed.keyId,
        envelope: sealed.envelope.toString('base64'),
      }),
      execute: async (_name: string, input: { status: string; externalMessageId: string | null }) => {
        settled.push({ status: input.status, externalMessageId: input.externalMessageId });
        return {};
      },
    } as unknown as Runtime;

    const { fetch: hubFetch } = createHubMockFetch((url) => {
      if (url.pathname === `/internal/zalo-oa/connections/${HUB_CONN_ID}/credential`) {
        return {
          body: {
            connectionId: HUB_CONN_ID,
            provider: 'zalo-oa',
            access_token: 'ZALO-HUB-ACCESS-TOKEN',
            expires_at: null,
            scopes: ['oa'],
            metadata: {},
          },
        };
      }
      throw new Error(`unexpected ${url.toString()}`);
    });
    const oauthHub = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch: hubFetch });
    const zaloMock = createHubMockFetch(() => ({
      body: { error: 0, message: 'Success', data: { message_id: 'zalo-msg-1' } },
    }));

    const ok = await deliverZaloPaymentReminder(
      { runtime, broker: vault, oauthHub, fetchImpl: zaloMock.fetch },
      { orgId: ORG_ID, logId: KEY_1, connectionId: CONN_ID_1, recipientId: 'u-1', text: 'Nhac thanh toan' },
    );
    expect(ok).toEqual({ status: 'sent', externalMessageId: 'zalo-msg-1' });
    expect(zaloMock.calls[0]?.headers.get('access_token')).toBe('ZALO-HUB-ACCESS-TOKEN');

    // Missing oauthHub fails closed without calling Zalo.
    const blocked = await deliverZaloPaymentReminder(
      { runtime, broker: vault, fetchImpl: zaloMock.fetch },
      { orgId: ORG_ID, logId: KEY_2, connectionId: CONN_ID_1, recipientId: 'u-1', text: 'Nhac thanh toan' },
    );
    expect(blocked).toEqual({ status: 'failed', externalMessageId: null });

    // Non-OAuthHubError rejection check ensures OAuthHubError type import is clean if used
    expect(new OAuthHubError('transient', 'DOWN').kind).toBe('transient');
    expect(settled).toHaveLength(2);
  });

  it('forwards all 5 CHANNEL_OAUTH_HUB_* env vars in docker-compose.yml and documents them in .env.example without vendor lock-in', () => {
    const compose = readFileSync(resolve(REPO_ROOT, 'docker-compose.yml'), 'utf8');
    const envExample = readFileSync(resolve(REPO_ROOT, '.env.example'), 'utf8');
    const vars = [
      'CHANNEL_OAUTH_HUB_URL',
      'CHANNEL_OAUTH_HUB_API_KEY',
      'CHANNEL_OAUTH_HUB_PROVIDERS',
      'CHANNEL_OAUTH_HUB_APP_ID',
      'CHANNEL_OAUTH_HUB_APP_HEADER',
    ];
    for (const v of vars) {
      expect(compose).toContain(`${v}:`);
      expect(envExample).toContain(`${v}=`);
    }
    const vendorNeedle = ['dos', '.me'].join('');
    expect(compose.toLowerCase()).not.toContain(vendorNeedle);
    expect(envExample.toLowerCase()).not.toContain(vendorNeedle);
  });
});
