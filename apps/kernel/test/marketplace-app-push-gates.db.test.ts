// SPDX-License-Identifier: AGPL-3.0-only
// #5550 L3 (follow-up of the app-level marketplace push, #5491 slice 4): the Finance and the tenant gates of `ludy_finance.marketplace_app_push_put`, at runtime, on BOTH of its passes, on a real PostgreSQL 17.
// Pass 1 turns a connection's KEY hook into an app hook (it moves the generation, drops the pushes that waited for the old key); pass 2 makes the app hook and stores the push. Each pass has its own join with the same
// gates (an active channel, an active tenant, Finance on), so a gate that is missing from one pass is a hole the other pass does not cover: a push would touch an org that has Finance switched off, or one that is
// offboarding or closed. The inactive channel on pass 1 is tested in marketplace-app-push.db.test.ts; the Finance and tenant gates were covered only by reading the SQL and by the public-definers invariant entry.
// Here, for each gate (Finance switched off, tenant offboarding, tenant closed) and for each pass: a push for a seller whose connection is gated changes NOTHING (answers 0, the hook, its generation, its key and the
// pushes waiting on it stay exactly as they were, no hook is made), another org of the same seller that is not gated is still reached, and with the gate lifted the same push is stored.
// Own file: it does not touch marketplace-app-push.db.test.ts. The schema has no 'suspended' tenant status: the tenant states that are not 'active' are 'offboarding' and 'closed', both tried.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
// Ludy's own Lazada app (the deployment's): a connection of it has this public id, kept in the clear beside the seller.
const APP_KEY = '900001';
const HEADER = 'b'.repeat(64);
const BODY = Buffer.from('{"seller_id":"gate","note":"app-push-gates-canary"}');

interface Gate {
  name: string;
  // The statements that switch the gate off and back on for one org (run by the superuser, as staff).
  off: string;
  on: string;
  // Offboarding an org is audited by a deferred constraint trigger (tenant_offboarding_requires_audit) that has no exemption for a superuser: it wants the owner's `kernel.org.offboard` audit row of the same transaction. The
  // tests only need the state, so, as the other tests that set 'offboarding' do, the update runs in a transaction with triggers off (session_replication_role = replica).
  replica?: boolean;
}
const GATES: readonly Gate[] = [
  { name: 'Finance switched off', off: "UPDATE ludy_kernel.tenant SET apps_off = '{finance}' WHERE org_id = $1", on: "UPDATE ludy_kernel.tenant SET apps_off = '{}' WHERE org_id = $1" },
  { name: 'tenant offboarding', off: "UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1", on: "UPDATE ludy_kernel.tenant SET status = 'active' WHERE org_id = $1", replica: true },
  { name: 'tenant closed', off: "UPDATE ludy_kernel.tenant SET status = 'closed' WHERE org_id = $1", on: "UPDATE ludy_kernel.tenant SET status = 'active' WHERE org_id = $1" },
];

suite('Marketplace app-level push: the Finance and tenant gates on both passes (#5550 L3)', () => {
  const dbName = `ludy_test_marketplace_app_push_gates_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let ownerId = '';
  // One org per role in the tests; each has one partner connection of the deployment's Lazada app.
  const org = { pass1: '', pass2: '', other: '' };
  const conn = { pass1: '', pass2: '', other: '' };
  const KEY = 'gate-test-key-hash-seed';

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const rows = <T extends pg.QueryResultRow = Record<string, unknown>>(text: string, values: unknown[] = []) => admin(async (client) => (await client.query<T>(text, values)).rows);

  // Switches a gate off or on for one org (the superuser; see `Gate.replica`).
  const setGate = (gate: Gate, orgId: string, open: boolean) =>
    admin(async (client) => {
      if (!gate.replica) {
        await client.query(open ? gate.on : gate.off, [orgId]);
        return;
      }
      await client.query('BEGIN');
      try {
        await client.query('SET LOCAL session_replication_role = replica');
        await client.query(open ? gate.on : gate.off, [orgId]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    });

  // The push, through the API login: how many connections it was stored for.
  const put = async (seller: string, dedupe: string) => {
    const result = await appPool.query<{ n: number }>('SELECT ludy_finance.marketplace_app_push_put($1, $2, $3, $4, $5, $6, $7) AS n', ['lazada', APP_KEY, seller, sha(dedupe), HEADER, BODY, null]);
    return result.rows[0]?.n;
  };
  const sellerOf = (orgId: string) => rows<{ seller_ref: string }>('SELECT seller_ref FROM ludy_finance.marketplace_connection WHERE org_id = $1', [orgId]).then((r) => String(r[0]?.seller_ref));
  const setSeller = (orgId: string, seller: string) => rows('UPDATE ludy_finance.marketplace_connection SET seller_ref = $2 WHERE org_id = $1', [orgId, seller]);

  // The connection's hook and what waits on it, as the database holds them.
  const hookOf = (orgId: string) =>
    rows<{ id: string; kind: string; key_sha256: string | null; generation: number; rotated_at: string | null; stopped_at: string | null }>(
      'SELECT id, kind, key_sha256, generation, rotated_at::text AS rotated_at, stopped_at::text AS stopped_at FROM ludy_finance.marketplace_hook WHERE org_id = $1 ORDER BY id',
      [orgId],
    );
  const noticesOf = (orgId: string) => rows<{ dedupe_key: string }>('SELECT dedupe_key FROM ludy_finance.marketplace_hook_notice WHERE org_id = $1 ORDER BY dedupe_key', [orgId]).then((r) => r.map((x) => x.dedupe_key));
  // Back to a known state: no hook, nothing waiting; and, for the pass 1 org, a KEY hook with one push waiting on it (so a conversion would be seen: it drops what waited).
  const reset = async (orgId: string, connectionId: string, withKeyHook: boolean, keyHash: string) => {
    await rows('DELETE FROM ludy_finance.marketplace_hook_notice WHERE org_id = $1', [orgId]);
    await rows('DELETE FROM ludy_finance.marketplace_hook WHERE org_id = $1', [orgId]);
    if (!withKeyHook) return;
    const hook = await rows<{ id: string }>('INSERT INTO ludy_finance.marketplace_hook (org_id, marketplace_connection_id, key_sha256) VALUES ($1, $2, $3) RETURNING id', [orgId, connectionId, keyHash]);
    await rows('INSERT INTO ludy_finance.marketplace_hook_notice (org_id, hook_id, dedupe_key, authorization_header, body) VALUES ($1, $2, $3, $4, $5)', [orgId, hook[0]?.id, sha('waiting-on-the-key-hook'), HEADER, BODY]);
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw' });
    const login = new URL(adminUrl);
    login.username = 'ludy_app';
    login.password = 'test-app-pw';
    appPool = createPool({ connectionString: login.toString(), max: 4 });
    const appDb = createDb(appPool);
    const runtime = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries] });
    ownerId = await upsertIdentity(appDb, { issuer: 'test', subject: `app-push-gates-${randomUUID()}`, email: 'app-push-gates@example.test', name: null });
    // Three orgs of the same layout; each seller is its own, so one push reaches one org unless a test makes two share a seller.
    for (const [key, name, seller] of [
      ['pass1', 'Công ty cổng lượt một', 'gate-pass1'],
      ['pass2', 'Công ty cổng lượt hai', 'gate-pass2'],
      ['other', 'Công ty cổng khác', 'gate-other'],
    ] as const) {
      org[key] = (await createOrg(runtime, { type: 'user', userId: ownerId, aal: 'aal1' }, name)).orgId;
      const channelId = randomUUID();
      conn[key] = randomUUID();
      await rows("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'marketplace_lazada', $3, 'Sàn cổng', $4)", [org[key], channelId, `acct-${randomUUID().slice(0, 8)}`, ownerId]);
      await rows("INSERT INTO ludy_finance.marketplace_connection (org_id, id, channel_connection_id, provider, platform, app_key, seller_ref) VALUES ($1, $2, $3, 'marketplace_lazada', 'lazada', $4, $5)", [org[key], conn[key], channelId, APP_KEY, seller]);
    }
  }, 180_000);

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  for (const gate of GATES) {
    it(`pass 1: a push does not convert the key hook of a connection while the gate "${gate.name}" is closed, and converts it once it is open`, async () => {
      const keyHash = sha(`${KEY}-${gate.name}`);
      await reset(org.pass1, conn.pass1, true, keyHash);
      const seller = await sellerOf(org.pass1);
      const before = await hookOf(org.pass1);
      expect(before).toHaveLength(1);
      expect(before[0]).toMatchObject({ kind: 'key', key_sha256: keyHash, rotated_at: null, stopped_at: null });
      const waiting = await noticesOf(org.pass1);
      expect(waiting).toEqual([sha('waiting-on-the-key-hook')]);

      await setGate(gate, org.pass1, false);
      try {
        // Closed: nothing stored, the hook is the very same row (kind, key, generation, rotation time) and what waited on its key is still there.
        expect(await put(seller, `${gate.name}-closed`)).toBe(0);
        expect(await hookOf(org.pass1)).toEqual(before);
        expect(await noticesOf(org.pass1)).toEqual(waiting);
      } finally {
        // A failed assertion must not leave the gate closed for the tests that follow.
        await setGate(gate, org.pass1, true);
      }

      // Open again: the same seller's push now converts the hook (no key, a new generation, the old pushes gone) and is stored once.
      expect(await put(seller, `${gate.name}-open`)).toBe(1);
      const after = await hookOf(org.pass1);
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({ id: before[0]?.id, kind: 'app', key_sha256: null });
      // The generation moved (the rotate guard) and the rotation time is set: it was converted, not made anew.
      expect(Number(after[0]?.generation)).toBeGreaterThan(Number(before[0]?.generation));
      expect(after[0]?.rotated_at).not.toBeNull();
      expect(await noticesOf(org.pass1)).toEqual([sha(`${gate.name}-open`)]);
    });

    it(`pass 2: a push does not make an app hook or store anything for a connection while the gate "${gate.name}" is closed, and does once it is open`, async () => {
      await reset(org.pass2, conn.pass2, false, '');
      const seller = await sellerOf(org.pass2);
      expect(await hookOf(org.pass2)).toEqual([]);

      await setGate(gate, org.pass2, false);
      try {
        expect(await put(seller, `${gate.name}-pass2-closed`)).toBe(0);
        expect(await hookOf(org.pass2)).toEqual([]);
        expect(await noticesOf(org.pass2)).toEqual([]);
      } finally {
        await setGate(gate, org.pass2, true);
      }

      expect(await put(seller, `${gate.name}-pass2-open`)).toBe(1);
      const made = await hookOf(org.pass2);
      expect(made).toHaveLength(1);
      expect(made[0]).toMatchObject({ kind: 'app', key_sha256: null });
      expect(await noticesOf(org.pass2)).toEqual([sha(`${gate.name}-pass2-open`)]);
    });
  }

  it('reaches an org that is not gated even when other orgs of the same seller are gated: a gated org with a key hook (pass 1) and one with an app hook already (pass 2) are untouched, the open one is stored', async () => {
    const shared = 'gate-shared';
    const keyHash = sha(`${KEY}-shared`);
    // Gated org 1 has a KEY hook (what pass 1 would convert); gated org 2 has an APP hook already (what pass 2 would store into); the open org has no hook (pass 2 would make it). All three share the seller.
    await reset(org.pass1, conn.pass1, true, keyHash);
    await reset(org.pass2, conn.pass2, false, '');
    await rows("INSERT INTO ludy_finance.marketplace_hook (org_id, marketplace_connection_id, kind) VALUES ($1, $2, 'app')", [org.pass2, conn.pass2]);
    await reset(org.other, conn.other, false, '');
    const originalSellers = { pass1: await sellerOf(org.pass1), pass2: await sellerOf(org.pass2), other: await sellerOf(org.other) };
    await setSeller(org.pass1, shared);
    await setSeller(org.pass2, shared);
    await setSeller(org.other, shared);
    try {
      const keyHook = await hookOf(org.pass1);
      const keyWaiting = await noticesOf(org.pass1);
      const appHook = await hookOf(org.pass2);
      expect(appHook).toHaveLength(1);
      expect(appHook[0]).toMatchObject({ kind: 'app', key_sha256: null });
      for (const gate of GATES) {
        await setGate(gate, org.pass1, false);
        await setGate(gate, org.pass2, false);
        try {
          // One connection reached: the open org's. The gated orgs' hooks and what waits on them are exactly as they were.
          expect(await put(shared, `shared-${gate.name}`), gate.name).toBe(1);
          expect(await hookOf(org.pass1), gate.name).toEqual(keyHook);
          expect(await noticesOf(org.pass1), gate.name).toEqual(keyWaiting);
          expect(await hookOf(org.pass2), gate.name).toEqual(appHook);
          expect(await noticesOf(org.pass2), gate.name).toEqual([]);
          const reached = await hookOf(org.other);
          expect(reached, gate.name).toHaveLength(1);
          expect(reached[0], gate.name).toMatchObject({ kind: 'app', key_sha256: null });
          expect(await noticesOf(org.other), gate.name).toContain(sha(`shared-${gate.name}`));
        } finally {
          await setGate(gate, org.pass1, true);
          await setGate(gate, org.pass2, true);
        }
      }
    } finally {
      await setSeller(org.pass1, originalSellers.pass1);
      await setSeller(org.pass2, originalSellers.pass2);
      await setSeller(org.other, originalSellers.other);
    }
  });
});
