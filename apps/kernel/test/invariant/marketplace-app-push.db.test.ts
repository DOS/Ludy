// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7, #5491 slice 4): the app-level push of Ludy's own marketplace partner app, at the database. `marketplace_app_push_put` is a definer the API login alone may call, with a pinned search_path and
// no PUBLIC grant; a hook of kind 'app' has NO key (a CHECK pins the key to kind 'key', both ways), so no key lookup and no key put can ever reach it (the owner's set-key command turns it into a key hook, tested below); a refusal counted on it does nothing; and the
// raw body stays in the notice table. The fan-out and the route are in apps/kernel/test/marketplace-app-push.db.test.ts.
// Self-contained under apps/kernel/test/invariant/ (AGENTS.md Protected paths).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { contextToken } from './fixtures/context-token.ts';
import { auditRoleFunctionExecute, createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const CANARY = 'invariant-app-push-canary-7d3f8b21-do-not-keep';
const BODY = Buffer.from(`{"seller_id":"1000100","note":"${CANARY}"}`);
const HEADER = 'a'.repeat(64);
const PUT = 'ludy_finance.marketplace_app_push_put(text,text,text,text,text,bytea,text)';
const SELLER = '1000100';
const APP_KEY = '900001';

suite('marketplace app-level push security invariants (#5491)', () => {
  const dbName = `ludy_test_mkt_app_push_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let ownerId = '';
  let orgId = '';
  let connectionId = '';

  async function withAdmin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds, { canonicalizeCatalog: false });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const put = (dedupe: string, body: Buffer = BODY, adapter = 'lazada', publicId = APP_KEY, seller = SELLER, requestUrl: string | null = null) =>
    appPool.query<{ n: number }>(`SELECT ${PUT.split('(')[0]}($1, $2, $3, $4, $5, $6, $7) AS n`, [adapter, publicId, seller, dedupe, HEADER, body, requestUrl]);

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
    const loginUrl = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(username) : username;
      url.password = password;
      return url.toString();
    };
    appPool = createDbPool({ connectionString: loginUrl('ludy_app', 'test-app-pw'), max: 4 }, dbIds, { canonicalizeCatalog: false });
    workerPool = createDbPool({ connectionString: loginUrl('ludy_worker', 'test-worker-pw'), max: 2 }, dbIds, { canonicalizeCatalog: false });
    appDb = createDb(appPool);
    const apiRuntime = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries] });
    ownerId = await upsertIdentity(appDb, { issuer: 'test', subject: `mkt-app-push-inv-${randomUUID()}`, email: 'mkt-app-push-inv@example.test', name: null });
    orgId = (await createOrg(apiRuntime, { type: 'user', userId: ownerId, aal: 'aal1' }, 'Công ty invariant push app')).orgId;
    const channelId = randomUUID();
    connectionId = randomUUID();
    await withAdmin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'marketplace_lazada', $3, 'Sàn invariant', $4)", [orgId, channelId, `acct-${randomUUID().slice(0, 8)}`, ownerId]);
      await c.query("INSERT INTO ludy_finance.marketplace_connection (org_id, id, channel_connection_id, provider, platform, app_key, seller_ref) VALUES ($1, $2, $3, 'marketplace_lazada', 'lazada', $4, $5)", [orgId, connectionId, channelId, APP_KEY, SELLER]);
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('pins marketplace_app_push_put as a definer with a fixed search_path, no PUBLIC grant, and EXECUTE for the API login alone', async () => {
    await withAdmin(async (c) => {
      const meta = await c.query<{ secdef: boolean; config: string[] | null; acl: string | null }>('SELECT prosecdef AS secdef, proconfig AS config, proacl::text AS acl FROM pg_catalog.pg_proc WHERE oid = $1::regprocedure', [PUT]);
      expect(meta.rows[0]?.secdef).toBe(true);
      expect(meta.rows[0]?.config).toEqual(['search_path=pg_catalog, pg_temp']);
      expect(meta.rows[0]?.acl ?? '').not.toMatch(/(^|[{,])=X\//);
      const matrix = await auditRoleFunctionExecute(c, dbIds, PUT, ['crove_app'], 'non_system');
      expect(matrix.rows.filter((r) => r.ok !== r.expected)).toEqual([]);
    });
    // The worker login cannot call it (it never stores a push), and a request of the wrong shape is refused before any row is read.
    await expect(workerPool.query(`SELECT ${PUT.split('(')[0]}('lazada', $1, $2, $3, $4, $5, NULL)`, [APP_KEY, SELLER, sha('x'), HEADER, BODY])).rejects.toMatchObject({ code: '42501' });
    for (const bad of [
      ['sandbox', APP_KEY, SELLER, sha('1'), HEADER, BODY, null],
      ['lazada', 'has space', SELLER, sha('2'), HEADER, BODY, null],
      ['lazada', APP_KEY, 'bad seller!', sha('3'), HEADER, BODY, null],
      ['lazada', APP_KEY, SELLER, 'not-a-hash', HEADER, BODY, null],
      ['lazada', APP_KEY, SELLER, sha('4'), '', BODY, null],
      ['lazada', APP_KEY, SELLER, sha('5'), HEADER, Buffer.alloc(16385), null],
      // Only Shopee signs the address it arrived at.
      ['lazada', APP_KEY, SELLER, sha('6'), HEADER, BODY, 'https://api.example.test/api/marketplace/lazada/webhook'],
    ] as const) {
      await expect(appPool.query(`SELECT ${PUT.split('(')[0]}($1, $2, $3, $4, $5, $6, $7)`, [...bad]), JSON.stringify(bad.slice(0, 4))).rejects.toMatchObject({ code: '22P02' });
    }
  });

  it('gives an app hook no key at all (a CHECK pins the key to kind key, both ways), so nothing can reach it by a key', async () => {
    await withAdmin(async (c) => {
      const hook = (kind: string, key: string | null) => c.query('INSERT INTO ludy_finance.marketplace_hook (org_id, marketplace_connection_id, kind, key_sha256) VALUES ($1, $2, $3, $4)', [orgId, connectionId, kind, key]);
      await expect(hook('key', null)).rejects.toMatchObject({ code: '23514' });
      await expect(hook('app', sha('k'))).rejects.toMatchObject({ code: '23514' });
      await expect(hook('other', null)).rejects.toMatchObject({ code: '23514' });
    });
    // The first put makes the connection's app hook: one connection, stored once.
    expect((await put(sha('first'))).rows[0]?.n).toBe(1);
    const hook = await withAdmin(async (c) => (await c.query<{ id: string; kind: string; key_sha256: string | null }>('SELECT id, kind, key_sha256 FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = $1', [connectionId])).rows);
    expect(hook).toHaveLength(1);
    expect(hook[0]).toMatchObject({ kind: 'app', key_sha256: null });
    const hookId = String(hook[0]?.id);
    // No key lookup finds it and no key put stores into it. (The owner's command to set a key turns it into a key hook, tried below inside a rolled-back transaction.)
    expect((await appPool.query("SELECT * FROM ludy_finance.marketplace_hook_lookup('lazada', $1)", [sha('anything')])).rows).toEqual([]);
    expect((await appPool.query<{ put: string }>('SELECT ludy_finance.marketplace_hook_put_notice($1::uuid, $2, $3, $4, $5, NULL) AS put', [hookId, sha('anything'), sha('d'), HEADER, BODY])).rows[0]?.put).toBe('gone');
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(ownerId, orgId)]);
      // A connection that is an own-app one again (the deployment dropped or changed its app) can have its address set: the update turns the app hook into a key hook, not a CHECK failure. Rolled back below.
      const set = await client.query<{ set: boolean }>('SELECT ludy_finance.marketplace_hook_set($1::uuid, $2) AS set', [connectionId, sha('new-key')]);
      expect(set.rows[0]?.set).toBe(false);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  it('ignores a refusal counted on an app hook (the edge verified the push), however many, and leaves it taking pushes', async () => {
    const hook = await withAdmin(async (c) => (await c.query<{ id: string; generation: number }>('SELECT id, generation FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = $1', [connectionId])).rows[0]);
    for (let i = 0; i < 15; i++) {
      expect((await workerPool.query<{ stopped: boolean }>('SELECT ludy_finance.marketplace_hook_reject($1::uuid, $2::int) AS stopped', [hook?.id, hook?.generation])).rows[0]?.stopped).toBe(false);
    }
    expect(await withAdmin(async (c) => (await c.query('SELECT rejected_count, stopped_at FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = $1', [connectionId])).rows)).toEqual([{ rejected_count: 0, stopped_at: null }]);
    expect((await put(sha('after-refusals'))).rows[0]?.n).toBe(1);
  });

  it('keeps the raw body in the notice table and nowhere else, and drops a push already waiting (a retry) without storing it twice', async () => {
    expect((await put(sha('canary'), BODY)).rows[0]?.n).toBe(1);
    expect((await put(sha('canary'), BODY)).rows[0]?.n).toBe(0);
    await withAdmin(async (c) => {
      const notices = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.marketplace_hook_notice WHERE dedupe_key = $1', [sha('canary')]);
      expect(notices.rows[0]?.n).toBe('1');
      for (const table of ['ludy_kernel.audit_event', 'ludy_kernel.outbox_event']) {
        const found = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table} t WHERE t::text LIKE $1`, [`%${CANARY}%`]);
        expect(found.rows[0]?.n, table).toBe('0');
      }
    });
    // The worker claims it (deleting it) and sees only what the claim answers: the raw bytes, in memory, then nothing left waiting.
    const claimed = await workerPool.query<{ body: Buffer }>('SELECT * FROM ludy_finance.marketplace_hook_claim(100)');
    expect(claimed.rows.some((r) => Buffer.from(r.body).includes(CANARY))).toBe(true);
    expect(await withAdmin(async (c) => (await c.query('SELECT 1 FROM ludy_finance.marketplace_hook_notice')).rows)).toEqual([]);
  });
});
