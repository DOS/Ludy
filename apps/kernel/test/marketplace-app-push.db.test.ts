// SPDX-License-Identifier: AGPL-3.0-only
// Ludy's own marketplace partner app, slice 4 (#5491): the app-level push on a real PostgreSQL 17, through the real app, the real definers, a real credential vault and the worker's own relay steps. A platform pushes to
// the app's ONE callback address (no hook key), signed with the DEPLOYMENT's secret: the API verifies it at the edge before any database work, the database maps the verified seller to every active partner connection
// of that seller (and only those) and stores the raw push for each, the relay (which resolves a partner secret with the deployment's app) turns each into ONE coalesced poll. Plus the fan-out rules: another app key,
// another provider, a stopped hook, an inactive channel and an own-app connection of the same seller are never reached, and one org's stopped hook does not stop another's.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
import type { PartnerApp } from '../src/marketplace-partner-app.ts';
import { marketplacePushSignature } from '../src/marketplace-push.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { MARKETPLACE_PUSH_SLOT_SECONDS, claimMarketplaceHookNotices, rejectMarketplaceHook, verifyMarketplaceHookNotices } from '../src/marketplace-push-relay.ts';
import type { MarketplacePollJob } from '../src/marketplace-poll-job.ts';
import { relayBatch, type JobSender } from '../src/worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-marketplace-app-push-0123456789';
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

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

const suite = ADMIN ? describe : describe.skip;

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const CANARY = 'app-push-canary-5c1e9a42-do-not-keep';
const PUBLIC_URL = 'http://localhost:8080';
// Ludy's own Lazada app (the deployment's), and a seller's own app on the same deployment.
const DEPLOYMENT = { key: '900001', secret: 'deployment-only-lazada-secret' };
const APP: PartnerApp = { publicField: 'appKey', publicId: DEPLOYMENT.key, fill: { appKey: DEPLOYMENT.key, appSecret: DEPLOYMENT.secret } };
const OWN = { appKey: '123456', appSecret: 'sellers-own-app-secret' };
const SELLER = '1000100';
const OTHER_SELLER = '2000200';
const lazadaBody = (n: number, over: Record<string, unknown> = {}) => JSON.stringify({ seller_id: SELLER, message_type: 0, timestamp: Date.now(), data: { n, note: CANARY }, ...over });
const enc = (text: string) => new TextEncoder().encode(text);
const deploymentSign = (body: string, secret = DEPLOYMENT.secret) => marketplacePushSignature('lazada', { appKey: DEPLOYMENT.key, key: secret }, enc(body));
const ownSign = (body: string) => marketplacePushSignature('lazada', { appKey: OWN.appKey, key: OWN.appSecret }, enc(body));

suite('Marketplace app-level push (#5491, slice 4)', () => {
  const dbName = `ludy_test_marketplace_app_push_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let app: ReturnType<typeof createHttpApp>;
  let appFlooded: ReturnType<typeof createHttpApp>;
  let appOneBudget: ReturnType<typeof createHttpApp>;
  let appStrict: ReturnType<typeof createHttpApp>;
  let appOwnOnly: ReturnType<typeof createHttpApp>;
  let vault: CredentialVault;
  let worker: Runtime;
  let api: Runtime;
  const owner: Account = { subject: randomUUID(), email: 'owner@marketplace-app-push.test', session: randomUUID(), userId: '' };
  let org1 = '';
  let org2 = '';
  // The connections of the layout: `reached` are the two partner connections of the seller that must receive the push.
  const c = { reached1: '', reached2: '', otherSeller: '', stopped: '', expired: '', shopee: '', own: '', ownHookId: '', ownKey: randomBytes(16).toString('base64url') };
  const sent: Array<{ name: string; data: object | null | undefined; options: object | undefined }> = [];
  const sender: JobSender = {
    send: async (name, data, options) => {
      sent.push({ name, data, options });
      return randomUUID();
    },
  };
  // How many times the route went to the database (`runtime.orgless`): a forged push must make none.
  const orgless = { count: 0 };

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
    const refusedHooks: Array<{ hookId: string; generation: number }> = [];
    const adapters = new Set(['lazada']);
    const claimed = await relayBatch(workerDb, sender, async (trx) => {
      const claimedRows = await claimMarketplaceHookNotices(trx);
      const verdicts = await verifyMarketplaceHookNotices({ runtime: worker, broker: vault, adapters, partnerApps: { lazada: APP }, reject: async (hookId, generation) => void refusedHooks.push({ hookId, generation }) }, claimedRows);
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
    for (const refused of refusedHooks) await rejectMarketplaceHook(workerDb, refused.hookId, refused.generation);
    return { claimed, tally };
  };
  const postApp = (target: ReturnType<typeof createHttpApp>, adapter: string, body: string, authorization: string) =>
    target.request(`${PUBLIC_URL}/api/marketplace/${adapter}/webhook`, { method: 'POST', headers: { authorization }, body });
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

  // A marketplace connection with its secret SEALED by the vault under the binding the worker opens it with, the public app key and the seller in the clear beside it (as the finance commands keep them).
  async function connect(orgId: string, provider: 'lazada' | 'shopee', secret: object, appKey: string, sellerRef: string, platform: 'lazada' | 'shopee' | 'tiktok_shop' = provider) {
    const channelProvider = `marketplace_${provider}`;
    const externalAccountId = `acct-${randomUUID().slice(0, 8)}`;
    const sealed = vault.seal(JSON.stringify(secret), { orgId, provider: channelProvider, externalAccountId });
    const channel = await api.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      { provider: channelProvider, externalAccountId, displayName: `Sàn ${provider}`, scopes: [], expiresAt: null, credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') } },
      { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
    );
    const connectionId = randomUUID();
    await rows('INSERT INTO ludy_finance.marketplace_connection (org_id, id, channel_connection_id, provider, platform, app_key, seller_ref) VALUES ($1, $2, $3, $4, $5, $6, $7)', [orgId, connectionId, channel.connectionId, channelProvider, platform, appKey, sellerRef]);
    return { channelId: channel.connectionId, connectionId };
  }
  const partnerSecret = (sellerId: string) => ({ app: 'partner', appKey: DEPLOYMENT.key, accessToken: 'at', refreshToken: 'rt', sellerId });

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
    // The route's runtime, counting how often it goes to the database without a tenant context (the lookup and the put of a push).
    const counted = new Proxy(runtime, {
      get(target, prop, receiver) {
        if (prop === 'orgless') {
          return (...args: Parameters<Runtime['orgless']>) => {
            orgless.count += 1;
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
    app = createHttpApp({ ...deps, marketplacePush: { adapters: ['lazada', 'shopee'], apps: { lazada: APP } } });
    // A deployment whose app budget is already spent (the per-provider budget is charged by verified pushes only, #5550), one whose app budget is ONE verified push a minute and still unspent, one whose per-seller budget
    // is two a minute, and one that runs no partner app at all.
    const spent = new RateLimiter({ perMinute: 1 });
    spent.take('lazada');
    appFlooded = createHttpApp({ ...deps, marketplacePush: { adapters: ['lazada'], apps: { lazada: APP }, appBudget: spent } });
    appOneBudget = createHttpApp({ ...deps, marketplacePush: { adapters: ['lazada'], apps: { lazada: APP }, appBudget: new RateLimiter({ perMinute: 1 }) } });
    appStrict = createHttpApp({ ...deps, marketplacePush: { adapters: ['lazada'], apps: { lazada: APP }, budget: new RateLimiter({ perMinute: 2 }) } });
    appOwnOnly = createHttpApp({ ...deps, marketplacePush: { adapters: ['lazada'] } });
    const me = await rpc('me/get', await tokenFor(owner), undefined);
    expect(me.status).toBe(200);
    owner.userId = String(me.body?.userId);
    org1 = String((await rpc('org/create', await tokenFor(owner), { name: 'Công ty push app 1', idempotencyKey: randomUUID() })).body?.orgId);
    org2 = String((await rpc('org/create', await tokenFor(owner), { name: 'Công ty push app 2', idempotencyKey: randomUUID() })).body?.orgId);
    // The layout. Reached: two partner Lazada connections of one seller, in two orgs.
    c.reached1 = (await connect(org1, 'lazada', partnerSecret(SELLER), DEPLOYMENT.key, SELLER)).connectionId;
    c.reached2 = (await connect(org2, 'lazada', partnerSecret(SELLER), DEPLOYMENT.key, SELLER)).connectionId;
    // Never reached: another seller, a stopped hook, an inactive channel, another provider with the same seller and app key, and an own-app Lazada connection of the same seller (with a key hook of its own).
    c.otherSeller = (await connect(org1, 'lazada', partnerSecret(OTHER_SELLER), DEPLOYMENT.key, OTHER_SELLER, 'shopee')).connectionId;
    c.stopped = (await connect(org1, 'lazada', partnerSecret(SELLER), DEPLOYMENT.key, SELLER, 'tiktok_shop')).connectionId;
    const expired = await connect(org2, 'lazada', partnerSecret(SELLER), DEPLOYMENT.key, SELLER, 'shopee');
    c.expired = expired.connectionId;
    c.shopee = (await connect(org1, 'shopee', { partnerId: DEPLOYMENT.key, partnerKey: 'k', shopId: SELLER, accessToken: 'at' }, DEPLOYMENT.key, SELLER)).connectionId;
    const own = await connect(org2, 'lazada', { ...OWN, accessToken: 'at', sellerId: SELLER }, OWN.appKey, SELLER, 'tiktok_shop');
    c.own = own.connectionId;
    await rows("UPDATE ludy_kernel.channel_connection SET status = 'expired' WHERE org_id = $1 AND id = $2", [org2, expired.channelId]);
    // The stopped connection already has an app hook, stopped.
    await rows("INSERT INTO ludy_finance.marketplace_hook (org_id, marketplace_connection_id, kind, stopped_at) VALUES ($1, $2, 'app', pg_catalog.now())", [org1, c.stopped]);
    // The own-app connection has the key hook it always had.
    c.ownHookId = (await rows<{ id: string }>('INSERT INTO ludy_finance.marketplace_hook (org_id, marketplace_connection_id, key_sha256) VALUES ($1, $2, $3) RETURNING id', [org2, c.own, sha(c.ownKey)]))[0]?.id ?? '';
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('stores a good push for the two partner connections of the seller and for nobody else, makes each an app hook with no key, and turns it into ONE poll each', async () => {
    sent.length = 0;
    const body = lazadaBody(1);
    const response = await postApp(app, 'lazada', body, deploymentSign(body));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
    // Stored for the reached connections only: not another seller, not the stopped hook, not the inactive channel, not another provider, not the own-app connection of the same seller.
    const waiting = await stored();
    expect(waiting.map((r) => r.connection).sort()).toEqual([c.reached1, c.reached2].sort());
    expect(waiting.every((r) => r.request_url === null)).toBe(true);
    // Their hooks were made here: an app hook has no key at all, so no key can reach it.
    const hooks = await rows<{ marketplace_connection_id: string; kind: string; key_sha256: string | null }>('SELECT marketplace_connection_id, kind, key_sha256 FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = ANY($1::uuid[])', [[c.reached1, c.reached2]]);
    expect(hooks).toHaveLength(2);
    expect(hooks.every((h) => h.kind === 'app' && h.key_sha256 === null)).toBe(true);
    // Nothing was made for the connections that are not reached; the stopped hook is still stopped and the own-app one is still a key hook.
    expect(await rows('SELECT 1 FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = ANY($1::uuid[])', [[c.otherSeller, c.expired, c.shopee]])).toHaveLength(0);
    expect(await rows('SELECT kind, stopped_at IS NOT NULL AS stopped FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = $1', [c.stopped])).toEqual([{ kind: 'app', stopped: true }]);
    expect(await rows('SELECT kind FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = $1', [c.own])).toEqual([{ kind: 'key' }]);
    // The relay resolves each partner secret with the deployment's app, verifies the push again, and queues ONE poll per connection (ids only, nothing of the push in the job).
    expect(await relay()).toEqual({ claimed: 2, tally: { ok: 2, refused: 0, dropped: 0 } });
    expect(sent).toHaveLength(2);
    expect(sent.map((s) => (s.data as MarketplacePollJob).connectionId).sort()).toEqual([c.reached1, c.reached2].sort());
    expect(sent.every((s) => s.name === QUEUES.marketplacePoll)).toBe(true);
    expect(sent.find((s) => (s.data as MarketplacePollJob).connectionId === c.reached1)?.options).toMatchObject({ singletonKey: jobKey(org1, QUEUES.marketplacePoll, c.reached1), singletonSeconds: 30 });
    expect(JSON.stringify(sent)).not.toContain(CANARY);
    expect(await stored()).toEqual([]);
    // The seen time moved on the hooks that got the push, and one org's stopped hook did not stop the other org's.
    expect(await rows('SELECT 1 FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = ANY($1::uuid[]) AND last_seen_at IS NOT NULL', [[c.reached1, c.reached2]])).toHaveLength(2);
  });

  it('acknowledges a retry of the same push and stores it once, and a refusal counted on an app hook never stops it', async () => {
    await clearNotices();
    const body = lazadaBody(2);
    expect((await postApp(app, 'lazada', body, deploymentSign(body))).status).toBe(200);
    expect((await postApp(app, 'lazada', body, deploymentSign(body))).status).toBe(200);
    expect(await stored()).toHaveLength(2);
    // The same push with the signature's hex digits in upper case (the verifier reads it case-insensitively) is the same push: stored once per connection, and the stored header is the lower-case form.
    expect((await postApp(app, 'lazada', body, deploymentSign(body).toUpperCase())).status).toBe(200);
    expect(await stored()).toHaveLength(2);
    expect(await rows("SELECT 1 FROM ludy_finance.marketplace_hook_notice WHERE authorization_header <> lower(authorization_header)")).toHaveLength(0);
    await clearNotices();
    // Ten refusals in an hour stop a key hook; counted on an app hook they do nothing (the database ignores them).
    const hook = (await rows<{ id: string; generation: number }>('SELECT id, generation FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = $1', [c.reached1]))[0];
    for (let i = 0; i < 12; i++) await rejectMarketplaceHook(workerDb, String(hook?.id), Number(hook?.generation));
    expect(await rows('SELECT rejected_count, stopped_at IS NOT NULL AS stopped FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = $1', [c.reached1])).toEqual([{ rejected_count: 0, stopped: false }]);
    const again = lazadaBody(3);
    expect((await postApp(app, 'lazada', again, deploymentSign(again))).status).toBe(200);
    expect((await stored()).map((r) => r.connection)).toContain(c.reached1);
    await clearNotices();
  });

  it('answers a forged, stale, unreadable or unsigned push with an empty 2xx, stores nothing, counts against nobody, and never goes to the database', async () => {
    await clearNotices();
    const before = orgless.count;
    const good = lazadaBody(4);
    const forgeries: Array<[string, string, string | undefined]> = [
      ['signed with another secret', good, deploymentSign(good, 'another-secret')],
      ['signed over another body', good, deploymentSign(lazadaBody(99))],
      ['signed with the seller\'s own app secret', good, ownSign(good)],
      ['no header', good, undefined],
      ['a header that is not a digest', good, 'not-a-signature'],
    ];
    for (const [label, body, authorization] of forgeries) {
      const response = await app.request(`${PUBLIC_URL}/api/marketplace/lazada/webhook`, { method: 'POST', headers: authorization === undefined ? {} : { authorization }, body });
      expect(response.status, label).toBe(200);
      expect(await response.text(), label).toBe('');
    }
    // A genuinely signed push with a stale time, one that is not JSON and one that names no seller: signed, but unusable.
    const stale = lazadaBody(5, { timestamp: Date.now() - 3 * 3_600_000 });
    const notJson = 'not json at all';
    const noSeller = JSON.stringify({ timestamp: Date.now(), data: {} });
    for (const body of [stale, notJson, noSeller]) expect((await postApp(app, 'lazada', body, deploymentSign(body))).status).toBe(200);
    // Not one database call for any of them, nothing stored, and no hook counted a refusal.
    expect(orgless.count).toBe(before);
    expect(await stored()).toEqual([]);
    expect(await rows('SELECT 1 FROM ludy_finance.marketplace_hook WHERE rejected_count > 0')).toHaveLength(0);
  });

  it('is a 404 for an adapter this deployment does not run on its own app', async () => {
    const body = lazadaBody(6);
    // Another adapter, and a deployment with no partner app: a bare 404, nothing read.
    expect((await postApp(app, 'shopee', body, deploymentSign(body))).status).toBe(404);
    expect((await postApp(app, 'sandbox', body, deploymentSign(body))).status).toBe(404);
    // A deployment that runs no partner app does not register the route at all: the request falls to the authenticated routes and is refused, with nothing stored.
    expect([401, 404]).toContain((await postApp(appOwnOnly, 'lazada', body, deploymentSign(body))).status);
    expect(await stored()).toEqual([]);
  });

  it('charges the per-provider budget to verified pushes only: a good push over a spent budget is dropped before any database call, and forged ones spend nothing of it', async () => {
    await clearNotices();
    // The app's budget is already spent: a genuinely signed push is answered with an empty 2xx and dropped, and the database is not called.
    const body = lazadaBody(6);
    const before = orgless.count;
    expect((await postApp(appFlooded, 'lazada', body, deploymentSign(body))).status).toBe(200);
    expect(orgless.count).toBe(before);
    expect(await stored()).toEqual([]);
    // A budget of ONE verified push a minute, still unspent: forged, unsigned and stale (genuinely signed, three hours old) traffic does not touch it...
    const good = lazadaBody(7);
    for (let i = 0; i < 5; i++) expect((await postApp(appOneBudget, 'lazada', good, deploymentSign(good, `another-secret-${i}`))).status).toBe(200);
    expect((await appOneBudget.request(`${PUBLIC_URL}/api/marketplace/lazada/webhook`, { method: 'POST', body: good })).status).toBe(200);
    const stale = lazadaBody(9, { timestamp: Date.now() - 3 * 3_600_000 });
    expect((await postApp(appOneBudget, 'lazada', stale, deploymentSign(stale))).status).toBe(200);
    expect(orgless.count).toBe(before);
    // ...so the platform's genuine push still gets in (both partner connections of the seller)...
    expect((await postApp(appOneBudget, 'lazada', good, deploymentSign(good))).status).toBe(200);
    expect(await stored()).toHaveLength(2);
    // ...and only that one verified push spent it: the next genuine one is dropped, with no database call.
    const next = lazadaBody(8);
    const calls = orgless.count;
    expect((await postApp(appOneBudget, 'lazada', next, deploymentSign(next))).status).toBe(200);
    expect(orgless.count).toBe(calls);
    expect(await stored()).toHaveLength(2);
    await clearNotices();
  });

  it('drops a seller\'s burst past its own budget, with an empty 2xx, and still serves the next seller', async () => {
    await clearNotices();
    const sellerPush = (n: number, seller: string) => {
      const body = lazadaBody(n, { seller_id: seller });
      return postApp(appStrict, 'lazada', body, deploymentSign(body));
    };
    expect((await sellerPush(10, SELLER)).status).toBe(200);
    expect((await sellerPush(11, SELLER)).status).toBe(200);
    expect((await sellerPush(12, SELLER)).status).toBe(200);
    // Two pushes reached the two partner connections (four notices); the third was dropped at the edge.
    expect(await stored()).toHaveLength(4);
    // Another seller has its own budget: its push is served, and reaches ITS partner connection only.
    expect((await sellerPush(13, OTHER_SELLER)).status).toBe(200);
    const after = await stored();
    expect(after).toHaveLength(5);
    expect(after.filter((r) => r.connection === c.otherSeller)).toHaveLength(1);
    await clearNotices();
  });

  it('keeps an own-app connection of the same deployment on its own key hook and its own secret', async () => {
    sent.length = 0;
    await clearNotices();
    const body = lazadaBody(20);
    const response = await app.request(`${PUBLIC_URL}/api/marketplace/lazada/webhook/${c.ownKey}`, { method: 'POST', headers: { authorization: ownSign(body) }, body });
    expect(response.status).toBe(200);
    expect(await stored()).toEqual([{ connection: c.own, request_url: null }]);
    expect(await relay()).toEqual({ claimed: 1, tally: { ok: 1, refused: 0, dropped: 0 } });
    expect(sent.map((s) => (s.data as MarketplacePollJob).connectionId)).toEqual([c.own]);
    // The deployment's signature does not open the own-app address (its secret is the seller's own), and is refused and counted there as before.
    const wrong = lazadaBody(21);
    expect((await app.request(`${PUBLIC_URL}/api/marketplace/lazada/webhook/${c.ownKey}`, { method: 'POST', headers: { authorization: deploymentSign(wrong) }, body: wrong })).status).toBe(200);
    expect(await relay()).toEqual({ claimed: 1, tally: { ok: 0, refused: 1, dropped: 0 } });
    expect(await rows('SELECT rejected_count FROM ludy_finance.marketplace_hook WHERE id = $1', [c.ownHookId])).toEqual([{ rejected_count: 1 }]);
  });

  it('stores the hex-case variant of a push at an own-app key address once, in lower case (the key route dedupes as the app route does)', async () => {
    await clearNotices();
    const body = lazadaBody(22);
    const signature = ownSign(body);
    const key = `${PUBLIC_URL}/api/marketplace/lazada/webhook/${c.ownKey}`;
    expect((await app.request(key, { method: 'POST', headers: { authorization: signature }, body })).status).toBe(200);
    expect((await app.request(key, { method: 'POST', headers: { authorization: signature.toUpperCase() }, body })).status).toBe(200);
    expect(await stored()).toEqual([{ connection: c.own, request_url: null }]);
    expect(await rows('SELECT 1 FROM ludy_finance.marketplace_hook_notice WHERE authorization_header <> lower(authorization_header)')).toHaveLength(0);
    await clearNotices();
  });

  it('turns the key hook of a connection that was reconnected to the deployment\'s app into an app hook, and the push reaches it', async () => {
    await clearNotices();
    sent.length = 0;
    // A reconnect keeps the connection row and its key hook (here: made while the connection still used the seller's own app, with a rejected count and a stop on it, and a push waiting for the old key).
    await rows("UPDATE ludy_finance.marketplace_hook SET kind = 'key', key_sha256 = $2, rejected_count = 3, stopped_at = now() WHERE marketplace_connection_id = $1", [c.reached1, sha('old-address-key')]);
    const before = (await rows<{ id: string; generation: number }>('SELECT id, generation FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = $1', [c.reached1]))[0];
    await rows("INSERT INTO ludy_finance.marketplace_hook_notice (org_id, hook_id, dedupe_key, authorization_header, body) SELECT org_id, id, $2, 'x', 'old'::bytea FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = $1", [c.reached1, sha('waiting-for-old-key')]);
    const body = lazadaBody(40);
    expect((await postApp(app, 'lazada', body, deploymentSign(body))).status).toBe(200);
    const after = await rows<{ id: string; kind: string; key_sha256: string | null; generation: number; rejected_count: number; stopped: boolean }>(
      'SELECT id, kind, key_sha256, generation, rejected_count, stopped_at IS NOT NULL AS stopped FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = $1',
      [c.reached1],
    );
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: before?.id, kind: 'app', key_sha256: null, rejected_count: 0, stopped: false });
    expect(after[0]?.generation).toBeGreaterThan(before?.generation ?? 0);
    // Only the new push waits for it (the one signed for the old key was dropped), and the old address finds nothing.
    expect((await stored()).map((r) => r.connection).sort()).toEqual([c.reached1, c.reached2].sort());
    expect(await rows('SELECT 1 FROM ludy_finance.marketplace_hook_notice n WHERE n.dedupe_key = $1', [sha('waiting-for-old-key')])).toHaveLength(0);
    expect(await relay()).toEqual({ claimed: 2, tally: { ok: 2, refused: 0, dropped: 0 } });
  });

  it('never converts or purges the key hook of a connection whose channel is not active, whatever the seller and app key say', async () => {
    await clearNotices();
    // The connection whose channel expired has a key hook (as a reconnect would leave) and a push waiting for it: a push for its seller must leave both as they are, not turn the hook into an app hook.
    await rows('INSERT INTO ludy_finance.marketplace_hook (org_id, marketplace_connection_id, key_sha256) VALUES ($1, $2, $3)', [org2, c.expired, sha('expired-address-key')]);
    await rows("INSERT INTO ludy_finance.marketplace_hook_notice (org_id, hook_id, dedupe_key, authorization_header, body) SELECT org_id, id, $2, 'x', 'old'::bytea FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = $1", [c.expired, sha('waiting-on-expired')]);
    const body = lazadaBody(41);
    expect((await postApp(app, 'lazada', body, deploymentSign(body))).status).toBe(200);
    expect(await rows('SELECT kind, key_sha256 IS NOT NULL AS has_key FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = $1', [c.expired])).toEqual([{ kind: 'key', has_key: true }]);
    expect(await rows('SELECT 1 FROM ludy_finance.marketplace_hook_notice WHERE dedupe_key = $1', [sha('waiting-on-expired')])).toHaveLength(1);
    // The active connections of the seller still got the push.
    expect((await stored()).map((r) => r.connection).sort()).toEqual([c.expired, c.reached1, c.reached2].sort());
    await clearNotices();
    await rows('DELETE FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = $1', [c.expired]);
    expect(await relay()).toEqual({ claimed: 0, tally: { ok: 0, refused: 0, dropped: 0 } });
  });

  it('drops a partner push when the deployment\'s app is not the one the connection was authorized with', async () => {
    await clearNotices();
    sent.length = 0;
    const body = lazadaBody(30);
    expect((await postApp(app, 'lazada', body, deploymentSign(body))).status).toBe(200);
    // The deployment's public key was swapped after the push was stored: the relay's resolver refuses the stored public key, so the push is dropped, not refused (no hook counts it).
    const swapped: PartnerApp = { publicField: 'appKey', publicId: '999999', fill: { appKey: '999999', appSecret: 'x' } };
    const tally = { ok: 0, refused: 0, dropped: 0 };
    await relayBatch(workerDb, sender, async (trx) => {
      const claimedRows = await claimMarketplaceHookNotices(trx);
      const verdicts = await verifyMarketplaceHookNotices({ runtime: worker, broker: vault, adapters: new Set(['lazada']), partnerApps: { lazada: swapped }, reject: async () => undefined }, claimedRows);
      for (const verdict of verdicts) tally[verdict]++;
      return claimedRows.map(() => async () => null);
    });
    expect(tally).toEqual({ ok: 0, refused: 0, dropped: 2 });
    expect(sent).toHaveLength(0);
  });
});
