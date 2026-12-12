// SPDX-License-Identifier: AGPL-3.0-only
// A fixed asset carried in with the opening balances (#6763), on PostgreSQL 17: the opening entry carries 211 at cost and 214 with what was depreciated before the books began; the register takes both, the
// schedule continues from the first month Ludy posts at the amount left over the months left, the month-close and year-end checklists never count the months the opening entry carries, and the disposal voucher
// debits 214 with the brought-forward amount plus what was posted. Refused: the fields before the opening balances are posted, months that do not run to the books' start, a prepaid cost, numbers that do not fit,
// a stop inside the brought-forward months, and a stop before a month still to post.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { FixedAsset, FixedAssetCreate } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('a fixed asset carried in with the opening balances (#6763)', () => {
  const dbName = `ludy_test_fab_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let o: { orgId: string; owner: string; admin: string; member: string };
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@fab.test`, name: null });
  const create = (input: FixedAssetCreate) => rt.execute<{ assetId: string }>('finance.fixed_asset.create', input, { actor: asUser(o.member), orgId: o.orgId });
  const list = () => rt.query<FixedAsset[]>('finance.fixed_assets.list', {}, { actor: asUser(o.member), orgId: o.orgId });
  const end = (assetId: string, month: string, disposal?: 'disposed' | 'written_off') =>
    rt.execute<{ assetId: string; proposalId: string | null }>('finance.fixed_asset.end', { assetId, month, reason: 'Hỏng không sửa được', ...(disposal ? { disposal } : {}) }, { actor: asUser(o.admin), orgId: o.orgId });

  async function approve(proposalId: string) {
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(o.owner), orgId: o.orgId });
    return rt.execute<{ code: string }>('kernel.proposal.approve', { id: proposalId, revision: detail.revision }, { actor: asMfa(o.owner), orgId: o.orgId });
  }
  const request = (month: string) =>
    rt.execute<{ proposalId: string }>('kernel.proposal.request', { command: 'finance.depreciation.record', input: { month } }, { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() });
  async function postMonth(month: string) {
    const { proposalId } = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.depreciation.record', input: { month } },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await approve(proposalId);
  }
  const voucher = (proposalId: string) =>
    rt.query<{ issueDate: string; total: string; journalVoucher: { description: string; lines: Array<{ account: string; debit: string; credit: string }> } }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(o.owner), orgId: o.orgId });

  // Bought 2024-01 for 120,000,000 over 60 months: 24 months used by 2025-12-31, 48,000,000 depreciated; 2,000,000 a month from 2026-01.
  const carried = (over: Partial<FixedAssetCreate> = {}): FixedAssetCreate => ({
    kind: 'fixed_asset',
    name: 'Máy cắt CNC mang sang',
    cost: '120000000',
    assetAccount: '2111',
    accumulatedAccount: '2141',
    expenseAccount: '6422',
    startMonth: '2024-01',
    months: 60,
    broughtForward: { amount: '48000000', months: 24 },
    ...over,
  });
  const openingRow = (rowNo: number, accountCode: string, debit: string, credit: string) => ({ rowNo, accountCode, accountName: accountCode, debit, credit });
  const postOpening = () =>
    rt.execute<{ journalEntryId: string }>(
      'finance.opening_balance.post',
      { asOf: '2025-12-31', rows: [openingRow(1, '2111', '120000000', ''), openingRow(2, '2141', '', '48000000'), openingRow(3, '4111', '', '72000000')] },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
  const monthClose = (month: string) =>
    rt.query<{ items: Array<{ key: string; count: number }> }>('finance.month_close', { month }, { actor: asUser(o.member), orgId: o.orgId });
  const depreciationOpen = async (month: string) => (await monthClose(month)).items.find((i) => i.key === 'depreciation')?.count ?? 0;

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
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries] });
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    // A second approver, so the owner may approve what the admin asked for (P10, four-eyes).
    const second = await person('admin');
    o = { orgId, owner, admin: second, member: await person('member') };
    for (const [user, role] of [
      [o.member, 'member'],
      [second, 'admin'],
    ] as const) {
      await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, user, role]));
    }
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  let cnc = '';

  it('refuses the brought-forward fields until the opening balances are posted', async () => {
    await expect(create(carried())).rejects.toMatchObject({ code: 'ASSET_NO_OPENING' });
  });

  it('refuses months that do not run to the books start, a prepaid cost, and numbers that do not fit', async () => {
    await postOpening();
    // From 2024-01 to the books' start (2025-12-31) is 24 months; the first month Ludy posts is 2026-01.
    for (const months of [23, 25]) {
      await expect(create(carried({ broughtForward: { amount: '48000000', months } })), String(months)).rejects.toMatchObject({ code: 'ASSET_BROUGHT_FORWARD_MONTHS' });
    }
    // An asset that starts after the books began has nothing brought forward.
    await expect(create(carried({ startMonth: '2026-03', broughtForward: { amount: '1000000', months: 1 } }))).rejects.toMatchObject({ code: 'ASSET_BROUGHT_FORWARD_MONTHS' });
    // A prepaid cost is registered at what is left.
    await expect(
      create({ kind: 'prepaid_cost', name: 'Bản quyền', cost: '10000000', assetAccount: '242', expenseAccount: '6421', startMonth: '2025-10', months: 12, broughtForward: { amount: '2000000', months: 3 } }),
    ).rejects.toMatchObject({ code: 'ASSET_BROUGHT_FORWARD' });
    // More months than the months of use, an amount above the cost, and fully used only with the whole cost.
    await expect(create(carried({ months: 20 }))).rejects.toMatchObject({ code: 'ASSET_BROUGHT_FORWARD' });
    await expect(create(carried({ broughtForward: { amount: '120000001', months: 24 } }))).rejects.toMatchObject({ code: 'ASSET_BROUGHT_FORWARD' });
    await expect(create(carried({ months: 24, broughtForward: { amount: '48000000', months: 24 } }))).rejects.toMatchObject({ code: 'ASSET_BROUGHT_FORWARD' });
    // An amount of 0 with months used is refused here, with a reason, and not left to the database's CHECK.
    await expect(create(carried({ broughtForward: { amount: '0', months: 24 } }))).rejects.toMatchObject({ code: 'ASSET_BROUGHT_FORWARD', status: 422 });
    expect(await list()).toEqual([]);
  });

  it('registers the asset with its true cost and start month, and shows what was brought forward and what is left', async () => {
    cnc = (await create(carried())).assetId;
    const asset = (await list()).find((a) => a.id === cnc);
    expect(asset).toMatchObject({ cost: '120000000', startMonth: '2024-01', months: 60, lastMonth: '2028-12', broughtForward: { amount: '48000000', months: 24 }, posted: '0', postedMonths: 0, remaining: '72000000' });
    const row = await admin(async (c) => (await c.query<{ brought_forward_amount: string; brought_forward_months: number }>('SELECT brought_forward_amount::text, brought_forward_months FROM ludy_finance.fixed_asset WHERE org_id = $1 AND id = $2', [o.orgId, cnc])).rows[0]);
    expect(row).toEqual({ brought_forward_amount: '48000000.0000', brought_forward_months: 24 });
    // The fields are written on insert only: the tenant role has no UPDATE on them (it keeps the end of the schedule).
    const grants = await admin(async (c) =>
      (await c.query<{ months: boolean; amount: boolean; ended: boolean }>(
        "SELECT has_column_privilege('ludy_tenant', 'ludy_finance.fixed_asset', 'brought_forward_months', 'UPDATE') AS months, has_column_privilege('ludy_tenant', 'ludy_finance.fixed_asset', 'brought_forward_amount', 'UPDATE') AS amount, has_column_privilege('ludy_tenant', 'ludy_finance.fixed_asset', 'ended_month', 'UPDATE') AS ended",
      )).rows[0],
    );
    expect(grants).toEqual({ months: false, amount: false, ended: true });
  });

  it('keeps the months before the books out of the checklists, and posts the schedule from 2026-01 at the amount left over the months left', async () => {
    // The months the opening entry carries are never open; 2026-01 is.
    expect(await depreciationOpen('2025-12')).toBe(0);
    expect(await depreciationOpen('2026-01')).toBe(1);
    // December 2025 has nothing to post (its entry would be dated on the opening date, which the books refuse anyway).
    await expect(request('2025-12')).rejects.toMatchObject({ code: 'DEPRECIATION_EMPTY' });
    const { proposalId } = await request('2026-01');
    const inbox = await voucher(proposalId);
    expect(inbox.journalVoucher.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account: '6422', debit: '2000000', credit: '0' }),
        expect.objectContaining({ account: '2141', debit: '0', credit: '2000000' }),
      ]),
    );
    await approve(proposalId);
    expect(await depreciationOpen('2026-01')).toBe(0);
    expect((await list()).find((a) => a.id === cnc)).toMatchObject({ posted: '2000000', postedMonths: 1, remaining: '70000000', lastPostedMonth: '2026-01' });
  });

  it('refuses to stop the asset inside the months the opening entry carries, or before a month still to post', async () => {
    await expect(end(cnc, '2025-12', 'disposed')).rejects.toMatchObject({ code: 'ASSET_END_BEFORE_BOOKS' });
    // 2026-02 and 2026-03 are not posted yet: the months due here are 3, one is posted.
    await expect(end(cnc, '2026-03', 'disposed')).rejects.toMatchObject({ code: 'ASSET_DEPRECIATION_OPEN' });
    expect((await list()).find((a) => a.id === cnc)?.ended).toBeNull();
  });

  it('proposes the disposal voucher with Dr 214 the brought-forward amount plus what was posted, Dr 811 what is left, Cr cost', async () => {
    await postMonth('2026-02');
    const done = await end(cnc, '2026-02', 'disposed');
    const inbox = await voucher(done.proposalId as string);
    // 48,000,000 brought forward + 2 x 2,000,000 posted = 52,000,000 on 214; 68,000,000 left; the cost 120,000,000 off 211.
    expect(inbox.journalVoucher.lines).toEqual([
      expect.objectContaining({ account: '2141', debit: '52000000', credit: '0' }),
      expect.objectContaining({ account: '811', debit: '68000000', credit: '0' }),
      expect.objectContaining({ account: '2111', debit: '0', credit: '120000000' }),
    ]);
    expect(inbox.total).toBe('120000000');
  });
});
