// Channel connections through the API (ADR-0025, Social plan S2, issue #232): the sandbox channel connects,
// reconnects and disconnects; members list connections and never see a credential; without a credential key or
// with the sandbox off, nothing connects. The security properties are in test/invariant/channel-credentials.db.test.ts.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { AD_PROVIDERS } from '@ludy/kernel-contract';
import { kernelCommands, kernelQueries, type SealedChannelCredential } from '@ludy/kernel';
import { CredentialVault, parseVaultKey, Runtime, type BlobStore } from '@ludy/kernel-runtime';
import { ConnectorError, ThreadsConnector, type ConnectedAccount, type Fetch, type OAuthConnector } from '@ludy/channel';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { noCredentialBroker } from '../src/credentials.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-channels-0123456789';
const ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

// Stands in for Meta: authorize URLs carry the state, and exchange answers with whatever the test queued.
function fakeConnector() {
  const exchanges: { code: string; redirectUri: string; codeVerifier: string | null; deferSubscribe?: boolean }[] = [];
  const subscribedIds: string[] = [];
  let next: ConnectedAccount[] | Error = [];
  const connector: OAuthConnector = {
    provider: 'facebook_page',
    pkce: false,
    authorizeUrl: ({ state, redirectUri }) => `https://www.facebook.com/v24.0/dialog/oauth?state=${state}&redirect_uri=${encodeURIComponent(redirectUri)}`,
    exchange: async (input) => {
      exchanges.push(input);
      if (next instanceof Error) throw next;
      return next;
    },
    subscribe: async (account) => {
      subscribedIds.push(account.externalAccountId);
    },
  };
  return { connector, exchanges, subscribedIds, answer: (value: ConnectedAccount[] | Error) => (next = value) };
}

const page = (id: string, name: string, token: string): ConnectedAccount => ({
  provider: 'facebook_page',
  externalAccountId: id,
  displayName: name,
  scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement'],
  expiresAt: null,
  secret: JSON.stringify({ accessToken: token }),
});

suite('channel connections through the API (ADR-0025)', () => {
  const dbName = `ludy_test_channels_api_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let worker: Runtime;
  let config: ReturnType<typeof loadConfig>;
  let apps: Record<'on' | 'noKey' | 'sandboxOff' | 'threads', ReturnType<typeof createHttpApp>>;
  const threadsCalls: string[] = [];
  const threadsFetch: Fetch = async (input, init) => {
    const pathname = new URL(input).pathname;
    threadsCalls.push(`${init?.method ?? 'GET'} ${pathname}`);
    if (pathname.endsWith('/oauth/access_token')) return new Response(JSON.stringify({ access_token: 'short', user_id: '17841400000000777' }), { status: 200 });
    if (pathname.endsWith('/access_token')) return new Response(JSON.stringify({ access_token: 'long-threads-token', token_type: 'bearer', expires_in: 5_184_000 }), { status: 200 });
    if (pathname.endsWith('/v1.0/me')) return new Response(JSON.stringify({ id: '17841400000000777', username: 'quan.threads' }), { status: 200 });
    if (pathname.endsWith('/v1.0/me/replies')) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    return new Response('{}', { status: 500 });
  };
  const threadsConnector = new ThreadsConnector({ appId: '987654321', appSecret: 'test-threads-secret' }, threadsFetch);
  // The OAuth connector the 'on' app uses for facebook_page: a stand-in for Meta that records what it was asked.
  const fake = fakeConnector();
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const owner: Account = { subject: randomUUID(), email: 'owner@channels-api.test', session: randomUUID(), userId: '' };
  const adminMember: Account = { subject: randomUUID(), email: 'admin@channels-api.test', session: randomUUID(), userId: '' };
  const viewer: Account = { subject: randomUUID(), email: 'viewer@channels-api.test', session: randomUUID(), userId: '' };
  let org = { slug: '', orgId: '' };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function tokenFor(who: Account, options: { mfa?: boolean } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const mfa = options.mfa ? { aal: 'aal2', amr: [{ method: 'totp', timestamp: now }] } : {};
    return new SignJWT({ role: 'authenticated', email: who.email, session_id: who.session, aal: 'aal1', is_anonymous: false, ...mfa })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc(path: string, token: string, input: unknown, options: { slug?: string | null; app?: keyof typeof apps } = {}) {
    const slug = options.slug === undefined ? org.slug : options.slug;
    const response = await apps[options.app ?? 'on'].request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(slug ? { 'x-ludy-org': slug } : {}) },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as any };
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    const appUrl = login('ludy_app', 'test-app-pw');
    pool = createPool({ connectionString: appUrl, max: 4 });
    db = createDb(pool);
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 });
    const defs = { commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) };
    const runtime = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(defs);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(defs);
    config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    const store = {} as BlobStore;
    const make = (channels: { broker: typeof vault | typeof noCredentialBroker; sandbox: boolean; connectors?: Record<string, OAuthConnector>; publicUrl?: string }) =>
      createHttpApp({ config, runtime, store, authenticate: createAuthenticator(config, db), pool, aiEnabled: false, channels });
    apps = {
      on: make({ broker: vault, sandbox: true, connectors: { facebook_page: fake.connector }, publicUrl: 'https://ludy.example/' }),
      noKey: make({ broker: noCredentialBroker, sandbox: true, connectors: { facebook_page: fake.connector }, publicUrl: 'https://ludy.example/' }),
      sandboxOff: make({ broker: vault, sandbox: false }),
      threads: make({ broker: vault, sandbox: true, connectors: { threads: threadsConnector }, publicUrl: 'https://ludy.example/' }),
    };

    for (const who of [owner, adminMember, viewer]) {
      const me = await rpc('me/get', await tokenFor(who), undefined, { slug: null });
      expect(me.status).toBe(200);
      who.userId = String(me.body?.userId);
    }
    const created = await rpc('org/create', await tokenFor(owner), { name: 'Công ty Kênh', idempotencyKey: randomUUID() }, { slug: null });
    expect(created.status).toBe(200);
    org = { slug: String(created.body?.slug), orgId: String(created.body?.orgId) };
    const invite = await rpc('org/invite', await tokenFor(owner, { mfa: true }), { email: viewer.email, role: 'viewer' });
    expect(invite.status).toBe(200);
    const accepted = await rpc('invites/accept', await tokenFor(viewer), { token: String(invite.body?.acceptPath).split('#')[1] }, { slug: null });
    expect(accepted.status).toBe(200);
    const inviteAdmin = await rpc('org/invite', await tokenFor(owner, { mfa: true }), { email: adminMember.email, role: 'admin' });
    expect(inviteAdmin.status).toBe(200);
    const acceptedAdmin = await rpc('invites/accept', await tokenFor(adminMember), { token: String(inviteAdmin.body?.acceptPath).split('#')[1] }, { slug: null });
    expect(acceptedAdmin.status).toBe(200);
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  let connectionId = '';
  const sandboxKey = randomUUID();

  it('connects the sandbox channel and lists it without any credential', async () => {
    const connected = await rpc('channels/connectSandbox', await tokenFor(owner), { displayName: 'Trang thử nghiệm', key: sandboxKey });
    expect(connected.status).toBe(200);
    expect(connected.body).toMatchObject({ reconnected: false });
    connectionId = String(connected.body?.connectionId);
    for (const who of [owner, viewer]) {
      const listed = await rpc('channels/list', await tokenFor(who), {});
      expect(listed.status).toBe(200);
      expect(listed.body).toHaveLength(1);
      expect(listed.body[0]).toMatchObject({ id: connectionId, provider: 'sandbox', displayName: 'Trang thử nghiệm', status: 'active', connectedBy: owner.userId });
      expect(Object.keys(listed.body[0]).sort()).toEqual(
        ['chatBusiness', 'chatChangedAt', 'chatError', 'chatState', 'connectedAt', 'connectedBy', 'displayName', 'expiresAt', 'externalAccountId', 'id', 'provider', 'refreshError', 'refreshFailures', 'refreshNextAt', 'scopes', 'status', 'statusReason'].sort(),
      );
    }
    // The worker opens the sealed sandbox token for this org and account.
    const sealed = await worker.query<SealedChannelCredential>('kernel.channel.credential', { connectionId }, { actor: { type: 'system', component: 'test' }, orgId: org.orgId });
    const token = vault.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, { orgId: org.orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId });
    const accessToken = (JSON.parse(token) as { accessToken: string }).accessToken;
    expect(accessToken).toMatch(/^sbx_/);
    // The token the server made never left the envelope: not in audit rows, events, idempotency records or rows.
    const dump = await admin(async (c) => {
      const parts: string[] = [];
      for (const q of [
        'SELECT detail::text || coalesce(input_sha256, \'\') AS t FROM ludy_kernel.audit_event WHERE org_id = $1',
        'SELECT payload::text AS t FROM ludy_kernel.outbox_event WHERE org_id = $1',
        "SELECT coalesce(response::text, '') AS t FROM ludy_kernel.idempotency_key WHERE org_id = $1",
        'SELECT row_to_json(c)::text AS t FROM ludy_kernel.channel_connection c WHERE org_id = $1',
      ]) {
        const { rows } = await c.query<{ t: string }>(q, [org.orgId]);
        parts.push(...rows.map((r) => r.t));
      }
      return parts.join('\n');
    });
    expect(dump).toContain(connectionId);
    expect(dump).not.toContain(accessToken);
    expect(dump).not.toContain(sealed.envelope);
  });

  it('reconnects the same sandbox account with the same key', async () => {
    const again = await rpc('channels/connectSandbox', await tokenFor(owner), { displayName: 'Trang thử nghiệm 2', key: sandboxKey });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ connectionId, reconnected: true });
  });

  it('refuses a viewer, and answers 503 without a credential key and 404 with the sandbox off', async () => {
    expect((await rpc('channels/connectSandbox', await tokenFor(viewer), { displayName: 'X', key: randomUUID() })).status).toBe(403);
    const noKey = await rpc('channels/connectSandbox', await tokenFor(owner), { displayName: 'X', key: randomUUID() }, { app: 'noKey' });
    expect(noKey).toMatchObject({ status: 503, body: { code: 'BROKER_NOT_CONFIGURED' } });
    const off = await rpc('channels/connectSandbox', await tokenFor(owner), { displayName: 'X', key: randomUUID() }, { app: 'sandboxOff' });
    expect(off).toMatchObject({ status: 404, body: { code: 'CHANNEL_PROVIDER_DISABLED' } });
  });

  it('disconnects: the connection stays as history, the token is gone', async () => {
    expect((await rpc('channels/disconnect', await tokenFor(viewer), { connectionId, idempotencyKey: randomUUID() })).status).toBe(403);
    const key = randomUUID();
    const done = await rpc('channels/disconnect', await tokenFor(owner), { connectionId, idempotencyKey: key });
    expect(done).toMatchObject({ status: 200, body: { connectionId, status: 'revoked' } });
    expect((await rpc('channels/disconnect', await tokenFor(owner), { connectionId, idempotencyKey: key })).body).toEqual(done.body);
    expect((await rpc('channels/list', await tokenFor(owner), {})).body).toEqual([]);
    const history = await rpc('channels/list', await tokenFor(owner), { includeRevoked: true });
    expect(history.body).toMatchObject([{ id: connectionId, status: 'revoked', statusReason: 'disconnected' }]);
    await expect(
      worker.query('kernel.channel.credential', { connectionId }, { actor: { type: 'system', component: 'test' }, orgId: org.orgId }),
    ).rejects.toMatchObject({ code: 'CHANNEL_NOT_ACTIVE' });
  });

  it('indexes active channel_connection rows with refresh_next_at included (#5094, #4251)', async () => {
    const { rows } = await admin((c) =>
      c.query<{ indexname: string; indexdef: string }>(
        `SELECT indexname, indexdef
         FROM pg_indexes
         WHERE schemaname = 'ludy_kernel'
           AND tablename = 'channel_connection'
           AND indexname = 'channel_connection_refresh_next_at_idx'`,
      ),
    );
    expect(rows).toHaveLength(1);
    const def = (rows[0]?.indexdef ?? '').replace(/\s+/g, ' ');
    expect(def).toContain('ON ludy_kernel.channel_connection');
    expect(def).toContain('(provider, expires_at)');
    expect(def).toContain('INCLUDE (refresh_next_at)');
    expect(def).toMatch(/WHERE .*status = 'active'.* AND .*expires_at IS NOT NULL/);
  });

  describe('connecting through an OAuth dialog (S6.1)', () => {
    const REDIRECT = 'https://ludy.example/channels/oauth/facebook_page/callback';
    const start = async (who: Account = owner) => {
      const started = await rpc('channels/oauthStart', await tokenFor(who), { provider: 'facebook_page' });
      return started;
    };

    it('offers only configured providers in /api/config', async () => {
      const on = (await (await apps.on.request('/api/config')).json()) as { channels: unknown };
      expect(on.channels).toEqual({ sandbox: true, bluesky: false, telegram: false, mastodon: false, discord: false, wordpress: false, oauth: ['facebook_page'] });
      const off = (await (await apps.sandboxOff.request('/api/config')).json()) as { channels: unknown };
      expect(off.channels).toEqual({ sandbox: false, bluesky: false, telegram: false, mastodon: false, discord: false, wordpress: false, oauth: [] });
    });

    it('defers multi-page OAuth into pending selection, connects & subscribes only chosen Pages via oauthSelect, and rejects tampering (#9012)', async () => {
      fake.subscribedIds.length = 0;
      const started = await start();
      expect(started.status).toBe(200);
      const url = new URL(String(started.body?.authorizeUrl));
      expect(url.searchParams.get('state')).toBe(started.body?.state);
      expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT);
      fake.answer([page('111', 'Quán Cà Phê A', 'page-token-111'), page('333', 'Tiệm Bánh B', 'page-token-333')]);
      const finished = await rpc('channels/oauthFinish', await tokenFor(owner), { provider: 'facebook_page', state: started.body?.state, code: 'code-1' });
      expect(finished.status).toBe(200);
      expect(finished.body).toMatchObject({
        status: 'select',
        candidates: [
          { externalAccountId: '111', displayName: 'Quán Cà Phê A', alreadyConnected: false },
          { externalAccountId: '333', displayName: 'Tiệm Bánh B', alreadyConnected: false },
        ],
        connections: [],
        failed: [],
        skipped: 0,
      });
      expect(typeof finished.body.selectionId).toBe('string');
      expect(fake.exchanges.at(-1)).toEqual({ code: 'code-1', redirectUri: REDIRECT, codeVerifier: null, deferSubscribe: true });
      // Neither Page is connected or webhook-subscribed before explicit selection; no token leaked to response.
      expect(fake.subscribedIds).toEqual([]);
      expect(JSON.stringify(finished.body)).not.toContain('page-token-111');
      expect(JSON.stringify(finished.body)).not.toContain('page-token-333');
      const beforeSelect = await rpc('channels/list', await tokenFor(viewer), {});
      expect(beforeSelect.body.filter((c: { provider: string }) => c.provider === 'facebook_page')).toEqual([]);

      // Another admin, another org (same owner), a viewer, unconfigured provider, and unknown account ID are refused without burning the selection.
      const otherOrgRes = await rpc('org/create', await tokenFor(owner), { name: 'Tổ chức Khác', idempotencyKey: randomUUID() }, { slug: null });
      expect(otherOrgRes.status).toBe(200);
      const otherSlug = String(otherOrgRes.body?.slug);
      const selectionId = String(finished.body.selectionId);
      expect((await rpc('channels/oauthSelect', await tokenFor(viewer), { provider: 'facebook_page', selectionId, externalAccountIds: ['111'] })).status).toBe(403);
      expect((await rpc('channels/oauthSelect', await tokenFor(adminMember), { provider: 'facebook_page', selectionId, externalAccountIds: ['111'] })).body.code).toBe('OAUTH_SELECTION_INVALID');
      expect((await rpc('channels/oauthSelect', await tokenFor(owner), { provider: 'facebook_page', selectionId, externalAccountIds: ['111'] }, { slug: otherSlug })).body.code).toBe('OAUTH_SELECTION_INVALID');
      expect((await rpc('channels/oauthSelect', await tokenFor(owner), { provider: 'instagram', selectionId, externalAccountIds: ['111'] })).body.code).toBe('CHANNEL_PROVIDER_DISABLED');
      expect((await rpc('channels/oauthSelect', await tokenFor(owner), { provider: 'facebook_page', selectionId, externalAccountIds: ['999'] })).body.code).toBe('OAUTH_SELECTION_ACCOUNT_INVALID');

      // Owner picks only Page 111: only 111 connects and gets subscribed; 333 is left untouched.
      const selected = await rpc('channels/oauthSelect', await tokenFor(owner), { provider: 'facebook_page', selectionId, externalAccountIds: ['111'] });
      expect(selected.status).toBe(200);
      expect(selected.body).toMatchObject({
        connections: [{ displayName: 'Quán Cà Phê A', reconnected: false }],
        failed: [],
        skipped: 0,
      });
      expect(fake.subscribedIds).toEqual(['111']);
      expect((await rpc('channels/oauthSelect', await tokenFor(owner), { provider: 'facebook_page', selectionId, externalAccountIds: ['333'] })).body.code).toBe('OAUTH_SELECTION_USED');

      const listed = await rpc('channels/list', await tokenFor(viewer), {});
      expect(listed.body.filter((c: { provider: string }) => c.provider === 'facebook_page').map((c: { externalAccountId: string }) => c.externalAccountId)).toEqual(['111']);
      // The worker opens the sealed Page token for Page 111.
      const first = selected.body.connections[0].connectionId as string;
      const sealed = await worker.query<SealedChannelCredential>('kernel.channel.credential', { connectionId: first }, { actor: { type: 'system', component: 'test' }, orgId: org.orgId });
      expect(vault.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, { orgId: org.orgId, provider: 'facebook_page', externalAccountId: '111' })).toBe(
        JSON.stringify({ accessToken: 'page-token-111' }),
      );
      // A subsequent multi-page grant marks Page 111 as alreadyConnected: true and Page 333 as false.
      const secondStart = await start();
      fake.answer([page('111', 'Quán Cà Phê A', 'page-token-111'), page('333', 'Tiệm Bánh B', 'page-token-333')]);
      const secondFinish = await rpc('channels/oauthFinish', await tokenFor(owner), { provider: 'facebook_page', state: secondStart.body?.state, code: 'code-1b' });
      expect(secondFinish.status).toBe(200);
      expect(secondFinish.body.candidates).toEqual([
        { externalAccountId: '111', displayName: 'Quán Cà Phê A', alreadyConnected: true },
        { externalAccountId: '333', displayName: 'Tiệm Bánh B', alreadyConnected: false },
      ]);
      const secondSelect = await rpc('channels/oauthSelect', await tokenFor(owner), { provider: 'facebook_page', selectionId: secondFinish.body.selectionId, externalAccountIds: ['333'] });
      expect(secondSelect.status).toBe(200);
      expect(fake.subscribedIds).toEqual(['111', '333']);
      // No Page token, code or state in audit rows, events, idempotency records or connection rows.
      const dump = await admin(async (c) => {
        const parts: string[] = [];
        for (const q of [
          "SELECT detail::text || coalesce(input_sha256, '') AS t FROM ludy_kernel.audit_event WHERE org_id = $1",
          'SELECT payload::text AS t FROM ludy_kernel.outbox_event WHERE org_id = $1',
          "SELECT coalesce(response::text, '') AS t FROM ludy_kernel.idempotency_key WHERE org_id = $1",
          'SELECT row_to_json(c)::text AS t FROM ludy_kernel.channel_connection c WHERE org_id = $1',
        ]) {
          const { rows } = await c.query<{ t: string }>(q, [org.orgId]);
          parts.push(...rows.map((r) => r.t));
        }
        return parts.join('\n');
      });
      for (const secret of ['page-token-111', 'page-token-333', 'code-1', String(started.body?.state)]) expect(dump).not.toContain(secret);
    });

    it('finishes a single-page attempt once on oauthFinish, subscribes it, and reconnects a Page connected before', async () => {
      fake.subscribedIds.length = 0;
      const started = await start();
      fake.answer([page('111', 'Quán Cà Phê A (mới)', 'page-token-111b')]);
      const input = { provider: 'facebook_page', state: started.body?.state, code: 'code-2' };
      const first = await rpc('channels/oauthFinish', await tokenFor(owner), input);
      expect(first.body.status).toBe('connected');
      expect(first.body.connections).toMatchObject([{ displayName: 'Quán Cà Phê A (mới)', reconnected: true }]);
      expect(fake.subscribedIds).toEqual(['111']);
      const again = await rpc('channels/oauthFinish', await tokenFor(owner), input);
      expect(again).toMatchObject({ status: 409, body: { code: 'OAUTH_STATE_USED' } });
    });

    it('keeps the accounts that connected when another fails in oauthSelect, and says which did not (#375, #9012)', async () => {
      fake.subscribedIds.length = 0;
      const started = await start();
      // A name over the connect command's 200 characters: that one account is refused, the others connect.
      fake.answer([page('551', 'Trang D', 'page-token-551'), page('552', 'X'.repeat(201), 'page-token-552'), page('553', 'Trang E', 'page-token-553')]);
      const finished = await rpc('channels/oauthFinish', await tokenFor(owner), { provider: 'facebook_page', state: started.body?.state, code: 'code-p' });
      expect(finished.status).toBe(200);
      expect(finished.body.status).toBe('select');
      const selected = await rpc('channels/oauthSelect', await tokenFor(owner), {
        provider: 'facebook_page',
        selectionId: finished.body.selectionId,
        externalAccountIds: ['551', '552', '553'],
      });
      expect(selected.status).toBe(200);
      expect(selected.body.connections.map((c: { displayName: string }) => c.displayName)).toEqual(['Trang D', 'Trang E']);
      expect(selected.body.failed).toEqual([{ displayName: 'X'.repeat(201), code: 'VALIDATION' }]);
      expect(selected.body.skipped).toBe(0);
      expect(fake.subscribedIds).toEqual(['551', '553']);

      // When none connects, the grant is an error as before.
      const again = await start();
      fake.answer([page('554', 'Y'.repeat(201), 'page-token-554')]);
      expect(await rpc('channels/oauthFinish', await tokenFor(owner), { provider: 'facebook_page', state: again.body?.state, code: 'code-q' })).toMatchObject({ status: 422, body: { code: 'VALIDATION' } });
    });

    it('refuses a state started by someone else, an unknown state and a viewer', async () => {
      expect((await start(viewer)).status).toBe(403);
      const started = await start();
      const stolen = await rpc('channels/oauthFinish', await tokenFor(viewer), { provider: 'facebook_page', state: started.body?.state, code: 'code-3' });
      expect(stolen.status).toBe(403);
      const unknown = await rpc('channels/oauthFinish', await tokenFor(owner), { provider: 'facebook_page', state: 'A'.repeat(43), code: 'code-3' });
      expect(unknown).toMatchObject({ status: 400, body: { code: 'OAUTH_STATE_INVALID' } });
      // The owner's own attempt is still usable after those tries.
      fake.answer([page('444', 'Trang C', 'page-token-444')]);
      expect((await rpc('channels/oauthFinish', await tokenFor(owner), { provider: 'facebook_page', state: started.body?.state, code: 'code-3' })).status).toBe(200);
    });

    it('answers a refused code, a missing permission and no Pages with fixed messages, and uses the attempt up', async () => {
      const cases: [ConnectedAccount[] | Error, number, string][] = [
        [new ConnectorError('invalid_grant', 'This authorization code has been used.', '100'), 400, 'OAUTH_CODE_REJECTED'],
        [new ConnectorError('denied', 'Meta did not grant pages_manage_posts', 'MISSING_PERMISSION'), 422, 'OAUTH_PERMISSION_MISSING'],
        [new ConnectorError('provider', 'Service temporarily unavailable', '2'), 503, 'OAUTH_PROVIDER_FAILED'],
        [[], 422, 'CHANNEL_NO_ACCOUNTS'],
      ];
      for (const [answer, status, code] of cases) {
        const started = await start();
        fake.answer(answer);
        const input = { provider: 'facebook_page', state: started.body?.state, code: 'code-x' };
        const failed = await rpc('channels/oauthFinish', await tokenFor(owner), input);
        expect(failed).toMatchObject({ status, body: { code } });
        expect(JSON.stringify(failed.body)).not.toContain('Meta');
        expect((await rpc('channels/oauthFinish', await tokenFor(owner), input)).body.code).toBe('OAUTH_STATE_USED');
      }
    });

    it('refuses to start without a credential key, and does not offer the provider', async () => {
      const noKey = await rpc('channels/oauthStart', await tokenFor(owner), { provider: 'facebook_page' }, { app: 'noKey' });
      expect(noKey).toMatchObject({ status: 503, body: { code: 'BROKER_NOT_CONFIGURED' } });
      const config = (await (await apps.noKey.request('/api/config')).json()) as { channels: unknown };
      expect(config.channels).toEqual({ sandbox: true, bluesky: false, telegram: false, mastodon: false, discord: false, wordpress: false, oauth: [] });
    });

    it('answers 404 for a provider the deployment did not configure', async () => {
      const off = await rpc('channels/oauthStart', await tokenFor(owner), { provider: 'facebook_page' }, { app: 'sandboxOff' });
      expect(off).toMatchObject({ status: 404, body: { code: 'CHANNEL_PROVIDER_DISABLED' } });
    });

    it('carries the comments choice across Threads OAuth connect and reconnect (#3140)', async () => {
      threadsCalls.length = 0;
      // 1. Unticked attempt: even though GET /me/replies would succeed (earlier Meta grant), it is never probed and threads_read_replies is not recorded.
      const unticked = await rpc('channels/oauthStart', await tokenFor(owner), { provider: 'threads' }, { app: 'threads' });
      expect(unticked.status).toBe(200);
      expect(new URL(String(unticked.body?.authorizeUrl)).searchParams.get('scope')).not.toContain('threads_read_replies');
      const finishedUnticked = await rpc(
        'channels/oauthFinish',
        await tokenFor(owner),
        { provider: 'threads', state: unticked.body?.state, code: 'code-t1' },
        { app: 'threads' },
      );
      expect(finishedUnticked.status).toBe(200);
      expect(threadsCalls.some((c) => c.endsWith('/v1.0/me/replies'))).toBe(false);
      const listUnticked = (await rpc('channels/list', await tokenFor(owner), {}, { app: 'threads' })).body as Array<{ provider: string; scopes: string[] }>;
      expect(listUnticked.find((c) => c.provider === 'threads')?.scopes).not.toContain('threads_read_replies');

      // 2. Ticked attempt: probes GET /me/replies and records threads_read_replies.
      threadsCalls.length = 0;
      const ticked = await rpc('channels/oauthStart', await tokenFor(owner), { provider: 'threads', comments: true }, { app: 'threads' });
      expect(ticked.status).toBe(200);
      expect(new URL(String(ticked.body?.authorizeUrl)).searchParams.get('scope')).toContain('threads_read_replies');
      const finishedTicked = await rpc(
        'channels/oauthFinish',
        await tokenFor(owner),
        { provider: 'threads', state: ticked.body?.state, code: 'code-t2' },
        { app: 'threads' },
      );
      expect(finishedTicked.status).toBe(200);
      expect(threadsCalls.some((c) => c.endsWith('/v1.0/me/replies'))).toBe(true);
      const listTicked = (await rpc('channels/list', await tokenFor(owner), {}, { app: 'threads' })).body as Array<{ provider: string; scopes: string[] }>;
      expect(listTicked.find((c) => c.provider === 'threads')?.scopes).toContain('threads_read_replies');

      // 3. Reconnecting without comments clears threads_read_replies instead of reusing the earlier grant.
      threadsCalls.length = 0;
      const untickedAgain = await rpc('channels/oauthStart', await tokenFor(owner), { provider: 'threads' }, { app: 'threads' });
      expect((await rpc('channels/oauthFinish', await tokenFor(owner), { provider: 'threads', state: untickedAgain.body?.state, code: 'code-t3' }, { app: 'threads' })).status).toBe(200);
      expect(threadsCalls.some((c) => c.endsWith('/v1.0/me/replies'))).toBe(false);
      const listReconnected = (await rpc('channels/list', await tokenFor(owner), {}, { app: 'threads' })).body as Array<{ provider: string; scopes: string[] }>;
      expect(listReconnected.find((c) => c.provider === 'threads')?.scopes).not.toContain('threads_read_replies');
    });
  });

  it('keeps a Social provider ending in _ads visible in channels/list while excluding AD_PROVIDERS (#2249)', async () => {
    const inserted: string[] = [];
    try {
      const socialIds = ['social_ads', 'threads_social_ads'] as const;
      await admin(async (c) => {
        for (const provider of [...socialIds, ...AD_PROVIDERS]) {
          const id = randomUUID();
          inserted.push(id);
          await c.query(
            `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by, status)
             VALUES ($1, $2, $3, $4, $5, $6, 'active')`,
            [org.orgId, id, provider, `acct-${id.slice(0, 8)}`, `Channel ${provider}`, owner.userId],
          );
        }
      });
      const listed = await rpc('channels/list', await tokenFor(owner), {});
      expect(listed.status).toBe(200);
      const providers = (listed.body as Array<{ provider: string }>).map((c) => c.provider);
      for (const socialProvider of socialIds) expect(providers).toContain(socialProvider);
      for (const adProvider of AD_PROVIDERS) expect(providers).not.toContain(adProvider);
    } finally {
      if (inserted.length > 0) {
        await admin((c) => c.query('DELETE FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = ANY ($2::uuid[])', [org.orgId, inserted]));
      }
    }
  });
});
