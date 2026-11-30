// SPDX-License-Identifier: AGPL-3.0-only
// Ludy's own marketplace partner apps, slice 5 (#5491): the app-level push for TikTok Shop and Shopee on a real PostgreSQL 17, through the real app, the real definer, a real credential vault and the worker's own relay
// steps (the Lazada one is marketplace-app-push.db.test.ts). For each adapter: a push signed with the DEPLOYMENT's secret reaches the partner connection of the seller it names and nobody else (not another seller, not an
// own-app connection of the same seller), is turned into ONE poll by the relay (which resolves the partner secret with the deployment's app), and a forged, stale, wrong-address or unreadable one stores nothing and never
// goes to the database. The deployment's secret (TikTok `appSecret`, Shopee `partnerKey`) must appear nowhere: not in any row of any table, any answer, any log line, any job, even when the database fails with a message that
// quotes it.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { CredentialVault, parseVaultKey, Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { jobKey } from '../src/job-keys.ts';
import { QUEUES } from '../src/jobs-schema.ts';
import { marketplacePartnerAppsOf } from '../src/kernel.ts';
import type { MarketplacePollJob } from '../src/marketplace-poll-job.ts';
import { MARKETPLACE_PUSH_SLOT_SECONDS, claimMarketplaceHookNotices, verifyMarketplaceHookNotices } from '../src/marketplace-push-relay.ts';
import { marketplacePushSignature } from '../src/marketplace-push.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { relayBatch, type JobSender } from '../src/worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-marketplace-app-push-adapters-0123456789';
const ISSUER = 'ludy-auth';
const PUBLIC_URL = 'http://localhost:8080';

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

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

const suite = ADMIN ? describe : describe.skip;
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const enc = (text: string) => new TextEncoder().encode(text);
const CANARY = 'app-push-adapters-canary-77be21c4-do-not-keep';

// The deployment's apps (what the environment holds) and a seller's own app on the same deployment. The secrets are the ones that must never leak.
const TT = { appKey: '6dep0key', appSecret: 'deployment-only-tiktok-secret-5b1d', serviceId: '7000000000099' };
const TT_OWN = { appKey: '123abc', appSecret: 'sellers-own-tiktok-secret', serviceId: '7000000000001' };
const SH = { partnerId: '1000012', partnerKey: 'deployment-only-shopee-partner-key-9f3a' };
const SH_OWN = { partnerId: '2000024', partnerKey: 'sellers-own-shopee-partner-key' };
const ENV = {
  MARKETPLACE_PROVIDERS: 'tiktok_shop,shopee',
  MARKETPLACE_APP_PUSH: 'lazada,tiktok_shop,shopee',
  MARKETPLACE_TIKTOK_APP_KEY: TT.appKey,
  MARKETPLACE_TIKTOK_APP_SECRET: TT.appSecret,
  MARKETPLACE_TIKTOK_SERVICE_ID: TT.serviceId,
  MARKETPLACE_SHOPEE_PARTNER_ID: SH.partnerId,
  MARKETPLACE_SHOPEE_PARTNER_KEY: SH.partnerKey,
};
const APPS = marketplacePartnerAppsOf(ENV);
const SHOPEE_ADDRESS = `${PUBLIC_URL}/api/marketplace/shopee/webhook`;
const LEAKABLE = [TT.appSecret, TT.appKey, SH.partnerKey];

type Adapter = 'tiktok_shop' | 'shopee';
const SELLER: Record<Adapter, string> = { tiktok_shop: '7100000000001', shopee: '300100200' };
const OTHER_SELLER: Record<Adapter, string> = { tiktok_shop: '7100000000002', shopee: '300100201' };
// A push of each adapter in its own shape: both name the shop in `shop_id`, with the time in seconds.
const pushBody = (n: number, seller: string, over: Record<string, unknown> = {}) => JSON.stringify({ type: 1, shop_id: seller, timestamp: Math.floor(Date.now() / 1000), data: { n, note: CANARY }, ...over });
const sign: Record<Adapter, (body: string, over?: { secret?: string; address?: string }) => string> = {
  tiktok_shop: (body, over = {}) => marketplacePushSignature('tiktok_shop', { appKey: TT.appKey, key: over.secret ?? TT.appSecret }, enc(body)),
  shopee: (body, over = {}) => marketplacePushSignature('shopee', { key: over.secret ?? SH.partnerKey, requestUrl: over.address ?? SHOPEE_ADDRESS }, enc(body)),
};
const ownSign: Record<Adapter, (body: string) => string> = {
  tiktok_shop: (body) => marketplacePushSignature('tiktok_shop', { appKey: TT_OWN.appKey, key: TT_OWN.appSecret }, enc(body)),
  shopee: (body) => marketplacePushSignature('shopee', { key: SH_OWN.partnerKey, requestUrl: SHOPEE_ADDRESS }, enc(body)),
};
const ADAPTERS: Adapter[] = ['tiktok_shop', 'shopee'];

suite('Marketplace app-level push for TikTok Shop and Shopee (#5491, slice 5)', () => {
  const dbName = `ludy_test_marketplace_app_push_adapters_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let app: ReturnType<typeof createHttpApp>;
  let vault: CredentialVault;
  let worker: Runtime;
  let api: Runtime;
  const owner: Account = { subject: randomUUID(), email: 'owner@marketplace-app-push-adapters.test', session: randomUUID(), userId: '' };
  let org1 = '';
  let org2 = '';
  // Per adapter: the partner connection that must receive the push, the one of another seller, and an own-app connection of the same seller (with the key hook it always had).
  const layout = {} as Record<Adapter, { reached: string; other: string; own: string; ownKey: string; cross: string }>;
  const sent: Array<{ name: string; data: object | null | undefined; options: object | undefined }> = [];
  const sender: JobSender = {
    send: async (name, data, options) => {
      sent.push({ name, data, options });
      return randomUUID();
    },
  };
  const orgless = { count: 0 };
  const failing = { on: false };
  // Everything a log line or answer could carry: the console output while the last test runs (its spies) and every answer's text.
  const logged: string[] = [];
  const answers: string[] = [];

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const rows = <T extends pg.QueryResultRow = Record<string, unknown>>(text: string, values: unknown[] = []) => admin(async (cl) => (await cl.query<T>(text, values)).rows);
  const stored = () => rows<{ connection: string; request_url: string | null }>('SELECT h.marketplace_connection_id AS connection, n.request_url FROM ludy_finance.marketplace_hook_notice n JOIN ludy_finance.marketplace_hook h ON h.org_id = n.org_id AND h.id = n.hook_id ORDER BY n.received_at, n.id');
  const clearNotices = () => rows('DELETE FROM ludy_finance.marketplace_hook_notice');
  // One round of the relay, the same steps as the loop body in startWorker (see marketplace-push-chain.db.test.ts): claim, verify (with the deployment's app for a partner connection), ONE poll per connection with a good push.
  const relay = async () => {
    const tally = { ok: 0, refused: 0, dropped: 0 };
    const claimed = await relayBatch(workerDb, sender, async (trx) => {
      const claimedRows = await claimMarketplaceHookNotices(trx);
      const verdicts = await verifyMarketplaceHookNotices({ runtime: worker, broker: vault, adapters: new Set(ADAPTERS), partnerApps: APPS, reject: async () => undefined }, claimedRows);
      const seen = new Set<string>();
      return claimedRows.map((row, i) => {
        const verdict = verdicts[i] ?? 'dropped';
        tally[verdict]++;
        if (verdict !== 'ok' || seen.has(row.marketplaceConnectionId)) return async () => null;
        seen.add(row.marketplaceConnectionId);
        const target = { orgId: row.orgId, connectionId: row.marketplaceConnectionId } satisfies MarketplacePollJob;
        return (boss: JobSender) =>
          boss.send(QUEUES.marketplacePoll, target, {
            singletonKey: jobKey(target.orgId, QUEUES.marketplacePoll, target.connectionId),
            singletonSeconds: MARKETPLACE_PUSH_SLOT_SECONDS,
            retryLimit: 3,
            retryDelay: 30,
            retryBackoff: true,
          });
      });
    });
    return { claimed, tally };
  };
  const postApp = async (target: ReturnType<typeof createHttpApp>, adapter: string, body: string, authorization?: string) => {
    const response = await target.request(`${PUBLIC_URL}/api/marketplace/${adapter}/webhook`, { method: 'POST', headers: authorization === undefined ? {} : { authorization }, body });
    const text = await response.text();
    answers.push(text, JSON.stringify([...response.headers.entries()]));
    return { status: response.status, text };
  };
  const asOwner = () => ({ type: 'user' as const, userId: owner.userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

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
  async function rpc(path: string, token: string, input: unknown) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const text = await response.text();
    const parsed = (text ? JSON.parse(text) : null) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (parsed && 'json' in parsed ? parsed.json : parsed) as any };
  }

  // A marketplace connection with its secret SEALED by the vault under the binding the worker opens it with, the app's public id and the seller in the clear beside it (as the finance commands keep them).
  async function connect(orgId: string, adapter: Adapter, secret: object, appKey: string, sellerRef: string, platform: 'lazada' | Adapter = adapter) {
    const channelProvider = `marketplace_${adapter}`;
    const externalAccountId = `acct-${randomUUID().slice(0, 8)}`;
    const sealed = vault.seal(JSON.stringify(secret), { orgId, provider: channelProvider, externalAccountId });
    const channel = await api.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      { provider: channelProvider, externalAccountId, displayName: `Sàn ${adapter}`, scopes: [], expiresAt: null, credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') } },
      { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
    );
    const connectionId = randomUUID();
    await rows('INSERT INTO ludy_finance.marketplace_connection (org_id, id, channel_connection_id, provider, platform, app_key, seller_ref) VALUES ($1, $2, $3, $4, $5, $6, $7)', [orgId, connectionId, channel.connectionId, channelProvider, platform, appKey, sellerRef]);
    return connectionId;
  }
  // What each partner connection seals: the mark and the public id, then what authorization added (never the app's secret); an own-app one seals its own app.
  const partnerSecret = (adapter: Adapter, seller: string) =>
    adapter === 'tiktok_shop' ? { app: 'partner', serviceId: TT.serviceId, accessToken: 'at', shopId: seller, shopCipher: 'cipher' } : { app: 'partner', partnerId: SH.partnerId, accessToken: 'at', shopId: seller };
  const ownSecret = (adapter: Adapter, seller: string) =>
    adapter === 'tiktok_shop' ? { ...TT_OWN, accessToken: 'at', shopId: seller, shopCipher: 'cipher' } : { ...SH_OWN, accessToken: 'at', shopId: seller };
  const publicIdOf = (adapter: Adapter) => (adapter === 'tiktok_shop' ? TT.serviceId : SH.partnerId);
  const ownPublicIdOf = (adapter: Adapter) => (adapter === 'tiktok_shop' ? TT_OWN.serviceId : SH_OWN.partnerId);
  // Every row of every table of the two schemas the push could touch, as text.
  const dumpDatabase = async () => {
    const tables = await rows<{ table_schema: string; table_name: string }>("SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema IN ('ludy_finance', 'ludy_kernel') AND table_type = 'BASE TABLE' ORDER BY 1, 2");
    return admin(async (cl) => {
      const all: unknown[] = [];
      for (const t of tables) all.push((await cl.query(`SELECT row_to_json(t) AS row FROM "${t.table_schema}"."${t.table_name}" t`)).rows);
      return JSON.stringify(all);
    });
  };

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
    pool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    const db = createDb(pool);
    workerDb = createDb(workerPool);
    const registered = { commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries] };
    const runtime = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' as const }).register(registered);
    api = runtime;
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registered);
    // The route's runtime, counting how often it goes to the database without a tenant context (a forged push must make none), and failing on demand with a message that quotes the deployment's secrets.
    const counted = new Proxy(runtime, {
      get(target, prop, receiver) {
        if (prop === 'orgless') {
          return (...args: Parameters<Runtime['orgless']>) => {
            orgless.count += 1;
            if (failing.on) return Promise.reject(new Error(`database failure: ${LEAKABLE.join(' ')}`));
            return target.orgless(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver) as unknown;
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }) as Runtime;
    const config = loadConfig({ DATABASE_URL: login('ludy_app', 'test-app-pw'), AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: ISSUER, AUTH_SESSION_CHECK: 'off', MIGRATIONS_DIR: MIGRATIONS, WEB_DIST: '/nonexistent' });
    expect(config.PUBLIC_URL).toBe(PUBLIC_URL);
    vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const deps = { config, runtime: counted, store: new MemoryStore(), authenticate: createAuthenticator(config, db), pool, aiEnabled: false, channels: { broker: vault, sandbox: false } };
    app = createHttpApp({ ...deps, marketplacePush: { adapters: ADAPTERS, apps: APPS } });
    const me = await rpc('me/get', await tokenFor(owner), undefined);
    expect(me.status).toBe(200);
    owner.userId = String(me.body?.userId);
    org1 = String((await rpc('org/create', await tokenFor(owner), { name: 'Công ty push app 1', idempotencyKey: randomUUID() })).body?.orgId);
    org2 = String((await rpc('org/create', await tokenFor(owner), { name: 'Công ty push app 2', idempotencyKey: randomUUID() })).body?.orgId);
    for (const adapter of ADAPTERS) {
      const ownKey = randomBytes(16).toString('base64url');
      const reached = await connect(org1, adapter, partnerSecret(adapter, SELLER[adapter]), publicIdOf(adapter), SELLER[adapter]);
      // Never reached: another seller (a partner connection too), and an own-app connection of the same seller with the key hook it always had.
      const other = await connect(org1, adapter, partnerSecret(adapter, OTHER_SELLER[adapter]), publicIdOf(adapter), OTHER_SELLER[adapter], 'lazada');
      const own = await connect(org2, adapter, ownSecret(adapter, SELLER[adapter]), ownPublicIdOf(adapter), SELLER[adapter]);
      await rows('INSERT INTO ludy_finance.marketplace_hook (org_id, marketplace_connection_id, key_sha256) VALUES ($1, $2, $3)', [org2, own, sha(ownKey)]);
      // A connection of the OTHER adapter that has this adapter's seller_ref and even its app's public id: a push of this adapter must never reach it.
      const otherAdapter: Adapter = adapter === 'tiktok_shop' ? 'shopee' : 'tiktok_shop';
      const cross = await connect(org1, otherAdapter, partnerSecret(otherAdapter, SELLER[adapter]), publicIdOf(adapter), SELLER[adapter], adapter);
      layout[adapter] = { reached, other, own, ownKey, cross };
    }
  }, 240_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('knows both apps under the adapter\'s id, and only when the adapter is offered and the app is set', () => {
    expect(Object.keys(APPS).sort()).toEqual(['shopee', 'tiktok_shop']);
    expect(APPS.tiktok_shop?.publicId).toBe(TT.serviceId);
    expect(APPS.shopee?.publicId).toBe(SH.partnerId);
    expect(Object.keys(marketplacePartnerAppsOf({ ...ENV, MARKETPLACE_PROVIDERS: 'shopee' }))).toEqual(['shopee']);
    // An app with a part missing (Shopee without its key) is no app.
    const noShopeeKey = { MARKETPLACE_PROVIDERS: 'tiktok_shop,shopee', MARKETPLACE_APP_PUSH: 'lazada,tiktok_shop,shopee', MARKETPLACE_TIKTOK_APP_KEY: TT.appKey, MARKETPLACE_TIKTOK_APP_SECRET: TT.appSecret, MARKETPLACE_TIKTOK_SERVICE_ID: TT.serviceId, MARKETPLACE_SHOPEE_PARTNER_ID: SH.partnerId };
    expect(Object.keys(marketplacePartnerAppsOf(noShopeeKey))).toEqual(['tiktok_shop']);
    expect(marketplacePartnerAppsOf({ MARKETPLACE_PROVIDERS: 'tiktok_shop,shopee' })).toEqual({});
  });

  describe.each(ADAPTERS)('%s', (adapter) => {
    it('stores a good push for the partner connection of the seller and for nobody else, makes its hook an app hook with no key, and turns it into ONE poll', async () => {
      sent.length = 0;
      await clearNotices();
      const body = pushBody(1, SELLER[adapter]);
      const response = await postApp(app, adapter, body, sign[adapter](body));
      expect(response).toEqual({ status: 200, text: '' });
      const waiting = await stored();
      expect(waiting.map((r) => r.connection)).toEqual([layout[adapter].reached]);
      // Shopee signs the address the push arrived at, so it is stored with the push (built from the configured public URL); TikTok signs no address.
      expect(waiting[0]?.request_url).toBe(adapter === 'shopee' ? SHOPEE_ADDRESS : null);
      expect(await rows('SELECT kind, key_sha256 FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = $1', [layout[adapter].reached])).toEqual([{ kind: 'app', key_sha256: null }]);
      // Not another seller's connection, and the own-app connection of the same seller keeps its key hook untouched.
      expect(await rows('SELECT 1 FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = $1', [layout[adapter].other])).toHaveLength(0);
      expect(await rows('SELECT kind FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = $1', [layout[adapter].own])).toEqual([{ kind: 'key' }]);
      // A retry of the same push (and its hex-case variant) while it waits is acknowledged and stored once.
      expect((await postApp(app, adapter, body, sign[adapter](body))).status).toBe(200);
      expect((await postApp(app, adapter, body, sign[adapter](body).toUpperCase())).status).toBe(200);
      expect(await stored()).toHaveLength(1);
      // The relay resolves the partner secret with the deployment's app, verifies the push again, and queues ONE poll (ids only, nothing of the push in the job).
      expect(await relay()).toEqual({ claimed: 1, tally: { ok: 1, refused: 0, dropped: 0 } });
      expect(sent).toHaveLength(1);
      const job = sent[0]?.data as MarketplacePollJob | undefined;
      expect(job?.connectionId).toBe(layout[adapter].reached);
      expect(sent[0]?.name).toBe(QUEUES.marketplacePoll);
      expect(JSON.stringify(sent)).not.toContain(CANARY);
      expect(await stored()).toEqual([]);
      await clearNotices();
    });

    it('answers a forged, stale, wrong-address, unreadable or unsigned push with an empty 200, stores nothing and never goes to the database', async () => {
      await clearNotices();
      const before = orgless.count;
      const good = pushBody(2, SELLER[adapter]);
      const forgeries: Array<[string, string, string | undefined]> = [
        ['signed with another secret', good, sign[adapter](good, { secret: 'another-secret' })],
        ['signed over another body', good, sign[adapter](pushBody(99, SELLER[adapter]))],
        ["signed with the seller's own app secret", good, ownSign[adapter](good)],
        ['no header', good, undefined],
        ['a header that is not a digest', good, 'not-a-signature'],
      ];
      // Shopee signs the address: a push signed for another address (a key address, a look-alike) is not the app's.
      if (adapter === 'shopee') forgeries.push(['signed for another address', good, sign.shopee(good, { address: `${PUBLIC_URL}/api/marketplace/shopee/webhook/${layout.shopee.ownKey}` })]);
      for (const [label, body, authorization] of forgeries) {
        const response = await postApp(app, adapter, body, authorization);
        expect(response, label).toEqual({ status: 200, text: '' });
      }
      // Genuinely signed, but unusable: a stale time, not JSON, no shop.
      const stale = pushBody(3, SELLER[adapter], { timestamp: Math.floor(Date.now() / 1000) - 3 * 3600 });
      const notJson = 'not json at all';
      const noShop = JSON.stringify({ timestamp: Math.floor(Date.now() / 1000), data: {} });
      for (const body of [stale, notJson, noShop]) expect((await postApp(app, adapter, body, sign[adapter](body))).status).toBe(200);
      expect(orgless.count).toBe(before);
      expect(await stored()).toEqual([]);
      expect(await rows('SELECT 1 FROM ludy_finance.marketplace_hook WHERE rejected_count > 0')).toHaveLength(0);
    });

    it('drops a stored partner push the relay cannot check with the deployment\'s app (a swapped public id)', async () => {
      await clearNotices();
      const body = pushBody(4, SELLER[adapter]);
      expect((await postApp(app, adapter, body, sign[adapter](body))).status).toBe(200);
      const swapped = { ...APPS, [adapter]: { ...APPS[adapter]!, publicId: '999999', fill: { ...APPS[adapter]!.fill, [APPS[adapter]!.publicField]: '999999' } } };
      const tally = { ok: 0, refused: 0, dropped: 0 };
      await relayBatch(workerDb, sender, async (trx) => {
        const claimedRows = await claimMarketplaceHookNotices(trx);
        const verdicts = await verifyMarketplaceHookNotices({ runtime: worker, broker: vault, adapters: new Set(ADAPTERS), partnerApps: swapped, reject: async () => undefined }, claimedRows);
        for (const verdict of verdicts) tally[verdict]++;
        return claimedRows.map(() => async () => null);
      });
      expect(tally).toEqual({ ok: 0, refused: 0, dropped: 1 });
    });
  });

  it('never reaches a connection of the OTHER adapter that has the same seller_ref (and even the same app public id)', async () => {
    await clearNotices();
    for (const adapter of ADAPTERS) {
      const body = pushBody(8, SELLER[adapter]);
      expect((await postApp(app, adapter, body, sign[adapter](body))).status).toBe(200);
      const connections = (await stored()).map((r) => r.connection);
      expect(connections, adapter).toEqual([layout[adapter].reached]);
      expect(connections, adapter).not.toContain(layout[adapter].cross);
      expect(await rows('SELECT 1 FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = $1', [layout[adapter].cross]), adapter).toHaveLength(0);
      await clearNotices();
    }
  });

  it('is a 404 for an adapter this deployment does not run on its own app', async () => {
    const body = pushBody(5, SELLER.shopee);
    expect((await postApp(app, 'lazada', body, sign.shopee(body))).status).toBe(404);
    expect((await postApp(app, 'sandbox', body, sign.shopee(body))).status).toBe(404);
  });

  it('keeps the deployment\'s secrets out of every table, answer, job and log line, even when the database fails with a message that quotes them', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void logged.push(JSON.stringify(args)));
    const warns = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => void logged.push(JSON.stringify(args)));
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void logged.push(JSON.stringify(args)));
    sent.length = 0;
    await clearNotices();
    // A failing database: the push is answered with a fixed code (the platform retries), and the log line holds the error's NAME only, never its message.
    failing.on = true;
    for (const adapter of ADAPTERS) {
      const body = pushBody(6, SELLER[adapter]);
      const response = await postApp(app, adapter, body, sign[adapter](body));
      expect(response.status).toBe(500);
      expect(JSON.parse(response.text)).toEqual({ code: 'INTERNAL' });
    }
    failing.on = false;
    expect(errors).toHaveBeenCalled();
    expect(logged.join('\n')).toContain('Error');
    // Good pushes of both adapters, relayed.
    for (const adapter of ADAPTERS) {
      const body = pushBody(7, SELLER[adapter]);
      expect((await postApp(app, adapter, body, sign[adapter](body))).status).toBe(200);
    }
    expect(await relay()).toEqual({ claimed: 2, tally: { ok: 2, refused: 0, dropped: 0 } });
    const dump = await dumpDatabase();
    for (const secret of LEAKABLE) {
      expect(dump, 'a table').not.toContain(secret);
      expect(answers.join('\n'), 'an answer').not.toContain(secret);
      expect(JSON.stringify(sent), 'a job').not.toContain(secret);
      expect(logged.join('\n'), 'a log line').not.toContain(secret);
    }
    // The raw body (the shop's data) stays in the notice row and nowhere else.
    expect(JSON.stringify(sent)).not.toContain(CANARY);
    expect(answers.join('\n')).not.toContain(CANARY);
    expect(logged.join('\n')).not.toContain(CANARY);
    warns.mockRestore();
    await clearNotices();
  });
});
