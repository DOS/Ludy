// Channel connections through the API (ADR-0025, Social plan S2, issue #232): the sandbox channel connects,
// reconnects and disconnects; members list connections and never see a credential; without a credential key or
// with the sandbox off, nothing connects. The security properties are in test/invariant/channel-credentials.db.test.ts.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { AD_PROVIDERS } from '@ludy/kernel-contract';
import { buildKernelCommands, hubGrantLockKey, kernelQueries, type ChannelConnectInput, type SealedChannelCredential } from '@ludy/kernel';
import { CredentialVault, parseVaultKey, Runtime, type BlobStore } from '@ludy/kernel-runtime';
import {
  ConnectorError,
  OAuthHubClient,
  SocialOAuthHubConnector,
  ThreadsConnector,
  type CalendarAdapter,
  type ConnectedAccount,
  type Fetch,
  type MeetingPlatformAdapter,
  type MeetingPlatformOAuth,
  type OAuthConnector,
} from '@ludy/channel';
import { createAuthenticator } from '../src/auth.ts';
import {
  destroyChannelOAuthAttemptMetaByHash,
  saveChannelOAuthAttemptMeta,
} from '../src/auth-oauth-attempt.ts';
import { sweepChannelHubRevokes, type ChannelHubRevoker } from '../src/channel-refresh.ts';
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
  let workerDb: Db;
  let runtime: Runtime;
  let worker: Runtime;
  let config: ReturnType<typeof loadConfig>;
  let apps: Record<'on' | 'noKey' | 'sandboxOff' | 'threads' | 'dual' | 'fbHub', ReturnType<typeof createHttpApp>>;
  const fbHubState = {
    hubId: randomUUID(),
    mode: 'ok' as 'ok' | 'expired' | 'publish_only' | 'meta_revoked',
    subscribed: [] as string[],
    unsubscribed: [] as string[],
  };
  const fbHubFetch: Fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'oauth-hub.example.test') {
      if (fbHubState.mode === 'expired') {
        return new Response(JSON.stringify({ code: 'needs_reauth' }), { status: 403 });
      }
      const scopes =
        fbHubState.mode === 'publish_only'
          ? ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement']
          : [
              'pages_show_list',
              'pages_manage_posts',
              'pages_read_engagement',
              'pages_read_user_content',
              'pages_manage_metadata',
              'pages_messaging',
              'leads_retrieval',
            ];
      return new Response(
        JSON.stringify({
          connectionId: fbHubState.hubId,
          provider: 'facebook-page',
          access_token: 'RAW-HUB-USER-TOKEN-NEVER-LEAK',
          expires_at: '2027-06-01T00:00:00.000Z',
          scopes,
          metadata: {
            accounts: [
              { id: '20001', name: 'Page Active', access_token: 'RAW-PAGE-TOKEN-20001', tasks: ['CREATE_CONTENT'] },
              { id: '20002', name: 'Page Expired', access_token: 'RAW-PAGE-TOKEN-20002', tasks: ['CREATE_CONTENT'] },
              { id: '20003', name: 'Page Available', access_token: 'RAW-PAGE-TOKEN-20003', tasks: ['CREATE_CONTENT'] },
            ],
          },
        }),
        { status: 200 },
      );
    }
    const match = /\/(\d+)\/subscribed_apps$/.exec(url.pathname);
    if (match && init?.method === 'POST') {
      fbHubState.subscribed.push(match[1] as string);
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (match && init?.method === 'DELETE') {
      fbHubState.unsubscribed.push(match[1] as string);
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    const pageProbe = /\/v24\.0\/(\d+)$/.exec(url.pathname);
    if (pageProbe && (init?.method ?? 'GET') === 'GET') {
      if (fbHubState.mode === 'meta_revoked') {
        return new Response(JSON.stringify({ error: { code: 190, message: 'Token revoked' } }), { status: 400 });
      }
      return new Response(JSON.stringify({ id: pageProbe[1] }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
  };
  const fbHubClient = new OAuthHubClient({
    baseUrl: 'https://oauth-hub.example.test',
    apiKey: 'test-fb-hub-key-0123456789',
    fetch: fbHubFetch,
  });
  const fbHubConnector = new SocialOAuthHubConnector('facebook_page', fbHubClient, { fetch: fbHubFetch });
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
  const memberUser: Account = { subject: randomUUID(), email: 'member@channels-api.test', session: randomUUID(), userId: '' };
  const viewer: Account = { subject: randomUUID(), email: 'viewer@channels-api.test', session: randomUUID(), userId: '' };
  const fakeCalendarAdapter: CalendarAdapter = {
    provider: 'google',
    oauthProvider: 'google_calendar',
    pkce: true,
    authorizeUrl: ({ state, redirectUri }) =>
      `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(redirectUri)}`,
    exchange: async () => ({
      externalAccount: 'member@channels-api.test',
      displayName: 'Member Google Calendar',
      scopes: ['https://www.googleapis.com/auth/calendar.freebusy'],
      expiresAt: new Date(Date.now() + 3_600_000),
      secret: JSON.stringify({ accessToken: 'cal-access', refreshToken: 'cal-refresh' }),
    }),
    refresh: async () => ({ failed: 'unused' }),
    busy: async () => ({ busy: [] }),
    revoke: async () => ({ revoked: true }),
    events: async () => ({ events: [] }),
    writeEvent: async () => ({ ok: true }),
    removeEvent: async () => ({ ok: true }),
  };
  const fakeZoomAdapter: MeetingPlatformAdapter & MeetingPlatformOAuth = {
    provider: 'zoom',
    oauthProvider: 'zoom_recordings',
    hosts: ['api.zoom.us'],
    pkce: true,
    authorizeUrl: ({ state, redirectUri }) =>
      `https://zoom.us/oauth/authorize?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(redirectUri)}`,
    exchange: async () => ({
      externalAccount: 'member@channels-api.test',
      displayName: 'Member Zoom',
      scopes: ['cloud_recording:read:list_user_recordings'],
      expiresAt: new Date(Date.now() + 3_600_000),
      secret: JSON.stringify({ accessToken: 'zoom-access', refreshToken: 'zoom-refresh' }),
    }),
    list: async () => [],
    prepareDownload: async () => {
      throw new Error('unused');
    },
  };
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

  async function rpc(
    path: string,
    token: string,
    input: unknown,
    options: { slug?: string | null; app?: keyof typeof apps; origin?: string } = {},
  ) {
    const slug = options.slug === undefined ? org.slug : options.slug;
    const response = await apps[options.app ?? 'on'].request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(slug ? { 'x-ludy-org': slug } : {}),
        ...(options.origin ? { origin: options.origin } : {}),
      },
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
    const defs = { commands: buildKernelCommands({ orgCreateLimits: { perDay: 50, total: 50 } }), queries: kernelQueries({ inboundDomain: null }) };
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(defs);
    workerDb = createDb(workerPool);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(defs);
    config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    const dualConfig = loadConfig({
      DATABASE_URL: appUrl,
      PUBLIC_URL: 'https://api.ludy.vn',
      APP_URL: 'https://app.ludy.vn',
      APP_URL_ALIASES: 'https://app.ludy.so',
      CORS_ALLOWED_ORIGINS: 'https://app.ludy.vn,https://app.ludy.so',
      AUTH_UPSTREAM_URL: 'http://auth:9999',
      AUTH_SESSION_CHECK: 'jwt',
      EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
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
      fbHub: make({ broker: vault, sandbox: true, connectors: { facebook_page: fbHubConnector }, publicUrl: 'https://ludy.example/' }),
      dual: createHttpApp({
        config: dualConfig,
        runtime,
        store,
        authenticate: createAuthenticator(dualConfig, db),
        pool,
        aiEnabled: false,
        channels: {
          broker: vault,
          sandbox: true,
          connectors: { facebook_page: fake.connector },
          calendars: { google_calendar: fakeCalendarAdapter },
          meetingPlatforms: { zoom: fakeZoomAdapter },
          publicUrl: 'https://app.ludy.vn',
        },
      }),
    };

    for (const who of [owner, adminMember, memberUser, viewer]) {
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
    const inviteMember = await rpc('org/invite', await tokenFor(owner, { mfa: true }), { email: memberUser.email, role: 'member' });
    expect(inviteMember.status).toBe(200);
    const acceptedMember = await rpc('invites/accept', await tokenFor(memberUser), { token: String(inviteMember.body?.acceptPath).split('#')[1] }, { slug: null });
    expect(acceptedMember.status).toBe(200);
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

  const asUser = (who: Account) => ({ type: 'user' as const, userId: who.userId, sessionId: who.session, aal: 'aal1' as const });

  async function createTestOrg(creator: Account, name: string): Promise<{ orgId: string; slug: string }> {
    const res = await rpc('org/create', await tokenFor(creator), { name, idempotencyKey: randomUUID() }, { slug: null });
    expect(res.status).toBe(200);
    return { orgId: String(res.body?.orgId), slug: String(res.body?.slug) };
  }

  async function connectChannel(
    targetOrgId: string,
    actor: Account,
    params: {
      provider: string;
      externalAccountId: string;
      displayName: string;
      scopes?: string[];
      oauthHub: { slug: string; connectionId: string } | null;
    },
  ): Promise<{ connectionId: string; reconnected: boolean }> {
    const payload = params.oauthHub
      ? JSON.stringify({
          kind: 'oauth_hub_ref',
          version: 1,
          hubSlug: params.oauthHub.slug,
          hubConnectionId: params.oauthHub.connectionId,
          externalAccountId: params.externalAccountId,
        })
      : JSON.stringify({ accessToken: `direct-${params.externalAccountId}` });
    const sealed = vault.seal(payload, { orgId: targetOrgId, provider: params.provider, externalAccountId: params.externalAccountId });
    const command: ChannelConnectInput = {
      provider: params.provider,
      externalAccountId: params.externalAccountId,
      displayName: params.displayName,
      scopes: params.scopes ?? ['manage_posts'],
      expiresAt: null,
      credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      oauthHub: params.oauthHub,
    };
    return runtime.execute<{ connectionId: string; reconnected: boolean }>('kernel.channel.connect', command, {
      actor: asUser(actor),
      orgId: targetOrgId,
    });
  }

  describe('external OAuth hub grant tracking & revocation (#9255)', () => {

    async function hubRowsFor(targetOrgId: string, externalAccountId: string) {
      const { rows } = await admin((c) =>
        c.query<{
          id: string;
          status: string;
          status_reason: string | null;
          oauth_hub_slug: string | null;
          oauth_hub_connection_id: string | null;
          oauth_hub_grantor_id: string | null;
          oauth_hub_revoke_pending: boolean;
          oauth_hub_revoke_attempts: number;
          oauth_hub_revoke_next_at: Date | null;
        }>(
          `SELECT id, status, status_reason, oauth_hub_slug, oauth_hub_connection_id, oauth_hub_grantor_id, oauth_hub_revoke_pending, oauth_hub_revoke_attempts, oauth_hub_revoke_next_at
           FROM ludy_kernel.channel_connection
           WHERE org_id = $1 AND external_account_id = $2
           ORDER BY status = 'revoked', status_changed_at ASC, id ASC`,
          [targetOrgId, externalAccountId],
        ),
      );
      return rows;
    }

    it('queues superseded hub grants on reconnect (hub -> new hub and hub -> direct) and revokes unshared grants via worker sweep', async () => {
      const hubOrg = await createTestOrg(owner, 'Hub Superseded Org');
      const grantA = randomUUID();
      const grantB = randomUUID();

      const first = await connectChannel(hubOrg.orgId, owner, {
        provider: 'facebook_page',
        externalAccountId: 'fb-sup-1',
        displayName: 'Page Sup 1',
        oauthHub: { slug: 'facebook-page', connectionId: grantA },
      });
      expect(first.reconnected).toBe(false);

      // Reconnecting the active Page to a new hub grant keeps the row id on grantB and records a revoked superseded row for grantA.
      const second = await connectChannel(hubOrg.orgId, owner, {
        provider: 'facebook_page',
        externalAccountId: 'fb-sup-1',
        displayName: 'Page Sup 1 (new grant)',
        oauthHub: { slug: 'facebook-page', connectionId: grantB },
      });
      expect(second).toEqual({ connectionId: first.connectionId, reconnected: true });

      const afterHubSwap = await hubRowsFor(hubOrg.orgId, 'fb-sup-1');
      expect(afterHubSwap).toHaveLength(2);
      expect(afterHubSwap[0]).toMatchObject({
        id: first.connectionId,
        status: 'active',
        status_reason: null,
        oauth_hub_slug: 'facebook-page',
        oauth_hub_connection_id: grantB,
        oauth_hub_revoke_pending: false,
      });
      expect(afterHubSwap[1]).toMatchObject({
        status: 'revoked',
        status_reason: 'superseded',
        oauth_hub_slug: 'facebook-page',
        oauth_hub_connection_id: grantA,
        oauth_hub_revoke_pending: true,
        oauth_hub_revoke_attempts: 0,
      });
      expect(afterHubSwap[1]?.id).not.toBe(first.connectionId);

      // Default channels/list continues exposing only the single active connection (not superseded tombstones).
      const activeList = await rpc('channels/list', await tokenFor(owner), {}, { slug: hubOrg.slug });
      expect(activeList.status).toBe(200);
      expect(activeList.body).toHaveLength(1);
      expect(activeList.body[0]?.id).toBe(first.connectionId);

      const calls: Array<{ slug: string; id: string }> = [];
      const revoker: ChannelHubRevoker = {
        revokeConnection: async (slug, id) => {
          calls.push({ slug, id });
          return { how: 'revoked' };
        },
      };
      const sweepOne = await sweepChannelHubRevokes({ runtime: worker, workerDb, revoker });
      expect(sweepOne).toEqual({ revoked: 1, gone: 0, shared: 0, retried: 0, skipped: false });
      expect(calls).toEqual([{ slug: 'facebook-page', id: grantA }]);

      const afterFirstSweep = await hubRowsFor(hubOrg.orgId, 'fb-sup-1');
      expect(afterFirstSweep[0]).toMatchObject({ id: first.connectionId, status: 'active', oauth_hub_connection_id: grantB });
      expect(afterFirstSweep[1]).toMatchObject({
        status: 'revoked',
        status_reason: 'superseded',
        oauth_hub_slug: null,
        oauth_hub_connection_id: null,
        oauth_hub_revoke_pending: false,
      });

      // Switching from hub to direct OAuth queues grantB for revocation too.
      const toDirect = await connectChannel(hubOrg.orgId, owner, {
        provider: 'facebook_page',
        externalAccountId: 'fb-sup-1',
        displayName: 'Page Sup 1 (direct)',
        oauthHub: null,
      });
      expect(toDirect).toEqual({ connectionId: first.connectionId, reconnected: true });

      const goneRevoker: ChannelHubRevoker = {
        revokeConnection: async (slug, id) => {
          calls.push({ slug, id });
          return { how: 'gone' };
        },
      };
      const sweepTwo = await sweepChannelHubRevokes({ runtime: worker, workerDb, revoker: goneRevoker });
      expect(sweepTwo).toEqual({ revoked: 0, gone: 1, shared: 0, retried: 0, skipped: false });
      expect(calls).toEqual([
        { slug: 'facebook-page', id: grantA },
        { slug: 'facebook-page', id: grantB },
      ]);
      const finalRows = await hubRowsFor(hubOrg.orgId, 'fb-sup-1');
      expect(finalRows.every((r) => !r.oauth_hub_revoke_pending && r.oauth_hub_connection_id === null && r.oauth_hub_grantor_id === null)).toBe(true);
    });

    it('defers revocation when another channel in the org or another active org shares the grant, ignoring closed tenants', async () => {
      const orgOne = await createTestOrg(owner, 'Hub Share Org 1');
      const orgTwo = await createTestOrg(adminMember, 'Hub Share Org 2');
      const orgClosed = await createTestOrg(adminMember, 'Hub Share Org Closed');
      const grantSameOrg = randomUUID();
      const grantOther = randomUUID();
      const grantCrossOrg = randomUUID();
      const grantClosed = randomUUID();

      // Same-org siblings share grantSameOrg: replacing Page 1 must NOT queue revocation while Page 2 holds grantSameOrg.
      const p1 = await connectChannel(orgOne.orgId, owner, {
        provider: 'facebook_page',
        externalAccountId: 'fb-sib-1',
        displayName: 'Sibling 1',
        oauthHub: { slug: 'facebook-page', connectionId: grantSameOrg },
      });
      await connectChannel(orgOne.orgId, owner, {
        provider: 'facebook_page',
        externalAccountId: 'fb-sib-2',
        displayName: 'Sibling 2',
        oauthHub: { slug: 'facebook-page', connectionId: grantSameOrg },
      });
      await connectChannel(orgOne.orgId, owner, {
        provider: 'facebook_page',
        externalAccountId: 'fb-sib-1',
        displayName: 'Sibling 1 Switched',
        oauthHub: { slug: 'facebook-page', connectionId: grantOther },
      });
      expect(await hubRowsFor(orgOne.orgId, 'fb-sib-1')).toHaveLength(1);

      await runtime.execute('kernel.channel.disconnect', { connectionId: p1.connectionId }, { actor: asUser(owner), orgId: orgOne.orgId });

      // Cross-org siblings share grantCrossOrg across active tenants; closed tenant holding grantClosed must be ignored.
      const oaOne = await connectChannel(orgOne.orgId, owner, {
        provider: 'zalo_oa',
        externalAccountId: 'oa-cross-1',
        displayName: 'Zalo Cross 1',
        oauthHub: { slug: 'zalo-oa', connectionId: grantCrossOrg },
      });
      const oaTwo = await connectChannel(orgTwo.orgId, adminMember, {
        provider: 'zalo_oa',
        externalAccountId: 'oa-cross-2',
        displayName: 'Zalo Cross 2',
        oauthHub: { slug: 'zalo-oa', connectionId: grantCrossOrg },
      });
      await connectChannel(orgClosed.orgId, adminMember, {
        provider: 'zalo_oa',
        externalAccountId: 'oa-closed',
        displayName: 'Zalo Closed',
        oauthHub: { slug: 'zalo-oa', connectionId: grantClosed },
      });
      await admin((c) => c.query("UPDATE ludy_kernel.tenant SET status = 'closed' WHERE org_id = $1", [orgClosed.orgId]));

      const oaClosedLive = await connectChannel(orgOne.orgId, owner, {
        provider: 'zalo_oa',
        externalAccountId: 'oa-live-closed-peer',
        displayName: 'Zalo Live',
        oauthHub: { slug: 'zalo-oa', connectionId: grantClosed },
      });
      await runtime.execute('kernel.channel.disconnect', { connectionId: oaOne.connectionId }, { actor: asUser(owner), orgId: orgOne.orgId });
      await runtime.execute('kernel.channel.disconnect', { connectionId: oaClosedLive.connectionId }, { actor: asUser(owner), orgId: orgOne.orgId });

      const { rows: dueRows } = await sql<{ hub_connection_id: string; shared: boolean }>`
        SELECT hub_connection_id, shared FROM ludy_kernel.channel_hub_revoke_due(20)`.execute(workerDb);
      expect(dueRows.find((r) => r.hub_connection_id === grantCrossOrg)?.shared).toBe(true);
      expect(dueRows.find((r) => r.hub_connection_id === grantClosed)?.shared).toBe(false);

      const { rows: closedShared } = await sql<{ shared: boolean }>`
        SELECT ludy_kernel.channel_hub_revoke_shared('zalo-oa', ${grantClosed}::uuid) AS shared`.execute(workerDb);
      expect(closedShared[0]?.shared).toBe(false);

      const revokedIds: string[] = [];
      const revoker: ChannelHubRevoker = {
        revokeConnection: async (_slug, id) => {
          revokedIds.push(id);
          return { how: 'revoked' };
        },
      };
      const outcome = await sweepChannelHubRevokes({ runtime: worker, workerDb, revoker });
      expect(outcome).toEqual({ revoked: 2, gone: 0, shared: 1, retried: 0, skipped: false });
      expect(revokedIds.sort()).toEqual([grantClosed, grantOther].sort());

      // Now orgTwo disconnects the last live reference to grantCrossOrg, allowing external revocation.
      await runtime.execute('kernel.channel.disconnect', { connectionId: oaTwo.connectionId }, { actor: asUser(adminMember), orgId: orgTwo.orgId });
      revokedIds.length = 0;
      const finalOutcome = await sweepChannelHubRevokes({ runtime: worker, workerDb, revoker });
      expect(finalOutcome).toEqual({ revoked: 1, gone: 0, shared: 0, retried: 0, skipped: false });
      expect(revokedIds).toEqual([grantCrossOrg]);

      // Drain remaining active Page 2 grantSameOrg cleanly so later tests start with an empty revoke queue.
      await connectChannel(orgOne.orgId, owner, {
        provider: 'facebook_page',
        externalAccountId: 'fb-sib-2',
        displayName: 'Sibling 2 Direct',
        oauthHub: null,
      });
      await sweepChannelHubRevokes({ runtime: worker, workerDb, revoker });
    });

    it('clears superseded pending revoke when reconnected with the same grant, schedules retry backoff, and respects hub_grant advisory lock', async () => {
      const lockOrg = await createTestOrg(adminMember, 'Hub Retry Lock Org');
      const grantReused = randomUUID();
      const grantTmp = randomUUID();

      const conn = await connectChannel(lockOrg.orgId, adminMember, {
        provider: 'x',
        externalAccountId: 'x-reused-1',
        displayName: 'X Account',
        oauthHub: { slug: 'x', connectionId: grantReused },
      });
      await connectChannel(lockOrg.orgId, adminMember, {
        provider: 'x',
        externalAccountId: 'x-reused-1',
        displayName: 'X Account Tmp',
        oauthHub: { slug: 'x', connectionId: grantTmp },
      });
      // Reconnecting back to grantReused before the sweep cancels grantReused's superseded pending revoke while keeping grantTmp queued.
      await connectChannel(lockOrg.orgId, adminMember, {
        provider: 'x',
        externalAccountId: 'x-reused-1',
        displayName: 'X Account Back',
        oauthHub: { slug: 'x', connectionId: grantReused },
      });

      const revokedIds: string[] = [];
      const okRevoker: ChannelHubRevoker = {
        revokeConnection: async (_slug, id) => {
          revokedIds.push(id);
          return { how: 'revoked' };
        },
      };
      expect(await sweepChannelHubRevokes({ runtime: worker, workerDb, revoker: okRevoker })).toEqual({
        revoked: 1,
        gone: 0,
        shared: 0,
        retried: 0,
        skipped: false,
      });
      expect(revokedIds).toEqual([grantTmp]);

      await runtime.execute('kernel.channel.disconnect', { connectionId: conn.connectionId }, { actor: asUser(adminMember), orgId: lockOrg.orgId });

      // When a concurrent connect transaction holds hubGrantLockKey('x', grantReused), the sweep skips it without calling hub.
      revokedIds.length = 0;
      const lockHolder = new pg.Client({ connectionString: adminUrl });
      await lockHolder.connect();
      try {
        await lockHolder.query('BEGIN');
        await lockHolder.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [hubGrantLockKey('x', grantReused)]);
        const lockedSweep = await sweepChannelHubRevokes({ runtime: worker, workerDb, revoker: okRevoker });
        expect(lockedSweep).toEqual({ revoked: 0, gone: 0, shared: 0, retried: 0, skipped: false });
        expect(revokedIds).toEqual([]);
        await lockHolder.query('COMMIT');
      } finally {
        await lockHolder.end();
      }

      // Transient error increments attempts and sets future backoff so an immediate re-sweep waits.
      const failingRevoker: ChannelHubRevoker = {
        revokeConnection: async () => {
          throw new Error('HUB_TEMPORARILY_UNAVAILABLE');
        },
      };
      expect(await sweepChannelHubRevokes({ runtime: worker, workerDb, revoker: failingRevoker })).toEqual({
        revoked: 0,
        gone: 0,
        shared: 0,
        retried: 1,
        skipped: false,
      });
      const failedRow = (await hubRowsFor(lockOrg.orgId, 'x-reused-1')).find((r) => r.id === conn.connectionId);
      expect(failedRow).toMatchObject({ status: 'revoked', oauth_hub_revoke_pending: true, oauth_hub_revoke_attempts: 1 });
      expect(failedRow?.oauth_hub_revoke_next_at).not.toBeNull();
      expect((failedRow?.oauth_hub_revoke_next_at?.getTime() ?? 0) > Date.now()).toBe(true);

      // Next sweep skips the backed-off row until its next_at elapses.
      expect(await sweepChannelHubRevokes({ runtime: worker, workerDb, revoker: okRevoker })).toEqual({
        revoked: 0,
        gone: 0,
        shared: 0,
        retried: 0,
        skipped: false,
      });

      await admin((c) => c.query("UPDATE ludy_kernel.channel_connection SET oauth_hub_revoke_next_at = now() - interval '1 second' WHERE id = $1", [conn.connectionId]));
      expect(await sweepChannelHubRevokes({ runtime: worker, workerDb, revoker: okRevoker })).toEqual({
        revoked: 1,
        gone: 0,
        shared: 0,
        retried: 0,
        skipped: false,
      });
      expect(revokedIds).toEqual([grantReused]);
    });
  });

  describe('dual-domain OAuth bounce & cross-tab recovery (#13286)', () => {
    async function returnOriginOf(provider: string, state: string, appKey: keyof typeof apps = 'dual') {
      const res = await apps[appKey].request('/api/channels/oauth/return-origin', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, state }),
      });
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      return { status: res.status, cacheControl: res.headers.get('cache-control'), body };
    }

    it('records allowlisted alias returnOrigin, serves it unauthenticated without PII or consuming state, and rejects non-allowlisted origins', async () => {
      const ownerTok = await tokenFor(owner);

      // 1. Attempt started on allowlisted alias domain https://app.ludy.so
      const fromAlias = await rpc(
        'channels/oauthStart',
        ownerTok,
        { provider: 'facebook_page' },
        { app: 'dual', origin: 'https://app.ludy.so' },
      );
      expect(fromAlias.status).toBe(200);
      const aliasState = String(fromAlias.body?.state);
      // Provider redirect_uri still uses canonical APP_URL (zero external OAuth Hub reconfiguration).
      expect(String(fromAlias.body?.authorizeUrl)).toContain(encodeURIComponent('https://app.ludy.vn/channels/oauth/facebook_page/callback'));

      // Raw state must never be stored in oauth_record.
      const rawLeak = await admin((c) =>
        c.query<{ hit: number }>(
          "SELECT count(*)::int AS hit FROM ludy_kernel.oauth_record WHERE model = 'ChannelOAuthAttempt' AND payload::text LIKE $1",
          [`%${aliasState}%`],
        ),
      );
      expect(rawLeak.rows[0]?.hit).toBe(0);

      // Unauthenticated lookup returns ONLY { returnOrigin } with Cache-Control: no-store and no PII.
      const bounce = await returnOriginOf('facebook_page', aliasState);
      expect(bounce.status).toBe(200);
      expect(bounce.cacheControl).toBe('no-store');
      expect(bounce.body).toEqual({ returnOrigin: 'https://app.ludy.so' });
      expect(Object.keys(bounce.body ?? {})).toEqual(['returnOrigin']);

      // Wrong provider or unknown state yields uniform { returnOrigin: null }.
      expect(await returnOriginOf('instagram', aliasState)).toMatchObject({ status: 200, body: { returnOrigin: null } });
      expect(await returnOriginOf('facebook_page', 'Z'.repeat(43))).toMatchObject({ status: 200, body: { returnOrigin: null } });

      // Lookup does NOT consume the attempt: a second lookup still returns the alias origin, and oauthFinish still succeeds.
      expect(await returnOriginOf('facebook_page', aliasState)).toMatchObject({ status: 200, body: { returnOrigin: 'https://app.ludy.so' } });
      fake.answer([page('881', 'Alias Page', 'alias-token-1')]);
      const finished = await rpc('channels/oauthFinish', ownerTok, { provider: 'facebook_page', state: aliasState, code: 'code-alias' }, { app: 'dual' });
      expect(finished.status).toBe(200);
      expect(finished.body.status).toBe('connected');

      // Once consumed by oauthFinish, return-origin immediately clears to null.
      expect(await returnOriginOf('facebook_page', aliasState)).toMatchObject({ status: 200, body: { returnOrigin: null } });

      // 2. Attempt started on canonical APP_URL needs no bounce (returnOrigin: null).
      const fromCanonical = await rpc(
        'channels/oauthStart',
        ownerTok,
        { provider: 'facebook_page' },
        { app: 'dual', origin: 'https://app.ludy.vn' },
      );
      expect(fromCanonical.status).toBe(200);
      expect(await returnOriginOf('facebook_page', String(fromCanonical.body?.state))).toMatchObject({
        status: 200,
        body: { returnOrigin: null },
      });

      // 3. Attempt with non-allowlisted Origin header (open-redirect attempt) is ignored and never stored/returned.
      const fromEvil = await rpc(
        'channels/oauthStart',
        ownerTok,
        { provider: 'facebook_page' },
        { app: 'dual', origin: 'https://evil.example' },
      );
      expect(fromEvil.status).toBe(200);
      expect(await returnOriginOf('facebook_page', String(fromEvil.body?.state))).toMatchObject({
        status: 200,
        body: { returnOrigin: null },
      });
    });

    it('recovers orgSlug via authenticated orgless oauthResolveAttempt for the initiating owner/admin only, and rejects wrong user, wrong provider, expired, or consumed states', async () => {
      const ownerTok = await tokenFor(owner);
      const adminTok = await tokenFor(adminMember);
      const viewerTok = await tokenFor(viewer);

      const started = await rpc(
        'channels/oauthStart',
        ownerTok,
        { provider: 'facebook_page' },
        { app: 'dual', origin: 'https://app.ludy.so' },
      );
      expect(started.status).toBe(200);
      const state = String(started.body?.state);

      // Same-origin cross-tab recovery WITHOUT x-ludy-org header returns orgSlug for the starter.
      const recovered = await rpc(
        'channels/oauthResolveAttempt',
        ownerTok,
        { provider: 'facebook_page', state },
        { app: 'dual', slug: null },
      );
      expect(recovered.status).toBe(200);
      expect(recovered.body).toEqual({ orgSlug: org.slug });

      // Another admin of the same org, a viewer, and wrong provider all get { orgSlug: null } (zero cross-user leakage).
      expect(
        await rpc('channels/oauthResolveAttempt', adminTok, { provider: 'facebook_page', state }, { app: 'dual', slug: null }),
      ).toMatchObject({ status: 200, body: { orgSlug: null } });
      expect(
        await rpc('channels/oauthResolveAttempt', viewerTok, { provider: 'facebook_page', state }, { app: 'dual', slug: null }),
      ).toMatchObject({ status: 200, body: { orgSlug: null } });
      expect(
        await rpc('channels/oauthResolveAttempt', ownerTok, { provider: 'instagram', state }, { app: 'dual', slug: null }),
      ).toMatchObject({ status: 200, body: { orgSlug: null } });

      // Finishing with the recovered orgSlug consumes the attempt and destroys metadata.
      fake.answer([page('882', 'Recovered Page', 'recovered-token-1')]);
      const finished = await rpc(
        'channels/oauthFinish',
        ownerTok,
        { provider: 'facebook_page', state, code: 'code-recovered' },
        { app: 'dual', slug: recovered.body.orgSlug },
      );
      expect(finished.status).toBe(200);
      expect(
        await rpc('channels/oauthResolveAttempt', ownerTok, { provider: 'facebook_page', state }, { app: 'dual', slug: null }),
      ).toMatchObject({ status: 200, body: { orgSlug: null } });

      // Expired attempt returns null on both return-origin and oauthResolveAttempt.
      const expiring = await rpc(
        'channels/oauthStart',
        ownerTok,
        { provider: 'facebook_page' },
        { app: 'dual', origin: 'https://app.ludy.so' },
      );
      expect(expiring.status).toBe(200);
      const expiringState = String(expiring.body?.state);
      const keyHash = createHash('sha256').update(expiringState).digest();
      await admin((c) =>
        c.query(
          "UPDATE ludy_kernel.oauth_record SET expires_at = now() - interval '1 second' WHERE model = 'ChannelOAuthAttempt' AND key_hash = $1",
          [keyHash],
        ),
      );
      expect(await returnOriginOf('facebook_page', expiringState)).toMatchObject({ status: 200, body: { returnOrigin: null } });
      expect(
        await rpc('channels/oauthResolveAttempt', ownerTok, { provider: 'facebook_page', state: expiringState }, { app: 'dual', slug: null }),
      ).toMatchObject({ status: 200, body: { orgSlug: null } });
    });

    it('preserves alias returnOrigin and member cross-tab recovery for calendar and meeting platform OAuth while rejecting spoofed origins (#13595)', async () => {
      const memberTok = await tokenFor(memberUser);
      const ownerTok = await tokenFor(owner);
      const viewerTok = await tokenFor(viewer);

      // 1. Calendar OAuth started by a member on allowlisted alias https://app.ludy.so
      const calStart = await rpc(
        'calendar/connectStart',
        memberTok,
        { provider: 'google_calendar' },
        { app: 'dual', origin: 'https://app.ludy.so' },
      );
      expect(calStart.status).toBe(200);
      const calState = String(calStart.body?.state);
      // Canonical APP_URL redirect_uri is preserved so Google OAuth never hits redirect_uri_mismatch.
      expect(String(calStart.body?.authorizeUrl)).toContain(
        encodeURIComponent('https://app.ludy.vn/calendar/oauth/google_calendar/callback'),
      );
      expect(await returnOriginOf('google_calendar', calState)).toMatchObject({
        status: 200,
        cacheControl: 'no-store',
        body: { returnOrigin: 'https://app.ludy.so' },
      });
      // Wrong provider yields uniform null.
      expect(await returnOriginOf('microsoft_calendar', calState)).toMatchObject({
        status: 200,
        body: { returnOrigin: null },
      });
      // Initiating member recovers orgSlug via orgless RPC; other users/viewers cannot.
      expect(
        await rpc('channels/oauthResolveAttempt', memberTok, { provider: 'google_calendar', state: calState }, { app: 'dual', slug: null }),
      ).toMatchObject({ status: 200, body: { orgSlug: org.slug } });
      expect(
        await rpc('channels/oauthResolveAttempt', ownerTok, { provider: 'google_calendar', state: calState }, { app: 'dual', slug: null }),
      ).toMatchObject({ status: 200, body: { orgSlug: null } });
      expect(
        await rpc('channels/oauthResolveAttempt', viewerTok, { provider: 'google_calendar', state: calState }, { app: 'dual', slug: null }),
      ).toMatchObject({ status: 200, body: { orgSlug: null } });

      const calDone = await rpc(
        'calendar/connectFinish',
        memberTok,
        { provider: 'google_calendar', state: calState, code: 'cal-code-1' },
        { app: 'dual' },
      );
      expect(calDone.status).toBe(200);
      // Consumption destroys the attempt metadata immediately.
      expect(await returnOriginOf('google_calendar', calState)).toMatchObject({ status: 200, body: { returnOrigin: null } });
      expect(
        await rpc('channels/oauthResolveAttempt', memberTok, { provider: 'google_calendar', state: calState }, { app: 'dual', slug: null }),
      ).toMatchObject({ status: 200, body: { orgSlug: null } });

      // Spoofed Origin header on calendar OAuth fails closed to null.
      const calSpoofed = await rpc(
        'calendar/connectStart',
        memberTok,
        { provider: 'google_calendar' },
        { app: 'dual', origin: 'https://evil.example' },
      );
      expect(calSpoofed.status).toBe(200);
      expect(await returnOriginOf('google_calendar', String(calSpoofed.body?.state))).toMatchObject({
        status: 200,
        body: { returnOrigin: null },
      });

      // 2. Meeting platform OAuth (Zoom) started by a member on allowlisted alias https://app.ludy.so
      const zoomStart = await rpc(
        'meetingPlatform/connectStart',
        memberTok,
        { provider: 'zoom' },
        { app: 'dual', origin: 'https://app.ludy.so' },
      );
      expect(zoomStart.status).toBe(200);
      const zoomState = String(zoomStart.body?.state);
      expect(String(zoomStart.body?.authorizeUrl)).toContain(
        encodeURIComponent('https://app.ludy.vn/meetings/oauth/zoom/callback'),
      );
      expect(await returnOriginOf('zoom', zoomState)).toMatchObject({
        status: 200,
        cacheControl: 'no-store',
        body: { returnOrigin: 'https://app.ludy.so' },
      });
      expect(
        await rpc('channels/oauthResolveAttempt', memberTok, { provider: 'zoom', state: zoomState }, { app: 'dual', slug: null }),
      ).toMatchObject({ status: 200, body: { orgSlug: org.slug } });

      const zoomDone = await rpc(
        'meetingPlatform/connectFinish',
        memberTok,
        { provider: 'zoom', state: zoomState, code: 'zoom-code-1' },
        { app: 'dual' },
      );
      expect(zoomDone.status).toBe(200);
      expect(await returnOriginOf('zoom', zoomState)).toMatchObject({ status: 200, body: { returnOrigin: null } });

      // 3. Ludy Mail shared-scope attempt metadata preserves mailScope strictly on authenticated recovery,
      // never leaks it on unauthenticated return-origin, enforces owner/admin role, and clears via hash destroy.
      const mailState = randomBytes(32).toString('base64url');
      await saveChannelOAuthAttemptMeta(runtime, {
        state: mailState,
        provider: 'mail_gmail',
        orgId: org.orgId,
        userId: owner.userId,
        returnOrigin: 'https://app.ludy.so',
        mailScope: 'shared',
      });
      const mailBounce = await returnOriginOf('mail_gmail', mailState);
      expect(mailBounce).toMatchObject({
        status: 200,
        cacheControl: 'no-store',
        body: { returnOrigin: 'https://app.ludy.so' },
      });
      expect(Object.keys(mailBounce.body ?? {})).toEqual(['returnOrigin']);
      // Cross-surface isolation: CRM rep_mailbox_gmail cannot look up mail_gmail state.
      expect(await returnOriginOf('rep_mailbox_gmail', mailState)).toMatchObject({ status: 200, body: { returnOrigin: null } });
      expect(
        await rpc('channels/oauthResolveAttempt', ownerTok, { provider: 'mail_gmail', state: mailState }, { app: 'dual', slug: null }),
      ).toMatchObject({ status: 200, body: { orgSlug: org.slug, mailScope: 'shared' } });
      // Non-admin member cannot resolve mail_gmail even if probing.
      expect(
        await rpc('channels/oauthResolveAttempt', memberTok, { provider: 'mail_gmail', state: mailState }, { app: 'dual', slug: null }),
      ).toMatchObject({ status: 200, body: { orgSlug: null } });
      await destroyChannelOAuthAttemptMetaByHash(runtime, `sha256:${createHash('sha256').update(mailState).digest('hex')}`);
      expect(await returnOriginOf('mail_gmail', mailState)).toMatchObject({ status: 200, body: { returnOrigin: null } });
      expect(
        await rpc('channels/oauthResolveAttempt', ownerTok, { provider: 'mail_gmail', state: mailState }, { app: 'dual', slug: null }),
      ).toMatchObject({ status: 200, body: { orgSlug: null } });
    });
  });

  describe('1-click Facebook Page reconnect & add-page via OAuth Hub (#13678)', () => {
    it('discovers, reconnects, adds pages without Facebook OAuth, falls back cleanly, and enforces tenancy & human admin auth', async () => {
      const orgA = await createTestOrg(owner, 'FB Hub Org A');
      const orgB = await createTestOrg(owner, 'FB Hub Org B');
      const hubId = fbHubState.hubId;
      fbHubState.mode = 'ok';
      fbHubState.subscribed.length = 0;

      // Connect Page 20001 (active) and Page 20002 (then mark expired) on orgA under hubId.
      const connActive = await connectChannel(orgA.orgId, owner, {
        provider: 'facebook_page',
        externalAccountId: '20001',
        displayName: 'Page Active',
        scopes: [
          'pages_show_list',
          'pages_manage_posts',
          'pages_read_engagement',
          'pages_read_user_content',
          'pages_manage_metadata',
          'pages_messaging',
        ],
        oauthHub: { slug: 'facebook-page', connectionId: hubId },
      });
      const connExpired = await connectChannel(orgA.orgId, owner, {
        provider: 'facebook_page',
        externalAccountId: '20002',
        displayName: 'Page Expired',
        scopes: [
          'pages_show_list',
          'pages_manage_posts',
          'pages_read_engagement',
          'pages_read_user_content',
          'pages_manage_metadata',
          'pages_messaging',
        ],
        oauthHub: { slug: 'facebook-page', connectionId: hubId },
      });
      await worker.execute(
        'kernel.channel.mark_expired',
        { connectionId: connExpired.connectionId, reason: 'token_expired' },
        { actor: { type: 'system', component: 'test' }, orgId: orgA.orgId },
      );

      // Invite member and viewer roles into orgA using the real invite flow.
      for (const [acct, role] of [
        [memberUser, 'member'],
        [viewer, 'viewer'],
      ] as const) {
        const invited = await rpc('org/invite', await tokenFor(owner, { mfa: true }), { email: acct.email, role }, { slug: orgA.slug });
        expect(invited.status).toBe(200);
        const accepted = await rpc(
          'invites/accept',
          await tokenFor(acct),
          { token: String(invited.body?.acceptPath).split('#')[1] },
          { slug: null },
        );
        expect(accepted.status).toBe(200);
      }

      const ownerTok = await tokenFor(owner);
      const memberTok = await tokenFor(memberUser);
      const viewerTok = await tokenFor(viewer);

      // 1. Discover pages on orgA: sorted by vi localeCompare, deduplicated on active connActive sourceConnectionId,
      // and ZERO secrets or hubId leaked.
      const listed = await rpc('channels/facebookHubPages', ownerTok, {}, { app: 'fbHub', slug: orgA.slug });
      expect(listed.status).toBe(200);
      expect(listed.body).toEqual({
        available: true,
        reason: 'ok',
        pages: [
          {
            externalAccountId: '20001',
            displayName: 'Page Active',
            status: 'connected',
            connectionId: connActive.connectionId,
            sourceConnectionId: connActive.connectionId,
            hasCommentsScope: true,
          },
          {
            externalAccountId: '20003',
            displayName: 'Page Available',
            status: 'not_connected',
            connectionId: null,
            sourceConnectionId: connActive.connectionId,
            hasCommentsScope: true,
          },
          {
            externalAccountId: '20002',
            displayName: 'Page Expired',
            status: 'expired',
            connectionId: connExpired.connectionId,
            sourceConnectionId: connActive.connectionId,
            hasCommentsScope: true,
          },
        ],
      });
      const listedText = JSON.stringify(listed.body);
      expect(listedText).not.toContain(hubId);
      expect(listedText).not.toContain('RAW-HUB-USER-TOKEN');
      expect(listedText).not.toContain('RAW-PAGE-TOKEN');

      // 2. 1-click reconnect expired Page 20002 restores the existing row & subscribes webhooks.
      const reconnected = await rpc(
        'channels/facebookHubConnect',
        ownerTok,
        { externalAccountId: '20002', sourceConnectionId: connExpired.connectionId, requireComments: true },
        { app: 'fbHub', slug: orgA.slug },
      );
      expect(reconnected.status).toBe(200);
      expect(reconnected.body).toEqual({
        status: 'connected',
        connectionId: connExpired.connectionId,
        displayName: 'Page Expired',
        reconnected: true,
        webhookStatus: 'subscribed',
      });
      expect(fbHubState.subscribed).toContain('20002');

      // 3. 1-click add-page connects Page 20003 as a new active row & subscribes webhooks.
      const added = await rpc(
        'channels/facebookHubConnect',
        ownerTok,
        { externalAccountId: '20003', sourceConnectionId: connActive.connectionId },
        { app: 'fbHub', slug: orgA.slug },
      );
      expect(added.status).toBe(200);
      expect(added.body).toMatchObject({
        status: 'connected',
        displayName: 'Page Available',
        reconnected: false,
        webhookStatus: 'subscribed',
      });
      expect(fbHubState.subscribed).toContain('20003');

      // 4. Direct OAuth mode returns hub_not_configured cleanly.
      const directList = await rpc('channels/facebookHubPages', ownerTok, {}, { app: 'on', slug: orgA.slug });
      expect(directList.status).toBe(200);
      expect(directList.body).toEqual({ available: false, reason: 'hub_not_configured', pages: [] });
      const directConnect = await rpc(
        'channels/facebookHubConnect',
        ownerTok,
        { externalAccountId: '20003' },
        { app: 'on', slug: orgA.slug },
      );
      expect(directConnect.status).toBe(200);
      expect(directConnect.body).toEqual({ status: 'fallback_oauth', reason: 'hub_not_configured' });

      // 5. Missing inbox scopes falls back cleanly when requireComments is true.
      fbHubState.mode = 'publish_only';
      const missingScopes = await rpc(
        'channels/facebookHubConnect',
        ownerTok,
        { externalAccountId: '20002', sourceConnectionId: connExpired.connectionId, requireComments: true },
        { app: 'fbHub', slug: orgA.slug },
      );
      expect(missingScopes.status).toBe(200);
      expect(missingScopes.body).toEqual({ status: 'fallback_oauth', reason: 'missing_scopes' });

      // 6. Expired Hub token falls back cleanly with reauth_required.
      fbHubState.mode = 'expired';
      const expiredList = await rpc('channels/facebookHubPages', ownerTok, {}, { app: 'fbHub', slug: orgA.slug });
      expect(expiredList.status).toBe(200);
      expect(expiredList.body).toEqual({ available: false, reason: 'reauth_required', pages: [] });
      const expiredConnect = await rpc(
        'channels/facebookHubConnect',
        ownerTok,
        { externalAccountId: '20002', sourceConnectionId: connExpired.connectionId },
        { app: 'fbHub', slug: orgA.slug },
      );
      expect(expiredConnect.status).toBe(200);
      expect(expiredConnect.body).toEqual({ status: 'fallback_oauth', reason: 'reauth_required' });
      // Cached Hub metadata.accounts whose Page token Meta revoked (code 190) must fail closed with reauth_required.
      fbHubState.mode = 'meta_revoked';
      const metaRevoked = await rpc(
        'channels/facebookHubConnect',
        ownerTok,
        { externalAccountId: '20002', sourceConnectionId: connExpired.connectionId },
        { app: 'fbHub', slug: orgA.slug },
      );
      expect(metaRevoked.status).toBe(200);
      expect(metaRevoked.body).toEqual({ status: 'fallback_oauth', reason: 'reauth_required' });
      fbHubState.mode = 'ok';

      // 7. Cross-org hubConnectionId and sourceConnectionId reuse MUST fail closed (404).
      expect(
        await rpc('channels/facebookHubPages', ownerTok, { hubConnectionId: hubId }, { app: 'fbHub', slug: orgB.slug }),
      ).toMatchObject({ status: 404 });
      expect(
        await rpc('channels/facebookHubPages', ownerTok, { sourceConnectionId: connActive.connectionId }, { app: 'fbHub', slug: orgB.slug }),
      ).toMatchObject({ status: 404 });
      expect(
        await rpc(
          'channels/facebookHubConnect',
          ownerTok,
          { externalAccountId: '20003', hubConnectionId: hubId },
          { app: 'fbHub', slug: orgB.slug },
        ),
      ).toMatchObject({ status: 404 });
      expect(
        await rpc(
          'channels/facebookHubConnect',
          ownerTok,
          { externalAccountId: '20003', sourceConnectionId: connActive.connectionId },
          { app: 'fbHub', slug: orgB.slug },
        ),
      ).toMatchObject({ status: 404 });
      // Even in direct OAuth mode, cross-org hubConnectionId fails closed.
      expect(
        await rpc(
          'channels/facebookHubConnect',
          ownerTok,
          { externalAccountId: '20003', hubConnectionId: hubId },
          { app: 'on', slug: orgB.slug },
        ),
      ).toMatchObject({ status: 404 });
      // Org B without explicit ref sees no_hub_grant.
      expect(await rpc('channels/facebookHubPages', ownerTok, {}, { app: 'fbHub', slug: orgB.slug })).toMatchObject({
        status: 200,
        body: { available: false, reason: 'no_hub_grant', pages: [] },
      });

      // 8. Non-admin member & viewer callers are strictly refused (403).
      for (const tok of [memberTok, viewerTok]) {
        expect(await rpc('channels/facebookHubPages', tok, {}, { app: 'fbHub', slug: orgA.slug })).toMatchObject({ status: 403 });
        expect(
          await rpc('channels/facebookHubConnect', tok, { externalAccountId: '20003' }, { app: 'fbHub', slug: orgA.slug }),
        ).toMatchObject({ status: 403 });
      }

      // 9. Kernel query refuses MCP, extension, system, and non-admin actors directly.
      // Runtime validates fake MCP grants and extension tokens before handler dispatch, refusing them closed.
      for (const [badActor, expectedCode] of [
        [{ type: 'user' as const, userId: owner.userId, sessionId: owner.session, aal: 'aal1' as const, mcp: { kind: 'company' as const, grantId: randomUUID(), scopes: ['ludy.read'] } }, 'MCP_GRANT_INVALID'],
        [{ type: 'user' as const, userId: owner.userId, sessionId: owner.session, aal: 'aal1' as const, extension: { tokenId: randomUUID(), scopes: ['meetings'] } }, 'EXTENSION_TOKEN_INVALID'],
        [{ type: 'system' as const, component: 'agent.test' }, 'FORBIDDEN'],
      ] as const) {
        await expect(
          runtime.query('kernel.channel.hub_facebook_grants', {}, { actor: badActor as never, orgId: orgA.orgId }),
        ).rejects.toMatchObject({ code: expectedCode });
      }
      await expect(
        runtime.query('kernel.channel.hub_facebook_grants', {}, { actor: asUser(memberUser), orgId: orgA.orgId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      // 10. A grant whose connected_by is no longer an active owner/admin cannot be reused, and
      // kernel.channel.connect with requireActiveHubGrant refuses a revoked/pending-revoke grant.
      const orgC = await createTestOrg(owner, 'FB Hub Org C');
      const hubIdC = randomUUID();
      const invAdmin = await rpc('org/invite', await tokenFor(owner, { mfa: true }), { email: adminMember.email, role: 'admin' }, { slug: orgC.slug });
      expect(invAdmin.status).toBe(200);
      expect(
        (await rpc('invites/accept', await tokenFor(adminMember), { token: String(invAdmin.body?.acceptPath).split('#')[1] }, { slug: null })).status,
      ).toBe(200);
      await connectChannel(orgC.orgId, adminMember, {
        provider: 'facebook_page',
        externalAccountId: '30001',
        displayName: 'Demoted Admin Page',
        scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement'],
        oauthHub: { slug: 'facebook-page', connectionId: hubIdC },
      });
      await admin((c) =>
        c.query("UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2", [orgC.orgId, adminMember.userId]),
      );
      const demotedGrants = await runtime.query('kernel.channel.hub_facebook_grants', {}, { actor: asUser(owner), orgId: orgC.orgId });
      expect(demotedGrants).toEqual([]);
      const sealedC = vault.seal(
        JSON.stringify({ kind: 'oauth_hub_ref', version: 1, hubSlug: 'facebook-page', hubConnectionId: hubIdC, externalAccountId: '30002' }),
        { orgId: orgC.orgId, provider: 'facebook_page', externalAccountId: '30002' },
      );
      await expect(
        runtime.execute(
          'kernel.channel.connect',
          {
            provider: 'facebook_page',
            externalAccountId: '30002',
            displayName: 'Stale Grant Page',
            scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement'],
            expiresAt: null,
            credential: { keyId: sealedC.keyId, envelope: sealedC.envelope.toString('base64') },
            oauthHub: { slug: 'facebook-page', connectionId: hubIdC },
            requireActiveHubGrant: true,
          },
          { actor: asUser(owner), orgId: orgC.orgId },
        ),
      ).rejects.toMatchObject({ code: 'CHANNEL_HUB_GRANT_NOT_FOUND' });

      // 11. Reconnecting a publish-only Page with requireComments omitted preserves publish-only scopes
      // and does not subscribe webhooks; opting out an inbox-enabled Page removes its Meta subscription.
      const orgD = await createTestOrg(owner, 'FB Hub Org D');
      const hubIdD = fbHubState.hubId;
      fbHubState.mode = 'ok';
      fbHubState.subscribed.length = 0;
      fbHubState.unsubscribed.length = 0;
      const pubOnly = await connectChannel(orgD.orgId, owner, {
        provider: 'facebook_page',
        externalAccountId: '20001',
        displayName: 'Page Active',
        scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement'],
        oauthHub: { slug: 'facebook-page', connectionId: hubIdD },
      });
      await worker.execute(
        'kernel.channel.mark_expired',
        { connectionId: pubOnly.connectionId, reason: 'token_expired' },
        { actor: { type: 'system', component: 'test' }, orgId: orgD.orgId },
      );
      const reconnectedPub = await rpc(
        'channels/facebookHubConnect',
        ownerTok,
        { externalAccountId: '20001', sourceConnectionId: pubOnly.connectionId },
        { app: 'fbHub', slug: orgD.slug },
      );
      expect(reconnectedPub.status).toBe(200);
      expect(reconnectedPub.body).toMatchObject({ status: 'connected', reconnected: true, webhookStatus: 'not_needed' });
      expect(fbHubState.subscribed).toEqual([]);
      const listD = await rpc('channels/list', ownerTok, {}, { app: 'fbHub', slug: orgD.slug });
      expect((listD.body as Array<{ id: string; scopes: string[] }>).find((c) => c.id === pubOnly.connectionId)?.scopes).toEqual([
        'pages_show_list',
        'pages_manage_posts',
        'pages_read_engagement',
      ]);

      const inboxConn = await connectChannel(orgD.orgId, owner, {
        provider: 'facebook_page',
        externalAccountId: '20002',
        displayName: 'Page Expired',
        scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'pages_read_user_content', 'pages_manage_metadata', 'pages_messaging'],
        oauthHub: { slug: 'facebook-page', connectionId: hubIdD },
      });
      const optedOut = await rpc(
        'channels/facebookHubConnect',
        ownerTok,
        { externalAccountId: '20002', sourceConnectionId: inboxConn.connectionId, requireComments: false },
        { app: 'fbHub', slug: orgD.slug },
      );
      expect(optedOut.status).toBe(200);
      expect(optedOut.body).toMatchObject({ status: 'connected', reconnected: true, webhookStatus: 'not_needed' });
      // Opt-out never calls app-wide DELETE /{page-id}/subscribed_apps (shared with Instagram and other orgs);
      // instead it strips inbox scopes so intake ignores comment/direct events for this connection.
      expect(fbHubState.unsubscribed).toEqual([]);
      const listDAfterOptOut = await rpc('channels/list', ownerTok, {}, { app: 'fbHub', slug: orgD.slug });
      expect((listDAfterOptOut.body as Array<{ id: string; scopes: string[] }>).find((c) => c.id === inboxConn.connectionId)?.scopes).toEqual([
        'pages_show_list',
        'pages_manage_posts',
        'pages_read_engagement',
      ]);
      const dropped = await worker.execute<{ stored: number; duplicates: number; ignored: number }>(
        'kernel.conversation.ingest',
        {
          connectionId: inboxConn.connectionId,
          events: [
            {
              kind: 'comment_thread',
              threadId: 'post_1',
              postId: 'post_1',
              messageId: 'cmt_1',
              direction: 'in',
              contact: { id: 'cust_1', name: 'Khach' },
              text: 'Test comment',
              at: new Date().toISOString(),
            },
            {
              kind: 'direct',
              threadId: 'dm_1',
              messageId: 'msg_1',
              direction: 'in',
              contact: { id: 'cust_1', name: 'Khach' },
              text: 'Test DM',
              at: new Date().toISOString(),
            },
          ],
        },
        { actor: { type: 'system', component: 'test' }, orgId: orgD.orgId },
      );
      expect(dropped).toEqual({ stored: 0, duplicates: 0, ignored: 2 });

      // Removal events pass through even on a publish-only Page so stored bodies can be blanked.
      const removal = await worker.execute<{ stored: number; duplicates: number; ignored: number }>(
        'kernel.conversation.ingest',
        {
          connectionId: inboxConn.connectionId,
          events: [
            {
              kind: 'direct',
              threadId: 'dm_1',
              messageId: 'msg_missing',
              direction: 'in',
              contact: { id: 'cust_1', name: 'Khach' },
              text: '',
              removed: true,
              at: new Date().toISOString(),
            },
          ],
        },
        { actor: { type: 'system', component: 'test' }, orgId: orgD.orgId },
      );
      expect(removal.ignored).toBeLessThanOrEqual(1);

      // A Messenger-only Page (pages_messaging without pages_read_user_content) drops comment_thread
      // events at intake while still ingesting direct messages and letting comment removals through (#13746).
      const messengerOnly = await connectChannel(orgD.orgId, owner, {
        provider: 'facebook_page',
        externalAccountId: '20004',
        displayName: 'Page Messenger Only',
        scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'pages_manage_metadata', 'pages_messaging'],
        oauthHub: { slug: 'facebook-page', connectionId: hubIdD },
      });
      const messengerIntake = await worker.execute<{ stored: number; duplicates: number; ignored: number }>(
        'kernel.conversation.ingest',
        {
          connectionId: messengerOnly.connectionId,
          events: [
            {
              kind: 'comment_thread',
              threadId: 'post_msg_only',
              postId: 'post_msg_only',
              messageId: 'cmt_msg_only',
              direction: 'in',
              contact: { id: 'cust_msg', name: 'Khach' },
              text: 'Should be dropped',
              at: new Date().toISOString(),
            },
            {
              kind: 'direct',
              threadId: 'dm_msg_only',
              messageId: 'msg_msg_only',
              direction: 'in',
              contact: { id: 'cust_msg', name: 'Khach' },
              text: 'Should be stored',
              at: new Date().toISOString(),
            },
          ],
        },
        { actor: { type: 'system', component: 'test' }, orgId: orgD.orgId },
      );
      expect(messengerIntake).toMatchObject({ stored: 1, duplicates: 0, ignored: 1 });
      const { rows: storedKinds } = await admin((c) =>
        c.query<{ kind: string }>(
          'SELECT kind FROM ludy_kernel.conversation WHERE org_id = $1 AND channel_connection_id = $2',
          [orgD.orgId, messengerOnly.connectionId],
        ),
      );
      expect(storedKinds.map((r) => r.kind)).toEqual(['direct']);
      const commentRemoval = await worker.execute<{ stored: number; duplicates: number; ignored: number }>(
        'kernel.conversation.ingest',
        {
          connectionId: messengerOnly.connectionId,
          events: [
            {
              kind: 'comment_thread',
              threadId: 'post_msg_only',
              postId: 'post_msg_only',
              messageId: 'cmt_missing',
              direction: 'in',
              contact: { id: 'cust_msg', name: 'Khach' },
              text: '',
              removed: true,
              at: new Date().toISOString(),
            },
          ],
        },
        { actor: { type: 'system', component: 'test' }, orgId: orgD.orgId },
      );
      expect(commentRemoval).toMatchObject({ stored: 1, duplicates: 0, ignored: 0 });
      const { rows: tombstones } = await admin((c) =>
        c.query<{ body: string; platform_removed_at: Date | null }>(
          `SELECT body, platform_removed_at
             FROM ludy_kernel.conversation_message
            WHERE org_id = $1 AND channel_connection_id = $2 AND external_message_id = 'cmt_missing'`,
          [orgD.orgId, messengerOnly.connectionId],
        ),
      );
      expect(tombstones).toHaveLength(1);
      expect(tombstones[0]?.body).toBe('');
      expect(tombstones[0]?.platform_removed_at).not.toBeNull();

      // Lead Ads ingestion is also refused after opt-out (missing leads_retrieval scope).
      expect(
        await worker.query<{ leadsAllowed: boolean }>(
          'kernel.conversation.lead_exists',
          { connectionId: inboxConn.connectionId, leadgenId: '999001' },
          { actor: { type: 'system', component: 'test' }, orgId: orgD.orgId },
        ),
      ).toMatchObject({ exists: false, leadsAllowed: false });
      await expect(
        worker.execute(
          'kernel.conversation.lead_ingest',
          {
            connectionId: inboxConn.connectionId,
            leadgenId: '999001',
            formId: 'form_1',
            formName: 'Form OptOut',
            adId: null,
            adName: null,
            createdAt: new Date().toISOString(),
            fields: [{ name: 'full_name', values: ['Test'] }],
          },
          { actor: { type: 'system', component: 'test' }, orgId: orgD.orgId },
        ),
      ).rejects.toMatchObject({ code: 'CHANNEL_SCOPE_MISSING' });

      // Lead-only Page (pages_manage_metadata + leads_retrieval) preserves its exact scopes on reconnect
      // with requireComments omitted, without adding comment/message scopes or dropping leads_retrieval.
      const orgLead = await createTestOrg(owner, 'FB Hub Lead Only');
      fbHubState.subscribed.length = 0;
      const leadOnly = await connectChannel(orgLead.orgId, owner, {
        provider: 'facebook_page',
        externalAccountId: '20003',
        displayName: 'Page Available',
        scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'pages_manage_metadata', 'leads_retrieval'],
        oauthHub: { slug: 'facebook-page', connectionId: hubIdD },
      });
      await worker.execute(
        'kernel.channel.mark_expired',
        { connectionId: leadOnly.connectionId, reason: 'token_expired' },
        { actor: { type: 'system', component: 'test' }, orgId: orgLead.orgId },
      );
      const reconnectedLead = await rpc(
        'channels/facebookHubConnect',
        ownerTok,
        { externalAccountId: '20003', sourceConnectionId: leadOnly.connectionId },
        { app: 'fbHub', slug: orgLead.slug },
      );
      expect(reconnectedLead.status).toBe(200);
      expect(reconnectedLead.body).toMatchObject({ status: 'connected', reconnected: true, webhookStatus: 'subscribed' });
      expect(fbHubState.subscribed).toContain('20003');
      const listLead = await rpc('channels/list', ownerTok, {}, { app: 'fbHub', slug: orgLead.slug });
      expect((listLead.body as Array<{ id: string; scopes: string[] }>).find((c) => c.id === leadOnly.connectionId)?.scopes).toEqual([
        'pages_show_list',
        'pages_manage_posts',
        'pages_read_engagement',
        'pages_manage_metadata',
        'leads_retrieval',
      ]);

      // Verify channel_hub_grant_active_user_ids(uuid[]) EXECUTE grants (ludy_app only) and disabled/cross-org guards.
      const { rows: grantsRows } = await admin((c) =>
        c.query<{ rolname: string }>(
          `SELECT r.rolname
           FROM pg_catalog.pg_proc p
           JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
           JOIN pg_catalog.pg_roles r ON has_function_privilege(r.oid, p.oid, 'EXECUTE')
           WHERE n.nspname = 'ludy_kernel'
             AND p.proname = 'channel_hub_grant_active_user_ids'
             AND r.rolname IN ('ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant')
           ORDER BY r.rolname`,
        ),
      );
      expect(grantsRows.map((r) => r.rolname)).toEqual(['ludy_app']);

      // Disabled admin connector must not be returned by channel_hub_grant_active_user_ids.
      const orgE = await createTestOrg(owner, 'FB Hub Org E');
      const hubIdE = randomUUID();
      const invAdminE = await rpc('org/invite', await tokenFor(owner, { mfa: true }), { email: adminMember.email, role: 'admin' }, { slug: orgE.slug });
      expect(invAdminE.status).toBe(200);
      expect(
        (await rpc('invites/accept', await tokenFor(adminMember), { token: String(invAdminE.body?.acceptPath).split('#')[1] }, { slug: null })).status,
      ).toBe(200);
      await connectChannel(orgE.orgId, adminMember, {
        provider: 'facebook_page',
        externalAccountId: '40001',
        displayName: 'Disabled Admin Page',
        scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement'],
        oauthHub: { slug: 'facebook-page', connectionId: hubIdE },
      });
      await admin((c) => c.query('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [adminMember.userId]));
      try {
        expect(await runtime.query('kernel.channel.hub_facebook_grants', {}, { actor: asUser(owner), orgId: orgE.orgId })).toEqual([]);
        // Cross-org owner cannot see orgE's active user via hub_facebook_grants either.
        expect(
          await runtime.query('kernel.channel.hub_facebook_grants', {}, { actor: asUser(owner), orgId: orgD.orgId }),
        ).not.toContainEqual(expect.objectContaining({ hubConnectionId: hubIdE }));
      } finally {
        await admin((c) => c.query('UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1', [adminMember.userId]));
      }

      // 12. Two-admin grantor isolation: another admin in the org may reconnect an existing connected Page,
      // MUST NOT see or connect unshared not_connected Pages from the first admin's Hub grant, and reconnecting
      // an existing Page never overwrites oauth_hub_grantor_id.
      const orgF = await createTestOrg(owner, 'FB Hub Two Admins');
      const hubIdF = fbHubState.hubId;
      const invAdminF = await rpc('org/invite', await tokenFor(owner, { mfa: true }), { email: adminMember.email, role: 'admin' }, { slug: orgF.slug });
      expect(invAdminF.status).toBe(200);
      expect(
        (await rpc('invites/accept', await tokenFor(adminMember), { token: String(invAdminF.body?.acceptPath).split('#')[1] }, { slug: null })).status,
      ).toBe(200);
      const adminTok = await tokenFor(adminMember);
      const sharedConn = await connectChannel(orgF.orgId, owner, {
        provider: 'facebook_page',
        externalAccountId: '20001',
        displayName: 'Page Active',
        scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement'],
        oauthHub: { slug: 'facebook-page', connectionId: hubIdF },
      });
      await worker.execute(
        'kernel.channel.mark_expired',
        { connectionId: sharedConn.connectionId, reason: 'token_expired' },
        { actor: { type: 'system', component: 'test' }, orgId: orgF.orgId },
      );
      const adminListBefore = await rpc('channels/facebookHubPages', adminTok, {}, { app: 'fbHub', slug: orgF.slug });
      expect(adminListBefore.status).toBe(200);
      expect((adminListBefore.body as { pages: Array<{ externalAccountId: string }> }).pages.map((p) => p.externalAccountId)).toEqual(['20001']);
      const adminAddAttempt = await rpc(
        'channels/facebookHubConnect',
        adminTok,
        { externalAccountId: '20003' },
        { app: 'fbHub', slug: orgF.slug },
      );
      expect(adminAddAttempt.status).toBe(200);
      expect(adminAddAttempt.body).toEqual({ status: 'fallback_oauth', reason: 'page_not_in_grant' });
      const adminReconnectShared = await rpc(
        'channels/facebookHubConnect',
        adminTok,
        { externalAccountId: '20001', sourceConnectionId: sharedConn.connectionId },
        { app: 'fbHub', slug: orgF.slug },
      );
      expect(adminReconnectShared.status).toBe(200);
      expect(adminReconnectShared.body).toMatchObject({ status: 'connected', connectionId: sharedConn.connectionId, reconnected: true });
      const { rows: grantorRows } = await admin((c) =>
        c.query<{ oauth_hub_grantor_id: string | null }>('SELECT oauth_hub_grantor_id FROM ludy_kernel.channel_connection WHERE id = $1', [sharedConn.connectionId]),
      );
      expect(grantorRows[0]?.oauth_hub_grantor_id).toBe(owner.userId);
      const adminListAfter = await rpc('channels/facebookHubPages', adminTok, {}, { app: 'fbHub', slug: orgF.slug });
      expect((adminListAfter.body as { pages: Array<{ externalAccountId: string }> }).pages.map((p) => p.externalAccountId)).toEqual(['20001']);

      // Offboarding regression (#13678): after adminMember reconnects owner's Page (connected_by becomes
      // adminMember, oauth_hub_grantor_id stays owner), disabling owner MUST invalidate hubIdF in BOTH
      // channelHubFacebookGrants and channelConnect(requireActiveHubGrant: true).
      const sealedOffboard = vault.seal(
        JSON.stringify({
          kind: 'oauth_hub_ref',
          version: 1,
          hubSlug: 'facebook-page',
          hubConnectionId: hubIdF,
          externalAccountId: '20001',
        }),
        { orgId: orgF.orgId, provider: 'facebook_page', externalAccountId: '20001' },
      );
      await admin((c) => c.query('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [owner.userId]));
      try {
        expect(await runtime.query('kernel.channel.hub_facebook_grants', {}, { actor: asUser(adminMember), orgId: orgF.orgId })).toEqual([]);
        await expect(
          runtime.query(
            'kernel.channel.hub_facebook_grants',
            { hubConnectionId: hubIdF },
            { actor: asUser(adminMember), orgId: orgF.orgId },
          ),
        ).rejects.toMatchObject({ code: 'CHANNEL_HUB_GRANT_NOT_FOUND' });
        await expect(
          runtime.execute(
            'kernel.channel.connect',
            {
              provider: 'facebook_page',
              externalAccountId: '20001',
              displayName: 'Page Active',
              scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement'],
              expiresAt: null,
              credential: { keyId: sealedOffboard.keyId, envelope: sealedOffboard.envelope.toString('base64') },
              oauthHub: { slug: 'facebook-page', connectionId: hubIdF },
              requireActiveHubGrant: true,
            },
            { actor: asUser(adminMember), orgId: orgF.orgId },
          ),
        ).rejects.toMatchObject({ code: 'CHANNEL_HUB_GRANT_NOT_FOUND' });
        // Also prove requireActiveHubGrant without oauthHub fails closed.
        await expect(
          runtime.execute(
            'kernel.channel.connect',
            {
              provider: 'facebook_page',
              externalAccountId: '20001',
              displayName: 'Page Active',
              scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement'],
              expiresAt: null,
              credential: { keyId: sealedOffboard.keyId, envelope: sealedOffboard.envelope.toString('base64') },
              oauthHub: null,
              requireActiveHubGrant: true,
            },
            { actor: asUser(adminMember), orgId: orgF.orgId },
          ),
        ).rejects.toMatchObject({ code: 'CHANNEL_HUB_GRANT_NOT_FOUND' });
      } finally {
        await admin((c) => c.query('UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1', [owner.userId]));
      }
    });
  });
});
