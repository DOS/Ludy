// SPDX-License-Identifier: AGPL-3.0-only
// The org's connection to a marketplace (#2519, ADR-0045 point 7, plan stock-and-marketplaces.md section 8.7), on a real PostgreSQL 17 through the HTTP API and the worker's poll: the adapters the
// deployment offers (and the platforms with none, which stay on the report file), connect (the credential sealed at the edge, no secret in any answer, audit row or stored row), the test, the
// poll that writes the offline provider's orders as a CSV and ingests it through the SAME intake as an upload (staged, no order stored until a member confirms; a poll twice stages once; the
// cursor moves only after the ingest), a failed poll's state, a revoked connection left alone, who may do what, disconnect, and the database's own guards.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import type { ExtractClient } from '@ludy/extract-contract';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { CredentialVault, parseVaultKey, Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { MarketplaceProviderError, createSandboxMarketplaceProvider, marketplaceAuthorizeCodeAccount, financeCommands, financeQueries, readMarketplaceFile, type MarketplacePollTarget, type MarketplaceProvider } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { marketplaceProvidersOf, shopeePartnerApp as shopeePartnerAppOfEnv } from '../src/kernel.ts';
import { hostBoundFetch } from '../src/marketplace-adapter-kit.ts';
import { runMarketplaceAuthorize, runMarketplacePoll, runMarketplaceTest } from '../src/marketplace-poll-job.ts';
import { refreshChannels } from '../src/channel-refresh.ts';
import { withTiktokAuthorize } from '../src/marketplace-tiktok-authorize.ts';
import { TIKTOK_HOSTS, tiktokCaller } from '../src/marketplace-tiktok.ts';
import { tiktokMarketplace } from '../src/marketplace-tiktok-orders.ts';
import { TIKTOK_TOKEN_HOSTS } from '../src/marketplace-tiktok-token.ts';
import { fakeShop, fakeTiktok } from './fake-tiktok.ts';
import { lazadaMarketplace, LAZADA_HOSTS } from '../src/marketplace-lazada.ts';
import { withLazadaAuthorize } from '../src/marketplace-lazada-authorize.ts';
import { LAZADA_TOKEN_HOSTS } from '../src/marketplace-lazada-token.ts';
import { withPartnerApp, type PartnerApp } from '../src/marketplace-partner-app.ts';
import { fakeLazada } from './fake-lazada.ts';
import { fakeLazadaToken } from './fake-lazada-token.ts';
import { withShopeeAuthorize } from '../src/marketplace-shopee-authorize.ts';
import { SHOPEE_HOSTS, shopeeCaller } from '../src/marketplace-shopee.ts';
import { shopeeMarketplace } from '../src/marketplace-shopee-orders.ts';
import { SHOPEE_TOKEN_HOSTS } from '../src/marketplace-shopee-token.ts';
import { fakeShopee } from './fake-shopee.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { enterUser } from './context-token.ts';
import { inProcessExtract } from './extract-service.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-marketplace-connections-0123456789';
const ISSUER = 'ludy-auth';

class MemoryStore implements BlobStore {
  private readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error('missing blob');
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

// A store that cannot keep a file, so the ingest of a poll fails.
const failingStore: BlobStore = {
  async put() {
    throw new Error('store down');
  },
  async get() {
    throw new Error('missing blob');
  },
  async delete() {},
};

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

// A planted secret: nothing the API answers, audits, queues or stores in a readable table may carry it.
const PLANTED = `planted-secret-${randomBytes(6).toString('hex')}`;

const suite = ADMIN ? describe : describe.skip;

suite('marketplace connections (#2519)', () => {
  const dbName = `ludy_test_marketplace_conn_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let worker: Runtime;
  let rt: Runtime;
  let vault: CredentialVault;
  let extract: ExtractClient;
  const store = new MemoryStore();
  // The deployment with the offline provider on, one with none, and one with a provider that behaves like a real adapter (a host and two fields to connect with).
  let app: ReturnType<typeof createHttpApp>;
  let offApp: ReturnType<typeof createHttpApp>;
  let realApp: ReturnType<typeof createHttpApp>;
  let lazadaApp: ReturnType<typeof createHttpApp>;
  let tiktokApp: ReturnType<typeof createHttpApp>;
  let tiktokProvider: MarketplaceProvider;
  // Ludy's own Lazada partner app (#5491): the deployment's key and secret, the provider that runs on them and a made-up Lazada token API that checks the signature with the DEPLOYMENT's secret.
  const lazadaDeployment = { key: '900001', secret: 'deployment-only-lazada-secret' };
  const lazadaPartnerAppOf: PartnerApp = { publicField: 'appKey', publicId: lazadaDeployment.key, fill: { appKey: lazadaDeployment.key, appSecret: lazadaDeployment.secret } };
  const lazadaTokenFake = fakeLazadaToken({ appKey: lazadaDeployment.key, appSecret: lazadaDeployment.secret, refreshToken: 'lz-refresh-0', refreshExpiresAtMs: Date.now() + 150 * 86_400_000, codes: ['LZ-CODE-1'] });
  let lazadaPartnerApp: ReturnType<typeof createHttpApp>;
  let shopeeUnlistedApp: ReturnType<typeof createHttpApp>;
  let lazadaPartnerProvider: MarketplaceProvider;
  let shopeeApp: ReturnType<typeof createHttpApp>;
  let shopeeProvider: MarketplaceProvider;
  // Ludy's own Shopee partner app (#5491, slice 3): the deployment's partner id and key, and the shop the made-up Shopee authorizes.
  const shopeeDeployment = { partnerId: '1000099', partnerKey: 'deployment-only-shopee-partner-key', shopId: '88888' };
  // The deployment's settings as the kernel reads them: the partner app and the consent address come from kernel.ts itself, not from a copy of its logic here.
  const shopeeDeploymentEnv = { MARKETPLACE_PROVIDERS: 'shopee', MARKETPLACE_SHOPEE_PARTNER_ID: shopeeDeployment.partnerId, MARKETPLACE_SHOPEE_PARTNER_KEY: shopeeDeployment.partnerKey };
  const shopeePartnerAppOf: PartnerApp = shopeePartnerAppOfEnv(shopeeDeploymentEnv)!;
  const shopeePartnerFake = fakeShopee({ partnerId: shopeeDeployment.partnerId, partnerKey: shopeeDeployment.partnerKey, shopId: shopeeDeployment.shopId, accessToken: 'SHPP_access', codes: ['SHPP-CODE-1'], refreshToken: 'SHPP_R0' });
  let shopeePartnerApp: ReturnType<typeof createHttpApp>;
  // The same deployment after Ludy's Shopee app changed (a new partner id) and after it dropped the partner app altogether (#5500).
  let shopeeRotatedApp: ReturnType<typeof createHttpApp>;
  let shopeeDroppedApp: ReturnType<typeof createHttpApp>;
  let shopeePartnerProvider: MarketplaceProvider;
  const shopeeFake = fakeShopee({ partnerId: '1000012', partnerKey: 'shp-partner-key', shopId: '77777', accessToken: 'SHP_access', codes: ['SHP-CODE-1'], refreshToken: 'SHP_R0' });
  // The shop list is kept by reference so a test can move the app to another shop.
  const tiktokShops = [fakeShop()];
  const tiktokFake = fakeTiktok({ appKey: 'tt-app-key', appSecret: 'tt-app-secret', accessToken: 'TTP_access', codes: ['TT-CODE-1', 'TT-CODE-2'], refreshToken: 'TTP_R0', shops: tiktokShops });
  const owner: Account = { subject: randomUUID(), email: 'owner@marketplace-conn.test', session: randomUUID(), userId: '' };
  const adminUser: Account = { subject: randomUUID(), email: 'admin@marketplace-conn.test', session: randomUUID(), userId: '' };
  const member: Account = { subject: randomUUID(), email: 'member@marketplace-conn.test', session: randomUUID(), userId: '' };
  const viewer: Account = { subject: randomUUID(), email: 'viewer@marketplace-conn.test', session: randomUUID(), userId: '' };
  const outsider: Account = { subject: randomUUID(), email: 'outsider@marketplace-conn.test', session: randomUUID(), userId: '' };
  let slug = '';
  let orgId = '';
  let otherSlug = '';

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const rows = <T extends pg.QueryResultRow = Record<string, unknown>>(text: string, values: unknown[] = []) => admin(async (c) => (await c.query<T>(text, values)).rows);
  const count = async (text: string, values: unknown[] = []) => Number((await rows<{ n: string }>(`SELECT count(*) AS n FROM (${text}) t`, values))[0]?.n);

  async function tokenFor(who: Account) {
    return new SignJWT({ role: 'authenticated', email: who.email, session_id: who.session, aal: 'aal1', is_anonymous: false })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }
  async function rpc(path: string, token: string, input: unknown, org: string | null = slug, on: ReturnType<typeof createHttpApp> = app) {
    const response = await on.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(org ? { 'x-ludy-org': org } : {}) },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const text = await response.text();
    const body = (text ? JSON.parse(text) : null) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, text, body: (body && 'json' in body ? body.json : body) as any };
  }
  const call = async (path: string, who: Account, input?: unknown, on: ReturnType<typeof createHttpApp> = app) => rpc(`marketplace/${path}`, await tokenFor(who), input, slug, on);
  const connectInput = (extra: Record<string, unknown> = {}) => ({ adapter: 'sandbox', platform: 'shopee', legalEntityId: null, fields: {}, ...extra });
  const asUser = (who: Account) => ({ type: 'user' as const, userId: who.userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });
  const only = <T,>(list: readonly T[]): T => {
    expect(list).toHaveLength(1);
    return list[0] as T;
  };
  const defaultEntity = async () => String((await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))[0]?.id);

  // The worker's poll for a connection, with the providers the deployment offers (the offline one unless another is given).
  const poll = (connectionId: string, providers: Record<string, MarketplaceProvider> = { sandbox: createSandboxMarketplaceProvider() }, on: BlobStore = store) =>
    runMarketplacePoll({ runtime: worker, broker: vault, store: on, providers }, { orgId, connectionId });
  const connection = async (platform: string) => {
    const list = (await call('connections/list', owner)).body as Array<{ id: string; connectionId: string; platform: string; lastPollState: string | null; lastPolledAt: string | null; ordersWaiting: number }>;
    return list.find((c) => c.platform === platform) as (typeof list)[number];
  };
  const cursorOf = async (id: string) => (await rows<{ poll_cursor: string | null }>('SELECT poll_cursor FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id]))[0]?.poll_cursor;
  const files = () => rows<{ id: string; source: string; content_type: string; filename: string }>('SELECT id, source, content_type, filename FROM ludy_kernel.file WHERE org_id = $1 ORDER BY created_at', [orgId]);
  const staged = () => rt.query<Array<{ fileId: string; summary: { platform: string; orders: number; profileConfirmed: boolean } }>>('finance.marketplace.staged', {}, { actor: asUser(member), orgId });

  beforeAll(async () => {
    extract = inProcessExtract();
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
    pool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 });
    const db = createDb(pool);
    const register = (target: ReturnType<typeof createDb>, sessions = false) =>
      new Runtime(target, { manifests: TEST_MANIFESTS, ...(sessions ? { sessions: createSessionStatusSource('off'), stepUp: 'required' as const } : {}) }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });
    const runtime = register(db, true);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries] });
    worker = register(createDb(workerPool));
    const config = loadConfig({ DATABASE_URL: login('ludy_app', 'test-app-pw'), AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: ISSUER, AUTH_SESSION_CHECK: 'off', MIGRATIONS_DIR: MIGRATIONS, WEB_DIST: '/nonexistent' });
    vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const deps = { config, runtime, store: new MemoryStore(), authenticate: createAuthenticator(config, db), pool, aiEnabled: false };
    // `marketplaceAppPush` (MARKETPLACE_APP_PUSH, #5491): every partner-app provider here is one whose app-level push is on, unless a test says otherwise.
    const channels = (marketplaceProviders: Record<string, MarketplaceProvider>) => ({ broker: vault, sandbox: false, marketplaceProviders, marketplaceAppPush: Object.entries(marketplaceProviders).filter(([, provider]) => provider.partnerApp !== undefined).map(([id]) => id) });
    const offline = createSandboxMarketplaceProvider();
    app = createHttpApp({ ...deps, channels: channels({ sandbox: offline }) });
    offApp = createHttpApp({ ...deps, channels: channels({}) });
    lazadaApp = createHttpApp({ ...deps, channels: channels({ lazada: { ...offline, id: 'lazada', hosts: ['api.lazada.vn'], connectFields: ['appKey', 'appSecret'] } as unknown as MarketplaceProvider }) });
    const ttOptions = { fetch: hostBoundFetch(TIKTOK_HOSTS, tiktokFake.fetch) };
    const ttCaller = tiktokCaller(ttOptions);
    tiktokProvider = withTiktokAuthorize(tiktokMarketplace(ttOptions, ttCaller), { tokenFetch: hostBoundFetch(TIKTOK_TOKEN_HOSTS, tiktokFake.fetch), caller: ttCaller });
    tiktokApp = createHttpApp({ ...deps, channels: { ...channels({ tiktok_shop: tiktokProvider }), publicUrl: 'https://ludy.example.test' } });
    const shpOptions = { fetch: hostBoundFetch(SHOPEE_HOSTS, shopeeFake.fetch), spacingMs: 0, sleep: async () => undefined };
    const shpCaller = shopeeCaller(shpOptions);
    shopeeProvider = withShopeeAuthorize(shopeeMarketplace(shpOptions, shpCaller), { tokenFetch: hostBoundFetch(SHOPEE_TOKEN_HOSTS, shopeeFake.fetch), caller: shpCaller });
    shopeeApp = createHttpApp({ ...deps, channels: { ...channels({ shopee: shopeeProvider }), publicUrl: 'https://ludy.example.test' } });
    const shppOptions = { fetch: hostBoundFetch(SHOPEE_HOSTS, shopeePartnerFake.fetch), spacingMs: 0, sleep: async () => undefined };
    const shppCaller = shopeeCaller(shppOptions);
    shopeePartnerProvider = {
      ...withPartnerApp(withShopeeAuthorize(shopeeMarketplace(shppOptions, shppCaller), { tokenFetch: hostBoundFetch(SHOPEE_TOKEN_HOSTS, shopeePartnerFake.fetch), caller: shppCaller }), shopeePartnerAppOf),
      // The kernel's own address choice (per connection, by its public id), taken from the provider it builds for these settings.
      authorizeUrl: marketplaceProvidersOf(shopeeDeploymentEnv).shopee!.authorizeUrl!,
    };
    shopeePartnerApp = createHttpApp({ ...deps, channels: { ...channels({ shopee: shopeePartnerProvider }), publicUrl: 'https://ludy.example.test', apiUrl: 'https://api.example.test' } });
    // The same partner app with its adapter NOT listed in MARKETPLACE_APP_PUSH: the connection works, but no push is offered for it.
    shopeeUnlistedApp = createHttpApp({ ...deps, channels: { ...channels({ shopee: shopeePartnerProvider }), marketplaceAppPush: [], publicUrl: 'https://ludy.example.test', apiUrl: 'https://api.example.test' } });
    shopeeRotatedApp = createHttpApp({ ...deps, channels: { ...channels({ shopee: marketplaceProvidersOf({ ...shopeeDeploymentEnv, MARKETPLACE_SHOPEE_PARTNER_ID: '1000100' }).shopee! }), publicUrl: 'https://ludy.example.test' } });
    shopeeDroppedApp = createHttpApp({ ...deps, channels: { ...channels({ shopee: marketplaceProvidersOf({ MARKETPLACE_PROVIDERS: 'shopee' }).shopee! }), publicUrl: 'https://ludy.example.test' } });
    const lzOrders = fakeLazada({ appKey: lazadaDeployment.key, appSecret: lazadaDeployment.secret, accessToken: 'access-token-1', orders: [] });
    lazadaPartnerProvider = withPartnerApp(
      withLazadaAuthorize(lazadaMarketplace({ fetch: hostBoundFetch(LAZADA_HOSTS, lzOrders.fetch) }), { tokenFetch: hostBoundFetch(LAZADA_TOKEN_HOSTS, lazadaTokenFake.fetch) }),
      lazadaPartnerAppOf,
    );
    // apiUrl is set so the push route WOULD be offered for any other Lazada connection: the partner app is what turns it off.
    lazadaPartnerApp = createHttpApp({ ...deps, channels: { ...channels({ lazada: lazadaPartnerProvider }), publicUrl: 'https://ludy.example.test', apiUrl: 'https://api.example.test' } });
    realApp = createHttpApp({ ...deps, channels: channels({ sandbox: { ...offline, hosts: ['marketplace.example.test'], connectFields: ['user', 'password'] } }) });

    for (const who of [owner, adminUser, member, viewer, outsider]) {
      const me = await rpc('me/get', await tokenFor(who), undefined, null);
      expect(me.status).toBe(200);
      who.userId = String(me.body?.userId);
    }
    const created = await rpc('org/create', await tokenFor(owner), { name: 'Công ty Bán sàn', idempotencyKey: randomUUID() }, null);
    slug = String(created.body?.slug);
    orgId = String(created.body?.orgId);
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')", [orgId, adminUser.userId, member.userId, viewer.userId]);
    const other = await rpc('org/create', await tokenFor(outsider), { name: 'Công ty khác', idempotencyKey: randomUUID() }, null);
    otherSlug = String(other.body?.slug);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('offers only the adapters the deployment turned on, lists the platforms with none as files to bring, and refuses a connect to any other', async () => {
    expect((await call('providers', member)).body).toEqual({
      adapters: [{ id: 'sandbox', offline: true, push: false, connectFields: [], platforms: ['lazada', 'shopee', 'tiktok_shop'] }],
      platforms: [
        { platform: 'shopee', adapter: true, adapters: ['sandbox'] },
        { platform: 'tiktok_shop', adapter: true, adapters: ['sandbox'] },
        { platform: 'lazada', adapter: true, adapters: ['sandbox'] },
      ],
    });
    expect((await call('providers', member, undefined, offApp)).body).toEqual({
      adapters: [],
      platforms: [
        { platform: 'shopee', adapter: false, adapters: [] },
        { platform: 'tiktok_shop', adapter: false, adapters: [] },
        { platform: 'lazada', adapter: false, adapters: [] },
      ],
    });
    await expect(call('connections/connect', owner, connectInput(), offApp)).resolves.toMatchObject({ status: 404, body: { code: 'MARKETPLACE_DISABLED' } });
    expect((await call('connections/connect', owner, connectInput({ adapter: 'misa' }))).body).toMatchObject({ code: 'MARKETPLACE_DISABLED' });
    expect(await rows('SELECT 1 FROM ludy_kernel.channel_connection WHERE org_id = $1', [orgId])).toEqual([]);
  });

  it('connects the offline provider for an owner or admin only, once for an account, and shows every member its state with no credential', async () => {
    for (const who of [member, viewer]) expect((await call('connections/connect', who, connectInput())).status).toBe(403);
    // Fields the offline provider does not ask for are refused, before anything is sealed.
    expect((await call('connections/connect', owner, connectInput({ fields: { user: 'x' } }))).body).toMatchObject({ code: 'MARKETPLACE_FIELDS' });
    expect(await rows('SELECT 1 FROM ludy_kernel.channel_connection WHERE org_id = $1', [orgId])).toEqual([]);
    const connected = await call('connections/connect', adminUser, connectInput());
    expect(connected.status).toBe(200);
    const id = String(connected.body.id);
    expect(await rows('SELECT provider, connected_by FROM ludy_kernel.channel_connection WHERE org_id = $1', [orgId])).toEqual([{ provider: 'marketplace_sandbox', connected_by: adminUser.userId }]);
    // A refused poll and a test leave their marks (and the back-off they start); connecting the same account again with a new credential clears them, so the next poll is not held back by the old one.
    await rows("UPDATE ludy_finance.marketplace_connection SET last_poll_state = 'credentials', last_polled_at = now(), last_income_poll_state = 'credentials', last_income_polled_at = now(), last_test_state = 'wrong_credentials', last_tested_at = now() WHERE org_id = $1 AND id = $2", [orgId, id]);
    // The same account again is the same connection.
    expect((await call('connections/connect', owner, connectInput())).body).toEqual({ id });
    expect(await rows('SELECT last_poll_state, last_polled_at, last_income_poll_state, last_income_polled_at, last_test_state, last_tested_at FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id])).toEqual([
      { last_poll_state: null, last_polled_at: null, last_income_poll_state: null, last_income_polled_at: null, last_test_state: null, last_tested_at: null },
    ]);
    expect((await call('connections/list', viewer)).body).toEqual([
      {
        id,
        connectionId: expect.any(String),
        legalEntityId: await defaultEntity(),
        provider: 'marketplace_sandbox',
        platform: 'shopee',
        displayName: 'Sàn thử nghiệm (shopee)',
        status: 'active',
        lastTestState: null,
        lastTestedAt: null,
        lastPolledAt: null,
        lastPollState: null,
        lastIncomePolledAt: null,
        lastIncomePollState: null,
        ordersWaiting: 0,
        authorizeState: null,
        reauthorizeBy: null,
        refreshError: null,
        refreshFailures: 0,
        refreshNextAt: null,
        // The public id of the app the connection runs on (none for the offline provider); the per-connection `partnerApp` flag is absent unless the deployment's own app is the connection's.
        appKey: null,
        autoConfirm: false,
        platformConfirmed: false,
      },
    ]);
    expect((await rpc('marketplace/connections/list', await tokenFor(outsider), undefined, otherSlug)).body).toEqual([]);
    // Another platform of the same entity is its own connection.
    expect((await call('connections/connect', owner, connectInput({ platform: 'tiktok_shop' }))).status).toBe(200);
    expect((await call('connections/connect', owner, connectInput({ platform: 'lazada' }))).status).toBe(200);
    expect(await count('SELECT 1 FROM ludy_finance.marketplace_connection WHERE org_id = $1', [orgId])).toBe(3);
  });

  it('tests the connection: owners and admins only, the state is shown to members, and another org finds nothing', async () => {
    const { id } = await connection('shopee');
    for (const who of [member, viewer]) expect((await call('connections/test', who, { id })).status).toBe(403);
    expect((await call('connections/test', owner, { id })).body).toEqual({ state: 'works' });
    expect(((await call('connections/list', member)).body as Array<{ platform: string; lastTestState: string; lastTestedAt: string }>).find((c) => c.platform === 'shopee')).toMatchObject({ lastTestState: 'works', lastTestedAt: expect.any(String) });
    expect((await rpc('marketplace/connections/test', await tokenFor(outsider), { id }, otherSlug)).body).toMatchObject({ code: 'MARKETPLACE_CONNECTION_NOT_FOUND' });
    const audits = await rows<{ command: string; detail: unknown }>("SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'finance.marketplace_connection.%' AND outcome = 'ok'", [orgId]);
    expect(audits.map((a) => a.command)).toEqual(expect.arrayContaining(['finance.marketplace_connection.connect', 'finance.marketplace_connection.record_test']));
  });

  it('asks for the orders now for an owner or admin only, and the request queues the poll as an event with ids only', async () => {
    const { id } = await connection('shopee');
    for (const who of [member, viewer]) expect((await call('connections/pollNow', who, { id })).status).toBe(403);
    expect((await call('connections/pollNow', owner, { id })).body).toEqual({ queued: true });
    const events = await rows<{ payload: Record<string, unknown> }>("SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'finance.marketplace_poll_requested'", [orgId]);
    expect(events).toEqual([{ payload: { connection_id: id } }]);
    expect((await rpc('marketplace/connections/pollNow', await tokenFor(outsider), { id }, otherSlug)).body).toMatchObject({ code: 'MARKETPLACE_CONNECTION_NOT_FOUND' });
  });

  it('polls the offline provider: the orders are staged like an uploaded file, nothing is stored until a member confirms, a poll twice stages once, and confirming stores them', async () => {
    const entry = await connection('shopee');
    expect(await poll(entry.id)).toEqual({ state: 'ok', orders: 3, staged: true });
    // The page went through the intake as a file of the entity, the same as an upload.
    const filed = only(await files());
    expect(filed).toMatchObject({ source: 'upload', content_type: 'text/csv', filename: `don-hang-shopee-${entry.id}-2026-11-02-2026-11-06.csv` });
    expect((await rows<{ upload_entity_id: string | null; created_by: string | null }>('SELECT upload_entity_id, created_by FROM ludy_kernel.file WHERE org_id = $1', [orgId]))[0]).toEqual({ upload_entity_id: await defaultEntity(), created_by: null });
    // The progress is recorded: the cursor, when and how it ended. What waits is counted from the Inbox, so nothing waits until the extraction has staged the file.
    expect(await cursorOf(entry.id)).toBe('sandbox:3');
    expect(await connection('shopee')).toMatchObject({ lastPollState: 'ok', lastPolledAt: expect.any(String), ordersWaiting: 0 });
    // The normal extraction event fires and the worker's reader stages the file: no order and no stock yet.
    const read = await readMarketplaceFile({ runtime: worker, store, extract }, orgId, filed.id);
    expect(read).toEqual({ handled: true });
    const waiting = only(await staged());
    expect(waiting).toMatchObject({ fileId: filed.id, summary: { platform: 'shopee', orders: 3, lines: 4, profileConfirmed: false } });
    expect(await count('SELECT 1 FROM ludy_finance.channel_order WHERE org_id = $1', [orgId])).toBe(0);
    expect(await count('SELECT 1 FROM ludy_finance.channel_order_line WHERE org_id = $1', [orgId])).toBe(0);
    expect(await count("SELECT 1 FROM ludy_finance.stock_move WHERE org_id = $1 AND source_type = 'order_line'", [orgId])).toBe(0);
    // A poll again has nothing new: no second file, nothing staged twice, the count of what waits is left alone.
    expect(await poll(entry.id)).toEqual({ state: 'ok', orders: 0, staged: false });
    // The same page asked for again (the cursor lost): the same bytes, so the intake finds the file it has and stages nothing twice.
    await rows('UPDATE ludy_finance.marketplace_connection SET poll_cursor = NULL WHERE org_id = $1 AND id = $2', [orgId, entry.id]);
    expect(await poll(entry.id)).toEqual({ state: 'ok', orders: 0, staged: false });
    expect(await files()).toHaveLength(1);
    expect(await count("SELECT 1 FROM ludy_kernel.extraction WHERE org_id = $1 AND file_id = $2", [orgId, filed.id])).toBe(1);
    expect(await cursorOf(entry.id)).toBe('sandbox:3');
    expect((await connection('shopee')).ordersWaiting).toBe(3);
    expect(await staged()).toHaveLength(1);
    // Only a member's confirmation stores the orders, exactly as for an upload.
    const confirmed = await rt.execute<{ newLines: number }>('finance.marketplace.confirm', { fileId: filed.id }, { actor: asUser(member), orgId, idempotencyKey: randomUUID() });
    expect(confirmed.newLines).toBe(4);
    // Confirming takes the orders out of what waits.
    expect((await connection('shopee')).ordersWaiting).toBe(0);
    expect(await count('SELECT 1 FROM ludy_finance.channel_order WHERE org_id = $1', [orgId])).toBe(3);
    expect(await staged()).toEqual([]);
    // No buyer data exists anywhere in what was stored: the layout has no buyer column.
    const stored = JSON.stringify(await rows('SELECT * FROM ludy_finance.channel_order_line WHERE org_id = $1', [orgId]));
    expect(stored).not.toMatch(/example\.com|Người Mua|Số điện thoại/);
  });

  // #4250 (step 2 of the link table of #2840 point 3): the file a poll ingests is linked to its connection in the same step, and what waits is counted from the link.
  it('links the file a poll ingested to its connection once, and a file named after the connection inflates nothing', async () => {
    const entry = await connection('shopee');
    const system = { actor: { type: 'system' as const, component: 'marketplace-poll' }, orgId };
    const ours = (await files()).filter((f) => f.filename.startsWith(`don-hang-shopee-${entry.id}`));
    const filed = only(ours);
    const links = () => rows<{ marketplace_connection_id: string; file_id: string }>('SELECT marketplace_connection_id, file_id FROM ludy_finance.marketplace_connection_file WHERE org_id = $1 AND marketplace_connection_id = $2', [orgId, entry.id]);
    // The poll's page is linked to the connection that polled it, and to that one only.
    expect(await links()).toEqual([{ marketplace_connection_id: entry.id, file_id: filed.id }]);
    // The same page read again (the cursor lost) is the same file and the same link: no second row.
    await rows('UPDATE ludy_finance.marketplace_connection SET poll_cursor = NULL WHERE org_id = $1 AND id = $2', [orgId, entry.id]);
    expect(await poll(entry.id)).toEqual({ state: 'ok', orders: 0, staged: false });
    expect(await links()).toHaveLength(1);

    // A file named after the connection's id, as a member could upload one, is no link and counts for nothing, staged or not.
    const before = (await connection('shopee')).ordersWaiting;
    const sha256 = randomBytes(32).toString('hex');
    const planted = randomUUID();
    await rows("INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source) VALUES ($1, $2, $3, $4, $5, 'text/csv', 1, 'upload')", [orgId, planted, sha256, `org/${orgId}/${sha256}`, `don-hang-shopee-${entry.id}-up-tay.csv`]);
    await rows(
      "INSERT INTO ludy_kernel.extraction (org_id, file_id, method, status, result, checks) VALUES ($1, $2, 'unsupported', 'done', $3::jsonb, '[]')",
      [orgId, planted, JSON.stringify({ kind: 'marketplace_orders', summary: { state: 'staged', platform: 'shopee', orders: 99 } })],
    );
    expect((await connection('shopee')).ordersWaiting).toBe(before);
    expect(await count('SELECT 1 FROM ludy_finance.marketplace_connection_file WHERE org_id = $1 AND file_id = $2', [orgId, planted])).toBe(0);

    // The command is the system's alone, takes only a connection of the org, and files nothing when it refuses.
    const filesBefore = (await files()).length;
    const input = { marketplaceConnectionId: entry.id, filename: 'don-hang-x.csv', contentType: 'text/csv', sizeBytes: 1, sha256: 'a'.repeat(64), storageKey: `org/${orgId}/${'a'.repeat(64)}`, generation: 'g' };
    await expect(rt.execute('finance.marketplace_connection.ingest_page', input, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(worker.execute('finance.marketplace_connection.ingest_page', { ...input, marketplaceConnectionId: randomUUID() }, system)).rejects.toMatchObject({ code: 'MARKETPLACE_CONNECTION_NOT_FOUND' });
    // A caller cannot name an entity, a source or another content type: the shape is closed.
    await expect(worker.execute('finance.marketplace_connection.ingest_page', { ...input, legalEntityId: randomUUID() }, system)).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(worker.execute('finance.marketplace_connection.ingest_page', { ...input, contentType: 'application/pdf' }, system)).rejects.toMatchObject({ code: 'VALIDATION' });
    expect((await files()).length).toBe(filesBefore);

    // The file's own deletion takes its link with it, with no DELETE for a tenant role to do it.
    await rows('DELETE FROM ludy_kernel.file WHERE org_id = $1 AND id = $2', [orgId, planted]);
    const linked = randomUUID();
    const linkedSha = randomBytes(32).toString('hex');
    await rows("INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source) VALUES ($1, $2, $3, $4, 'link-erased.csv', 'text/csv', 1, 'upload')", [orgId, linked, linkedSha, `org/${orgId}/${linkedSha}`]);
    await rows('INSERT INTO ludy_finance.marketplace_connection_file (org_id, marketplace_connection_id, file_id) VALUES ($1, $2, $3)', [orgId, entry.id, linked]);
    expect(await count('SELECT 1 FROM ludy_finance.marketplace_connection_file WHERE org_id = $1 AND file_id = $2', [orgId, linked])).toBe(1);
    await rows('DELETE FROM ludy_kernel.file WHERE org_id = $1 AND id = $2', [orgId, linked]);
    expect(await count('SELECT 1 FROM ludy_finance.marketplace_connection_file WHERE org_id = $1 AND file_id = $2', [orgId, linked])).toBe(0);
  });

  it('reads a platform in pages: the cursor follows each page, and moves only after the ingest succeeded', async () => {
    const entry = await connection('tiktok_shop');
    const paged = { sandbox: createSandboxMarketplaceProvider({ pageSize: 2 }) };
    // A store that cannot keep the file fails the poll before the cursor moves, so the retry reads the same page again.
    await expect(poll(entry.id, paged, failingStore)).rejects.toThrow('store down');
    expect(await cursorOf(entry.id)).toBeNull();
    expect((await connection('tiktok_shop')).lastPolledAt).toBeNull();
    expect(await poll(entry.id, paged)).toEqual({ state: 'ok', orders: 2, staged: true });
    expect(await cursorOf(entry.id)).toBe('sandbox:2');
    expect(await poll(entry.id, paged)).toEqual({ state: 'ok', orders: 1, staged: true });
    expect(await cursorOf(entry.id)).toBe('sandbox:3');
    expect(await poll(entry.id, paged)).toEqual({ state: 'ok', orders: 0, staged: false });
    const all = await files();
    expect(all.map((f) => f.filename).filter((n) => n.includes('tiktok_shop'))).toHaveLength(2);
    // Each page is a report of its own platform's layout: the reader recognises it.
    for (const f of all.filter((x) => x.filename.includes('tiktok_shop'))) expect(await readMarketplaceFile({ runtime: worker, store, extract }, orgId, f.id)).toEqual({ handled: true });
    expect((await staged()).map((s) => [s.summary.platform, s.summary.orders]).sort()).toEqual([
      ['tiktok_shop', 1],
      ['tiktok_shop', 2],
    ]);
    // A second page adds to the first (it never overwrites it), and a reject lowers what waits.
    expect((await connection('tiktok_shop')).ordersWaiting).toBe(3);
    const second = only((await staged()).filter((s) => s.summary.platform === 'tiktok_shop' && s.summary.orders === 1));
    await rt.execute('finance.marketplace.reject', { fileId: second.fileId }, { actor: asUser(member), orgId, idempotencyKey: randomUUID() });
    expect((await connection('tiktok_shop')).ordersWaiting).toBe(2);
    // Lazada writes one row for each unit and is read through its own profile.
    const lazada = await connection('lazada');
    expect(await poll(lazada.id)).toEqual({ state: 'ok', orders: 3, staged: true });
    const lazadaFile = only((await files()).filter((f) => f.filename.includes('lazada')));
    expect(await readMarketplaceFile({ runtime: worker, store, extract }, orgId, lazadaFile.id)).toEqual({ handled: true });
    expect((await staged()).find((s) => s.summary.platform === 'lazada')).toMatchObject({ summary: { orders: 3, lines: 5 } });
  });

  it('gives each connection its own file: two entities on one offline platform both get their orders staged under their own entity', async () => {
    const entityIds: string[] = [];
    for (const name of ['Chi nhánh A', 'Chi nhánh B']) {
      entityIds.push(String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, $2, 'branch', $3) RETURNING id`, [orgId, name, owner.userId]))[0]?.id));
    }
    const ids: string[] = [];
    for (const legalEntityId of entityIds) {
      const connected = await call('connections/connect', owner, connectInput({ platform: 'lazada', legalEntityId }));
      expect(connected.status).toBe(200);
      ids.push(String(connected.body.id));
    }
    const before = (await files()).length;
    // The same platform serves the same orders, yet neither poll is taken for a repeat of the other: the bytes carry the connection.
    expect(await poll(ids[0] as string)).toEqual({ state: 'ok', orders: 3, staged: true });
    expect(await poll(ids[1] as string)).toEqual({ state: 'ok', orders: 3, staged: true });
    const added = (await files()).slice(before);
    expect(added).toHaveLength(2);
    const owners = await rows<{ filename: string; upload_entity_id: string }>(`SELECT filename, upload_entity_id FROM ludy_kernel.file WHERE org_id = $1 AND filename LIKE ANY ($2::text[]) ORDER BY upload_entity_id`, [orgId, ids.map((id) => `%${id}%`)]);
    expect(owners.map((f) => f.upload_entity_id).sort()).toEqual([...entityIds].sort());
    for (const f of added) expect(await readMarketplaceFile({ runtime: worker, store, extract }, orgId, f.id)).toEqual({ handled: true });
    // The reader recognises the profile through the connection row, and each connection counts only its own file.
    const rowsStaged = (await staged()).filter((s) => added.some((f) => f.id === s.fileId));
    expect(rowsStaged).toHaveLength(2);
    for (const s of rowsStaged) expect(s.summary).toMatchObject({ platform: 'lazada', orders: 3, lines: 5 });
    const list = (await call('connections/list', owner)).body as Array<{ id: string; ordersWaiting: number }>;
    for (const id of ids) expect(list.find((c) => c.id === id)?.ordersWaiting).toBe(3);
  });

  it('writes nothing when a poll changes nothing the row holds: the sweep leaves no audit row for an idle connection', async () => {
    const entry = await connection('shopee');
    const recorded = () => count("SELECT 1 FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.marketplace_connection.record_poll' AND target_id = $2", [orgId, entry.id]);
    const at = (await connection('shopee')).lastPolledAt;
    const before = await recorded();
    for (let i = 0; i < 3; i += 1) expect(await poll(entry.id)).toEqual({ state: 'ok', orders: 0, staged: false });
    expect(await recorded()).toBe(before);
    expect((await connection('shopee')).lastPolledAt).toBe(at);
    // A change is recorded: another state, and then the same state again is not.
    const failing: MarketplaceProvider = {
      ...createSandboxMarketplaceProvider(),
      async listOrders() {
        throw new MarketplaceProviderError('rate_limited');
      },
    };
    expect(await poll(entry.id, { sandbox: failing })).toEqual({ state: 'rate_limited', orders: 0, staged: false });
    expect(await recorded()).toBe(before + 1);
    expect(await poll(entry.id, { sandbox: failing })).toEqual({ state: 'rate_limited', orders: 0, staged: false });
    expect(await recorded()).toBe(before + 1);
    expect(await poll(entry.id)).toEqual({ state: 'ok', orders: 0, staged: false });
    expect(await recorded()).toBe(before + 2);
  });

  it('turns any other error of a provider into the unreachable state without keeping or logging its text, and names an order a layout cannot carry', async () => {
    const entry = await connection('lazada');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const broken: MarketplaceProvider = {
        ...createSandboxMarketplaceProvider(),
        async listOrders() {
          throw new Error(`socket hang up at https://secret.example.test/?token=${PLANTED}`);
        },
      };
      await rows("UPDATE ludy_finance.marketplace_connection SET last_poll_state = 'ok' WHERE org_id = $1 AND id = $2", [orgId, entry.id]);
      expect(await poll(entry.id, { sandbox: broken })).toEqual({ state: 'unreachable', orders: 0, staged: false });
      expect(JSON.stringify(warn.mock.calls)).not.toContain(PLANTED);
    } finally {
      warn.mockRestore();
    }
    // A fractional quantity on a platform with a row for each unit: the order is left out and the poll says so, the others are staged.
    const fractional: MarketplaceProvider = {
      ...createSandboxMarketplaceProvider(),
      async listOrders(_secret, _platform, since) {
        if (since !== null) return { orders: [], nextCursor: since };
        const line = (n: string, quantity: string) => ({ lineKey: `${n}-1`, sku: 'MAU-001', itemName: 'Áo', quantity, unitPrice: '100000', amount: '150000' });
        const order = (orderNo: string, quantity: string) => ({ orderNo, orderedAt: '2026-11-02', shippedAt: null, deliveredAt: null, stage: 'placed' as const, lines: [line(orderNo, quantity)] });
        return { orders: [order('7000000001', '1.5'), order('7000000003', '3')], nextCursor: 'sandbox:2' };
      },
    };
    const other = await call('connections/connect', owner, connectInput({ platform: 'lazada', legalEntityId: String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh C', 'branch', $2) RETURNING id`, [orgId, owner.userId]))[0]?.id) }));
    const id = String(other.body.id);
    expect(await poll(id, { sandbox: fractional })).toEqual({ state: 'not_recognized', orders: 1, staged: true });
    expect(await cursorOf(id)).toBe('sandbox:2');
    const file = only((await files()).filter((f) => f.filename.includes(id)));
    expect(await readMarketplaceFile({ runtime: worker, store, extract }, orgId, file.id)).toEqual({ handled: true });
    expect((await staged()).find((s) => s.fileId === file.id)?.summary).toMatchObject({ platform: 'lazada', orders: 1, lines: 3 });
  });

  it('records a failed poll as a state, never the provider\'s text, and leaves the cursor and the Inbox alone', async () => {
    const entry = await connection('lazada');
    const before = await cursorOf(entry.id);
    const filesBefore = (await files()).length;
    for (const kind of ['rate_limited', 'credentials', 'unreachable'] as const) {
      const failing: MarketplaceProvider = {
        ...createSandboxMarketplaceProvider(),
        async listOrders() {
          throw Object.assign(new MarketplaceProviderError(kind), { message: `the platform said: ${PLANTED}` });
        },
      };
      expect(await poll(entry.id, { sandbox: failing })).toEqual({ state: kind, orders: 0, staged: false });
      expect((await connection('lazada')).lastPollState).toBe(kind);
    }
    expect(await cursorOf(entry.id)).toBe(before);
    expect(await files()).toHaveLength(filesBefore);
    const dump = JSON.stringify({ audit: await rows('SELECT * FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId]), connection: await rows('SELECT * FROM ludy_finance.marketplace_connection WHERE org_id = $1', [orgId]) });
    expect(dump).not.toContain(PLANTED);
    // An adapter the deployment switched off is left alone and nothing is recorded.
    const polled = (await connection('lazada')).lastPolledAt;
    expect(await poll(entry.id, {})).toEqual({ state: 'skipped', reason: 'provider_off' });
    expect((await connection('lazada')).lastPolledAt).toBe(polled);
  });

  it('leaves a connection that is no longer active alone, and a connection that is gone', async () => {
    const connected = await call('connections/connect', owner, connectInput({ platform: 'shopee', legalEntityId: String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh sàn', 'branch', $2) RETURNING id`, [orgId, owner.userId]))[0]?.id) }));
    const id = String(connected.body.id);
    await rows("UPDATE ludy_kernel.channel_connection SET status = 'expired' WHERE org_id = $1 AND id = (SELECT channel_connection_id FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2)", [orgId, id]);
    expect(await poll(id)).toEqual({ state: 'skipped', reason: 'not_active' });
    expect((await ((call('connections/list', owner))).then((r) => r.body as Array<{ id: string; lastPolledAt: string | null }>)).find((c) => c.id === id)?.lastPolledAt).toBeNull();
    expect(await poll(randomUUID())).toEqual({ state: 'skipped', reason: 'not_found' });
    // An owner cannot ask for the orders of a connection that is no longer active, nor test it.
    expect((await call('connections/pollNow', owner, { id })).body).toMatchObject({ code: 'CHANNEL_NOT_ACTIVE' });
    expect((await call('connections/test', owner, { id })).body).toMatchObject({ code: 'CHANNEL_NOT_ACTIVE' });
    expect((await call('connections/disconnect', owner, { id })).body).toEqual({ removed: true });
  });

  it('seals what the org types for an adapter that has fields, opens it only in the worker, and shows it nowhere: no answer, audit row, queued event, log or readable table', async () => {
    const branch = String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh bán sàn', 'branch', $2) RETURNING id`, [orgId, owner.userId]))[0]?.id);
    expect((await call('connections/connect', owner, connectInput({ legalEntityId: branch, fields: { user: 'u' } }), realApp)).body).toMatchObject({ code: 'MARKETPLACE_FIELDS' });
    expect((await call('connections/connect', owner, connectInput({ legalEntityId: branch, fields: { user: 'u', password: PLANTED, other: 'x' } }), realApp)).body).toMatchObject({ code: 'MARKETPLACE_FIELDS' });
    const connected = await call('connections/connect', owner, connectInput({ legalEntityId: branch, platform: 'lazada', fields: { user: 'ban-hang@ludy.test', password: PLANTED } }), realApp);
    expect(connected.status).toBe(200);
    expect(connected.text).not.toContain(PLANTED);
    for (const text of [(await call('connections/list', owner, undefined, realApp)).text, (await call('providers', owner, undefined, realApp)).text]) expect(text).not.toContain(PLANTED);
    // The test of an adapter reached over the network is the worker's (#4238): the API never opens a credential, so it only queues the test (an event with ids) and answers `queued`; pulling from a button
    // is still refused in words.
    expect((await call('connections/test', owner, { id: connected.body.id }, realApp)).body).toEqual({ queued: true });
    const testEvents = await rows<{ payload: Record<string, unknown> }>("SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'finance.marketplace_test_requested'", [orgId]);
    expect(testEvents.map((e) => e.payload)).toEqual([{ connection_id: connected.body.id }]);
    for (const who of [member, viewer]) expect((await call('connections/test', who, { id: connected.body.id }, realApp)).status).toBe(403);
    expect((await call('connections/pollNow', owner, { id: connected.body.id }, realApp)).body).toMatchObject({ code: 'MARKETPLACE_PROVIDER_NOT_READY' });
    // The worker opens the credential and hands it to the adapter alone; nothing is logged.
    const seen: string[] = [];
    const real: MarketplaceProvider = {
      ...createSandboxMarketplaceProvider(),
      hosts: ['marketplace.example.test'],
      connectFields: ['user', 'password'],
      async listOrders(secret) {
        seen.push(secret);
        return { orders: [], nextCursor: null };
      },
    };
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // The worker's test opens the credential, hands it to the adapter's test alone, and records only the state and the time: no cursor, no file, no poll state.
      const tested: string[] = [];
      const tester: MarketplaceProvider = {
        ...real,
        async testConnection(secret) {
          tested.push(secret);
          return 'api_not_enabled';
        },
      };
      expect(await runMarketplaceTest({ runtime: worker, broker: vault, store, providers: { sandbox: tester } }, { orgId, connectionId: String(connected.body.id), kind: 'test' })).toEqual({ state: 'api_not_enabled' });
      expect(tested.map((s) => JSON.parse(s))).toEqual([{ user: 'ban-hang@ludy.test', password: PLANTED }]);
      // A connection tested less than a minute ago is not tested again, whoever asks: the queue is a standard one, so the limit is in the command.
      expect((await call('connections/test', owner, { id: connected.body.id }, realApp)).body).toMatchObject({ code: 'MARKETPLACE_TEST_RECENT' });
      expect(await rows("SELECT 1 FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'finance.marketplace_test_requested'", [orgId])).toHaveLength(1);
      const after = (await call('connections/list', owner, undefined, realApp)).body as Array<{ id: string; lastTestState: string | null; lastTestedAt: string | null; lastPollState: string | null; lastPolledAt: string | null }>;
      expect(after.find((c) => c.id === connected.body.id)).toMatchObject({ lastTestState: 'api_not_enabled', lastPollState: null, lastPolledAt: null });
      expect(after.find((c) => c.id === connected.body.id)?.lastTestedAt).not.toBeNull();
      expect(await poll(String(connected.body.id), { sandbox: real })).toEqual({ state: 'ok', orders: 0, staged: false });
      expect(JSON.stringify([logs.mock.calls, warns.mock.calls])).not.toContain(PLANTED);
    } finally {
      logs.mockRestore();
      warns.mockRestore();
    }
    expect(seen.map((s) => JSON.parse(s))).toEqual([{ user: 'ban-hang@ludy.test', password: PLANTED }]);
    // An adapter this deployment turned off, and a connection that is gone, are left alone by a test too: nothing is asked and nothing is recorded.
    expect(await runMarketplaceTest({ runtime: worker, broker: vault, store, providers: {} }, { orgId, connectionId: String(connected.body.id) })).toEqual({ state: 'skipped', reason: 'provider_off' });
    expect(await runMarketplaceTest({ runtime: worker, broker: vault, store, providers: { sandbox: real } }, { orgId, connectionId: randomUUID() })).toEqual({ state: 'skipped', reason: 'not_found' });
    const dump = JSON.stringify({
      audit: await rows('SELECT * FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId]),
      outbox: await rows('SELECT * FROM ludy_kernel.outbox_event WHERE org_id = $1', [orgId]),
      idempotency: await rows('SELECT * FROM ludy_kernel.idempotency_key WHERE org_id = $1', [orgId]),
      channel: await rows('SELECT * FROM ludy_kernel.channel_connection WHERE org_id = $1', [orgId]),
      activity: await rows('SELECT * FROM ludy_kernel.activity WHERE org_id = $1', [orgId]),
      connection: await rows('SELECT * FROM ludy_finance.marketplace_connection WHERE org_id = $1', [orgId]),
      file: await rows('SELECT * FROM ludy_kernel.file WHERE org_id = $1', [orgId]),
      extraction: await rows('SELECT * FROM ludy_kernel.extraction WHERE org_id = $1', [orgId]),
    });
    expect(dump).not.toContain(PLANTED);
    expect(dump).not.toContain('ban-hang@ludy.test');
    // The sealed envelope holds it, and the vault opens it for the binding it was sealed under, and for no other.
    const [credential] = await rows<{ key_id: string; envelope: Buffer }>(
      'SELECT c.key_id, c.envelope FROM ludy_kernel.credential c WHERE c.org_id = $1 AND c.connection_id = (SELECT channel_connection_id FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND legal_entity_id = $2)',
      [orgId, branch],
    );
    expect(credential?.envelope.includes(Buffer.from(PLANTED))).toBe(false);
    const binding = { orgId, provider: 'marketplace_sandbox', externalAccountId: `${branch}:lazada` };
    const sealed = { keyId: String(credential?.key_id), envelope: credential?.envelope as Buffer };
    expect(JSON.parse(vault.open(sealed, binding))).toEqual({ user: 'ban-hang@ludy.test', password: PLANTED });
    expect(() => vault.open(sealed, { ...binding, orgId: randomUUID() })).toThrow();
    // Not in the shared channel list either: it names the entity in its account id.
    expect(JSON.stringify((await rpc('channels/list', await tokenFor(owner), {})).body)).not.toContain('marketplace_');
    expect((await call('connections/disconnect', owner, { id: connected.body.id }, realApp)).body).toEqual({ removed: true });
  });

  it('starts a Lazada connection as "not authorized yet": the sealed App Key and Secret hold no token, so the state is recorded at connect and again after a reconnect', async () => {
    const entity = String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh Lazada', 'branch', $2) RETURNING id`, [orgId, owner.userId]))[0]?.id);
    const input = connectInput({ adapter: 'lazada', platform: 'lazada', legalEntityId: entity, fields: { appKey: '123456', appSecret: 'helloworld' } });
    const first = await call('connections/connect', owner, input, lazadaApp);
    expect(first.status).toBe(200);
    const stateOf = async () => ((await call('connections/list', owner, undefined, lazadaApp)).body as Array<{ id: string; lastTestState: string | null }>).find((c) => c.id === first.body.id)?.lastTestState;
    expect(await stateOf()).toBe('api_not_enabled');
    // A reconnect clears the old marks and records the same fact again; a refused poll mark does not outlive it.
    await rows("UPDATE ludy_finance.marketplace_connection SET last_poll_state = 'credentials', last_polled_at = now() WHERE org_id = $1 AND id = $2", [orgId, first.body.id]);
    expect((await call('connections/connect', owner, input, lazadaApp)).body).toEqual({ id: first.body.id });
    expect(await stateOf()).toBe('api_not_enabled');
    expect(await rows('SELECT last_poll_state, last_polled_at FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, first.body.id])).toEqual([{ last_poll_state: null, last_polled_at: null }]);
    expect((await call('connections/disconnect', owner, { id: first.body.id }, lazadaApp)).body).toEqual({ removed: true });
  });

  it('authorizes a Lazada connection in steps (#4238): the state works once, only for the member who made it, in its org and before it ends; the code is stored sealed; the worker records the outcome', async () => {
    const entity = String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh cấp quyền', 'branch', $2) RETURNING id`, [orgId, owner.userId]))[0]?.id);
    const SYSTEM = { type: 'system' as const, component: 'finance.marketplace' };
    const as = (who: Account) => ({ actor: asUser(who), orgId });
    const exec = <T,>(name: string, input: unknown, who: Account) => rt.execute<T>(name, input, { ...as(who), idempotencyKey: randomUUID() });
    const hashOf = () => `sha256:${randomBytes(32).toString('hex')}`;
    const binding = { orgId, provider: 'marketplace_lazada', externalAccountId: `${entity}:lazada` };
    const sealed = vault.seal(JSON.stringify({ appKey: '123456', appSecret: 'helloworld' }), binding);
    const connected = await exec<{ id: string }>(
      'finance.marketplace_connection.connect',
      { adapter: 'lazada', platform: 'lazada', legalEntityId: entity, displayName: 'lazada (lazada)', credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') }, appKey: '123456' },
      owner,
    );
    const id = connected.id;
    // The one-time code is sealed under a binding of its own (the connection's id), never the credential's.
    const codeSealed = vault.seal('AUTH-CODE-1', { orgId, provider: 'marketplace_lazada', externalAccountId: marketplaceAuthorizeCodeAccount(id) });
    const row = async () => (await rows<Record<string, unknown>>('SELECT authorize_state, authorize_state_hash, authorize_by, authorize_code_key_id, authorize_code_envelope, reauthorize_by, app_key FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id]))[0] as Record<string, unknown>;
    expect(await row()).toMatchObject({ app_key: '123456', authorize_state: null, authorize_state_hash: null });

    // Only an owner or admin starts one, and only for an adapter that has an authorization and a connection that has an App Key.
    const first = hashOf();
    for (const who of [member, viewer]) await expect(exec('finance.marketplace_connection.authorize_begin', { id, stateHash: first }, who)).rejects.toMatchObject({ status: 403 });
    const begun = await exec<{ appKey: string; expiresAt: string }>('finance.marketplace_connection.authorize_begin', { id, stateHash: first }, owner);
    expect(begun.appKey).toBe('123456');
    expect(Date.parse(begun.expiresAt) - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(Date.parse(begun.expiresAt) - Date.now()).toBeLessThanOrEqual(10 * 60_000);
    expect(await row()).toMatchObject({ authorize_state_hash: first, authorize_by: owner.userId });
    const sandboxConnection = await connection('shopee');
    await expect(exec('finance.marketplace_connection.authorize_begin', { id: sandboxConnection.id, stateHash: hashOf() }, owner)).rejects.toMatchObject({ code: 'MARKETPLACE_AUTHORIZE_UNSUPPORTED' });
    await rows('UPDATE ludy_finance.marketplace_connection SET app_key = NULL WHERE org_id = $1 AND id = $2', [orgId, id]);
    await expect(exec('finance.marketplace_connection.authorize_begin', { id, stateHash: hashOf() }, owner)).rejects.toMatchObject({ code: 'MARKETPLACE_APP_KEY_MISSING' });
    await rows("UPDATE ludy_finance.marketplace_connection SET app_key = '123456' WHERE org_id = $1 AND id = $2", [orgId, id]);

    // The lookup answers the member who started it, read only; no one else, no other state.
    expect(await rt.query('finance.marketplace_connection.authorize_lookup', { stateHash: first }, as(owner))).toEqual({ id, provider: 'marketplace_lazada', externalAccountId: marketplaceAuthorizeCodeAccount(id) });
    await expect(rt.query('finance.marketplace_connection.authorize_lookup', { stateHash: first }, as(adminUser))).rejects.toMatchObject({ code: 'MARKETPLACE_AUTHORIZE_INVALID' });
    await expect(rt.query('finance.marketplace_connection.authorize_lookup', { stateHash: hashOf() }, as(owner))).rejects.toMatchObject({ code: 'MARKETPLACE_AUTHORIZE_INVALID' });
    // Another org never finds it: the outsider, an owner of their own org, asks with the same hash there (lookup and finish).
    const otherOrg = String((await rows<{ org_id: string }>('SELECT org_id FROM ludy_kernel.tenant_member WHERE user_id = $1', [outsider.userId]))[0]?.org_id);
    await expect(rt.query('finance.marketplace_connection.authorize_lookup', { stateHash: first }, { actor: asUser(outsider), orgId: otherOrg })).rejects.toMatchObject({ code: 'MARKETPLACE_AUTHORIZE_INVALID' });
    await expect(rt.execute('finance.marketplace_connection.authorize_finish', { stateHash: first, codeKeyId: codeSealed.keyId, codeEnvelope: codeSealed.envelope.toString('base64') }, { actor: asUser(outsider), orgId: otherOrg, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: 'MARKETPLACE_AUTHORIZE_INVALID' });

    // A second start replaces the first: the first state no longer works.
    const second = hashOf();
    await exec('finance.marketplace_connection.authorize_begin', { id, stateHash: second }, owner);
    const finish = (stateHash: string, who: Account, extra: Record<string, unknown> = {}) =>
      exec<{ id: string }>('finance.marketplace_connection.authorize_finish', { stateHash, codeKeyId: codeSealed.keyId, codeEnvelope: codeSealed.envelope.toString('base64'), ...extra }, who);
    await expect(finish(first, owner)).rejects.toMatchObject({ code: 'MARKETPLACE_AUTHORIZE_INVALID' });
    // Not the member who made it: refused, and nothing is consumed (the rightful member can still finish).
    await expect(finish(second, adminUser)).rejects.toMatchObject({ code: 'MARKETPLACE_AUTHORIZE_INVALID' });
    expect(await row()).toMatchObject({ authorize_state_hash: second, authorize_state: null });
    // An ended state is refused, by the lookup too.
    await rows("UPDATE ludy_finance.marketplace_connection SET authorize_expires_at = now() - interval '1 second' WHERE org_id = $1 AND id = $2", [orgId, id]);
    await expect(finish(second, owner)).rejects.toMatchObject({ code: 'MARKETPLACE_AUTHORIZE_INVALID' });
    await expect(rt.query('finance.marketplace_connection.authorize_lookup', { stateHash: second }, as(owner))).rejects.toMatchObject({ code: 'MARKETPLACE_AUTHORIZE_INVALID' });
    const third = hashOf();
    await exec('finance.marketplace_connection.authorize_begin', { id, stateHash: third }, owner);

    // The right member, in time: the state is consumed, the code is stored sealed, an event with ids only is queued.
    const eventsBefore = await count("SELECT 1 FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'finance.marketplace_authorize_requested'", [orgId]);
    expect(await finish(third, owner)).toEqual({ id });
    expect(await row()).toMatchObject({ authorize_state: 'pending', authorize_state_hash: null, authorize_by: null, authorize_code_key_id: codeSealed.keyId });
    expect(await count("SELECT 1 FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'finance.marketplace_authorize_requested'", [orgId])).toBe(eventsBefore + 1);
    const events = await rows<{ payload: Record<string, unknown> }>("SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'finance.marketplace_authorize_requested'", [orgId]);
    expect(events.map((e) => e.payload)).toEqual([{ connection_id: id }]);
    // Single use: the same state and code again do nothing.
    await expect(finish(third, owner)).rejects.toMatchObject({ code: 'MARKETPLACE_AUTHORIZE_INVALID' });
    // The list says where it stands, and never the code or the state; audit and outbox hold neither.
    const listed = ((await call('connections/list', owner)).body as Array<{ id: string; authorizeState: string | null; reauthorizeBy: string | null }>).find((c) => c.id === id);
    expect(listed).toMatchObject({ authorizeState: 'pending', reauthorizeBy: null });
    const dump = JSON.stringify({ audit: await rows('SELECT * FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId]), outbox: await rows('SELECT * FROM ludy_kernel.outbox_event WHERE org_id = $1', [orgId]), list: (await call('connections/list', owner)).text });
    expect(dump).not.toContain(third);
    expect(dump).not.toContain(codeSealed.envelope.toString('base64'));

    // A code left waiting past the window (the worker may have died) counts as failed: the list shows it, the worker's target answers `expired` (so the worker records it and the sealed code is cleared), and the
    // completing command, for a code the platform may already have traded, marks it failed and clears the code in its own transaction; storing a new code starts a new window.
    const repend = async () => {
      const h = hashOf();
      await exec('finance.marketplace_connection.authorize_begin', { id, stateHash: h }, owner);
      await finish(h, owner);
    };
    const authorizeStateOf = async () => ((await call('connections/list', owner)).body as Array<{ id: string; authorizeState: string | null }>).find((c) => c.id === id)?.authorizeState;
    const waitingDigest = sha256Hex(new TextEncoder().encode(codeSealed.envelope.toString('base64')));
    await rows("UPDATE ludy_finance.marketplace_connection SET authorize_pending_at = now() - interval '16 minutes' WHERE org_id = $1 AND id = $2", [orgId, id]);
    expect(await authorizeStateOf()).toBe('failed');
    expect(await worker.query('finance.marketplace_connection.authorize_target', { id }, { actor: SYSTEM, orgId })).toEqual({ action: 'expired', id, codeDigest: waitingDigest });
    expect(await worker.execute('finance.marketplace_connection.authorize_record', { id, codeDigest: waitingDigest, outcome: 'failed' }, { actor: SYSTEM, orgId })).toEqual({ recorded: true });
    expect(await row()).toMatchObject({ authorize_state: 'failed', authorize_code_key_id: null, authorize_code_envelope: null });
    // The completing command on an expired code: not stored, marked failed, code cleared, whatever the reason.
    await repend();
    await rows("UPDATE ludy_finance.marketplace_connection SET authorize_pending_at = now() - interval '16 minutes' WHERE org_id = $1 AND id = $2", [orgId, id]);
    expect(
      await worker.execute(
        'finance.marketplace_connection.authorize_complete',
        { id, codeDigest: waitingDigest, ifVersion: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(), reauthorizeBy: null, credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') } },
        { actor: SYSTEM, orgId },
      ),
    ).toEqual({ recorded: false });
    expect(await row()).toMatchObject({ authorize_state: 'failed', authorize_code_key_id: null, authorize_code_envelope: null });
    await repend();
    expect(await authorizeStateOf()).toBe('pending');

    // The worker: target (the sealed code), then the outcome. Only a pending authorization is recorded, once.
    let target = await worker.query<{ action: string; codeEnvelope: string; adapter: string; codeDigest: string; codeAccount: string }>('finance.marketplace_connection.authorize_target', { id }, { actor: SYSTEM, orgId });
    expect(target).toMatchObject({ action: 'authorize', adapter: 'lazada', codeEnvelope: codeSealed.envelope.toString('base64'), codeAccount: marketplaceAuthorizeCodeAccount(id) });
    // The code opens only under its own binding, and the credential's envelope does not open under it.
    expect(vault.open({ keyId: codeSealed.keyId, envelope: Buffer.from(target.codeEnvelope, 'base64') }, { orgId, provider: 'marketplace_lazada', externalAccountId: target.codeAccount })).toBe('AUTH-CODE-1');
    expect(() => vault.open({ keyId: sealed.keyId, envelope: sealed.envelope }, { orgId, provider: 'marketplace_lazada', externalAccountId: target.codeAccount })).toThrow();
    expect(() => vault.open({ keyId: codeSealed.keyId, envelope: codeSealed.envelope }, binding)).toThrow();
    // An outcome for another code (the seller authorized again meanwhile) is not recorded and clears nothing.
    expect(await worker.execute('finance.marketplace_connection.authorize_record', { id, codeDigest: '0'.repeat(64), outcome: 'failed' }, { actor: SYSTEM, orgId })).toEqual({ recorded: false });
    expect(await row()).toMatchObject({ authorize_state: 'pending', authorize_code_key_id: codeSealed.keyId });
    await rows("UPDATE ludy_finance.marketplace_connection SET last_poll_state = 'credentials', last_polled_at = now(), last_test_state = 'api_not_enabled', last_tested_at = now() WHERE org_id = $1 AND id = $2", [orgId, id]);
    const reauthorizeBy = new Date(Date.now() + 150 * 86_400_000).toISOString();
    // A good exchange is ONE command: the new sealed secret replaces the credential and the authorization is marked done in the same transaction, and only when the connection is as the worker read it.
    const granted = vault.seal(JSON.stringify({ appKey: '123456', appSecret: 'helloworld', accessToken: 'NEW-ACCESS', refreshToken: 'NEW-REFRESH' }), binding);
    const complete = (extra: Record<string, unknown> = {}) =>
      worker.execute<{ recorded: boolean }>(
        'finance.marketplace_connection.authorize_complete',
        { id, codeDigest: target.codeDigest, ifVersion: (target as unknown as { channelVersion: string }).channelVersion, expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(), reauthorizeBy, credential: { keyId: granted.keyId, envelope: granted.envelope.toString('base64') }, ...extra },
        { actor: SYSTEM, orgId },
      );
    const credentialNow = async () => {
      const stored = await worker.query<{ keyId: string; envelope: string }>('kernel.channel.credential', { connectionId: String((await rows<{ c: string }>('SELECT channel_connection_id AS c FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id]))[0]?.c) }, { actor: SYSTEM, orgId });
      return vault.open({ keyId: stored.keyId, envelope: Buffer.from(stored.envelope, 'base64') }, binding);
    };
    // Not the code the worker read: nothing changes and the authorization stays pending. A connection touched since the read: nothing is replaced, and the spent code is marked failed and cleared (the seller
    // authorizes again); a fresh authorization then completes.
    expect(await complete({ codeDigest: '1'.repeat(64) })).toEqual({ recorded: false });
    expect(await row()).toMatchObject({ authorize_state: 'pending', authorize_code_key_id: codeSealed.keyId });
    expect(await complete({ ifVersion: new Date(Date.now() - 86_400_000).toISOString() })).toEqual({ recorded: false });
    expect(JSON.parse(await credentialNow())).toEqual({ appKey: '123456', appSecret: 'helloworld' });
    expect(await row()).toMatchObject({ authorize_state: 'failed', authorize_code_key_id: null, authorize_code_envelope: null });
    await repend();
    target = await worker.query<typeof target>('finance.marketplace_connection.authorize_target', { id }, { actor: SYSTEM, orgId });
    expect(await complete()).toEqual({ recorded: true });
    expect(JSON.parse(await credentialNow())).toMatchObject({ accessToken: 'NEW-ACCESS', refreshToken: 'NEW-REFRESH' });
    expect(await complete()).toEqual({ recorded: false });
    expect(await row()).toMatchObject({ authorize_state: 'authorized', authorize_code_key_id: null, authorize_code_envelope: null });
    expect(Math.floor(new Date(String((await row()).reauthorize_by)).getTime() / 1000)).toBe(Math.floor(Date.parse(reauthorizeBy) / 1000));
    expect(await rows('SELECT last_poll_state, last_test_state FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id])).toEqual([{ last_poll_state: null, last_test_state: null }]);
    expect(await worker.execute('finance.marketplace_connection.authorize_record', { id, codeDigest: target.codeDigest, outcome: 'failed' }, { actor: SYSTEM, orgId })).toEqual({ recorded: false });
    expect(await worker.query('finance.marketplace_connection.authorize_target', { id }, { actor: SYSTEM, orgId })).toEqual({ action: 'none', reason: 'not_pending' });
    // A person cannot call the worker's commands.
    await expect(rt.execute('finance.marketplace_connection.authorize_record', { id, codeDigest: target.codeDigest, outcome: 'failed' }, { ...as(owner), idempotencyKey: randomUUID() })).rejects.toBeDefined();
    // A state belongs to its own connection only: with two connections each pending, finishing one touches the other not at all, and a state cannot be moved to the other by anything the caller sends.
    const entityB = String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh cấp quyền B', 'branch', $2) RETURNING id`, [orgId, owner.userId]))[0]?.id);
    const sealedB = vault.seal(JSON.stringify({ appKey: '777777', appSecret: 'otherSecret' }), { orgId, provider: 'marketplace_lazada', externalAccountId: `${entityB}:lazada` });
    const other = await exec<{ id: string }>(
      'finance.marketplace_connection.connect',
      { adapter: 'lazada', platform: 'lazada', legalEntityId: entityB, displayName: 'lazada (lazada)', credential: { keyId: sealedB.keyId, envelope: sealedB.envelope.toString('base64') }, appKey: '777777' },
      owner,
    );
    const stateA = hashOf();
    const stateB = hashOf();
    await exec('finance.marketplace_connection.authorize_begin', { id, stateHash: stateA }, owner);
    await exec('finance.marketplace_connection.authorize_begin', { id: other.id, stateHash: stateB }, owner);
    expect(await finish(stateA, owner)).toEqual({ id });
    const rowOf = async (connectionId: string) => (await rows<Record<string, unknown>>('SELECT authorize_state, authorize_state_hash, authorize_code_envelope FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, connectionId]))[0];
    expect(await rowOf(id)).toMatchObject({ authorize_state: 'pending', authorize_state_hash: null });
    expect(await rowOf(other.id)).toMatchObject({ authorize_state: null, authorize_state_hash: stateB, authorize_code_envelope: null });
    expect(await rt.query('finance.marketplace_connection.authorize_lookup', { stateHash: stateB }, as(owner))).toMatchObject({ id: other.id, externalAccountId: marketplaceAuthorizeCodeAccount(other.id) });
    // The worker records the first only; the second has no pending code.
    expect(await worker.query('finance.marketplace_connection.authorize_target', { id: other.id }, { actor: SYSTEM, orgId })).toEqual({ action: 'none', reason: 'not_pending' });
    const targetA = await worker.query<{ codeDigest: string }>('finance.marketplace_connection.authorize_target', { id }, { actor: SYSTEM, orgId });
    expect(await worker.execute('finance.marketplace_connection.authorize_record', { id, codeDigest: targetA.codeDigest, outcome: 'refused' }, { actor: SYSTEM, orgId })).toEqual({ recorded: true });
    expect(await rowOf(id)).toMatchObject({ authorize_state: 'refused', authorize_code_envelope: null });
    expect(await rowOf(other.id)).toMatchObject({ authorize_state: null, authorize_state_hash: stateB });
    expect((await call('connections/disconnect', owner, { id: other.id })).body).toEqual({ removed: true });
    // A reconnect ends the authorization with the credential it belonged to.
    await exec('finance.marketplace_connection.connect', { adapter: 'lazada', platform: 'lazada', legalEntityId: entity, displayName: 'lazada (lazada)', credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') }, appKey: '654321' }, owner);
    expect(await row()).toMatchObject({ app_key: '654321', authorize_state: null, reauthorize_by: null });
    // A reconnect while a state is pending ends it: the finish that follows is refused.
    const pendingState = hashOf();
    await exec('finance.marketplace_connection.authorize_begin', { id, stateHash: pendingState }, owner);
    await exec('finance.marketplace_connection.connect', { adapter: 'lazada', platform: 'lazada', legalEntityId: entity, displayName: 'lazada (lazada)', credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') }, appKey: '654321' }, owner);
    await expect(finish(pendingState, owner)).rejects.toMatchObject({ code: 'MARKETPLACE_AUTHORIZE_INVALID' });
    // Members and viewers do not look up or finish one; the App Key goes with an authorized adapter and only with it.
    await exec('finance.marketplace_connection.authorize_begin', { id, stateHash: hashOf() }, owner);
    for (const who of [member, viewer]) {
      await expect(rt.query('finance.marketplace_connection.authorize_lookup', { stateHash: hashOf() }, as(who))).rejects.toMatchObject({ status: 403 });
      await expect(finish(hashOf(), who)).rejects.toMatchObject({ status: 403 });
    }
    await expect(exec('finance.marketplace_connection.connect', { adapter: 'lazada', platform: 'lazada', legalEntityId: entity, displayName: 'x', credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') } }, owner)).rejects.toMatchObject({ code: 'MARKETPLACE_FIELDS' });
    await expect(exec('finance.marketplace_connection.connect', { adapter: 'sandbox', platform: 'shopee', legalEntityId: null, displayName: 'x', credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') }, appKey: '1' }, owner)).rejects.toMatchObject({ code: 'MARKETPLACE_FIELDS' });
    // A connection that is no longer live starts and finishes nothing.
    const liveState = hashOf();
    await exec('finance.marketplace_connection.authorize_begin', { id, stateHash: liveState }, owner);
    await rows("UPDATE ludy_kernel.channel_connection SET status = 'expired' WHERE org_id = $1 AND id = (SELECT channel_connection_id FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2)", [orgId, id]);
    await expect(finish(liveState, owner)).rejects.toMatchObject({ code: 'CHANNEL_NOT_ACTIVE' });
    await expect(exec('finance.marketplace_connection.authorize_begin', { id, stateHash: hashOf() }, owner)).rejects.toMatchObject({ code: 'CHANNEL_NOT_ACTIVE' });
    await rows("UPDATE ludy_kernel.channel_connection SET status = 'active' WHERE org_id = $1 AND id = (SELECT channel_connection_id FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2)", [orgId, id]);
    expect((await call('connections/disconnect', owner, { id })).body).toEqual({ removed: true });
  });

  it('connects TikTok Shop with the Service ID in the clear and authorizes it end to end (#4269): the address carries the Service ID and a state only, the worker trades the code and keeps the one shop', async () => {
    const entity = String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh TikTok', 'branch', $2) RETURNING id`, [orgId, owner.userId]))[0]?.id);
    const input = connectInput({ adapter: 'tiktok_shop', platform: 'tiktok_shop', legalEntityId: entity, fields: { appKey: 'tt-app-key', appSecret: 'tt-app-secret', serviceId: '7000000000001' } });
    // A member cannot connect; the owner can, and the app asks for a Service ID like the others ask for their own fields.
    expect((await call('connections/connect', member, input, tiktokApp)).status).toBe(403);
    expect((await call('connections/connect', owner, { ...input, fields: { appKey: 'tt-app-key', appSecret: 'tt-app-secret' } }, tiktokApp)).status).toBeGreaterThanOrEqual(400);
    const connected = await call('connections/connect', owner, input, tiktokApp);
    expect(connected.status).toBe(200);
    const id = String(connected.body.id);
    // The public id kept in the clear is the Service ID (what the consent page needs), never the App Key or the secret.
    expect(await rows('SELECT app_key FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id])).toEqual([{ app_key: '7000000000001' }]);
    const view = async () => ((await call('connections/list', owner, undefined, tiktokApp)).body as Array<{ id: string; lastTestState: string | null; authorizeState: string | null }>).find((c) => c.id === id);
    expect((await view())?.lastTestState).toBe('api_not_enabled');
    // Authorize: the address is TikTok's consent page with the Service ID and the state, and no secret.
    expect((await call('connections/authorizeStart', member, { id }, tiktokApp)).status).toBe(403);
    const started = await call('connections/authorizeStart', owner, { id }, tiktokApp);
    expect(started.status).toBe(200);
    const url = new URL(String(started.body.authorizeUrl));
    expect(`${url.origin}${url.pathname}`).toBe('https://services.tiktokshop.com/open/authorize');
    expect([...url.searchParams.keys()].sort()).toEqual(['service_id', 'state']);
    expect(url.searchParams.get('service_id')).toBe('7000000000001');
    expect(started.text).not.toContain('tt-app-secret');
    const state = String(url.searchParams.get('state'));
    // The return: the code is sealed at the edge, a second use of the state is refused.
    expect((await call('connections/authorizeFinish', owner, { state, code: 'TT-CODE-1' }, tiktokApp)).status).toBe(200);
    expect((await call('connections/authorizeFinish', owner, { state, code: 'TT-CODE-1' }, tiktokApp)).status).toBeGreaterThanOrEqual(400);
    expect((await view())?.authorizeState).toBe('pending');
    // The worker trades the code and stores the pair and the shop in one command.
    const done = await runMarketplaceAuthorize({ runtime: worker, broker: vault, store, providers: { tiktok_shop: tiktokProvider } }, { orgId, connectionId: id, kind: 'authorize' });
    expect(done).toEqual({ state: 'authorized' });
    expect(await view()).toMatchObject({ authorizeState: 'authorized', lastTestState: null });
    const stored = await worker.query<{ keyId: string; envelope: string }>('kernel.channel.credential', { connectionId: String((await rows<{ c: string }>('SELECT channel_connection_id AS c FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id]))[0]?.c) }, { actor: { type: 'system', component: 'finance.marketplace' }, orgId });
    const secret = JSON.parse(vault.open({ keyId: stored.keyId, envelope: Buffer.from(stored.envelope, 'base64') }, { orgId, provider: 'marketplace_tiktok_shop', externalAccountId: `${entity}:tiktok_shop` })) as Record<string, unknown>;
    expect(secret).toMatchObject({ appKey: 'tt-app-key', serviceId: '7000000000001', shopCipher: fakeShop().cipher, shopId: fakeShop().id });
    expect(typeof secret.accessToken).toBe('string');
    // Nothing readable holds the code, the state or a secret.
    const dump = JSON.stringify({ audit: await rows('SELECT * FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId]), outbox: await rows('SELECT * FROM ludy_kernel.outbox_event WHERE org_id = $1', [orgId]), list: (await call('connections/list', owner, undefined, tiktokApp)).text });
    for (const word of ['TT-CODE-1', 'tt-app-secret', state, String(secret.accessToken), String(secret.refreshToken), fakeShop().cipher, fakeShop().id]) expect(dump).not.toContain(word);
    // The app moves to another shop and the seller authorizes again: the finance command refuses it (#4285), says so, and keeps the first shop's credential.
    tiktokShops[0] = fakeShop({ id: '7000714532876273999', cipher: 'GCP_other_shop', name: 'Cửa hàng khác' });
    const again = await call('connections/authorizeStart', owner, { id }, tiktokApp);
    const againState = String(new URL(String(again.body.authorizeUrl)).searchParams.get('state'));
    expect((await call('connections/authorizeFinish', owner, { state: againState, code: 'TT-CODE-2' }, tiktokApp)).status).toBe(200);
    expect(await runMarketplaceAuthorize({ runtime: worker, broker: vault, store, providers: { tiktok_shop: tiktokProvider } }, { orgId, connectionId: id, kind: 'authorize' })).toEqual({ state: 'superseded' });
    expect((await view())?.authorizeState).toBe('shop_changed');
    const kept = await worker.query<{ keyId: string; envelope: string }>('kernel.channel.credential', { connectionId: String((await rows<{ c: string }>('SELECT channel_connection_id AS c FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id]))[0]?.c) }, { actor: { type: 'system', component: 'finance.marketplace' }, orgId });
    expect(JSON.parse(vault.open({ keyId: kept.keyId, envelope: Buffer.from(kept.envelope, 'base64') }, { orgId, provider: 'marketplace_tiktok_shop', externalAccountId: `${entity}:tiktok_shop` }))).toMatchObject({ shopId: fakeShop().id, shopCipher: fakeShop().cipher });
    expect((await call('connections/disconnect', owner, { id }, tiktokApp)).body).toEqual({ removed: true });
  });

  it('connects Shopee with the Partner ID in the clear and authorizes it end to end (#5471): the address is Shopee\'s consent page WITHOUT a signature or a key, the state rides in the redirect, the worker trades the code and keeps the shop and the end of the authorization', async () => {
    const entity = String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh Shopee', 'branch', $2) RETURNING id`, [orgId, owner.userId]))[0]?.id);
    const input = connectInput({ adapter: 'shopee', platform: 'shopee', legalEntityId: entity, fields: { partnerId: '1000012', partnerKey: 'shp-partner-key', shopId: '77777' } });
    // A member cannot connect; the owner can, and a missing field is refused.
    expect((await call('connections/connect', member, input, shopeeApp)).status).toBe(403);
    expect((await call('connections/connect', owner, { ...input, fields: { partnerId: '1000012', partnerKey: 'shp-partner-key' } }, shopeeApp)).status).toBeGreaterThanOrEqual(400);
    const connected = await call('connections/connect', owner, input, shopeeApp);
    expect(connected.status).toBe(200);
    expect(connected.text).not.toContain('shp-partner-key');
    const id = String(connected.body.id);
    // The public id kept in the clear is the Partner ID, never the key.
    expect(await rows('SELECT app_key FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id])).toEqual([{ app_key: '1000012' }]);
    const view = async () => ((await call('connections/list', owner, undefined, shopeeApp)).body as Array<{ id: string; lastTestState: string | null; authorizeState: string | null }>).find((c) => c.id === id);
    expect((await view())?.lastTestState).toBe('api_not_enabled');
    // Authorize: Shopee's consent page with the Partner ID and the redirect that carries the state; no signature, no timestamp, no key (the seller's browser signs it).
    expect((await call('connections/authorizeStart', member, { id }, shopeeApp)).status).toBe(403);
    expect((await call('connections/authorizeStart', viewer, { id }, shopeeApp)).status).toBe(403);
    const started = await call('connections/authorizeStart', owner, { id }, shopeeApp);
    expect(started.status).toBe(200);
    const url = new URL(String(started.body.authorizeUrl));
    expect(`${url.origin}${url.pathname}`).toBe('https://partner.shopeemobile.com/api/v2/shop/auth_partner');
    expect([...url.searchParams.keys()].sort()).toEqual(['partner_id', 'redirect']);
    expect(url.searchParams.get('partner_id')).toBe('1000012');
    const redirect = new URL(String(url.searchParams.get('redirect')));
    expect(`${redirect.origin}${redirect.pathname}`).toBe('https://ludy.example.test/marketplace/oauth/shopee/callback');
    const state = String(redirect.searchParams.get('state'));
    expect(state.length).toBeGreaterThan(20);
    expect(started.text).not.toContain('shp-partner-key');
    // The return: the code is sealed at the edge, a second use of the state is refused.
    expect((await call('connections/authorizeFinish', owner, { state, code: 'SHP-CODE-1' }, shopeeApp)).status).toBe(200);
    expect((await call('connections/authorizeFinish', owner, { state, code: 'SHP-CODE-1' }, shopeeApp)).status).toBeGreaterThanOrEqual(400);
    expect((await view())?.authorizeState).toBe('pending');
    // The worker trades the code and stores the pair, the shop and the end of the authorization in one command.
    const done = await runMarketplaceAuthorize({ runtime: worker, broker: vault, store, providers: { shopee: shopeeProvider } }, { orgId, connectionId: id, kind: 'authorize' });
    expect(done).toEqual({ state: 'authorized' });
    expect(await view()).toMatchObject({ authorizeState: 'authorized', lastTestState: null });
    expect(await rows('SELECT seller_ref, reauthorize_by IS NOT NULL AS has_end FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id])).toEqual([{ seller_ref: '77777', has_end: true }]);
    const stored = await worker.query<{ keyId: string; envelope: string }>('kernel.channel.credential', { connectionId: String((await rows<{ c: string }>('SELECT channel_connection_id AS c FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id]))[0]?.c) }, { actor: { type: 'system', component: 'finance.marketplace' }, orgId });
    const secret = JSON.parse(vault.open({ keyId: stored.keyId, envelope: Buffer.from(stored.envelope, 'base64') }, { orgId, provider: 'marketplace_shopee', externalAccountId: `${entity}:shopee` })) as Record<string, unknown>;
    expect(secret).toMatchObject({ partnerId: '1000012', partnerKey: 'shp-partner-key', shopId: '77777' });
    expect(typeof secret.accessToken).toBe('string');
    expect(typeof secret.refreshToken).toBe('string');
    // Nothing readable holds the code, the state, the key or a token.
    const dump = JSON.stringify({ audit: await rows('SELECT * FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId]), outbox: await rows('SELECT * FROM ludy_kernel.outbox_event WHERE org_id = $1', [orgId]), list: (await call('connections/list', owner, undefined, shopeeApp)).text });
    for (const word of ['SHP-CODE-1', 'shp-partner-key', state, String(secret.accessToken), String(secret.refreshToken)]) expect(dump).not.toContain(word);
    expect((await call('connections/disconnect', owner, { id }, shopeeApp)).body).toEqual({ removed: true });
  });

  it('connects Shopee on Ludy\'s own partner app (#5491, slice 3): no key or shop typed, the newer unsigned consent address, the shop from the return sealed with the code, the worker trades with the deployment\'s key and seals NO partner key; a return with no shop fails closed and spends nothing', async () => {
    const entity = String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh Shopee partner', 'branch', $2) RETURNING id`, [orgId, owner.userId]))[0]?.id);
    const providers = await call('providers', owner, undefined, shopeePartnerApp);
    expect(providers.body.adapters).toEqual([expect.objectContaining({ id: 'shopee', connectFields: [], partnerApp: true, push: true })]);
    // Not listed in MARKETPLACE_APP_PUSH: the same partner app offers no push (the card keeps the 15-minute line).
    expect((await call('providers', owner, undefined, shopeeUnlistedApp)).body.adapters).toEqual([expect.objectContaining({ id: 'shopee', connectFields: [], partnerApp: true, push: false })]);
    expect(providers.text).not.toContain(shopeeDeployment.partnerKey);
    const input = connectInput({ adapter: 'shopee', platform: 'shopee', legalEntityId: entity, fields: {} });
    expect((await call('connections/connect', member, input, shopeePartnerApp)).status).toBe(403);
    // A key or a shop of their own is refused: the form has none on this deployment.
    expect((await call('connections/connect', owner, { ...input, fields: { partnerId: '1000012', partnerKey: 'their-own-key', shopId: '77777' } }, shopeePartnerApp)).status).toBeGreaterThanOrEqual(400);
    const connected = await call('connections/connect', owner, input, shopeePartnerApp);
    expect(connected.status).toBe(200);
    const id = String(connected.body.id);
    expect(await rows('SELECT app_key FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id])).toEqual([{ app_key: shopeeDeployment.partnerId }]);
    const channelId = String((await rows<{ c: string }>('SELECT channel_connection_id AS c FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id]))[0]?.c);
    const binding = { orgId, provider: 'marketplace_shopee', externalAccountId: `${entity}:shopee` };
    const sealedSecret = async (): Promise<Record<string, unknown>> => {
      const stored = await worker.query<{ keyId: string; envelope: string }>('kernel.channel.credential', { connectionId: channelId }, { actor: { type: 'system', component: 'finance.marketplace' }, orgId });
      return JSON.parse(vault.open({ keyId: stored.keyId, envelope: Buffer.from(stored.envelope, 'base64') }, binding)) as Record<string, unknown>;
    };
    // What was sealed at connect: a mark and the public partner id, nothing else (no key, no shop).
    expect(await sealedSecret()).toEqual({ app: 'partner', partnerId: shopeeDeployment.partnerId });
    const view = async () => ((await call('connections/list', owner, undefined, shopeePartnerApp)).body as Array<{ id: string; lastTestState: string | null; authorizeState: string | null }>).find((c) => c.id === id);
    expect((await view())?.lastTestState).toBe('api_not_enabled');
    // The list says per connection that it runs on Ludy's own app (the card draws its flow by connection), and a deployment without the app does not say it (#5491 follow-up).
    const listed = async (app: ReturnType<typeof createHttpApp>) => ((await call('connections/list', owner, undefined, app)).body as Array<{ id: string; appKey?: string | null; partnerApp?: boolean; partnerAppChanged?: boolean }>).find((c) => c.id === id);
    expect(await listed(shopeePartnerApp)).toMatchObject({ appKey: shopeeDeployment.partnerId, partnerApp: true });
    expect((await listed(shopeePartnerApp))?.partnerAppChanged).toBeUndefined();
    // The mode is the column the connect command wrote, not a guess from the id.
    expect(await rows('SELECT partner_app FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id])).toEqual([{ partner_app: true }]);
    // After Ludy's app changed (a new partner id), or when the deployment no longer has a partner app at all, the same connection is CHANGED: a partner seller has no key to fix, so the card tells them to reconnect (#5500).
    // It is no longer on the deployment's app, so the flow flag is gone (the consent address is picked by the public id, the same comparison): the flag only changes the words.
    for (const app of [shopeeRotatedApp, shopeeDroppedApp, shopeeApp]) {
      const changed = await listed(app);
      expect(changed?.partnerAppChanged).toBe(true);
      expect(changed?.partnerApp).toBeUndefined();
    }
    // Authorize of a changed connection is refused up front (#5565): 409 and its code, no authorize state made, no address built (it would have been built from the OLD public id).
    const stateOf = async () => (await rows<{ authorize_state: string | null; authorize_state_hash: string | null; authorize_by: string | null }>('SELECT authorize_state, authorize_state_hash, authorize_by FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id]))[0];
    const untouched = await stateOf();
    for (const app of [shopeeRotatedApp, shopeeDroppedApp, shopeeApp]) {
      const refused = await call('connections/authorizeStart', owner, { id }, app);
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: 'MARKETPLACE_PARTNER_APP_CHANGED' });
      expect(refused.body.authorizeUrl).toBeUndefined();
      expect(refused.text).not.toContain('open.shopee.com');
    }
    expect(await stateOf()).toEqual(untouched);
    // A member still cannot start it (the role check comes first, so a member learns nothing about the app).
    expect((await call('connections/authorizeStart', member, { id }, shopeeRotatedApp)).status).toBe(403);
    const start = async (): Promise<string> => {
      const started = await call('connections/authorizeStart', owner, { id }, shopeePartnerApp);
      expect(started.status).toBe(200);
      const url = new URL(String(started.body.authorizeUrl));
      // Shopee's newer address: the partner id and the redirect, no signature, no timestamp, no key.
      expect(`${url.origin}${url.pathname}`).toBe('https://open.shopee.com/auth');
      expect(Object.fromEntries(url.searchParams)).toMatchObject({ partner_id: shopeeDeployment.partnerId, auth_type: 'seller', redirect_uri: 'https://ludy.example.test/marketplace/oauth/shopee/callback', response_type: 'code' });
      expect(started.text).not.toContain(shopeeDeployment.partnerKey);
      expect(url.searchParams.has('sign')).toBe(false);
      return String(url.searchParams.get('state'));
    };
    const run = () => runMarketplaceAuthorize({ runtime: worker, broker: vault, store, providers: { shopee: shopeePartnerProvider } }, { orgId, connectionId: id, kind: 'authorize' });
    // A return with no shop id: nothing is traded (the made-up Shopee saw no call), the seller sees a failure, the code is not spent.
    const stateOne = await start();
    expect((await call('connections/authorizeFinish', owner, { state: stateOne, code: 'SHPP-CODE-1' }, shopeePartnerApp)).status).toBe(200);
    expect(await run()).toEqual({ state: 'failed' });
    expect((await view())?.authorizeState).toBe('failed');
    expect(shopeePartnerFake.calls).toHaveLength(0);
    // A shop id that is not a number is refused at the edge.
    expect((await call('connections/authorizeFinish', owner, { state: await start(), code: 'SHPP-CODE-1', shopId: 'abc' }, shopeePartnerApp)).status).toBeGreaterThanOrEqual(400);
    // The return that names the shop: the worker trades with the DEPLOYMENT's key and stores the pair and the shop; the sealed secret holds no partner key.
    const state = await start();
    expect((await call('connections/authorizeFinish', owner, { state, code: 'SHPP-CODE-1', shopId: shopeeDeployment.shopId }, shopeePartnerApp)).status).toBe(200);
    expect(await run()).toEqual({ state: 'authorized' });
    expect(await view()).toMatchObject({ authorizeState: 'authorized', lastTestState: null });
    const sealed = await sealedSecret();
    expect(sealed).toMatchObject({ app: 'partner', partnerId: shopeeDeployment.partnerId, shopId: shopeeDeployment.shopId, accessToken: expect.any(String), refreshToken: expect.any(String) });
    expect(Object.hasOwn(sealed, 'partnerKey')).toBe(false);
    expect(await rows('SELECT seller_ref FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id])).toEqual([{ seller_ref: shopeeDeployment.shopId }]);
    // Re-authorizing for ANOTHER shop (the made-up Shopee of this partner knows a second one): the return's shop is traded for and named as the seller, and the finance command refuses it as a changed shop. The connection keeps
    // its credential and its seller, and the sealed code is cleared (#5491 follow-up).
    const otherFake = fakeShopee({ partnerId: shopeeDeployment.partnerId, partnerKey: shopeeDeployment.partnerKey, shopId: '99999', accessToken: 'SHPP2_access', codes: ['SHPP-CODE-2'], refreshToken: 'SHPP2_R0' });
    const otherOptions = { fetch: hostBoundFetch(SHOPEE_HOSTS, otherFake.fetch), spacingMs: 0, sleep: async () => undefined };
    const otherCaller = shopeeCaller(otherOptions);
    const otherShopProvider = withPartnerApp(withShopeeAuthorize(shopeeMarketplace(otherOptions, otherCaller), { tokenFetch: hostBoundFetch(SHOPEE_TOKEN_HOSTS, otherFake.fetch), caller: otherCaller }), shopeePartnerAppOf);
    const changedState = await start();
    expect((await call('connections/authorizeFinish', owner, { state: changedState, code: 'SHPP-CODE-2', shopId: '99999' }, shopeePartnerApp)).status).toBe(200);
    expect(await runMarketplaceAuthorize({ runtime: worker, broker: vault, store, providers: { shopee: otherShopProvider } }, { orgId, connectionId: id, kind: 'authorize' })).toEqual({ state: 'superseded' });
    // The trade was for the shop the return named, and Shopee gave a pair for it, which was NOT stored.
    const trades = otherFake.calls.filter((c) => c.path === '/api/v2/auth/token/get');
    expect(trades).toHaveLength(1);
    expect(JSON.parse(trades[0]?.body ?? '{}')).toMatchObject({ shop_id: 99999 });
    expect((await view())?.authorizeState).toBe('shop_changed');
    expect(await rows('SELECT seller_ref, authorize_code_envelope IS NULL AS code_cleared FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id])).toEqual([{ seller_ref: shopeeDeployment.shopId, code_cleared: true }]);
    expect(await sealedSecret()).toEqual(sealed);
    // Nothing readable holds the deployment's key, the code, the state or a token.
    const dump = JSON.stringify({ audit: await rows('SELECT * FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId]), outbox: await rows('SELECT * FROM ludy_kernel.outbox_event WHERE org_id = $1', [orgId]), list: (await call('connections/list', owner, undefined, shopeePartnerApp)).text, row: await rows('SELECT * FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id]) });
    for (const word of [shopeeDeployment.partnerKey, 'SHPP-CODE-1', 'SHPP-CODE-2', state, stateOne, changedState, String(sealed.accessToken), String(sealed.refreshToken), 'SHPP2_access']) expect(dump).not.toContain(word);
    // No push address for a partner-app connection.
    expect(await call('connections/pushHookSet', owner, { id }, shopeePartnerApp)).toMatchObject({ status: 422, body: { code: 'MARKETPLACE_PUSH_UNSUPPORTED' } });
    expect(await call('connections/pushHookSet', owner, { id }, shopeeUnlistedApp)).toMatchObject({ status: 422, body: { code: 'MARKETPLACE_PUSH_UNSUPPORTED' } });
    expect((await call('connections/disconnect', owner, { id }, shopeePartnerApp)).body).toEqual({ removed: true });
  });

  it('an own-app Shopee connection on a deployment that has Ludy\'s partner app (#5491 follow-up): the list says its public id and NO partnerApp flag, and its consent address is the signed legacy one the browser completes', async () => {
    const entity = String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh Shopee riêng', 'branch', $2) RETURNING id`, [orgId, owner.userId]))[0]?.id);
    const sealedOwn = vault.seal(JSON.stringify({ partnerId: '1000012', partnerKey: 'sellers-own-shopee-key', shopId: '77777' }), { orgId, provider: 'marketplace_shopee', externalAccountId: `${entity}:shopee` });
    // Made before the deployment set its app (the form is closed now), so the row is written by the command directly.
    const { id } = await rt.execute<{ id: string }>(
      'finance.marketplace_connection.connect',
      { adapter: 'shopee', platform: 'shopee', legalEntityId: entity, displayName: 'shopee (shopee)', credential: { keyId: sealedOwn.keyId, envelope: sealedOwn.envelope.toString('base64') }, appKey: '1000012' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const row = ((await call('connections/list', owner, undefined, shopeePartnerApp)).body as Array<{ id: string; appKey?: string | null; partnerApp?: boolean }>).find((c) => c.id === id);
    expect(row).toMatchObject({ appKey: '1000012' });
    expect(row?.partnerApp).toBeUndefined();
    expect((row as { partnerAppChanged?: boolean } | undefined)?.partnerAppChanged).toBeUndefined();
    expect(await rows('SELECT partner_app FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id])).toEqual([{ partner_app: false }]);
    // After Ludy's app changed, or dropped, it still says nothing: this seller has a key of their own to fix, so the wrong-key words stay right for them.
    for (const app of [shopeeRotatedApp, shopeeDroppedApp]) {
      const same = ((await call('connections/list', owner, undefined, app)).body as Array<{ id: string; partnerApp?: boolean; partnerAppChanged?: boolean }>).find((c) => c.id === id);
      expect(same?.partnerApp).toBeUndefined();
      expect(same?.partnerAppChanged).toBeUndefined();
      // ... and Authorize still starts for it (its legacy flow is its own: #5565 refuses only a changed PARTNER connection).
      expect((await call('connections/authorizeStart', owner, { id }, app)).status).toBe(200);
    }
    // A stale row (written by an old instance, or before the marker): the column says "own app" but the public id IS the deployment's partner id. The flow follows the id, as the consent address does, so the card draws no
    // key retype step (the server starts the unsigned address); the column changes words only, and an own-app row is never "changed".
    const stale = String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh Shopee cột cũ', 'branch', $2) RETURNING id`, [orgId, owner.userId]))[0]?.id);
    const sealedStale = vault.seal(JSON.stringify({ partnerId: shopeeDeployment.partnerId, partnerKey: 'sellers-own-shopee-key', shopId: '77777' }), { orgId, provider: 'marketplace_shopee', externalAccountId: `${stale}:shopee` });
    const staleRow = await rt.execute<{ id: string }>(
      'finance.marketplace_connection.connect',
      { adapter: 'shopee', platform: 'shopee', legalEntityId: stale, displayName: 'shopee (shopee)', credential: { keyId: sealedStale.keyId, envelope: sealedStale.envelope.toString('base64') }, appKey: shopeeDeployment.partnerId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(await rows('SELECT partner_app FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, staleRow.id])).toEqual([{ partner_app: false }]);
    const staleView = ((await call('connections/list', owner, undefined, shopeePartnerApp)).body as Array<{ id: string; partnerApp?: boolean; partnerAppChanged?: boolean }>).find((c) => c.id === staleRow.id);
    expect(staleView?.partnerApp).toBe(true);
    expect(staleView?.partnerAppChanged).toBeUndefined();
    expect((await call('connections/disconnect', owner, { id: staleRow.id }, shopeePartnerApp)).body).toEqual({ removed: true });
    // Its public id is not the deployment's, so Authorize starts the signed legacy flow (no signature in the address: the seller's browser adds it with the key they retype).
    const started = await call('connections/authorizeStart', owner, { id }, shopeePartnerApp);
    expect(started.status).toBe(200);
    const url = new URL(String(started.body.authorizeUrl));
    expect(`${url.origin}${url.pathname}`).toBe('https://partner.shopeemobile.com/api/v2/shop/auth_partner');
    expect(url.searchParams.get('partner_id')).toBe('1000012');
    expect(url.searchParams.has('sign')).toBe(false);
    expect(started.text).not.toContain('sellers-own-shopee-key');
    expect((await call('connections/disconnect', owner, { id }, shopeePartnerApp)).body).toEqual({ removed: true });
  });

  it('the connect command is the only writer of the partner marker (#5500): it is true for a partner connection and false otherwise, a reconnect of the same account moves it with the connection\'s mode, and the public input cannot set it', async () => {
    const entity = String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh dấu partner', 'branch', $2) RETURNING id`, [orgId, owner.userId]))[0]?.id);
    const connect = async (partnerApp: boolean | undefined) => {
      const sealedFor = vault.seal(JSON.stringify({ partnerId: '1000012', partnerKey: `key-${randomUUID()}`, shopId: '77777' }), { orgId, provider: 'marketplace_shopee', externalAccountId: `${entity}:shopee` });
      return rt.execute<{ id: string }>(
        'finance.marketplace_connection.connect',
        { adapter: 'shopee', platform: 'shopee', legalEntityId: entity, displayName: 'shopee (shopee)', credential: { keyId: sealedFor.keyId, envelope: sealedFor.envelope.toString('base64') }, appKey: '1000012', ...(partnerApp === undefined ? {} : { partnerApp }) },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      );
    };
    const marker = async (id: string) => (await rows<{ partner_app: boolean }>('SELECT partner_app FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id]))[0]?.partner_app;
    const first = await connect(undefined);
    expect(await marker(first.id)).toBe(false);
    // The same account again, now on Ludy's app, is the same connection with the marker set; and back again.
    expect((await connect(true)).id).toBe(first.id);
    expect(await marker(first.id)).toBe(true);
    expect((await connect(false)).id).toBe(first.id);
    expect(await marker(first.id)).toBe(false);
    // A seller cannot send it: the public input is a strict object, so the extra field is refused as invalid input and nothing is connected.
    const other = String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh gửi dấu', 'branch', $2) RETURNING id`, [orgId, owner.userId]))[0]?.id);
    const attempt = await call('connections/connect', owner, connectInput({ legalEntityId: other, partnerApp: true }));
    expect(attempt.status).toBe(400);
    expect(attempt.body).toMatchObject({ code: 'BAD_REQUEST' });
    expect(await rows('SELECT id FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND legal_entity_id = $2', [orgId, other])).toEqual([]);
    expect((await call('connections/disconnect', owner, { id: first.id }, shopeePartnerApp)).body).toEqual({ removed: true });
  });

  it('connects Lazada on Ludy\'s own partner app (#5491): no key typed, a mark and the public id sealed, the seller authorizes, the worker trades with the deployment\'s secret and seals NO app secret, no push address', async () => {
    const entity = String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh Lazada', 'branch', $2) RETURNING id`, [orgId, owner.userId]))[0]?.id);
    // The providers answer: no key to type, the partner app flag, and push offered (the app's one callback address takes its pushes, #5491 slice 4; no address to paste, the pushHookSet below is refused for a partner connection).
    const providers = await call('providers', owner, undefined, lazadaPartnerApp);
    expect(providers.body.adapters).toEqual([expect.objectContaining({ id: 'lazada', connectFields: [], partnerApp: true, push: true })]);
    expect(providers.text).not.toContain(lazadaDeployment.secret);
    const input = connectInput({ adapter: 'lazada', platform: 'lazada', legalEntityId: entity, fields: {} });
    // A member cannot connect; typing a key of their own is refused (the form has none on this deployment); the owner connects with nothing to type.
    expect((await call('connections/connect', member, input, lazadaPartnerApp)).status).toBe(403);
    expect((await call('connections/connect', owner, { ...input, fields: { appKey: '123456', appSecret: 'their-own-secret' } }, lazadaPartnerApp)).status).toBeGreaterThanOrEqual(400);
    const connected = await call('connections/connect', owner, input, lazadaPartnerApp);
    expect(connected.status).toBe(200);
    const id = String(connected.body.id);
    expect(await rows('SELECT app_key FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id])).toEqual([{ app_key: lazadaDeployment.key }]);
    const channelId = String((await rows<{ c: string }>('SELECT channel_connection_id AS c FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id]))[0]?.c);
    const binding = { orgId, provider: 'marketplace_lazada', externalAccountId: `${entity}:lazada` };
    const sealedSecret = async (): Promise<Record<string, unknown>> => {
      const stored = await worker.query<{ keyId: string; envelope: string }>('kernel.channel.credential', { connectionId: channelId }, { actor: { type: 'system', component: 'finance.marketplace' }, orgId });
      return JSON.parse(vault.open({ keyId: stored.keyId, envelope: Buffer.from(stored.envelope, 'base64') }, binding)) as Record<string, unknown>;
    };
    // What was sealed at connect: a mark and the public id, nothing else.
    expect(await sealedSecret()).toEqual({ app: 'partner', appKey: lazadaDeployment.key });
    const view = async () => ((await call('connections/list', owner, undefined, lazadaPartnerApp)).body as Array<{ id: string; lastTestState: string | null; authorizeState: string | null }>).find((c) => c.id === id);
    expect((await view())?.lastTestState).toBe('api_not_enabled');
    // Authorize: the consent address names the deployment's public key, no secret.
    const started = await call('connections/authorizeStart', owner, { id }, lazadaPartnerApp);
    expect(started.status).toBe(200);
    const url = new URL(String(started.body.authorizeUrl));
    expect(`${url.origin}${url.pathname}`).toBe('https://auth.lazada.com/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe(lazadaDeployment.key);
    expect(started.text).not.toContain(lazadaDeployment.secret);
    const state = String(url.searchParams.get('state'));
    expect((await call('connections/authorizeFinish', owner, { state, code: 'LZ-CODE-1' }, lazadaPartnerApp)).status).toBe(200);
    // The worker trades the code with the DEPLOYMENT's secret (the made-up Lazada checks the signature with it) and stores the pair: the sealed secret holds no app secret.
    const done = await runMarketplaceAuthorize({ runtime: worker, broker: vault, store, providers: { lazada: lazadaPartnerProvider } }, { orgId, connectionId: id, kind: 'authorize' });
    expect(done).toEqual({ state: 'authorized' });
    expect(await view()).toMatchObject({ authorizeState: 'authorized', lastTestState: null });
    expect(lazadaTokenFake.calls.at(-1)?.query.app_key).toBe(lazadaDeployment.key);
    const sealed = await sealedSecret();
    expect(sealed).toMatchObject({ app: 'partner', appKey: lazadaDeployment.key, accessToken: expect.any(String), refreshToken: expect.any(String), sellerId: '1000100' });
    expect(Object.hasOwn(sealed, 'appSecret')).toBe(false);
    expect(await rows('SELECT seller_ref FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id])).toEqual([{ seller_ref: '1000100' }]);
    // Nothing readable holds the deployment's secret, the code, the state or a token.
    const dump = JSON.stringify({ audit: await rows('SELECT * FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId]), outbox: await rows('SELECT * FROM ludy_kernel.outbox_event WHERE org_id = $1', [orgId]), list: (await call('connections/list', owner, undefined, lazadaPartnerApp)).text, row: await rows('SELECT * FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id]) });
    for (const word of [lazadaDeployment.secret, 'LZ-CODE-1', state, String(sealed.accessToken), String(sealed.refreshToken)]) expect(dump).not.toContain(word);
    // No push address for a partner-app connection: the command refuses, as the card does not offer it.
    expect(await call('connections/pushHookSet', owner, { id }, lazadaPartnerApp)).toMatchObject({ status: 422, body: { code: 'MARKETPLACE_PUSH_UNSUPPORTED' } });
    expect((await call('connections/disconnect', owner, { id }, lazadaPartnerApp)).body).toEqual({ removed: true });
  });

  it('keeps the seller a connection was authorized for (#4285): another seller is refused and changes nothing, a reconnect keeps it, a connection authorized before it was kept is compared with its previous secret', async () => {
    const entity = String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh người bán', 'branch', $2) RETURNING id`, [orgId, owner.userId]))[0]?.id);
    const SYSTEM = { type: 'system' as const, component: 'finance.marketplace' };
    const as = (who: Account) => ({ actor: asUser(who), orgId });
    const exec = <T,>(name: string, input: unknown, who: Account) => rt.execute<T>(name, input, { ...as(who), idempotencyKey: randomUUID() });
    const hashOf = () => `sha256:${randomBytes(32).toString('hex')}`;
    const binding = { orgId, provider: 'marketplace_lazada', externalAccountId: `${entity}:lazada` };
    const sealed = vault.seal(JSON.stringify({ appKey: '555555', appSecret: 'helloworld' }), binding);
    const connectIn = { adapter: 'lazada', platform: 'lazada', legalEntityId: entity, displayName: 'lazada (lazada)', credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') }, appKey: '555555' };
    const { id } = await exec<{ id: string }>('finance.marketplace_connection.connect', connectIn, owner);
    const codeSealed = vault.seal('AUTH-CODE-S', { orgId, provider: 'marketplace_lazada', externalAccountId: marketplaceAuthorizeCodeAccount(id) });
    const row = async () => (await rows<Record<string, unknown>>('SELECT authorize_state, authorize_code_envelope, seller_ref FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id]))[0] as Record<string, unknown>;
    const credentialNow = async () => {
      const stored = await worker.query<{ keyId: string; envelope: string }>('kernel.channel.credential', { connectionId: String((await rows<{ c: string }>('SELECT channel_connection_id AS c FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id]))[0]?.c) }, { actor: SYSTEM, orgId });
      return JSON.parse(String(vault.open({ keyId: stored.keyId, envelope: Buffer.from(stored.envelope, 'base64') }, binding))) as Record<string, unknown>;
    };
    // One authorization up to the point the worker holds a code: the member starts it, the callback stores the code, the worker reads the target. `grant` is what the worker would seal after the trade.
    const authorize = async (token: string, extra: Record<string, unknown>) => {
      const h = hashOf();
      await exec('finance.marketplace_connection.authorize_begin', { id, stateHash: h }, owner);
      await exec('finance.marketplace_connection.authorize_finish', { stateHash: h, codeKeyId: codeSealed.keyId, codeEnvelope: codeSealed.envelope.toString('base64') }, owner);
      const target = await worker.query<{ codeDigest: string; channelVersion: string }>('finance.marketplace_connection.authorize_target', { id }, { actor: SYSTEM, orgId });
      const granted = vault.seal(JSON.stringify({ appKey: '555555', appSecret: 'helloworld', accessToken: token, refreshToken: `${token}-R` }), binding);
      return worker.execute<{ recorded: boolean }>(
        'finance.marketplace_connection.authorize_complete',
        { id, codeDigest: target.codeDigest, ifVersion: target.channelVersion, expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(), reauthorizeBy: null, credential: { keyId: granted.keyId, envelope: granted.envelope.toString('base64') }, ...extra },
        { actor: SYSTEM, orgId },
      );
    };
    // The first authorization that names a seller keeps it; the same seller again passes.
    expect(await row()).toMatchObject({ seller_ref: null });
    expect(await authorize('TOKEN-1', { sellerRef: '100200' })).toEqual({ recorded: true });
    expect(await row()).toMatchObject({ authorize_state: 'authorized', seller_ref: '100200' });
    expect(await authorize('TOKEN-2', { sellerRef: '100200' })).toEqual({ recorded: true });
    expect(await credentialNow()).toMatchObject({ accessToken: 'TOKEN-2' });
    // Another seller: nothing is replaced, the code is cleared, the state says so, the stored seller stays, and the list shows the state.
    expect(await authorize('TOKEN-3', { sellerRef: '300400' })).toEqual({ recorded: false });
    expect(await row()).toMatchObject({ authorize_state: 'shop_changed', authorize_code_envelope: null, seller_ref: '100200' });
    expect(await credentialNow()).toMatchObject({ accessToken: 'TOKEN-2' });
    expect(((await call('connections/list', owner)).body as Array<{ id: string; authorizeState: string | null }>).find((c) => c.id === id)?.authorizeState).toBe('shop_changed');
    // Fail closed: with a seller stored, an answer that names none (null, or the field left out altogether) cannot be told from another seller, so nothing is replaced either: the code is cleared, the state
    // is `failed` (not `shop_changed`: no other seller was seen) and the stored seller stays.
    expect(await authorize('TOKEN-4', { sellerRef: null })).toEqual({ recorded: false });
    expect(await row()).toMatchObject({ authorize_state: 'failed', authorize_code_envelope: null, seller_ref: '100200' });
    expect(await credentialNow()).toMatchObject({ accessToken: 'TOKEN-2' });
    expect(await authorize('TOKEN-4b', {})).toEqual({ recorded: false });
    expect(await row()).toMatchObject({ authorize_state: 'failed', seller_ref: '100200' });
    expect(await credentialNow()).toMatchObject({ accessToken: 'TOKEN-2' });
    // The right seller still works after that.
    expect(await authorize('TOKEN-4c', { sellerRef: '100200' })).toEqual({ recorded: true });
    expect(await row()).toMatchObject({ authorize_state: 'authorized', seller_ref: '100200' });
    expect(await credentialNow()).toMatchObject({ accessToken: 'TOKEN-4c' });
    // A reconnect (the same entity and platform) keeps the seller: it is not the secret's, and the next authorization is compared with it.
    await exec('finance.marketplace_connection.connect', connectIn, owner);
    expect(await row()).toMatchObject({ authorize_state: null, seller_ref: '100200' });
    expect(await authorize('TOKEN-5', { sellerRef: '300400' })).toEqual({ recorded: false });
    expect(await row()).toMatchObject({ authorize_state: 'shop_changed', seller_ref: '100200' });
    // A connection authorized before the seller was kept has none stored: the worker passes the one its previous secret named, and that is compared; with none known, the first one is kept.
    await rows('UPDATE ludy_finance.marketplace_connection SET seller_ref = NULL WHERE org_id = $1 AND id = $2', [orgId, id]);
    expect(await authorize('TOKEN-6', { sellerRef: '300400', priorSellerRef: '100200' })).toEqual({ recorded: false });
    expect(await row()).toMatchObject({ authorize_state: 'shop_changed', seller_ref: null });
    // The previous secret names a seller and the answer names none: refused too (fail closed).
    expect(await authorize('TOKEN-6b', { sellerRef: null, priorSellerRef: '100200' })).toEqual({ recorded: false });
    expect(await row()).toMatchObject({ authorize_state: 'failed', seller_ref: null });
    // Nothing known on either side: there is nothing to compare, the authorization works and keeps no seller.
    expect(await authorize('TOKEN-6c', { sellerRef: null })).toEqual({ recorded: true });
    expect(await row()).toMatchObject({ authorize_state: 'authorized', seller_ref: null });
    expect(await authorize('TOKEN-7', { sellerRef: '100200', priorSellerRef: '100200' })).toEqual({ recorded: true });
    expect(await row()).toMatchObject({ authorize_state: 'authorized', seller_ref: '100200' });
    // A value that is not a plain id is refused by the command's shape, and the database holds the same rule.
    await expect(authorize('TOKEN-8', { sellerRef: 'not an id' })).rejects.toBeDefined();
    await expect(rows("UPDATE ludy_finance.marketplace_connection SET seller_ref = 'not an id' WHERE org_id = $1 AND id = $2", [orgId, id])).rejects.toBeDefined();
    expect((await call('connections/disconnect', owner, { id })).body).toEqual({ removed: true });
  });

  it('closes the connection: the credential is dropped, the row is gone, what was staged stays, and a second disconnect finds nothing', async () => {
    const { id, connectionId } = await connection('lazada');
    for (const who of [member, viewer]) expect((await call('connections/disconnect', who, { id })).status).toBe(403);
    const waiting = (await staged()).length;
    expect((await call('connections/disconnect', adminUser, { id })).body).toEqual({ removed: true });
    expect(((await call('connections/list', owner)).body as Array<{ id: string }>).map((c) => c.id)).not.toContain(id);
    expect(await rows('SELECT status FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2', [orgId, connectionId])).toEqual([{ status: 'revoked' }]);
    expect(await rows('SELECT 1 FROM ludy_kernel.credential WHERE org_id = $1 AND connection_id = $2', [orgId, connectionId])).toEqual([]);
    expect((await call('connections/disconnect', owner, { id })).body).toEqual({ removed: false });
    expect(await staged()).toHaveLength(waiting);
    // A poll of the closed connection asks nothing.
    expect(await poll(id)).toEqual({ state: 'skipped', reason: 'not_found' });
    // Connecting again is a new connection of the same account.
    const again = await call('connections/connect', owner, connectInput({ platform: 'lazada' }));
    expect(again.status).toBe(200);
    expect(String(again.body.id)).not.toBe(id);
  });

  it('disconnects and discards what is waiting (#4240 S3b): only this connection\'s staged reports are rejected, by the member\'s own decision, before the credential goes; without the flag nothing is touched', async () => {
    const entityIds: string[] = [];
    for (const name of ['Chi nhánh C', 'Chi nhánh D']) {
      entityIds.push(String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, $2, 'branch', $3) RETURNING id`, [orgId, name, owner.userId]))[0]?.id));
    }
    const ids: string[] = [];
    for (const legalEntityId of entityIds) {
      const connected = await call('connections/connect', owner, connectInput({ platform: 'lazada', legalEntityId }));
      expect(connected.status).toBe(200);
      ids.push(String(connected.body.id));
    }
    const [a, b] = ids as [string, string];
    const before = (await files()).length;
    expect(await poll(a)).toEqual({ state: 'ok', orders: 3, staged: true });
    expect(await poll(b)).toEqual({ state: 'ok', orders: 3, staged: true });
    const added = (await files()).slice(before);
    expect(added).toHaveLength(2);
    for (const f of added) expect(await readMarketplaceFile({ runtime: worker, store, extract }, orgId, f.id)).toEqual({ handled: true });
    const fileOf = (id: string) => String(added.find((f) => f.filename.includes(id))?.id);
    const stateOf = async (fileId: string) =>
      (await rows<{ state: string }>(`SELECT x.result -> 'summary' ->> 'state' AS state FROM ludy_kernel.extraction x WHERE x.org_id = $1 AND x.file_id = $2 AND x.version = (SELECT max(v.version) FROM ludy_kernel.extraction v WHERE v.org_id = x.org_id AND v.file_id = x.file_id)`, [orgId, fileId]))[0]?.state;
    expect(await stateOf(fileOf(a))).toBe('staged');
    expect(await stateOf(fileOf(b))).toBe('staged');

    // The list of what waits is one connection's own, and only owners and admins read it.
    expect(await rt.query('finance.marketplace_connection.staged', { id: a }, { actor: asUser(adminUser), orgId })).toEqual({ fileIds: [fileOf(a)] });
    expect(await rt.query('finance.marketplace_connection.staged', { id: b }, { actor: asUser(owner), orgId })).toEqual({ fileIds: [fileOf(b)] });
    await expect(rt.query('finance.marketplace_connection.staged', { id: a }, { actor: asUser(member), orgId })).rejects.toThrow();

    // Members and viewers cannot disconnect, with or without the flag.
    for (const who of [member, viewer]) expect((await call('connections/disconnect', who, { id: a, deleteStaged: true })).status).toBe(403);
    expect(await stateOf(fileOf(a))).toBe('staged');

    // With the flag: this connection\'s waiting report is rejected (nothing posted), the other connection\'s is left, the credential and the row go, the file stays for the existing retention.
    const orders = await count('SELECT 1 FROM ludy_finance.channel_order WHERE org_id = $1', [orgId]);
    const done = await call('connections/disconnect', adminUser, { id: a, deleteStaged: true });
    expect(done.body).toEqual({ removed: true, discarded: 1 });
    expect(await stateOf(fileOf(a))).toBe('rejected');
    expect(await stateOf(fileOf(b))).toBe('staged');
    expect(await count('SELECT 1 FROM ludy_finance.channel_order WHERE org_id = $1', [orgId])).toBe(orders);
    expect(await count('SELECT 1 FROM ludy_kernel.file WHERE org_id = $1 AND id = $2', [orgId, fileOf(a)])).toBe(1);
    expect(await count('SELECT 1 FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, a])).toBe(0);
    const list = (await call('connections/list', owner)).body as Array<{ id: string; ordersWaiting: number }>;
    expect(list.find((c) => c.id === a)).toBeUndefined();
    expect(list.find((c) => c.id === b)?.ordersWaiting).toBe(3);
    // The decision is the admin\'s own, in the audit trail (the reject command ran as that member).
    expect(await count(`SELECT 1 FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.marketplace.reject' AND actor_id = $2 AND detail::text LIKE $3`, [orgId, adminUser.userId, `%${fileOf(a)}%`])).toBe(1);

    // Without the flag nothing waiting is touched: the report of the second connection stays staged after it is disconnected, as before.
    expect((await call('connections/disconnect', owner, { id: b })).body).toEqual({ removed: true });
    expect(await stateOf(fileOf(b))).toBe('staged');
    // A second disconnect with the flag finds nothing.
    expect((await call('connections/disconnect', owner, { id: a, deleteStaged: true })).body).toEqual({ removed: false });
  });

  it('holds the roles in SQL as the runtime\'s own login: owners and admins file a connection, members and viewers read it, and only the test and the poll columns can change', async () => {
    const entity = String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh vai trò', 'branch', $2) RETURNING id`, [orgId, owner.userId]))[0]?.id);
    const channel = randomUUID();
    await rows(`INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'marketplace_sandbox', $3, 'Vai trò', $4)`, [orgId, channel, `role-${randomUUID()}`, owner.userId]);
    const insertSql = 'INSERT INTO ludy_finance.marketplace_connection (org_id, legal_entity_id, channel_connection_id, provider, platform) VALUES ($1, $2, $3, $4, $5) RETURNING id';
    async function asRole<T>(who: Account, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await enterUser(c, who.userId, orgId);
        return await fn(c);
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        c.release();
      }
    }
    for (const who of [member, viewer]) await expect(asRole(who, (c) => c.query(insertSql, [orgId, entity, channel, 'marketplace_sandbox', 'shopee']))).rejects.toMatchObject({ code: '42501' });
    expect(await asRole(adminUser, async (c) => (await c.query(insertSql, [orgId, entity, channel, 'marketplace_sandbox', 'shopee'])).rowCount)).toBe(1);
    const id = String((await rows<{ id: string }>(insertSql, [orgId, entity, channel, 'marketplace_sandbox', 'shopee']))[0]?.id);
    for (const who of [member, viewer, adminUser, owner]) expect(await asRole(who, async (c) => (await c.query('SELECT 1 FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id])).rowCount)).toBe(1);
    const setPoll =
      "UPDATE ludy_finance.marketplace_connection SET last_test_state = 'works', last_tested_at = now(), poll_cursor = 'c1', last_polled_at = now(), last_poll_state = 'ok', last_income_polled_at = now(), last_income_poll_state = 'ok', auto_confirm = true WHERE org_id = $1 AND id = $2";
    for (const who of [member, viewer]) {
      expect(await asRole(who, async (c) => (await c.query(setPoll, [orgId, id])).rowCount)).toBe(0);
      expect(await asRole(who, async (c) => (await c.query('UPDATE ludy_finance.marketplace_connection SET auto_confirm = true WHERE org_id = $1 AND id = $2', [orgId, id])).rowCount)).toBe(0);
      expect(await asRole(who, async (c) => (await c.query('DELETE FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id])).rowCount)).toBe(0);
    }
    for (const who of [adminUser, owner]) {
      expect(await asRole(who, async (c) => (await c.query(setPoll, [orgId, id])).rowCount)).toBe(1);
      for (const column of ["platform = 'lazada'", "provider = 'marketplace_other'", `legal_entity_id = '${randomUUID()}'`, `channel_connection_id = '${randomUUID()}'`, 'created_at = now()']) {
        await expect(asRole(who, (c) => c.query(`UPDATE ludy_finance.marketplace_connection SET ${column} WHERE org_id = $1 AND id = $2`, [orgId, id]))).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('permission denied') });
      }
    }
    expect(await asRole(adminUser, async (c) => (await c.query('DELETE FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id])).rowCount)).toBe(1);
    await rows('DELETE FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id]);
  });

  it('holds the row rules in SQL: the provider is the channel connection\'s, the shapes are checked, and an account is connected once', async () => {
    const entity = String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh quy tắc', 'branch', $2) RETURNING id`, [orgId, owner.userId]))[0]?.id);
    const channelId = randomUUID();
    await rows(`INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'marketplace_sandbox', $3, 'Thử', $4)`, [orgId, channelId, `guard-${randomUUID()}`, owner.userId]);
    const insert = (provider: string, platform: string, channel = channelId) =>
      rows('INSERT INTO ludy_finance.marketplace_connection (org_id, legal_entity_id, channel_connection_id, provider, platform) VALUES ($1, $2, $3, $4, $5)', [orgId, entity, channel, provider, platform]);
    await expect(insert('marketplace_misa', 'shopee')).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('MARKETPLACE_CONNECTION_PROVIDER') });
    await expect(insert('sandbox', 'shopee')).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('MARKETPLACE_CONNECTION_PROVIDER') });
    await expect(insert('marketplace_sandbox', 'amazon')).rejects.toMatchObject({ code: '23514' });
    await insert('marketplace_sandbox', 'shopee');
    const { id } = only(await rows<{ id: string }>('SELECT id FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND channel_connection_id = $2', [orgId, channelId]));
    // One connection per channel connection, and one per entity, adapter and platform.
    await expect(insert('marketplace_sandbox', 'lazada')).rejects.toMatchObject({ code: '23505' });
    const second = randomUUID();
    await rows(`INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'marketplace_sandbox', $3, 'Thử hai', $4)`, [orgId, second, `guard-${randomUUID()}`, owner.userId]);
    await expect(insert('marketplace_sandbox', 'shopee', second)).rejects.toMatchObject({ code: '23505' });
    // The test state and its time go together, from the list of states only; the poll's state and counts likewise.
    await expect(rows("UPDATE ludy_finance.marketplace_connection SET last_test_state = 'works' WHERE org_id = $1 AND id = $2", [orgId, id])).rejects.toMatchObject({ code: '23514' });
    await expect(rows("UPDATE ludy_finance.marketplace_connection SET last_test_state = 'broken', last_tested_at = now() WHERE org_id = $1 AND id = $2", [orgId, id])).rejects.toMatchObject({ code: '23514' });
    await expect(rows("UPDATE ludy_finance.marketplace_connection SET last_poll_state = 'broken' WHERE org_id = $1 AND id = $2", [orgId, id])).rejects.toMatchObject({ code: '23514' });
    await expect(rows("UPDATE ludy_finance.marketplace_connection SET last_income_poll_state = 'broken' WHERE org_id = $1 AND id = $2", [orgId, id])).rejects.toMatchObject({ code: '23514' });
    await expect(rows('UPDATE ludy_finance.marketplace_connection SET orders_waiting = -1 WHERE org_id = $1 AND id = $2', [orgId, id])).rejects.toMatchObject({ code: '23514' });
    await expect(rows('UPDATE ludy_finance.marketplace_connection SET poll_cursor = $3 WHERE org_id = $1 AND id = $2', [orgId, id, 'x'.repeat(201)])).rejects.toMatchObject({ code: '23514' });
    await rows('DELETE FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2', [orgId, id]);
  });

  it('lists the connections of active orgs for the worker\'s sweep, to the worker login alone', async () => {
    const due = await workerPool.query<{ org_id: string; id: string; provider: string }>('SELECT org_id, id, provider FROM ludy_finance.marketplace_poll_due(NULL, NULL, 100) WHERE org_id = $1', [orgId]);
    expect(due.rows.length).toBeGreaterThan(0);
    expect(due.rows.every((r) => r.provider === 'marketplace_sandbox')).toBe(true);
    await expect(pool.query('SELECT * FROM ludy_finance.marketplace_poll_due(NULL, NULL, 100)')).rejects.toMatchObject({ code: '42501' });
  });

  it('exposes channel refresh failure code and backoff status through connections/list (#4251)', async () => {
    const entity = String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh làm mới', 'branch', $2) RETURNING id`, [orgId, owner.userId]))[0]?.id);
    const channelId = randomUUID();
    const account = `acct-refresh-${randomUUID().slice(0, 8)}`;
    const sealed = vault.seal(JSON.stringify({ accessToken: 'a-1', refreshToken: 'r-1' }), { orgId, provider: 'marketplace_sandbox', externalAccountId: account });
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by, expires_at)
       VALUES ($1, $2, 'marketplace_sandbox', $3, 'Gian hàng thử', $4, now() + interval '1 hour')`,
      [orgId, channelId, account, owner.userId],
    );
    await rows(
      `INSERT INTO ludy_kernel.credential (org_id, connection_id, key_id, envelope)
       VALUES ($1, $2, $3, $4)`,
      [orgId, channelId, sealed.keyId, sealed.envelope],
    );
    await rows(
      `INSERT INTO ludy_finance.marketplace_connection (org_id, legal_entity_id, channel_connection_id, provider, platform)
       VALUES ($1, $2, $3, 'marketplace_sandbox', 'lazada')`,
      [orgId, entity, channelId],
    );
    const failer = { provider: 'marketplace_sandbox' as const, refresh: async () => ({ failed: '503' }) };
    for (let i = 0; i < 3; i += 1) {
      await refreshChannels({ runtime: worker, broker: vault, workerDb: createDb(workerPool), refreshers: { marketplace_sandbox: failer } });
    }
    const listed = (await call('connections/list', owner)).body as Array<{ connectionId: string; refreshError?: string | null; refreshFailures?: number; refreshNextAt?: string | null }>;
    expect(listed.find((c) => c.connectionId === channelId)).toMatchObject({
      connectionId: channelId,
      refreshError: '503',
      refreshFailures: 3,
      refreshNextAt: expect.any(String),
    });
  });

  it('tracks income leg poll state separately from orders and resolves last_settlement_end (#4306)', async () => {
    const entity = String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh thu nhập', 'branch', $2) RETURNING id`, [orgId, owner.userId]))[0]?.id);
    const connected = await call('connections/connect', owner, connectInput({ platform: 'tiktok_shop', legalEntityId: entity }));
    expect(connected.status).toBe(200);
    const id = String(connected.body.id);

    const sys = { actor: { type: 'system' as const, component: 'finance.marketplace' }, orgId };
    const targetOf = () => worker.query<MarketplacePollTarget>('finance.marketplace_connection.poll_target', { id }, sys);
    const settlementEnd = () => worker.query<string | null>('finance.marketplace_connection.last_settlement_end', { legalEntityId: entity, platform: 'tiktok_shop' }, sys);

    // No settlements yet: poll_target returns createdAt and last_settlement_end returns null.
    const initial = await targetOf();
    expect(initial).toMatchObject({
      action: 'poll',
      id,
      lastPollState: null,
      lastPolledAt: null,
      lastIncomePollState: null,
      lastIncomePolledAt: null,
    });
    if (initial.action === 'poll') expect(Number.isFinite(Date.parse(initial.createdAt))).toBe(true);
    expect(await settlementEnd()).toBeNull();

    // Insert a standing settlement up to 2026-10-31 and a newer reversed one up to 2026-11-12: only the standing period_end counts.
    await rows(
      `INSERT INTO ludy_finance.channel_settlement (org_id, legal_entity_id, platform, period_start, period_end, report_net)
       VALUES ($1, $2, 'tiktok_shop', '2026-10-01', '2026-10-31', 500000)`,
      [orgId, entity],
    );
    const toReverse = String(
      (
        await rows<{ id: string }>(
          `INSERT INTO ludy_finance.channel_settlement (org_id, legal_entity_id, platform, period_start, period_end, report_net)
           VALUES ($1, $2, 'tiktok_shop', '2026-11-01', '2026-11-12', 100000) RETURNING id`,
          [orgId, entity],
        )
      )[0]?.id,
    );
    await rows(
      `INSERT INTO ludy_finance.channel_settlement (org_id, legal_entity_id, platform, period_start, period_end, report_net, reversal_of)
       VALUES ($1, $2, 'tiktok_shop', '2026-11-01', '2026-11-12', -100000, $3)`,
      [orgId, entity, toReverse],
    );
    // Another platform's newer settlement does not leak across platforms.
    await rows(
      `INSERT INTO ludy_finance.channel_settlement (org_id, legal_entity_id, platform, period_start, period_end, report_net)
       VALUES ($1, $2, 'shopee', '2026-11-01', '2026-11-20', 250000)`,
      [orgId, entity],
    );
    expect(await settlementEnd()).toBe('2026-10-31');

    // Backdate created_at before the settlement period so firstIncomeDay is anchored by lastSettlementEnd + 1 regardless of test run date.
    await rows("UPDATE ludy_finance.marketplace_connection SET created_at = '2026-10-01T00:00:00Z' WHERE org_id = $1 AND id = $2", [orgId, id]);

    // Running orders + failing income in worker forwards minStartDay from settlement end, sets orders last_poll_state='ok' and income last_income_poll_state='rate_limited'.
    let orderCalls = 0;
    let incomeCalls = 0;
    const minStartDays: Array<string | undefined> = [];
    const provider: MarketplaceProvider = {
      ...createSandboxMarketplaceProvider(),
      hosts: ['open-api.tiktokglobalshop.com'],
      async listOrders() {
        orderCalls += 1;
        return { orders: [], nextCursor: `o:${orderCalls}` };
      },
      async listIncome(_secret, _platform, _since, options) {
        incomeCalls += 1;
        minStartDays.push(options?.minStartDay);
        throw new MarketplaceProviderError('rate_limited');
      },
    };
    const t0 = new Date('2026-11-26T10:00:00Z');
    expect(await runMarketplacePoll({ runtime: worker, broker: vault, store, providers: { sandbox: provider } }, { orgId, connectionId: id }, 1, () => t0)).toEqual({ state: 'rate_limited', orders: 0, staged: false });
    expect(orderCalls).toBe(1);
    expect(incomeCalls).toBe(1);
    expect(minStartDays).toEqual(['2026-11-01']);

    const listed = (await call('connections/list', owner)).body as Array<{ id: string; lastPollState: string | null; lastIncomePollState: string | null; lastIncomePolledAt: string | null }>;
    const rowListed = listed.find((c) => c.id === id);
    expect(rowListed).toMatchObject({ lastPollState: 'ok', lastIncomePollState: 'rate_limited' });
    expect(rowListed?.lastIncomePolledAt).not.toBeNull();

    // 10 minutes after the DB-recorded lastIncomePolledAt (within 1h income backoff): orders leg still runs, income leg stays backed off.
    const t1 = new Date(Date.parse(String(rowListed?.lastIncomePolledAt)) + 10 * 60_000);
    expect(await runMarketplacePoll({ runtime: worker, broker: vault, store, providers: { sandbox: provider } }, { orgId, connectionId: id }, 1, () => t1)).toEqual({ state: 'ok', orders: 0, staged: false });
    expect(orderCalls).toBe(2);
    expect(incomeCalls).toBe(1);

    // Record an income cursor and reconnect: reconnect clears both leg states.
    await worker.execute('finance.marketplace_connection.record_poll', { id, leg: 'income', state: 'ok', cursor: 'o:2|d:2026-11-05' }, sys);
    expect(await targetOf()).toMatchObject({ action: 'poll', lastIncomePollState: 'ok', cursor: 'o:2|d:2026-11-05' });

    expect((await call('connections/connect', owner, connectInput({ platform: 'tiktok_shop', legalEntityId: entity }))).status).toBe(200);
    expect(await targetOf()).toMatchObject({ action: 'poll', lastPollState: null, lastPolledAt: null, lastIncomePollState: null, lastIncomePolledAt: null });
  });

  // #2802: strictly guarded system-actor auto-confirm for confirmed marketplace profiles.
  it('enforces all auto-confirm guardrails end-to-end (#2802): off by default, owner/admin only, fails closed without prior human confirm or for bank/income/unlinked/cross-org, and succeeds with audit trail once human-confirmed', async () => {
    const SYSTEM = { type: 'system' as const, component: 'finance.marketplace' };
    const entity = String((await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh tự động', 'branch', $2) RETURNING id`, [orgId, owner.userId]))[0]?.id);
    // Stock items whose SKU matches the sandbox orders so auto-confirm also exercises stock moves and period/stock-count checks.
    const item1 = await rt.execute<{ id: string }>('finance.stock_item.save', { itemId: null, legalEntityId: entity, code: 'MAU-001', name: 'Áo thun mẫu', unit: 'cái', stockAccount: '156', trade: 'goods' }, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() });
    const item2 = await rt.execute<{ id: string }>('finance.stock_item.save', { itemId: null, legalEntityId: entity, code: 'MAU-002', name: 'Quần mẫu', unit: 'cái', stockAccount: '156', trade: 'goods' }, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() });

    const connectShopee = await call('connections/connect', owner, connectInput({ platform: 'shopee', legalEntityId: entity }));
    const connectTiktok = await call('connections/connect', owner, connectInput({ platform: 'tiktok_shop', legalEntityId: entity }));
    expect(connectShopee.status).toBe(200);
    expect(connectTiktok.status).toBe(200);
    const shopeeId = String(connectShopee.body.id);
    const tiktokId = String(connectTiktok.body.id);

    // 1. Off by default; only owners and admins can toggle; cross-org gets 404.
    const listBefore = (await call('connections/list', owner)).body as Array<{ id: string; autoConfirm: boolean; platformConfirmed?: boolean }>;
    expect(listBefore.find((c) => c.id === shopeeId)).toMatchObject({ autoConfirm: false });
    expect(listBefore.find((c) => c.id === tiktokId)).toMatchObject({ autoConfirm: false, platformConfirmed: false });
    for (const who of [member, viewer]) expect((await call('connections/setAutoConfirm', who, { id: tiktokId, autoConfirm: true })).status).toBe(403);
    expect((await rpc('marketplace/connections/setAutoConfirm', await tokenFor(outsider), { id: tiktokId, autoConfirm: true }, otherSlug)).status).toBe(404);
    await expect(worker.execute('finance.marketplace_connection.set_auto_confirm', { id: tiktokId, autoConfirm: true }, { actor: SYSTEM, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // (b) auto_confirm = false: poll + readMarketplaceFile leaves orders staged; system actor cannot confirm.
    const pageProvider = (orderPrefix: string, sku = 'MAU-001'): Record<string, MarketplaceProvider> => ({
      sandbox: {
        ...createSandboxMarketplaceProvider(),
        async listOrders(_secret, _platform, since) {
          if (since === `${orderPrefix}:1`) return { orders: [], nextCursor: since };
          return {
            orders: [
              {
                orderNo: `${orderPrefix}01`,
                orderedAt: '2026-11-10',
                shippedAt: '2026-11-11',
                deliveredAt: '2026-11-12',
                stage: 'completed',
                lines: [{ lineKey: `${orderPrefix}01-1`, sku, itemName: 'Áo thun mẫu', quantity: '2', unitPrice: '150000', amount: '300000' }],
              },
            ],
            nextCursor: `${orderPrefix}:1`,
          };
        },
      },
    });
    const pollAndRead = async (connId: string, prefix: string, sku = 'MAU-001') => {
      const beforeFiles = await files();
      const polled = await poll(connId, pageProvider(prefix, sku));
      expect(polled).toMatchObject({ state: 'ok', orders: 1, staged: true });
      const added = (await files()).slice(beforeFiles.length);
      expect(added).toHaveLength(1);
      const fileId = added[0]!.id;
      expect(await readMarketplaceFile({ runtime: worker, store, extract }, orgId, fileId)).toEqual({ handled: true });
      return fileId;
    };
    const stateOf = async (fileId: string) =>
      (await rows<{ state: string }>(`SELECT x.result -> 'summary' ->> 'state' AS state FROM ludy_kernel.extraction x WHERE x.org_id = $1 AND x.file_id = $2 AND x.version = (SELECT max(v.version) FROM ludy_kernel.extraction v WHERE v.org_id = x.org_id AND v.file_id = x.file_id)`, [orgId, fileId]))[0]?.state;

    const shopeeOffFile = await pollAndRead(shopeeId, '2802SOFF');
    expect(await stateOf(shopeeOffFile)).toBe('staged');
    await expect(worker.execute('finance.marketplace.confirm', { fileId: shopeeOffFile }, { actor: SYSTEM, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(worker.execute('kernel.extraction.statement_state', { fileId: shopeeOffFile, state: 'imported' }, { actor: SYSTEM, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // (c) auto_confirm = true WITHOUT prior human-confirmed import for that platform (tiktok_shop) FAILS closed!
    // Even if tiktok_shop had a human-REJECTED report earlier, and even though shopee was already confirmed in this org earlier.
    expect((await call('connections/setAutoConfirm', owner, { id: tiktokId, autoConfirm: true })).body).toEqual({ id: tiktokId, autoConfirm: true });
    const tiktokRejectFile = await pollAndRead(tiktokId, '2802TREJ');
    expect(await stateOf(tiktokRejectFile)).toBe('staged');
    await expect(worker.execute('finance.marketplace.confirm', { fileId: tiktokRejectFile }, { actor: SYSTEM, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(worker.execute('kernel.extraction.statement_state', { fileId: tiktokRejectFile, state: 'imported' }, { actor: SYSTEM, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // Rejecting by human does NOT count as a prior human-confirmed import.
    await rt.execute('finance.marketplace.reject', { fileId: tiktokRejectFile }, { actor: asUser(member), orgId, idempotencyKey: randomUUID() });
    expect(await stateOf(tiktokRejectFile)).toBe('rejected');
    const tiktokSecondFile = await pollAndRead(tiktokId, '2802T2');
    expect(await stateOf(tiktokSecondFile)).toBe('staged');
    await expect(worker.execute('finance.marketplace.confirm', { fileId: tiktokSecondFile }, { actor: SYSTEM, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(worker.execute('kernel.extraction.statement_state', { fileId: tiktokSecondFile, state: 'imported' }, { actor: SYSTEM, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await count(`SELECT 1 FROM ludy_finance.channel_order WHERE org_id = $1 AND legal_entity_id = $2 AND platform = 'tiktok_shop'`, [orgId, entity])).toBe(0);

    // (d) auto_confirm = true WITH prior human-confirmed import succeeds end-to-end in poll + readMarketplaceFile!
    // First, a human confirms the staged tiktok_shop report.
    await rt.execute('finance.marketplace.confirm', { fileId: tiktokSecondFile }, { actor: asUser(member), orgId, idempotencyKey: randomUUID() });
    expect(await stateOf(tiktokSecondFile)).toBe('imported');
    const listAfterHuman = (await call('connections/list', member)).body as Array<{ id: string; autoConfirm: boolean; platformConfirmed?: boolean }>;
    expect(listAfterHuman.find((c) => c.id === tiktokId)).toMatchObject({ autoConfirm: true, platformConfirmed: true });

    // Also turn on auto_confirm on shopee (which already has a human-confirmed import from the earlier test in this suite).
    expect((await call('connections/setAutoConfirm', adminUser, { id: shopeeId, autoConfirm: true })).body).toEqual({ id: shopeeId, autoConfirm: true });

    // Now polling + readMarketplaceFile on tiktok_shop stages and auto-confirms automatically!
    const tiktokAutoFile = await pollAndRead(tiktokId, '2802TAUTO');
    expect(await stateOf(tiktokAutoFile)).toBe('imported');
    expect(await count(`SELECT 1 FROM ludy_finance.channel_order WHERE org_id = $1 AND legal_entity_id = $2 AND order_no = '2802TAUTO01'`, [orgId, entity])).toBe(1);
    expect(await count(`SELECT 1 FROM ludy_finance.stock_move sm JOIN ludy_finance.channel_order_line col ON col.org_id = sm.org_id AND col.id = sm.order_line_id JOIN ludy_finance.channel_order co ON co.org_id = col.org_id AND co.id = col.order_id WHERE sm.org_id = $1 AND co.order_no = '2802TAUTO01'`, [orgId])).toBe(1);
    expect((await call('connections/list', owner)).body.find((c: { id: string }) => c.id === tiktokId)).toMatchObject({ ordersWaiting: 0 });

    // Audit trail clearly distinguishes system auto-confirm from manual confirm.
    const confirmAudits = await rows<{ actor_type: string; actor_id: string | null; detail: Record<string, unknown> }>(
      `SELECT actor_type, actor_id, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.marketplace.confirm' AND outcome = 'ok' AND detail ->> 'fileId' = $2`,
      [orgId, tiktokAutoFile],
    );
    expect(confirmAudits).toEqual([
      expect.objectContaining({ actor_type: 'system', actor_id: null, detail: expect.objectContaining({ system_auto_confirm: true, component: 'finance.marketplace', newLines: 1, stockMoves: 1 }) }),
    ]);
    const stateAudits = await rows<{ actor_type: string; actor_id: string | null; detail: Record<string, unknown> }>(
      `SELECT actor_type, actor_id, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.extraction.statement_state' AND outcome = 'ok' AND target_id = $2`,
      [orgId, tiktokAutoFile],
    );
    expect(stateAudits).toEqual([
      expect.objectContaining({ actor_type: 'system', actor_id: null, detail: expect.objectContaining({ state: 'imported', system_auto_confirm: true, component: 'finance.marketplace' }) }),
    ]);

    // Duplicate / replay on already-imported file refuses cleanly; direct statement_state by system actor is always forbidden.
    await expect(worker.execute('finance.marketplace.confirm', { fileId: tiktokAutoFile }, { actor: SYSTEM, orgId })).rejects.toMatchObject({ code: 'MARKETPLACE_NOT_STAGED' });
    await expect(worker.execute('kernel.extraction.statement_state', { fileId: tiktokAutoFile, state: 'imported' }, { actor: SYSTEM, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Period/stock-count lock still applies identically during system auto-confirm (a confirmed stock count dated today blocks writes and leaves the polled file staged).
    const todayIso = (await rows<{ d: string }>(`SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS d`))[0]!.d;
    expect(item1.id).toBeTruthy();
    const countCreated = await rt.execute<{ id: string }>('finance.stock_count.create', { legalEntityId: entity, countDate: todayIso, lossNormPercent: '10', lines: [{ itemId: item2.id, countedQuantity: '0' }] }, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() });
    await rt.execute('finance.stock_count.confirm_empty', { countId: countCreated.id }, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() });
    const blockedByCountFile = await pollAndRead(tiktokId, '2802TLOCK', 'MAU-002');
    expect(await stateOf(blockedByCountFile)).toBe('staged');
    await expect(worker.execute('finance.marketplace.confirm', { fileId: blockedByCountFile }, { actor: SYSTEM, orgId })).rejects.toMatchObject({ code: 'STOCK_COUNT_MOVE_DATE' });

    // (a) Bank statements and marketplace_income reports STILL reject system actor unconditionally, even with auto_confirm = true and confirmed marketplace imports in the same org.
    const ingestStaged = async (kind: 'bank_statement' | 'marketplace_income', filename: string, summary: Record<string, unknown>) => {
      const content = new TextEncoder().encode(`${kind}:${filename}:${randomUUID()}`);
      const hash = sha256Hex(content);
      const key = `org/${orgId}/${hash}`;
      const gen = await store.put(key, content);
      const { fileId } = await rt.execute<{ fileId: string }>('kernel.file.ingest', { filename, contentType: 'text/csv', sizeBytes: content.byteLength, sha256: hash, storageKey: key, generation: gen, source: 'upload', legalEntityId: entity }, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() });
      await worker.execute('kernel.extraction.record', { fileId, method: 'unsupported', status: 'done', result: { kind, summary, lines: [] }, checks: [], error: null, proposal: null, statement: true }, { actor: SYSTEM, orgId });
      return fileId;
    };
    const bankFile = await ingestStaged('bank_statement', 'sao-ke.csv', { state: 'staged', bankAccount: '1121' });
    const incomeFile = await ingestStaged('marketplace_income', 'thu-nhap.csv', { state: 'staged', platform: 'tiktok_shop', profileVersion: '1', profileConfirmed: false, filename: 'thu-nhap.csv', lines: 0, from: null, to: null, net: '0' });
    for (const nonOrderFile of [bankFile, incomeFile]) {
      await expect(worker.execute('kernel.extraction.statement_state', { fileId: nonOrderFile, state: 'imported' }, { actor: SYSTEM, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(worker.execute('kernel.extraction.statement_state', { fileId: nonOrderFile, state: 'rejected' }, { actor: SYSTEM, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }

    // System actor cannot reject an eligible marketplace_orders file, nor confirm an unlinked manual upload for the same platform.
    await expect(worker.execute('kernel.extraction.statement_state', { fileId: blockedByCountFile, state: 'rejected' }, { actor: SYSTEM, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const manualBytes = new TextEncoder().encode(`manual-${randomUUID()}`);
    const manualSha = sha256Hex(manualBytes);
    const manualKey = `org/${orgId}/${manualSha}`;
    const manualGen = await store.put(manualKey, manualBytes);
    const manualIngested = await rt.execute<{ fileId: string }>('kernel.file.ingest', { filename: 'up-tay-tiktok.csv', contentType: 'text/csv', sizeBytes: manualBytes.byteLength, sha256: manualSha, storageKey: manualKey, generation: manualGen, source: 'upload', legalEntityId: entity }, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() });
    await worker.execute('kernel.extraction.record', { fileId: manualIngested.fileId, method: 'unsupported', status: 'done', result: { kind: 'marketplace_orders', summary: { state: 'staged', platform: 'tiktok_shop', profileVersion: '1', profileConfirmed: false, filename: 'up-tay-tiktok.csv', orders: 1, lines: 1, from: '2026-11-10', to: '2026-11-10', stages: { placed: 1, shipped: 0, completed: 0, cancelled: 0, returned: 0, unknown: 0 }, unknownStatuses: [], ignoredRows: 0 }, lines: [] }, checks: [], error: null, proposal: null, statement: true }, { actor: SYSTEM, orgId });
    await expect(worker.execute('finance.marketplace.confirm', { fileId: manualIngested.fileId }, { actor: SYSTEM, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(worker.execute('kernel.extraction.statement_state', { fileId: manualIngested.fileId, state: 'imported' }, { actor: SYSTEM, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Inactive connection (expired) rejects system-actor confirm and setAutoConfirm.
    await rows("UPDATE ludy_kernel.channel_connection SET status = 'expired' WHERE org_id = $1 AND id = (SELECT channel_connection_id FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2)", [orgId, tiktokId]);
    expect((await call('connections/setAutoConfirm', owner, { id: tiktokId, autoConfirm: false })).status).toBe(409);
    await expect(worker.execute('finance.marketplace.confirm', { fileId: blockedByCountFile }, { actor: SYSTEM, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(worker.execute('kernel.extraction.statement_state', { fileId: blockedByCountFile, state: 'imported' }, { actor: SYSTEM, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // (e) Cross-org isolation: another org's human-confirmed shopee import does NOT satisfy a fresh org's shopee connection, and org B's system actor cannot touch org A's file.
    const otherOrgId = String((await rows<{ org_id: string }>('SELECT org_id FROM ludy_kernel.tenant_member WHERE user_id = $1', [outsider.userId]))[0]?.org_id);
    const otherConn = await rpc('marketplace/connections/connect', await tokenFor(outsider), connectInput({ platform: 'shopee' }), otherSlug);
    expect(otherConn.status).toBe(200);
    const otherConnId = String(otherConn.body.id);
    expect((await rpc('marketplace/connections/setAutoConfirm', await tokenFor(outsider), { id: otherConnId, autoConfirm: true }, otherSlug)).status).toBe(200);
    // Poll + read in otherOrgId (which has NO human-confirmed shopee import of its own, even though orgId has confirmed shopee imports): must remain staged!
    expect(await runMarketplacePoll({ runtime: worker, broker: vault, store, providers: pageProvider('2802OTHER') }, { orgId: otherOrgId, connectionId: otherConnId })).toMatchObject({ state: 'ok', orders: 1, staged: true });
    const otherFile = (await rows<{ id: string }>('SELECT id FROM ludy_kernel.file WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1', [otherOrgId]))[0]!.id;
    expect(await readMarketplaceFile({ runtime: worker, store, extract }, otherOrgId, otherFile)).toEqual({ handled: true });
    const otherState = (await rows<{ state: string }>(`SELECT x.result -> 'summary' ->> 'state' AS state FROM ludy_kernel.extraction x WHERE x.org_id = $1 AND x.file_id = $2 ORDER BY x.version DESC LIMIT 1`, [otherOrgId, otherFile]))[0]?.state;
    expect(otherState).toBe('staged');
    await expect(worker.execute('finance.marketplace.confirm', { fileId: otherFile }, { actor: SYSTEM, orgId: otherOrgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(worker.execute('finance.marketplace.confirm', { fileId: tiktokAutoFile }, { actor: SYSTEM, orgId: otherOrgId })).rejects.toMatchObject({ code: 'MARKETPLACE_NOT_STAGED' });
    await expect(worker.execute('kernel.extraction.statement_state', { fileId: shopeeOffFile, state: 'imported' }, { actor: SYSTEM, orgId: otherOrgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
