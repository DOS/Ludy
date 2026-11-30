// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7, #5550 L1, follow-up of #5491 slice 4): an app hook can be reached by NO key. marketplace-app-push.db.test.ts (the invariant file of the slice) says "no key lookup finds it" but asks for
// a hash that could never have matched anything, so it proves nothing about an app hook. This file asks it properly, with a positive control each time so a lookup that is simply broken cannot pass:
//   1. a key that WAS a key hook's key finds that hook while it is a key hook, and finds nothing once a push has turned it into an app hook (pass 1 of marketplace_app_push_put: kind 'app', key_sha256 NULL), neither by
//      the lookup nor by the key put (which answers 'gone' and stores nothing);
//   2. no key and no spelling of a key (NULL, empty, not a hash) matches an app hook, and the key put refuses a NULL key instead of matching an app hook's NULL key;
//   3. when the owner sets a new key the hook is a key hook again: the NEW key finds it and the OLD key still does not;
//   4. no hook of kind 'app' holds a key hash and every hook of kind 'key' holds one (the CHECK, both ways, seen from the data).
// The existing invariant file stays as it is. Self-contained under apps/kernel/test/invariant/ (AGENTS.md Protected paths).
// The fixture's connection has partner_app = false (the column's default) on purpose: test 3 calls marketplace_hook_set on it, and the guard that #5550 L5 (#5570) adds to that function refuses a partner connection, so a
// partner_app = true fixture would break test 3 once that guard lands. What is under test here is the hook's key, not who the connection belongs to.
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
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const BODY = Buffer.from('{"seller_id":"1000100","note":"invariant-app-hook-no-key"}');
const HEADER = 'c'.repeat(64);
const SELLER = '1000100';
const APP_KEY = '900001';
// The key the connection's address had before a push made its hook an app hook.
const OLD_KEY = sha('the-old-key-of-the-key-hook');
const NEW_KEY = sha('the-new-key-the-owner-sets-later');

suite('an app hook of the marketplace push has no key that reaches it (#5550 L1)', () => {
  const dbName = `ludy_test_mkt_app_hook_nokey_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let appDb: Db;
  let ownerId = '';
  let orgId = '';
  let connectionId = '';
  let hookId = '';

  async function withAdmin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds, { canonicalizeCatalog: false });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  // What a key lookup finds: the hooks of that key (a key that matches nothing finds no row).
  const lookup = async (key: string | null) => (await appPool.query<{ hook_id: string; standing: string }>("SELECT hook_id, standing FROM ludy_finance.marketplace_hook_lookup('lazada', $1)", [key])).rows;
  const putNotice = async (key: string, dedupe: string) =>
    String((await appPool.query<{ put: string }>('SELECT ludy_finance.marketplace_hook_put_notice($1::uuid, $2, $3, $4, $5, NULL) AS put', [hookId, key, dedupe, HEADER, BODY])).rows[0]?.put);
  const appPut = async (dedupe: string) =>
    (await appPool.query<{ n: number }>("SELECT ludy_finance.marketplace_app_push_put('lazada', $1, $2, $3, $4, $5, NULL) AS n", [APP_KEY, SELLER, dedupe, HEADER, BODY])).rows[0]?.n;
  const noticeCount = () => withAdmin(async (c) => Number((await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.marketplace_hook_notice WHERE hook_id = $1', [hookId])).rows[0]?.n));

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
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw' }, dbIds);
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    appPool = createDbPool({ connectionString: url.toString(), max: 4 }, dbIds, { canonicalizeCatalog: false });
    appDb = createDb(appPool);
    const apiRuntime = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries] });
    ownerId = await upsertIdentity(appDb, { issuer: 'test', subject: `mkt-app-hook-nokey-${randomUUID()}`, email: 'mkt-app-hook-nokey@example.test', name: null });
    orgId = (await createOrg(apiRuntime, { type: 'user', userId: ownerId, aal: 'aal1' }, 'Công ty invariant móc không khóa')).orgId;
    const channelId = randomUUID();
    connectionId = randomUUID();
    await withAdmin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'marketplace_lazada', $3, 'Sàn invariant', $4)", [orgId, channelId, `acct-${randomUUID().slice(0, 8)}`, ownerId]);
      await c.query("INSERT INTO ludy_finance.marketplace_connection (org_id, id, channel_connection_id, provider, platform, app_key, seller_ref) VALUES ($1, $2, $3, 'marketplace_lazada', 'lazada', $4, $5)", [orgId, connectionId, channelId, APP_KEY, SELLER]);
      // The connection's address as it was before the deployment's app: a KEY hook with the hash of OLD_KEY.
      hookId = String((await c.query<{ id: string }>('INSERT INTO ludy_finance.marketplace_hook (org_id, marketplace_connection_id, key_sha256) VALUES ($1, $2, $3) RETURNING id', [orgId, connectionId, OLD_KEY])).rows[0]?.id);
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('finds a key hook by its key, and by that same key no longer once a push has turned the hook into an app hook', async () => {
    // Positive control: while it is a key hook, its own key finds it (so the lookup works), and another key does not.
    expect(await lookup(OLD_KEY)).toEqual([{ hook_id: hookId, standing: 'ok' }]);
    expect(await lookup(sha('some other key'))).toEqual([]);
    // The key put stores into it with its own key (control for the 'gone' below).
    expect(await putNotice(OLD_KEY, sha('before-the-conversion'))).toBe('accepted');
    expect(await noticeCount()).toBe(1);

    // A push for the app makes it an app hook (pass 1): the key is gone and so is what waited for it.
    expect(await appPut(sha('the-push-that-converts'))).toBe(1);
    const hook = await withAdmin(async (c) => (await c.query<{ id: string; kind: string; key_sha256: string | null }>('SELECT id, kind, key_sha256 FROM ludy_finance.marketplace_hook WHERE marketplace_connection_id = $1', [connectionId])).rows);
    expect(hook).toEqual([{ id: hookId, kind: 'app', key_sha256: null }]);

    // The key that WAS its key finds nothing now, and the key put with it stores nothing.
    expect(await lookup(OLD_KEY)).toEqual([]);
    const waiting = await noticeCount();
    expect(await putNotice(OLD_KEY, sha('after-the-conversion'))).toBe('gone');
    expect(await noticeCount()).toBe(waiting);
  });

  it('is reached by no key at all: not a key it never had, not the hook\'s own id, not NULL, not an empty or malformed key; and the key put refuses a NULL key instead of matching its NULL key', async () => {
    const candidates: Array<string | null> = [sha('anything'), sha(hookId), sha(connectionId), sha(orgId), OLD_KEY, NEW_KEY, '0'.repeat(64), 'f'.repeat(64), '', ' ', 'not-a-hash', null];
    for (const key of candidates) expect(await lookup(key), String(key)).toEqual([]);
    // A NULL key must not match the app hook's NULL key: the key put refuses it as invalid (22P02) and stores nothing, rather than answering 'accepted'.
    const waiting = await noticeCount();
    await expect(appPool.query('SELECT ludy_finance.marketplace_hook_put_notice($1::uuid, NULL, $2, $3, $4, NULL)', [hookId, sha('null-key'), HEADER, BODY])).rejects.toMatchObject({ code: '22P02' });
    for (const key of [sha('anything'), '0'.repeat(64)]) expect(await putNotice(key, sha(`wrong-key-${key.slice(0, 4)}`)), key).toBe('gone');
    expect(await noticeCount()).toBe(waiting);
  });

  it('sets a new key for the owner and then the NEW key finds the hook while the OLD key still does not (rolled back)', async () => {
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(ownerId, orgId)]);
      const set = await client.query<{ set: boolean }>('SELECT ludy_finance.marketplace_hook_set($1::uuid, $2) AS set', [connectionId, NEW_KEY]);
      // The connection already had a hook (the app hook), so it is not new: it became a key hook with the new key (the table itself is definer-only, so the proof is the lookup below: the new key finds it).
      expect(set.rows[0]?.set).toBe(false);
      const found = await client.query<{ hook_id: string; standing: string }>("SELECT hook_id, standing FROM ludy_finance.marketplace_hook_lookup('lazada', $1)", [NEW_KEY]);
      expect(found.rows).toEqual([{ hook_id: hookId, standing: 'ok' }]);
      const old = await client.query("SELECT hook_id FROM ludy_finance.marketplace_hook_lookup('lazada', $1)", [OLD_KEY]);
      expect(old.rows).toEqual([]);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    // Rolled back: it is an app hook again, with no key.
    expect(await lookup(NEW_KEY)).toEqual([]);
  });

  it('keeps the key and the kind together in the data: no app hook holds a key hash and no key hook is without one', async () => {
    await withAdmin(async (c) => {
      const mixed = await c.query<{ kind: string; n: string }>("SELECT kind, count(*)::text AS n FROM ludy_finance.marketplace_hook WHERE (kind = 'app' AND key_sha256 IS NOT NULL) OR (kind = 'key' AND key_sha256 IS NULL) GROUP BY kind");
      expect(mixed.rows).toEqual([]);
      // There is at least one app hook in this database, so the line above looked at something.
      const apps = await c.query<{ n: string }>("SELECT count(*)::text AS n FROM ludy_finance.marketplace_hook WHERE kind = 'app'");
      expect(Number(apps.rows[0]?.n)).toBeGreaterThan(0);
      // The CHECK itself, not only its effect: even the superuser cannot give an app hook a key (23514), so removing the CHECK fails here on its own.
      await expect(c.query("UPDATE ludy_finance.marketplace_hook SET key_sha256 = $1 WHERE id = $2 AND kind = 'app'", [sha('a-key-for-an-app-hook'), hookId])).rejects.toMatchObject({ code: '23514' });
      expect(await c.query("SELECT 1 FROM ludy_finance.marketplace_hook WHERE id = $1 AND kind = 'app' AND key_sha256 IS NULL", [hookId]).then((r) => r.rowCount)).toBe(1);
    });
  });
});
