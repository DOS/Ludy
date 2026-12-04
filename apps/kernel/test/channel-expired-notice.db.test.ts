// SPDX-License-Identifier: AGPL-3.0-only
// Characterization of who is told when a channel connection expires (#2524, the design of the "connection needs you" notice). Today the kernel's
// handler of `kernel.channel.expired` (packages/kernel/src/notifications.ts) writes a notice only for an ad provider; a bank feed connection (`bank_*`)
// and a marketplace connection (`marketplace_*`) emit the same event and nobody is told. This test states that as it is, so the later slice that
// tells them changes the expectation of one case on purpose and the diff shows what moved. It changes no behaviour.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('who is told when a channel connection expires, as it is today (#2524)', () => {
  const dbName = `ludy_test_channel_expired_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerPool: pg.Pool;
  // The worker's runtime (the ludy_worker login): only it enters an org's system context.
  let worker: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const system = { type: 'system' as const, component: 'test' };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(name: string) {
    return upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@expired.test`, name: null });
  }

  // An org with an owner, an admin, a member and a viewer: the owner and the admin are who an expiry tells.
  async function org() {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const roles = { admin: await person('admin'), member: await person('member'), viewer: await person('viewer') };
    const role = { admin: 'admin', member: 'member', viewer: 'viewer' } as const;
    await admin(async (c) => {
      for (const [key, id] of Object.entries(roles)) {
        await c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, id, role[key as keyof typeof role]]);
      }
    });
    return { orgId, owner, ...roles };
  }

  async function connection(orgId: string, owner: string, provider: string) {
    const id = randomUUID();
    await admin((c) =>
      c.query(
        'INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, $3, $4, $5, $6)',
        [orgId, id, provider, `acct-${id.slice(0, 8)}`, 'Kết nối thử', owner],
      ),
    );
    return id;
  }

  // Expires the connection as the worker does, then runs the kernel's dispatch of the event it emitted. Returns the event and the count of notices the dispatch reports (`sent`).
  async function expire(orgId: string, connectionId: string) {
    await worker.execute('kernel.channel.mark_expired', { connectionId, reason: 'token_revoked' }, { actor: system, orgId });
    const events = await admin(
      async (c) =>
        (await c.query<{ id: string; payload: { connection_id: string; provider: string; reason: string } }>(
          `SELECT id, payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'kernel.channel.expired' AND payload->>'connection_id' = $2`,
          [orgId, connectionId],
        )).rows,
    );
    expect(events).toHaveLength(1);
    const event = events[0] as { id: string; payload: { connection_id: string; provider: string; reason: string } };
    const done = await worker.execute<{ sent: number }>('kernel.notification.dispatch', { eventId: event.id }, { actor: system, orgId });
    return { event, sent: done.sent };
  }

  const noticesOf = (orgId: string, connectionId: string) =>
    admin(
      async (c) =>
        (await c.query<{ user_id: string; detail: Record<string, string> }>(
          `SELECT user_id, detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'kernel.channel_expired' AND subject_id = $2 ORDER BY user_id`,
          [orgId, connectionId],
        )).rows,
    );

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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    const registry = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
    const asWorker = new URL(adminUrl);
    asWorker.username = 'ludy_worker';
    asWorker.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: asWorker.toString(), max: 2 });
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);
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

  it('tells the owner and the admin, once, when an ad connection expires (the case that is built)', async () => {
    const o = await org();
    const id = await connection(o.orgId, o.owner, 'meta_ads');
    const { sent } = await expire(o.orgId, id);
    expect(sent).toBe(2);
    const told = await noticesOf(o.orgId, id);
    expect(told.map((n) => n.user_id).sort()).toEqual([o.owner, o.admin].sort());
    expect(told.map((n) => n.user_id)).not.toContain(o.member);
    expect(told.map((n) => n.user_id)).not.toContain(o.viewer);
    // By the platform's id only: no name and no account.
    expect(told).toHaveLength(2);
    for (const notice of told) expect(notice.detail).toEqual({ provider: 'meta_ads' });
  });

  it.each(['bank_sepay', 'bank_tingee', 'bank_sandbox', 'marketplace_lazada', 'marketplace_tiktok_shop', 'marketplace_shopee'])(
    'emits the expiry event for %s with its provider and tells nobody (what the #2524 design changes)',
    async (provider) => {
      const o = await org();
      const id = await connection(o.orgId, o.owner, provider);
      const { event, sent } = await expire(o.orgId, id);
      // The event a later slice can listen to is already there, with the provider and the reason.
      expect(event.payload).toEqual({ connection_id: id, provider, reason: 'token_revoked' });
      // And today no member is told: no notice is written for the connection, whatever the member's role.
      expect(sent).toBe(0);
      expect(await noticesOf(o.orgId, id)).toEqual([]);
    },
  );
});
