// SPDX-License-Identifier: AGPL-3.0-only
// Who a finance.connection_attention notice goes to besides the owners and admins (#6549, #2524): the accountants of the legal entities the connection feeds. An accountant role
// is finance.chief_accountant, finance.accountant (org-wide) or finance.entity_chief_accountant, external_accountant (one entity per assignment); never finance.viewer, never a base-role
// viewer who holds no permission, never twice, and a member limited to other entities is not told. The notice an accountant gets says to tell the owner or an admin (`audience`).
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
const KIND = 'finance.connection_attention';

suite('who keeps the books is told when a bank feed connection expires (#6549)', () => {
  const dbName = `ludy_test_conn_attention_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerPool: pg.Pool;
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

  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@attention.test`, name: null });

  // An org with three legal entities (its default, A and B) and members who hold each kind of role.
  async function org() {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const people = {
      admin: await person('admin'),
      adminAccountant: await person('admin-accountant'),
      member: await person('member'),
      viewer: await person('viewer'),
      chief: await person('chief'),
      accountant: await person('accountant'),
      extA: await person('ext-a'),
      extB: await person('ext-b'),
      extDefault: await person('ext-default'),
      finViewer: await person('fin-viewer'),
      demoted: await person('demoted'),
      mutedChief: await person('muted-chief'),
      viewerAccountant: await person('viewer-accountant'),
    };
    const base: Record<keyof typeof people, 'admin' | 'member' | 'viewer'> = {
      admin: 'admin',
      adminAccountant: 'admin',
      member: 'member',
      viewer: 'viewer',
      chief: 'member',
      accountant: 'member',
      // An outside accountant is often read-only: a viewer may hold external_accountant.
      extA: 'viewer',
      extB: 'member',
      extDefault: 'member',
      finViewer: 'member',
      demoted: 'member',
      mutedChief: 'member',
      viewerAccountant: 'viewer',
    };
    const entities = await admin(async (c) => {
      for (const [key, id] of Object.entries(people)) {
        await c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, id, base[key as keyof typeof people]]);
      }
      const main = (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string;
      const add = async (name: string) =>
        (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, $2, 'branch', $3) RETURNING id`, [orgId, name, owner])).rows[0]?.id as string;
      const a = await add('Chi nhánh A');
      const b = await add('Chi nhánh B');
      const grant = (userId: string, roleKey: string, entity: string | null) =>
        c.query('INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, $3, $4, $5)', [orgId, userId, roleKey, entity, owner]);
      await grant(people.adminAccountant, 'finance.accountant', null);
      await grant(people.chief, 'finance.chief_accountant', null);
      await grant(people.accountant, 'finance.accountant', null);
      await grant(people.extA, 'external_accountant', a);
      await grant(people.extB, 'external_accountant', b);
      await grant(people.extDefault, 'external_accountant', main);
      await grant(people.finViewer, 'finance.viewer', null);
      await grant(people.mutedChief, 'finance.chief_accountant', null);
      await grant(people.viewerAccountant, 'finance.accountant', null);
      // Made chief accountant, then demoted to viewer: the assignment stays, and a viewer holds no permission.
      await grant(people.demoted, 'finance.chief_accountant', null);
      await c.query(`UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2`, [orgId, people.demoted]);
      await c.query('INSERT INTO ludy_kernel.notification_mute (org_id, user_id, kind) VALUES ($1, $2, $3)', [orgId, people.mutedChief, KIND]);
      return { main, a, b };
    });
    return { orgId, owner, ...people, entities };
  }

  // A bank feed connection with an account mapped for each of `accountEntities`.
  async function connection(o: Awaited<ReturnType<typeof org>>, accountEntities: readonly string[], lastPullOutcome: string | null = null) {
    const id = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'bank_sepay', $3, 'Kết nối thử', $4)`,
        [o.orgId, id, `acct-${id.slice(0, 8)}`, o.owner],
      );
      for (const [i, entity] of accountEntities.entries()) {
        await c.query(
          `INSERT INTO ludy_finance.bank_feed_account (org_id, channel_connection_id, external_account_id, bank_account, legal_entity_id, last_pull_outcome, last_pull_outcome_at)
           VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $6::text IS NULL THEN NULL ELSE pg_catalog.now() END)`,
          [o.orgId, id, `EXT-${i}`, `112${i + 1}`, entity, lastPullOutcome],
        );
      }
    });
    return id;
  }

  // An e-invoice provider connection of one legal entity (#6557): the entity is the one the connection issues for.
  async function einvoiceConnection(o: Awaited<ReturnType<typeof org>>, entity: string) {
    const id = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'einvoice_misa', $3, 'Kết nối hóa đơn', $4)`,
        [o.orgId, id, `inv-${id.slice(0, 8)}`, o.owner],
      );
      await c.query(`INSERT INTO ludy_finance.einvoice_connection (org_id, legal_entity_id, channel_connection_id, provider, seller_tax_code) VALUES ($1, $2, $3, 'einvoice_misa', '0312345678')`, [o.orgId, entity, id]);
    });
    return id;
  }

  // A MISA accounting connection of one legal entity (#6694): the entity is the one its vouchers are pushed for.
  async function misaConnection(o: Awaited<ReturnType<typeof org>>, entity: string, provider: 'accounting_misa_amis' | 'accounting_misa_asp') {
    const id = randomUUID();
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, $3, $4, 'Kết nối MISA', $5)`, [o.orgId, id, provider, `misa-${id.slice(0, 8)}`, o.owner]);
      await c.query(`INSERT INTO ludy_finance.misa_amis_connection (org_id, legal_entity_id, channel_connection_id, product) VALUES ($1, $2, $3, $4)`, [o.orgId, entity, id, provider === 'accounting_misa_asp' ? 'asp' : 'amis']);
    });
    return id;
  }

  // Expires the connection as the worker does, then runs finance's dispatch of the event it emitted, twice. Returns how many notices each run wrote.
  async function expire(orgId: string, connectionId: string, reason = 'token_revoked') {
    await worker.execute('kernel.channel.mark_expired', { connectionId, reason }, { actor: system, orgId });
    const events = await admin(
      async (c) => (await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'kernel.channel.expired' AND payload->>'connection_id' = $2`, [orgId, connectionId])).rows,
    );
    expect(events).toHaveLength(1);
    const eventId = (events[0] as { id: string }).id;
    const first = (await worker.execute<{ sent: number }>('finance.notification.dispatch', { eventId }, { actor: system, orgId })).sent;
    const again = (await worker.execute<{ sent: number }>('finance.notification.dispatch', { eventId }, { actor: system, orgId })).sent;
    return { first, again };
  }

  const notices = (orgId: string, connectionId: string) =>
    admin(
      async (c) =>
        (await c.query<{ user_id: string; legal_entity_id: string; detail: Record<string, string> }>(
          `SELECT user_id, legal_entity_id, detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = $3 AND subject_id = $2 ORDER BY user_id`,
          [orgId, connectionId, KIND],
        )).rows,
    );
  const ids = (rows: readonly { user_id: string }[]) => rows.map((r) => r.user_id).sort();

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

  it('tells the owners and admins and the accountants of the entity the feed is for, once each, and the accountants are told to ask the owner or an admin', async () => {
    const o = await org();
    const id = await connection(o, [o.entities.a]);
    const { first, again } = await expire(o.orgId, id);
    const told = await notices(o.orgId, id);
    // Owners and admins (an admin who is also an accountant once, as an admin), the org-wide accountants, and the external accountant of entity A.
    expect(ids(told)).toEqual([o.owner, o.admin, o.adminAccountant, o.chief, o.accountant, o.extA, o.viewerAccountant].sort());
    expect(first).toBe(7);
    expect(again).toBe(0);
    for (const n of told) {
      const manager = [o.owner, o.admin, o.adminAccountant].includes(n.user_id);
      // The owner's or admin's notice is unchanged; an accountant's carries the audience marker and nothing else new.
      expect(n.detail, n.user_id).toEqual(manager ? { provider: 'bank_sepay', reason: 'expired' } : { provider: 'bank_sepay', reason: 'expired', audience: 'accountant' });
    }
    // An accountant's notice belongs to the entity the feed is for, so a member limited to it sees it.
    expect(told.find((n) => n.user_id === o.extA)?.legal_entity_id).toBe(o.entities.a);
  });

  it('does not tell finance.viewer, a demoted viewer, a muted member, a plain member or viewer, or the accountant of another entity', async () => {
    const o = await org();
    const id = await connection(o, [o.entities.a]);
    await expire(o.orgId, id);
    const told = ids(await notices(o.orgId, id));
    for (const left of [o.finViewer, o.demoted, o.mutedChief, o.member, o.viewer, o.extB, o.extDefault]) expect(told, left).not.toContain(left);
  });

  it('tells the accountant of each entity the connection feeds, a member of two of them once, and nobody of an entity it does not feed', async () => {
    const o = await org();
    const id = await connection(o, [o.entities.a, o.entities.b]);
    const { first, again } = await expire(o.orgId, id);
    const told = await notices(o.orgId, id);
    expect(ids(told)).toEqual([o.owner, o.admin, o.adminAccountant, o.chief, o.accountant, o.extA, o.extB, o.viewerAccountant].sort());
    expect(first).toBe(8);
    expect(again).toBe(0);
    expect(told.find((n) => n.user_id === o.extA)?.legal_entity_id).toBe(o.entities.a);
    expect(told.find((n) => n.user_id === o.extB)?.legal_entity_id).toBe(o.entities.b);
    expect(ids(told)).not.toContain(o.extDefault);
  });

  it('tells only the org-wide accountants when no account is mapped yet, because the entity is not known', async () => {
    const o = await org();
    const id = await connection(o, []);
    await expire(o.orgId, id);
    const told = await notices(o.orgId, id);
    expect(ids(told)).toEqual([o.owner, o.admin, o.adminAccountant, o.chief, o.accountant, o.viewerAccountant].sort());
    expect(ids(told)).not.toContain(o.extA);
    expect(ids(told)).not.toContain(o.extDefault);
  });

  it('tells the same people, per entity, when a bank feed stops (the finance.bank_feed.stopped path), once per trouble', async () => {
    const o = await org();
    const id = await connection(o, [o.entities.a], 'credentials');
    // The event finance.bank_feed.record_outcome emits when an account turns from fine to bad: ids and the closed kind only.
    const eventId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(`INSERT INTO ludy_kernel.outbox_event (org_id, type, payload) VALUES ($1, 'finance.bank_feed.stopped', $2) RETURNING id`, [
            o.orgId,
            JSON.stringify({ connectionId: id, provider: 'bank_sepay', kind: 'credentials' }),
          ])
        ).rows[0]?.id as string,
    );
    const dispatch = async () => (await worker.execute<{ sent: number }>('finance.notification.dispatch', { eventId }, { actor: system, orgId: o.orgId })).sent;
    expect(await dispatch()).toBe(7);
    expect(await dispatch()).toBe(0);
    const told = await notices(o.orgId, id);
    expect(ids(told)).toEqual([o.owner, o.admin, o.adminAccountant, o.chief, o.accountant, o.extA, o.viewerAccountant].sort());
    for (const left of [o.finViewer, o.demoted, o.mutedChief, o.member, o.viewer, o.extB, o.extDefault]) expect(ids(told), left).not.toContain(left);
    for (const n of told) {
      const manager = [o.owner, o.admin, o.adminAccountant].includes(n.user_id);
      expect(n.detail, n.user_id).toEqual(manager ? { provider: 'bank_sepay', reason: 'credentials' } : { provider: 'bank_sepay', reason: 'credentials', audience: 'accountant' });
    }
    expect(told.find((n) => n.user_id === o.extA)?.legal_entity_id).toBe(o.entities.a);
  });

  it('tells the accountants of the entity an e-invoice provider connection issues for, and not the accountant of another entity', async () => {
    const o = await org();
    const id = await einvoiceConnection(o, o.entities.a);
    const { first, again } = await expire(o.orgId, id);
    const told = await notices(o.orgId, id);
    expect(ids(told)).toEqual([o.owner, o.admin, o.adminAccountant, o.chief, o.accountant, o.extA, o.viewerAccountant].sort());
    expect(first).toBe(7);
    expect(again).toBe(0);
    for (const left of [o.finViewer, o.demoted, o.mutedChief, o.member, o.viewer, o.extB, o.extDefault]) expect(ids(told), left).not.toContain(left);
    for (const n of told) {
      const manager = [o.owner, o.admin, o.adminAccountant].includes(n.user_id);
      expect(n.detail, n.user_id).toEqual(manager ? { provider: 'einvoice_misa', reason: 'expired' } : { provider: 'einvoice_misa', reason: 'expired', audience: 'accountant' });
    }
    expect(told.find((n) => n.user_id === o.extA)?.legal_entity_id).toBe(o.entities.a);
  });
  it.each([
    ['accounting_misa_amis', 'token_revoked', 'expired'],
    ['accounting_misa_asp', 'token_revoked', 'expired'],
    ['accounting_misa_amis', 'owner_left', 'owner_left'],
    ['accounting_misa_asp', 'owner_left', 'owner_left'],
  ] as const)('tells the owners, the admins and the accountants of the entity a %s connection pushes for, once each, for the reason %s (notice word %s)', async (provider, reason, word) => {
    const o = await org();
    const id = await misaConnection(o, o.entities.a, provider);
    const { first, again } = await expire(o.orgId, id, reason);
    const told = await notices(o.orgId, id);
    expect(ids(told)).toEqual([o.owner, o.admin, o.adminAccountant, o.chief, o.accountant, o.extA, o.viewerAccountant].sort());
    expect(first).toBe(7);
    expect(again).toBe(0);
    for (const left of [o.finViewer, o.demoted, o.mutedChief, o.member, o.viewer, o.extB, o.extDefault]) expect(ids(told), left).not.toContain(left);
    for (const n of told) {
      const manager = [o.owner, o.admin, o.adminAccountant].includes(n.user_id);
      expect(n.detail, n.user_id).toEqual(manager ? { provider, reason: word } : { provider, reason: word, audience: 'accountant' });
    }
    expect(told.find((n) => n.user_id === o.extA)?.legal_entity_id).toBe(o.entities.a);
  });
});
