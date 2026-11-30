// SPDX-License-Identifier: AGPL-3.0-only
// What the org sets for its payment reminders (#2488, slice 3) on PostgreSQL 17: the terms default to 30 days and the weekly item to off, the owner or an admin sets
// both, a customer's own terms and pause are set by any member who may send reminders (a viewer reads and never writes), the settings sit on the kept party of a
// duplicate group, bad numbers and dates are refused before the database sees them, each change is audited with ids and numbers only, another org's party is not
// found, and a removed party takes its row with it. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { CUSTOMER_COLLECTION_MAX, type CustomerCollectionList } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface Setting {
  termsDays: number;
  weeklyItem: boolean;
}
interface Customer {
  partyId: string;
  termsDays: number | null;
  effectiveTermsDays: number;
  pausedUntil: string | null;
}

const daysFromNow = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

suite('payment reminder settings (#2488)', () => {
  const dbName = `ludy_test_collection_settings_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const identity = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@company.test`, name: null });
  type Org = { orgId: string; owner: string; admin: string; member: string; viewer: string };
  async function org(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Cài Đặt ${randomUUID().slice(0, 6)}`);
    const [adminUser, member, viewer] = await Promise.all([identity('admin'), identity('member'), identity('viewer')]);
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')", [orgId, adminUser, member, viewer]),
    );
    return { orgId, owner, admin: adminUser, member, viewer };
  }
  const execute = <T>(o: Org, name: string, input: unknown, user = o.owner) => rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });
  const query = <T>(o: Org, name: string, input: unknown, user = o.owner) => rt.query<T>(name, input, { actor: asUser(user), orgId: o.orgId });
  const customer = async (o: Org, name: string) => (await execute<{ partyId: string }>(o, 'kernel.party.create', { kind: 'organization', name })).partyId;
  const auditOf = (o: Org, command: string) =>
    admin(async (c) => (await c.query<{ detail: Record<string, unknown> }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = $2 AND outcome = 'ok' ORDER BY occurred_at`, [o.orgId, command])).rows.map((r) => r.detail));
  const auditTargetsOf = (o: Org, command: string) =>
    admin(async (c) => (await c.query<{ target_type: string | null; target_id: string | null; detail: Record<string, unknown> }>(`SELECT target_type, target_id, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = $2 AND outcome = 'ok' ORDER BY occurred_at`, [o.orgId, command])).rows);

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
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('defaults to 30 days and no weekly item, with no row made by reading', async () => {
    const o = await org();
    expect(await query<Setting>(o, 'finance.collection_setting.get', {}, o.viewer)).toEqual({ termsDays: 30, weeklyItem: false });
    const rows = await admin(async (c) => (await c.query('SELECT 1 FROM ludy_finance.collection_setting WHERE org_id = $1', [o.orgId])).rowCount);
    expect(rows).toBe(0);
  });

  it('is set by an owner or an admin, read by everyone, and refused to a member and a viewer', async () => {
    const o = await org();
    expect(await execute<Setting>(o, 'finance.collection_setting.set', { termsDays: 45, weeklyItem: true })).toEqual({ termsDays: 45, weeklyItem: true });
    expect(await execute<Setting>(o, 'finance.collection_setting.set', { termsDays: 15, weeklyItem: true }, o.admin)).toEqual({ termsDays: 15, weeklyItem: true });
    for (const user of [o.owner, o.admin, o.member, o.viewer]) expect(await query<Setting>(o, 'finance.collection_setting.get', {}, user)).toEqual({ termsDays: 15, weeklyItem: true });
    await expect(execute(o, 'finance.collection_setting.set', { termsDays: 10, weeklyItem: false }, o.member)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(execute(o, 'finance.collection_setting.set', { termsDays: 10, weeklyItem: false }, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // One row, whoever wrote it.
    const rows = await admin(async (c) => (await c.query('SELECT terms_days, weekly_item, set_by FROM ludy_finance.collection_setting WHERE org_id = $1', [o.orgId])).rows);
    expect(rows).toEqual([{ terms_days: 15, weekly_item: true, set_by: o.admin }]);
    // Each change is audited with the numbers and the switch.
    expect(await auditOf(o, 'finance.collection_setting.set')).toMatchObject([
      { termsDays: 45, previousTermsDays: 30, weeklyItem: true, previousWeeklyItem: false },
      { termsDays: 15, previousTermsDays: 45, weeklyItem: true, previousWeeklyItem: true },
    ]);
  });

  it('refuses terms outside 1 to 365 days, and keeps the previous settings', async () => {
    const o = await org();
    await execute(o, 'finance.collection_setting.set', { termsDays: 20, weeklyItem: false });
    for (const termsDays of [0, 366, 1.5, -3]) await expect(execute(o, 'finance.collection_setting.set', { termsDays, weeklyItem: false })).rejects.toMatchObject({ code: 'VALIDATION' });
    expect((await query<Setting>(o, 'finance.collection_setting.get', {})).termsDays).toBe(20);
  });

  it('keeps a customer\'s own terms and pause, with the terms that apply to it', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Khách Hàng Một');
    expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: p }, o.viewer)).toEqual({ partyId: p, termsDays: null, effectiveTermsDays: 30, pausedUntil: null });
    await execute(o, 'finance.collection_setting.set', { termsDays: 60, weeklyItem: false });
    const until = daysFromNow(30);
    expect(await execute<Customer>(o, 'finance.customer_collection.set', { partyId: p, termsDays: null, pausedUntil: until }, o.member)).toEqual({ partyId: p, termsDays: null, effectiveTermsDays: 60, pausedUntil: until });
    expect(await execute<Customer>(o, 'finance.customer_collection.set', { partyId: p, termsDays: 14, pausedUntil: null }, o.admin)).toEqual({ partyId: p, termsDays: 14, effectiveTermsDays: 14, pausedUntil: null });
    expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: p }, o.viewer)).toMatchObject({ termsDays: 14, pausedUntil: null });
    await expect(execute(o, 'finance.customer_collection.set', { partyId: p, termsDays: 7, pausedUntil: null }, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const rows = await admin(async (c) => (await c.query('SELECT party_id, terms_days, paused_until::text AS paused_until FROM ludy_finance.customer_collection WHERE org_id = $1', [o.orgId])).rows);
    expect(rows).toEqual([{ party_id: p, terms_days: 14, paused_until: null }]);
    const audit = await auditOf(o, 'finance.customer_collection.set');
    expect(audit).toMatchObject([
      { partyId: p, termsDays: null, pausedUntil: until, previousTermsDays: null, previousPausedUntil: null, changed: true },
      { partyId: p, termsDays: 14, pausedUntil: null, previousPausedUntil: until, changed: true },
    ]);
    expect(JSON.stringify(audit)).not.toContain('Khách Hàng Một');
  });

  it('makes no row for a customer with nothing to keep, and clears a pause with a row left', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Khách Hàng Hai');
    await execute(o, 'finance.customer_collection.set', { partyId: p, termsDays: null, pausedUntil: null });
    expect(await admin(async (c) => (await c.query('SELECT 1 FROM ludy_finance.customer_collection WHERE org_id = $1', [o.orgId])).rowCount)).toBe(0);
    await execute(o, 'finance.customer_collection.set', { partyId: p, termsDays: null, pausedUntil: daysFromNow(5) });
    await execute(o, 'finance.customer_collection.set', { partyId: p, termsDays: null, pausedUntil: null });
    expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: p })).toMatchObject({ termsDays: null, pausedUntil: null });
    expect(await admin(async (c) => (await c.query('SELECT 1 FROM ludy_finance.customer_collection WHERE org_id = $1', [o.orgId])).rowCount)).toBe(1);
  });

  it('refuses a pause that is not a date or runs past two years, and terms outside the range', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Khách Hàng Ba');
    // A string that is no date at all is the contract's; a well-formed one that is no day (or too early for the database) is the command's.
    await expect(execute(o, 'finance.customer_collection.set', { partyId: p, termsDays: null, pausedUntil: 'tomorrow' })).rejects.toMatchObject({ code: 'VALIDATION' });
    for (const pausedUntil of ['2026-02-30', '2026-13-01', '0000-01-01', '1999-12-31']) {
      await expect(execute(o, 'finance.customer_collection.set', { partyId: p, termsDays: null, pausedUntil }), pausedUntil).rejects.toMatchObject({ code: 'PAUSE_DATE_INVALID' });
    }
    await expect(execute(o, 'finance.customer_collection.set', { partyId: p, termsDays: null, pausedUntil: daysFromNow(800) })).rejects.toMatchObject({ code: 'PAUSE_TOO_LONG' });
    await expect(execute(o, 'finance.customer_collection.set', { partyId: p, termsDays: 0, pausedUntil: null })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(execute(o, 'finance.customer_collection.set', { partyId: p, termsDays: 400, pausedUntil: null })).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(await admin(async (c) => (await c.query('SELECT 1 FROM ludy_finance.customer_collection WHERE org_id = $1', [o.orgId])).rowCount)).toBe(0);
  });

  it('sits on the kept party of a duplicate group, whichever party is named, and points audit target and facts at kept', async () => {
    const o = await org();
    const kept = await customer(o, 'Công ty Giữ Lại');
    const dup = await customer(o, 'Công ty Trùng');
    await admin((c) => c.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [o.orgId, dup, kept]));
    expect(await execute<Customer>(o, 'finance.customer_collection.set', { partyId: dup, termsDays: 21, pausedUntil: null })).toMatchObject({ partyId: kept, termsDays: 21 });
    // Repeating the same values through the duplicate name takes the unchanged branch; audit target_id must still name kept.
    expect(await execute<Customer>(o, 'finance.customer_collection.set', { partyId: dup, termsDays: 21, pausedUntil: null })).toMatchObject({ partyId: kept, termsDays: 21 });
    expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: kept })).toMatchObject({ partyId: kept, termsDays: 21 });
    expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: dup })).toMatchObject({ partyId: kept, termsDays: 21 });
    expect(await admin(async (c) => (await c.query('SELECT party_id FROM ludy_finance.customer_collection WHERE org_id = $1', [o.orgId])).rows)).toEqual([{ party_id: kept }]);
    const audits = await auditTargetsOf(o, 'finance.customer_collection.set');
    expect(audits).toMatchObject([
      { target_type: 'finance.customer_collection', target_id: kept, detail: { partyId: kept, termsDays: 21, changed: true } },
      { target_type: 'finance.customer_collection', target_id: kept, detail: { partyId: kept, termsDays: 21, changed: false } },
    ]);
    expect(JSON.stringify(audits)).not.toContain('Giữ Lại');
    expect(JSON.stringify(audits)).not.toContain('Trùng');
  });

  // The runtime refuses a role before the database is asked; these go straight to SQL as ludy_app, in the context of each role's user, so the row policies and the
  // column grants of the migration are what answers.
  it('holds the row policies and the grants in SQL: a member and a viewer write nothing of the org\'s, a viewer nothing of a customer\'s, nobody deletes, no key changes', async () => {
    const o = await org();
    const fresh = await org();
    const p = await customer(o, 'Công ty Chính Sách');
    const other = await customer(o, 'Công ty Chính Sách Hai');
    await execute(o, 'finance.collection_setting.set', { termsDays: 30, weeklyItem: false }, o.owner);
    await execute(o, 'finance.customer_collection.set', { partyId: p, termsDays: 20, pausedUntil: null });
    async function inContext<T>(who: string, fn: (c: pg.PoolClient) => Promise<T>, orgId = o.orgId): Promise<T> {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await enterUser(c, who, orgId);
        return await fn(c);
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        c.release();
      }
    }
    // A refused statement aborts its transaction: each one has a context of its own.
    const refused = (who: string, sqlText: string, params: unknown[], message: string, orgId = o.orgId) =>
      inContext(who, (c) => expect(c.query(sqlText, params)).rejects.toMatchObject({ code: '42501', message: expect.stringContaining(message) }), orgId);
    const changed = (who: string, sqlText: string, params: unknown[], orgId = o.orgId) =>
      inContext(who, async (c) => (await c.query(sqlText, params)).rowCount, orgId);

    // The org's settings: an owner and an admin insert and update (with set_by bound to themselves or NULL), cannot spoof another user's set_by, and a member and a viewer change none and insert none.
    for (const who of [o.owner, o.admin]) {
      expect(await changed(who, 'UPDATE ludy_finance.collection_setting SET terms_days = 31, set_by = $2 WHERE org_id = $1', [o.orgId, who]), who).toBe(1);
      expect(await changed(who, 'UPDATE ludy_finance.collection_setting SET terms_days = 32, set_by = NULL WHERE org_id = $1', [o.orgId]), who).toBe(1);
    }
    // set_by remains o.owner from setup above (every changed() call rolls back), so o.admin's UPDATE without set_by fails RLS WITH CHECK.
    await refused(o.admin, 'UPDATE ludy_finance.collection_setting SET terms_days = 31 WHERE org_id = $1', [o.orgId], 'row-level security');
    await refused(o.owner, 'UPDATE ludy_finance.collection_setting SET terms_days = 31, set_by = $2 WHERE org_id = $1', [o.orgId, o.admin], 'row-level security');
    await refused(o.admin, 'UPDATE ludy_finance.collection_setting SET terms_days = 31, set_by = $2 WHERE org_id = $1', [o.orgId, o.owner], 'row-level security');
    await refused(o.owner, 'UPDATE ludy_finance.collection_setting SET terms_days = 31, set_by = $2 WHERE org_id = $1', [o.orgId, o.member], 'row-level security');
    for (const who of [fresh.owner, fresh.admin]) {
      expect(await changed(who, 'INSERT INTO ludy_finance.collection_setting (org_id) VALUES ($1)', [fresh.orgId], fresh.orgId), who).toBe(1);
      expect(await changed(who, 'INSERT INTO ludy_finance.collection_setting (org_id, set_by) VALUES ($1, $2)', [fresh.orgId, who], fresh.orgId), who).toBe(1);
    }
    await refused(fresh.owner, 'INSERT INTO ludy_finance.collection_setting (org_id, set_by) VALUES ($1, $2)', [fresh.orgId, fresh.admin], 'row-level security', fresh.orgId);
    await refused(fresh.admin, 'INSERT INTO ludy_finance.collection_setting (org_id, set_by) VALUES ($1, $2)', [fresh.orgId, fresh.owner], 'row-level security', fresh.orgId);
    await refused(fresh.owner, 'INSERT INTO ludy_finance.collection_setting (org_id, set_by) VALUES ($1, $2)', [fresh.orgId, fresh.member], 'row-level security', fresh.orgId);
    for (const who of [o.member, o.viewer]) {
      expect(await changed(who, 'UPDATE ludy_finance.collection_setting SET terms_days = 9 WHERE org_id = $1', [o.orgId]), who).toBe(0);
      expect(await changed(who, 'UPDATE ludy_finance.collection_setting SET terms_days = 9, set_by = $2 WHERE org_id = $1', [o.orgId, who]), who).toBe(0);
      await refused(who, 'INSERT INTO ludy_finance.collection_setting (org_id) VALUES ($1)', [o.orgId], 'row-level security');
      await refused(who, 'INSERT INTO ludy_finance.collection_setting (org_id, set_by) VALUES ($1, $2)', [o.orgId, who], 'row-level security');
    }
    // A customer's: a member and an owner insert and update (with set_by bound to themselves or NULL), cannot spoof another user's set_by, and a viewer does neither.
    expect(await changed(o.member, 'UPDATE ludy_finance.customer_collection SET terms_days = 21, set_by = $3 WHERE org_id = $1 AND party_id = $2', [o.orgId, p, o.member])).toBe(1);
    expect(await changed(o.member, 'UPDATE ludy_finance.customer_collection SET terms_days = 22, set_by = NULL WHERE org_id = $1 AND party_id = $2', [o.orgId, p])).toBe(1);
    expect(await changed(o.member, 'INSERT INTO ludy_finance.customer_collection (org_id, party_id, terms_days) VALUES ($1, $2, 45)', [o.orgId, other])).toBe(1);
    expect(await changed(o.member, 'INSERT INTO ludy_finance.customer_collection (org_id, party_id, terms_days, set_by) VALUES ($1, $2, 45, $3)', [o.orgId, other, o.member])).toBe(1);
    await refused(o.member, 'UPDATE ludy_finance.customer_collection SET terms_days = 21 WHERE org_id = $1 AND party_id = $2', [o.orgId, p], 'row-level security');
    await refused(o.member, 'UPDATE ludy_finance.customer_collection SET terms_days = 21, set_by = $3 WHERE org_id = $1 AND party_id = $2', [o.orgId, p, o.owner], 'row-level security');
    await refused(o.member, 'INSERT INTO ludy_finance.customer_collection (org_id, party_id, terms_days, set_by) VALUES ($1, $2, 45, $3)', [o.orgId, other, o.owner], 'row-level security');
    await refused(o.owner, 'UPDATE ludy_finance.customer_collection SET terms_days = 21, set_by = $3 WHERE org_id = $1 AND party_id = $2', [o.orgId, p, o.member], 'row-level security');
    await refused(o.owner, 'INSERT INTO ludy_finance.customer_collection (org_id, party_id, terms_days, set_by) VALUES ($1, $2, 45, $3)', [o.orgId, other, o.member], 'row-level security');
    expect(await changed(o.viewer, 'UPDATE ludy_finance.customer_collection SET terms_days = 9 WHERE org_id = $1 AND party_id = $2', [o.orgId, p])).toBe(0);
    await refused(o.viewer, 'INSERT INTO ludy_finance.customer_collection (org_id, party_id, terms_days) VALUES ($1, $2, 9)', [o.orgId, other], 'row-level security');
    // Nobody deletes, whatever the role: there is no DELETE grant.
    for (const who of [o.owner, o.admin, o.member, o.viewer]) {
      await refused(who, 'DELETE FROM ludy_finance.collection_setting WHERE org_id = $1', [o.orgId], 'permission denied');
      await refused(who, 'DELETE FROM ludy_finance.customer_collection WHERE org_id = $1', [o.orgId], 'permission denied');
    }
    // No key changes: only the value columns, who set them and when are granted.
    await refused(o.owner, 'UPDATE ludy_finance.customer_collection SET party_id = $2 WHERE org_id = $1 AND party_id = $3', [o.orgId, other, p], 'permission denied');
    await refused(o.owner, 'UPDATE ludy_finance.customer_collection SET org_id = org_id WHERE org_id = $1', [o.orgId], 'permission denied');
    await refused(o.owner, 'UPDATE ludy_finance.collection_setting SET org_id = org_id WHERE org_id = $1', [o.orgId], 'permission denied');
    // Another org's owner cannot even enter this org's context, so none of it is reached.
    const b = await org();
    await expect(inContext(b.owner, async (c) => c.query('SELECT 1 FROM ludy_finance.collection_setting'))).rejects.toMatchObject({ message: 'NOT_A_MEMBER' });
  });

  it('refuses a legal-entity-scoped member from changing collection or customer collection settings in commands and SQL, while keeping reads open (#2496)', async () => {
    const o = await org();
    const scoped = await identity('scoped');
    await admin(async (c) => {
      const branch = (await c.query<{ id: string }>("INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id", [o.orgId, o.owner])).rows[0]?.id as string;
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [o.orgId, scoped]);
      await c.query("INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)", [o.orgId, scoped, branch, o.owner]);
    });
    const p = await customer(o, 'Công ty Phạm Vi Pháp Nhân');
    const other = await customer(o, 'Công ty Phạm Vi Hai');
    await execute(o, 'finance.collection_setting.set', { termsDays: 45, weeklyItem: false });
    await execute(o, 'finance.customer_collection.set', { partyId: p, termsDays: 42, pausedUntil: null });

    expect(await query<Setting>(o, 'finance.collection_setting.get', {}, scoped)).toEqual({ termsDays: 45, weeklyItem: false });
    expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: p }, scoped)).toMatchObject({ partyId: p, termsDays: 42 });
    const listed = await query<CustomerCollectionList>(o, 'finance.customer_collection.list', {}, scoped);
    expect(listed.customers.some((c) => c.partyId === p)).toBe(true);

    await expect(execute(o, 'finance.collection_setting.set', { termsDays: 15, weeklyItem: false }, scoped)).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(execute(o, 'finance.customer_collection.set', { partyId: p, termsDays: 15, pausedUntil: null }, scoped)).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await enterUser(client, scoped, o.orgId);
      const updatedSetting = await client.query('UPDATE ludy_finance.collection_setting SET terms_days = 15, set_by = $2 WHERE org_id = $1', [o.orgId, scoped]);
      expect(updatedSetting.rowCount).toBe(0);
      await client.query('SAVEPOINT before_scoped_setting_insert');
      await expect(
        client.query('INSERT INTO ludy_finance.collection_setting (org_id, terms_days, set_by) VALUES ($1, 15, $2)', [o.orgId, scoped]),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('row-level security') });
      await client.query('ROLLBACK TO SAVEPOINT before_scoped_setting_insert');
      const updated = await client.query('UPDATE ludy_finance.customer_collection SET terms_days = 15, set_by = $3 WHERE org_id = $1 AND party_id = $2', [o.orgId, p, scoped]);
      expect(updated.rowCount).toBe(0);
      await expect(
        client.query('INSERT INTO ludy_finance.customer_collection (org_id, party_id, terms_days, set_by) VALUES ($1, $2, 15, $3)', [o.orgId, other, scoped]),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('row-level security') });
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  it('does not find another org\'s party, and keeps each org\'s settings apart', async () => {
    const a = await org();
    const b = await org();
    const p = await customer(a, 'Công ty Của A');
    await expect(query(b, 'finance.customer_collection.get', { partyId: p })).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND' });
    await expect(execute(b, 'finance.customer_collection.set', { partyId: p, termsDays: 9, pausedUntil: null })).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND' });
    await execute(a, 'finance.collection_setting.set', { termsDays: 90, weeklyItem: true });
    expect(await query<Setting>(b, 'finance.collection_setting.get', {})).toEqual({ termsDays: 30, weeklyItem: false });
  });

  it('goes with the party that is removed (the purge of an org lists both tables: org-purge-coverage.test.ts)', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Bị Xóa');
    await execute(o, 'finance.customer_collection.set', { partyId: p, termsDays: 10, pausedUntil: null });
    await execute(o, 'finance.collection_setting.set', { termsDays: 40, weeklyItem: true });
    await admin((c) => c.query('DELETE FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [o.orgId, p]));
    expect(await admin(async (c) => (await c.query('SELECT 1 FROM ludy_finance.customer_collection WHERE org_id = $1', [o.orgId])).rowCount)).toBe(0);
    expect(await admin(async (c) => (await c.query('SELECT 1 FROM ludy_finance.collection_setting WHERE org_id = $1', [o.orgId])).rowCount)).toBe(1);
  });

  it('reads the settings a party held before it was merged, writes only on the kept party, audits "changed" only when something changed, and serializes two writers', async () => {
    const o = await org();
    const kept = await customer(o, 'Công ty Giữ Lại Ba');
    const dup = await customer(o, 'Công ty Trùng Ba');
    const until = daysFromNow(15);
    await execute(o, 'finance.customer_collection.set', { partyId: dup, termsDays: 40, pausedUntil: until });
    await admin((c) => c.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [o.orgId, dup, kept]));
    // The row stayed on the duplicate; the group still shows it, from either party.
    for (const who of [kept, dup]) expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: who })).toEqual({ partyId: kept, termsDays: 40, effectiveTermsDays: 40, pausedUntil: until });
    // A set through the duplicate writes the kept party's row, which then wins.
    await execute(o, 'finance.customer_collection.set', { partyId: dup, termsDays: 10, pausedUntil: null });
    expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: kept })).toMatchObject({ termsDays: 10, pausedUntil: null });
    // The same values again change nothing: audited as unchanged, and the row keeps who set it and when.
    const before = await admin(async (c) => (await c.query('SELECT updated_at::text AS at FROM ludy_finance.customer_collection WHERE org_id = $1 AND party_id = $2', [o.orgId, kept])).rows[0]);
    await execute(o, 'finance.customer_collection.set', { partyId: kept, termsDays: 10, pausedUntil: null }, o.member);
    expect(await admin(async (c) => (await c.query('SELECT updated_at::text AS at, set_by FROM ludy_finance.customer_collection WHERE org_id = $1 AND party_id = $2', [o.orgId, kept])).rows[0])).toMatchObject({ at: before?.at, set_by: o.owner });
    const audit = await auditOf(o, 'finance.customer_collection.set');
    expect(audit.map((a) => a.changed)).toEqual([true, true, false]);
    // Two writers at once: each audit row names what the other left (one chain, never two writers reading the same old value).
    const fresh = await customer(o, 'Công ty Hai Người Ghi');
    await Promise.all([
      execute(o, 'finance.customer_collection.set', { partyId: fresh, termsDays: 11, pausedUntil: null }),
      execute(o, 'finance.customer_collection.set', { partyId: fresh, termsDays: 12, pausedUntil: null }, o.admin),
    ]);
    const chain = (await auditOf(o, 'finance.customer_collection.set')).filter((a) => a.partyId === fresh);
    expect(chain).toHaveLength(2);
    // (The audit rows are stamped when each transaction starts, not in the order the lock let them write: find the first writer by its previous value.)
    const first = chain.find((a) => a.previousTermsDays === null);
    const second = chain.find((a) => a !== first);
    expect(first).toBeDefined();
    expect(second?.previousTermsDays).toBe(first?.termsDays);
    await Promise.all([
      execute(o, 'finance.collection_setting.set', { termsDays: 21, weeklyItem: false }),
      execute(o, 'finance.collection_setting.set', { termsDays: 22, weeklyItem: false }, o.admin),
    ]);
    const orgChain = await auditOf(o, 'finance.collection_setting.set');
    const firstOrg = orgChain.find((a) => a.previousTermsDays === 30);
    expect(firstOrg).toBeDefined();
    expect(orgChain.find((a) => a !== firstOrg)?.previousTermsDays).toBe(firstOrg?.termsDays);
  });

  it('answers the same terms for a merged group whose kept party has no row: the lowest party id wins a tie', async () => {
    const o = await org();
    const kept = await customer(o, 'Công ty Giữ Lại Bốn');
    const one = await customer(o, 'Công ty Trùng Bốn A');
    const two = await customer(o, 'Công ty Trùng Bốn B');
    await execute(o, 'finance.customer_collection.set', { partyId: one, termsDays: 20, pausedUntil: null });
    await execute(o, 'finance.customer_collection.set', { partyId: two, termsDays: 40, pausedUntil: null });
    for (const dup of [one, two]) await admin((c) => c.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [o.orgId, dup, kept]));
    const expected = one < two ? 20 : 40;
    for (let i = 0; i < 3; i++) expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: kept })).toMatchObject({ partyId: kept, termsDays: expected });
    // A pause set on a duplicate is not hidden by a row of the kept party that holds only terms; the latest pause of the group stands.
    const keptTwo = await customer(o, 'Công ty Giữ Lại Sáu');
    const dupTwo = await customer(o, 'Công ty Trùng Sáu');
    const pause = daysFromNow(20);
    await execute(o, 'finance.customer_collection.set', { partyId: keptTwo, termsDays: 45 });
    await execute(o, 'finance.customer_collection.set', { partyId: dupTwo, pausedUntil: pause });
    await admin((c) => c.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [o.orgId, dupTwo, keptTwo]));
    expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: keptTwo })).toEqual({ partyId: keptTwo, termsDays: 45, effectiveTermsDays: 45, pausedUntil: pause });
    // Lifting it through the kept party lifts the whole group's pause and keeps the terms (a field left out keeps its value), and a viewer cannot.
    await expect(execute(o, 'finance.customer_collection.set', { partyId: keptTwo, pausedUntil: null }, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await execute<Customer>(o, 'finance.customer_collection.set', { partyId: keptTwo, pausedUntil: null }, o.member)).toEqual({ partyId: keptTwo, termsDays: 45, effectiveTermsDays: 45, pausedUntil: null });
    expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: dupTwo })).toMatchObject({ partyId: keptTwo, pausedUntil: null });
    // A set through a duplicate lands on the kept party (the locks of lockedKeptParty see the merge) and wins from then on.
    await execute(o, 'finance.customer_collection.set', { partyId: two, termsDays: 55, pausedUntil: null });
    expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: one })).toMatchObject({ partyId: kept, termsDays: 55 });
  });

  it('lists customers with custom payment terms regardless of invoices or pauses, supports clearing, enforces viewer read-only, isolates orgs, and bounds results (#2544)', async () => {
    const o = await org();
    const otherOrg = await org();
    expect(await query<CustomerCollectionList>(o, 'finance.customer_collection.list', {}, o.viewer)).toEqual({ orgTermsDays: 30, customers: [], more: false });

    const onlyTerms = await customer(o, 'Công ty Bê Tông');
    const pausedAndTerms = await customer(o, 'Công ty An Khang');
    const expiredPauseAndTerms = await customer(o, 'Công ty Cát Lợi');
    const onlyPaused = await customer(o, 'Công ty Tạm Dừng Riêng');
    const foreignCustomer = await customer(otherOrg, 'Công ty Tổ Chức Khác');

    const futurePause = daysFromNow(14);
    const pastPause = daysFromNow(-2);
    // Customers with custom terms and zero invoices/overdue items, plus a paused-only customer and a different org's customer.
    await execute(o, 'finance.collection_setting.set', { termsDays: 45, weeklyItem: false });
    await execute(o, 'finance.customer_collection.set', { partyId: onlyTerms, termsDays: 60 }, o.member);
    await execute(o, 'finance.customer_collection.set', { partyId: pausedAndTerms, termsDays: 20, pausedUntil: futurePause }, o.admin);
    await execute(o, 'finance.customer_collection.set', { partyId: expiredPauseAndTerms, termsDays: 90, pausedUntil: pastPause });
    await execute(o, 'finance.customer_collection.set', { partyId: onlyPaused, termsDays: null, pausedUntil: futurePause });
    await execute(otherOrg, 'finance.customer_collection.set', { partyId: foreignCustomer, termsDays: 15 });

    // Every role including viewer reads the list; paused-only and other-org rows stay out; sorted deterministically by name then partyId.
    for (const reader of [o.owner, o.admin, o.member, o.viewer]) {
      const res = await query<CustomerCollectionList>(o, 'finance.customer_collection.list', {}, reader);
      expect(res).toEqual({
        orgTermsDays: 45,
        customers: [
          { partyId: pausedAndTerms, name: 'Công ty An Khang', termsDays: 20, pausedUntil: futurePause, paused: true },
          { partyId: onlyTerms, name: 'Công ty Bê Tông', termsDays: 60, pausedUntil: null, paused: false },
          { partyId: expiredPauseAndTerms, name: 'Công ty Cát Lợi', termsDays: 90, pausedUntil: pastPause, paused: false },
        ],
        more: false,
      });
    }
    expect(await query<CustomerCollectionList>(otherOrg, 'finance.customer_collection.list', {})).toEqual({
      orgTermsDays: 30,
      customers: [{ partyId: foreignCustomer, name: 'Công ty Tổ Chức Khác', termsDays: 15, pausedUntil: null, paused: false }],
      more: false,
    });

    // Viewer cannot mutate or clear; member/admin/owner can edit and clear (clearing keeps any active pause intact).
    await expect(execute(o, 'finance.customer_collection.set', { partyId: onlyTerms, termsDays: null }, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await execute(o, 'finance.customer_collection.set', { partyId: pausedAndTerms, termsDays: null }, o.member);
    expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: pausedAndTerms })).toMatchObject({ termsDays: null, effectiveTermsDays: 45, pausedUntil: futurePause });
    await execute(o, 'finance.customer_collection.set', { partyId: onlyTerms, termsDays: 75 }, o.admin);
    const afterEdit = await query<CustomerCollectionList>(o, 'finance.customer_collection.list', {});
    expect(afterEdit.customers.map((c) => [c.partyId, c.termsDays])).toEqual([
      [onlyTerms, 75],
      [expiredPauseAndTerms, 90],
    ]);

    // Merged duplicate group: duplicate's custom terms + kept party's pause show once under the kept party, and clearing removes the group.
    const kept = await customer(o, 'Công ty Giữ Gộp');
    const dup = await customer(o, 'Công ty Bị Gộp');
    await execute(o, 'finance.customer_collection.set', { partyId: kept, pausedUntil: futurePause });
    await execute(o, 'finance.customer_collection.set', { partyId: dup, termsDays: 50 });
    await admin((c) => c.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [o.orgId, dup, kept]));
    const withDup = await query<CustomerCollectionList>(o, 'finance.customer_collection.list', {});
    expect(withDup.customers.find((c) => c.partyId === kept)).toEqual({ partyId: kept, name: 'Công ty Giữ Gộp', termsDays: 50, pausedUntil: futurePause, paused: true });
    expect(withDup.customers.some((c) => c.partyId === dup)).toBe(false);
    await execute(o, 'finance.customer_collection.set', { partyId: kept, termsDays: null });
    expect((await query<CustomerCollectionList>(o, 'finance.customer_collection.list', {})).customers.some((c) => c.partyId === kept)).toBe(false);

    // Bounded list at CUSTOMER_COLLECTION_MAX (200) sets `more: true` deterministically without dropping the first customers by name.
    const bounded = await org();
    await admin(async (c) => {
      await c.query(
        `WITH inserted AS (
           INSERT INTO ludy_kernel.party (org_id, kind, name)
           SELECT $1, 'organization', 'Khách ' || lpad(i::text, 3, '0')
           FROM generate_series(1, $2) AS i
           RETURNING id
         )
         INSERT INTO ludy_finance.customer_collection (org_id, party_id, terms_days)
         SELECT $1, id, 40 FROM inserted`,
        [bounded.orgId, CUSTOMER_COLLECTION_MAX + 1],
      );
    });
    const capped = await query<CustomerCollectionList>(bounded, 'finance.customer_collection.list', {});
    expect(capped.customers).toHaveLength(CUSTOMER_COLLECTION_MAX);
    expect(capped.more).toBe(true);
    expect(capped.customers[0]?.name).toBe('Khách 001');
    expect(capped.customers[CUSTOMER_COLLECTION_MAX - 1]?.name).toBe(`Khách ${String(CUSTOMER_COLLECTION_MAX).padStart(3, '0')}`);
  });

  it('normalizes uppercase and mixed-case partyId inputs across customer_collection.get and set for standalone and merged duplicates', async () => {
    const o = await org();
    const solo = await customer(o, 'Công ty UUID Hoa Đơn');
    const kept = await customer(o, 'Công ty UUID Hoa Giữ');
    const dup = await customer(o, 'Công ty UUID Hoa Trùng');
    const mixedCase = (id: string) => id.slice(0, 13).toUpperCase() + id.slice(13).toLowerCase();
    const pause = daysFromNow(12);

    expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: solo.toUpperCase() }, o.viewer)).toEqual({
      partyId: solo,
      termsDays: null,
      effectiveTermsDays: 30,
      pausedUntil: null,
    });

    expect(await execute<Customer>(o, 'finance.customer_collection.set', { partyId: mixedCase(solo), termsDays: 25, pausedUntil: null }, o.member)).toEqual({
      partyId: solo,
      termsDays: 25,
      effectiveTermsDays: 25,
      pausedUntil: null,
    });
    // Repeating identical values with uppercase partyId hits the unchanged branch and keeps canonical lowercase audit target and detail.
    expect(await execute<Customer>(o, 'finance.customer_collection.set', { partyId: solo.toUpperCase(), termsDays: 25, pausedUntil: null })).toEqual({
      partyId: solo,
      termsDays: 25,
      effectiveTermsDays: 25,
      pausedUntil: null,
    });
    expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: mixedCase(solo) })).toEqual({
      partyId: solo,
      termsDays: 25,
      effectiveTermsDays: 25,
      pausedUntil: null,
    });

    await execute(o, 'kernel.party.mark_duplicate', { partyId: dup, keepId: kept });
    expect(await execute<Customer>(o, 'finance.customer_collection.set', { partyId: dup.toUpperCase(), termsDays: 18, pausedUntil: pause }, o.admin)).toEqual({
      partyId: kept,
      termsDays: 18,
      effectiveTermsDays: 18,
      pausedUntil: pause,
    });
    expect(await execute<Customer>(o, 'finance.customer_collection.set', { partyId: mixedCase(dup), termsDays: 18, pausedUntil: pause })).toEqual({
      partyId: kept,
      termsDays: 18,
      effectiveTermsDays: 18,
      pausedUntil: pause,
    });
    expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: dup.toUpperCase() }, o.viewer)).toEqual({
      partyId: kept,
      termsDays: 18,
      effectiveTermsDays: 18,
      pausedUntil: pause,
    });
    expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: kept.toUpperCase() })).toEqual({
      partyId: kept,
      termsDays: 18,
      effectiveTermsDays: 18,
      pausedUntil: pause,
    });

    const missing = randomUUID();
    await expect(query(o, 'finance.customer_collection.get', { partyId: missing.toUpperCase() })).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });
    await expect(execute(o, 'finance.customer_collection.set', { partyId: missing.toUpperCase(), termsDays: 10 })).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });

    const stored = await admin(async (c) =>
      (
        await c.query<{ party_id: string; terms_days: number | null; paused_until: string | null }>(
          'SELECT party_id, terms_days, paused_until::text AS paused_until FROM ludy_finance.customer_collection WHERE org_id = $1 ORDER BY party_id',
          [o.orgId],
        )
      ).rows,
    );
    expect(stored).toEqual(
      [
        { party_id: solo, terms_days: 25, paused_until: null },
        { party_id: kept, terms_days: 18, paused_until: pause },
      ].sort((a, b) => a.party_id.localeCompare(b.party_id)),
    );

    const audits = await auditTargetsOf(o, 'finance.customer_collection.set');
    expect(audits.filter((a) => a.target_id === solo)).toMatchObject([
      { target_type: 'finance.customer_collection', target_id: solo, detail: { partyId: solo, termsDays: 25, pausedUntil: null, changed: true } },
      { target_type: 'finance.customer_collection', target_id: solo, detail: { partyId: solo, termsDays: 25, pausedUntil: null, changed: false } },
    ]);
    expect(audits.filter((a) => a.target_id === kept)).toMatchObject([
      { target_type: 'finance.customer_collection', target_id: kept, detail: { partyId: kept, termsDays: 18, pausedUntil: pause, changed: true } },
      { target_type: 'finance.customer_collection', target_id: kept, detail: { partyId: kept, termsDays: 18, pausedUntil: pause, changed: false } },
    ]);
    const refusalTarget = await admin(async (c) =>
      (
        await c.query<{ target_id: string | null }>(
          "SELECT target_id FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.customer_collection.set' AND outcome = 'refused' ORDER BY occurred_at DESC LIMIT 1",
          [o.orgId],
        )
      ).rows[0]?.target_id,
    );
    expect(refusalTarget).toBe(missing);
  });

  it('waits on concurrent party merge or unmark, drops stale FOR SHARE locks via SAVEPOINT collection_party_lock without deadlocking, and writes the canonical kept row', async () => {
    const o = await org();
    type LockOutcome<T = unknown> = { status: 'fulfilled'; value: T } | { status: 'rejected'; reason: unknown };
    const track = <T>(promise: Promise<T>): { promise: Promise<T>; outcome: () => LockOutcome<T> | null } => {
      let current: LockOutcome<T> | null = null;
      const tracked = promise.then(
        (value) => {
          current = { status: 'fulfilled', value };
          return value;
        },
        (reason) => {
          current = { status: 'rejected', reason };
          throw reason;
        },
      );
      tracked.catch(() => undefined);
      return { promise: tracked, outcome: () => current };
    };

    const waitForBlockedQuery = async (
      observer: pg.Client,
      blockerPid: number,
      queryPattern: string,
      label: string,
      getOutcome: () => LockOutcome | null,
    ): Promise<number> => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const early = getOutcome();
        if (early?.status === 'rejected') throw early.reason;
        if (early?.status === 'fulfilled') throw new Error(`${label} resolved without waiting for blocker lock`);
        const { rows } = await observer.query<{ pid: number }>(
          `SELECT a.pid
             FROM pg_catalog.pg_stat_activity a
            WHERE a.datname = pg_catalog.current_database()
              AND a.state = 'active'
              AND a.wait_event_type = 'Lock'
              AND a.query ILIKE $2
              AND $1::int = ANY(pg_catalog.pg_blocking_pids(a.pid))
            LIMIT 1`,
          [blockerPid, queryPattern],
        );
        if (rows[0]?.pid !== undefined) return rows[0].pid;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error(`Timed out waiting for blocker pid ${blockerPid} to block ${label}`);
    };

    // 1. Concurrent mark_duplicate where keptA < dupA: Transaction B holds keptA FOR NO KEY UPDATE and waits on dupA behind
    // customer_collection.set's initial FOR SHARE attempt on dupA. When Transaction A commits, ROLLBACK TO SAVEPOINT drops
    // the stale dupA lock before retrying [keptA, dupA] in ascending order so neither transaction hits a 40P01 deadlock.
    const p1 = await customer(o, 'Công ty Gộp Đồng Thời A');
    const p2 = await customer(o, 'Công ty Gộp Đồng Thời B');
    const [keptA, dupA] = p1 < p2 ? [p1, p2] : [p2, p1];
    const pauseA = daysFromNow(14);
    await execute(o, 'finance.customer_collection.set', { partyId: dupA, pausedUntil: pauseA });

    const txA1 = new pg.Client({ connectionString: adminUrl });
    const txB1 = new pg.Client({ connectionString: adminUrl });
    const observer1 = new pg.Client({ connectionString: adminUrl });
    let setPromise1: Promise<Customer> | null = null;
    let txBDupPromise1: Promise<unknown> | null = null;
    try {
      await txA1.connect();
      await txB1.connect();
      await observer1.connect();
      await txA1.query('BEGIN');
      const txAPid1 = (await txA1.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]?.pid;
      if (txAPid1 === undefined) throw new Error('missing pg_backend_pid for Transaction A1');
      await txA1.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [o.orgId, dupA, keptA]);

      const setCall1 = track(execute<Customer>(o, 'finance.customer_collection.set', { partyId: dupA.toUpperCase(), termsDays: 25 }));
      setPromise1 = setCall1.promise;

      const setPid1 = await waitForBlockedQuery(observer1, txAPid1, '%party%for share%', 'finance.customer_collection.set (mark_duplicate)', setCall1.outcome);
      expect(setCall1.outcome()).toBeNull();

      await txB1.query('BEGIN');
      await txB1.query('SELECT id FROM ludy_kernel.party WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [o.orgId, keptA]);
      const txBCall1 = track(txB1.query('SELECT id FROM ludy_kernel.party WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [o.orgId, dupA]));
      txBDupPromise1 = txBCall1.promise;
      await waitForBlockedQuery(observer1, setPid1, '%party%for no key update%', 'txB ascending lock on dupA', txBCall1.outcome);

      const preCommitRows = await observer1.query<{ party_id: string; terms_days: number | null; paused_until: string | null }>(
        'SELECT party_id, terms_days, paused_until::text AS paused_until FROM ludy_finance.customer_collection WHERE org_id = $1 AND party_id = ANY($2::uuid[]) ORDER BY party_id',
        [o.orgId, [keptA, dupA]],
      );
      expect(preCommitRows.rows).toEqual([{ party_id: dupA, terms_days: null, paused_until: pauseA }]);

      await txA1.query('COMMIT');
      await txBDupPromise1;
      await txB1.query('COMMIT');
      const updated1 = await setPromise1;
      expect(updated1).toEqual({ partyId: keptA, termsDays: 25, effectiveTermsDays: 25, pausedUntil: pauseA });
      expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: dupA.toUpperCase() })).toEqual(updated1);
      expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: keptA })).toEqual(updated1);

      const postCommitRows = await observer1.query<{ party_id: string; terms_days: number | null; paused_until: string | null }>(
        'SELECT party_id, terms_days, paused_until::text AS paused_until FROM ludy_finance.customer_collection WHERE org_id = $1 AND party_id = ANY($2::uuid[]) ORDER BY party_id',
        [o.orgId, [keptA, dupA]],
      );
      expect(postCommitRows.rows).toEqual([
        { party_id: keptA, terms_days: 25, paused_until: pauseA },
        { party_id: dupA, terms_days: null, paused_until: null },
      ]);
      const audits1 = await auditTargetsOf(o, 'finance.customer_collection.set');
      expect(audits1.filter((a) => a.target_id === keptA)).toMatchObject([
        { target_type: 'finance.customer_collection', target_id: keptA, detail: { partyId: keptA, termsDays: 25, pausedUntil: pauseA, changed: true } },
      ]);
    } finally {
      await txA1.query('ROLLBACK').catch(() => undefined);
      await txB1.query('ROLLBACK').catch(() => undefined);
      await txA1.end().catch(() => undefined);
      await txB1.end().catch(() => undefined);
      await observer1.end().catch(() => undefined);
      if (txBDupPromise1) await txBDupPromise1.catch(() => undefined);
      if (setPromise1) await setPromise1.catch(() => undefined);
    }

    // 2. Concurrent unmark_duplicate: dupB starts merged into keptB, Transaction A locks [dupB, keptB] FOR UPDATE and
    // clears duplicate_of = NULL. customer_collection.set waits on FOR SHARE, rolls back its savepoint, and writes to dupB.
    const q1 = await customer(o, 'Công ty Tách Đồng Thời A');
    const q2 = await customer(o, 'Công ty Tách Đồng Thời B');
    const [keptB, dupB] = q1 < q2 ? [q1, q2] : [q2, q1];
    await execute(o, 'kernel.party.mark_duplicate', { partyId: dupB, keepId: keptB });
    await execute(o, 'finance.customer_collection.set', { partyId: keptB, termsDays: 40, pausedUntil: null });

    const txA2 = new pg.Client({ connectionString: adminUrl });
    const observer2 = new pg.Client({ connectionString: adminUrl });
    let setPromise2: Promise<Customer> | null = null;
    try {
      await txA2.connect();
      await observer2.connect();
      await txA2.query('BEGIN');
      const txAPid2 = (await txA2.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]?.pid;
      if (txAPid2 === undefined) throw new Error('missing pg_backend_pid for Transaction A2');
      await txA2.query('SELECT id FROM ludy_kernel.party WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE', [o.orgId, [dupB, keptB]]);
      await txA2.query('UPDATE ludy_kernel.party SET duplicate_of = NULL WHERE org_id = $1 AND id = $2', [o.orgId, dupB]);

      const setCall2 = track(execute<Customer>(o, 'finance.customer_collection.set', { partyId: dupB.toUpperCase(), termsDays: 15, pausedUntil: null }));
      setPromise2 = setCall2.promise;

      await waitForBlockedQuery(observer2, txAPid2, '%party%for share%', 'finance.customer_collection.set (unmark_duplicate)', setCall2.outcome);
      expect(setCall2.outcome()).toBeNull();

      await txA2.query('COMMIT');
      const updated2 = await setPromise2;
      expect(updated2).toEqual({ partyId: dupB, termsDays: 15, effectiveTermsDays: 15, pausedUntil: null });
      expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: dupB.toUpperCase() })).toEqual(updated2);
      expect(await query<Customer>(o, 'finance.customer_collection.get', { partyId: keptB })).toEqual({
        partyId: keptB,
        termsDays: 40,
        effectiveTermsDays: 40,
        pausedUntil: null,
      });

      const postUnmarkRows = await observer2.query<{ party_id: string; terms_days: number | null; paused_until: string | null }>(
        'SELECT party_id, terms_days, paused_until::text AS paused_until FROM ludy_finance.customer_collection WHERE org_id = $1 AND party_id = ANY($2::uuid[]) ORDER BY party_id',
        [o.orgId, [keptB, dupB]],
      );
      expect(postUnmarkRows.rows).toEqual([
        { party_id: keptB, terms_days: 40, paused_until: null },
        { party_id: dupB, terms_days: 15, paused_until: null },
      ]);
      const audits2 = await auditTargetsOf(o, 'finance.customer_collection.set');
      expect(audits2.filter((a) => a.target_id === dupB)).toMatchObject([
        { target_type: 'finance.customer_collection', target_id: dupB, detail: { partyId: dupB, termsDays: 15, pausedUntil: null, changed: true } },
      ]);
    } finally {
      await txA2.query('ROLLBACK').catch(() => undefined);
      await txA2.end().catch(() => undefined);
      await observer2.end().catch(() => undefined);
      if (setPromise2) await setPromise2.catch(() => undefined);
    }
  });
});
