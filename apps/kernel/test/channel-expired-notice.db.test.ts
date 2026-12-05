// SPDX-License-Identifier: AGPL-3.0-only
// Who is told when a channel connection expires (#2524, the "connection needs you" notice). The kernel's handler of `kernel.channel.expired`
// (packages/kernel/src/notifications.ts) writes a notice only for an ad provider, and still does: that is pinned here. A bank feed connection (`bank_*`)
// emits the same event and, since #6549 (slice 1 of the notice), finance's own dispatch tells the owners and admins (kind `finance.connection_attention`,
// reached in production from the worker's bank feed cleanup of the event). This is a DELIBERATE change of the case this test was first written for, which
// said nobody was told. An e-invoice provider connection (`einvoice_*`) is told the same way since #6557 (slice 2): its credential refused or the member who connected it gone, with a
// closed reason word, reached in production from the worker's own route for that provider. A MISA accounting connection (`accounting_misa_amis`, `accounting_misa_asp`) is told the same way since #6694, with the plain reason `expired`. A marketplace connection (`marketplace_*`) is still told by nobody: it is a later slice, after a real marketplace connection exists (#2522).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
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
  async function expire(orgId: string, connectionId: string, reason = 'token_revoked') {
    await worker.execute('kernel.channel.mark_expired', { connectionId, reason }, { actor: system, orgId });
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

  // Finance's dispatch of the same event, as the worker's bank feed cleanup runs it (#6549). Returns how many notices it reports.
  async function financeDispatch(orgId: string, eventId: string) {
    return (await worker.execute<{ sent: number }>('finance.notification.dispatch', { eventId }, { actor: system, orgId })).sent;
  }

  const noticesOf = (orgId: string, connectionId: string, kind = 'kernel.channel_expired') =>
    admin(
      async (c) =>
        (await c.query<{ user_id: string; detail: Record<string, string> }>(
          `SELECT user_id, detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = $3 AND subject_id = $2 ORDER BY user_id`,
          [orgId, connectionId, kind],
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
    const registry = { commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries] };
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

  it.each(['bank_sepay', 'bank_tingee', 'bank_sandbox'])(
    'tells the owner and the admin once that the %s feed expired, with the provider and no name (slice 1 of #2524, a deliberate change)',
    async (provider) => {
      const o = await org();
      const id = await connection(o.orgId, o.owner, provider);
      const { event, sent } = await expire(o.orgId, id);
      expect(event.payload).toEqual({ connection_id: id, provider, reason: 'token_revoked' });
      // The kernel's own dispatch is unchanged: it tells ad providers only, so it tells nobody here and writes no `kernel.channel_expired` notice.
      expect(sent).toBe(0);
      expect(await noticesOf(o.orgId, id)).toEqual([]);
      // Finance's dispatch tells the owner and the admin, not the member or the viewer, and writes each notice once however often the event is handled.
      expect(await financeDispatch(o.orgId, event.id)).toBe(2);
      expect(await financeDispatch(o.orgId, event.id)).toBe(0);
      const told = await noticesOf(o.orgId, id, 'finance.connection_attention');
      expect(told.map((n) => n.user_id).sort()).toEqual([o.owner, o.admin].sort());
      expect(told.map((n) => n.user_id)).not.toContain(o.member);
      expect(told.map((n) => n.user_id)).not.toContain(o.viewer);
      // The platform's id and a closed reason word only: no name, no account number, no token.
      expect(told).toHaveLength(2);
      for (const notice of told) expect(notice.detail).toEqual({ provider, reason: 'expired' });
    },
  );

  it('tells nobody about a bank feed that was connected again before the notice was written', async () => {
    const o = await org();
    const id = await connection(o.orgId, o.owner, 'bank_sepay');
    const { event } = await expire(o.orgId, id);
    await admin((c) => c.query(`UPDATE ludy_kernel.channel_connection SET status = 'active' WHERE org_id = $1 AND id = $2`, [o.orgId, id]));
    expect(await financeDispatch(o.orgId, event.id)).toBe(0);
    expect(await noticesOf(o.orgId, id, 'finance.connection_attention')).toEqual([]);
  });

  it.each([
    ['einvoice_misa', 'credentials_refused', 'credentials_refused'],
    ['einvoice_misa', 'owner_left', 'owner_left'],
    ['einvoice_sandbox', 'credentials_refused', 'credentials_refused'],
    // Any other reason text is the plain word: the notice never carries the job's own text.
    ['einvoice_misa', 'something the provider said about a person', 'expired'],
  ])(
    'tells the owner and the admin once that the %s connection expired for %j, with the provider and the closed word %j (slice 2 of #2524)',
    async (provider, reason, word) => {
      const o = await org();
      const id = await connection(o.orgId, o.owner, provider);
      const { event, sent } = await expire(o.orgId, id, reason);
      // The event carries the connection, the provider and a reason text (the outbox keeps only a short, safe form of a free text, so it is not compared word for word here); the notice below carries the closed word.
      expect(event.payload).toMatchObject({ connection_id: id, provider });
      // The kernel's own dispatch tells ad providers only; finance's dispatch, reached from the worker's own route for an e-invoice provider, tells the owner and the admin once.
      expect(sent).toBe(0);
      expect(await financeDispatch(o.orgId, event.id)).toBe(2);
      expect(await financeDispatch(o.orgId, event.id)).toBe(0);
      const told = await noticesOf(o.orgId, id, 'finance.connection_attention');
      expect(told.map((n) => n.user_id).sort()).toEqual([o.owner, o.admin].sort());
      expect(told.map((n) => n.user_id)).not.toContain(o.member);
      expect(told.map((n) => n.user_id)).not.toContain(o.viewer);
      // The provider id and a closed word only: no tax code, no credential, no provider text.
      expect(told).toHaveLength(2);
      for (const notice of told) expect(notice.detail).toEqual({ provider, reason: word });
    },
  );

  it('tells nobody about an e-invoice connection that was connected again before the notice was written, or about an adapter this build does not know', async () => {
    const o = await org();
    const id = await connection(o.orgId, o.owner, 'einvoice_misa');
    const { event } = await expire(o.orgId, id, 'credentials_refused');
    await admin((c) => c.query(`UPDATE ludy_kernel.channel_connection SET status = 'active' WHERE org_id = $1 AND id = $2`, [o.orgId, id]));
    expect(await financeDispatch(o.orgId, event.id)).toBe(0);
    const unknown = await connection(o.orgId, o.owner, 'einvoice_other');
    const { event: unknownEvent } = await expire(o.orgId, unknown, 'credentials_refused');
    expect(await financeDispatch(o.orgId, unknownEvent.id)).toBe(0);
    expect(await noticesOf(o.orgId, id, 'finance.connection_attention')).toEqual([]);
    expect(await noticesOf(o.orgId, unknown, 'finance.connection_attention')).toEqual([]);
  });

  it.each(['accounting_misa_amis', 'accounting_misa_asp'])('tells the owner and the admin, once, when a %s connection expires (#6694), and nobody else; the kernel handler stays silent', async (provider) => {
    const o = await org();
    const id = await connection(o.orgId, o.owner, provider);
    // The member who connected it left, the only way a MISA connection expires today: the event carries that reason and so does the notice (#6700).
    const { event, sent } = await expire(o.orgId, id, 'owner_left');
    expect(event.payload).toEqual({ connection_id: id, provider, reason: 'owner_left' });
    // The kernel's own dispatch tells ad providers only; finance's tells the owner and the admin.
    expect(sent).toBe(0);
    expect(await financeDispatch(o.orgId, event.id)).toBe(2);
    expect(await financeDispatch(o.orgId, event.id)).toBe(0);
    const told = await noticesOf(o.orgId, id, 'finance.connection_attention');
    expect(told.map((n) => n.user_id).sort()).toEqual([o.owner, o.admin].sort());
    for (const n of told) expect(n.detail).toEqual({ provider, reason: 'owner_left' });
    expect(await noticesOf(o.orgId, id)).toEqual([]);
  });

  it('keeps only the closed reason word in the notice of a MISA connection: an unknown reason, or free text, reads as the plain expired (#6700)', async () => {
    const o = await org();
    for (const reason of ['token_revoked', 'credentials_refused', 'Lý do tự do của job: không đưa vào thông báo']) {
      const id = await connection(o.orgId, o.owner, 'accounting_misa_asp');
      const { event } = await expire(o.orgId, id, reason);
      expect(await financeDispatch(o.orgId, event.id)).toBe(2);
      for (const n of await noticesOf(o.orgId, id, 'finance.connection_attention')) expect(n.detail, reason).toEqual({ provider: 'accounting_misa_asp', reason: 'expired' });
    }
  });

  it('tells nobody about a MISA connection that was connected again before the notice was written, or about another accounting integration', async () => {
    const o = await org();
    const id = await connection(o.orgId, o.owner, 'accounting_misa_amis');
    const { event } = await expire(o.orgId, id, 'owner_left');
    await admin((c) => c.query(`UPDATE ludy_kernel.channel_connection SET status = 'active' WHERE org_id = $1 AND id = $2`, [o.orgId, id]));
    expect(await financeDispatch(o.orgId, event.id)).toBe(0);
    // Only the two MISA ids are accepted: no other `accounting_` provider is told.
    const other = await connection(o.orgId, o.owner, 'accounting_other');
    const { event: otherEvent } = await expire(o.orgId, other, 'owner_left');
    expect(await financeDispatch(o.orgId, otherEvent.id)).toBe(0);
    expect(await noticesOf(o.orgId, id, 'finance.connection_attention')).toEqual([]);
    expect(await noticesOf(o.orgId, other, 'finance.connection_attention')).toEqual([]);
  });

  it.each(['marketplace_lazada', 'marketplace_tiktok_shop', 'marketplace_shopee'])(
    'emits the expiry event for %s with its provider and still tells nobody (a later slice, after #2522)',
    async (provider) => {
      const o = await org();
      const id = await connection(o.orgId, o.owner, provider);
      const { event, sent } = await expire(o.orgId, id);
      expect(event.payload).toEqual({ connection_id: id, provider, reason: 'token_revoked' });
      // Neither the kernel's dispatch nor finance's writes a notice for a marketplace connection yet.
      expect(sent).toBe(0);
      expect(await financeDispatch(o.orgId, event.id)).toBe(0);
      expect(await noticesOf(o.orgId, id)).toEqual([]);
      expect(await noticesOf(o.orgId, id, 'finance.connection_attention')).toEqual([]);
    },
  );
});
