// SPDX-License-Identifier: AGPL-3.0-only
// A reversed month of depreciation no longer counts (#6715), on PostgreSQL 17. `depreciation_line` is append-only, so when
// the journal entry of a month is reversed its line stays. The register, the disposal voucher and the month and year-end
// checklists count only the lines whose entry has no reversing entry; the month is open again for the monthly posting.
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

suite('reversed depreciation of a fixed asset (#6715)', () => {
  const dbName = `ludy_test_frd_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@frd.test`, name: null });
  const create = (input: FixedAssetCreate) => rt.execute<{ assetId: string }>('finance.fixed_asset.create', input, { actor: asUser(o.member), orgId: o.orgId });
  const list = () => rt.query<FixedAsset[]>('finance.fixed_assets.list', {}, { actor: asUser(o.member), orgId: o.orgId });
  const end = (assetId: string, month: string, disposal?: 'disposed' | 'written_off') =>
    rt.execute<{ assetId: string; proposalId: string | null }>('finance.fixed_asset.end', { assetId, month, reason: 'Hỏng không sửa được', ...(disposal ? { disposal } : {}) }, { actor: asUser(o.admin), orgId: o.orgId });

  async function approve(proposalId: string) {
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(o.owner), orgId: o.orgId });
    return rt.execute<{ code: string }>('kernel.proposal.approve', { id: proposalId, revision: detail.revision }, { actor: asMfa(o.owner), orgId: o.orgId });
  }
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
  const machine = (over: Partial<FixedAssetCreate> = {}): FixedAssetCreate => ({
    kind: 'fixed_asset',
    name: 'Máy cắt CNC',
    cost: '36000000',
    assetAccount: '2111',
    accumulatedAccount: '2141',
    expenseAccount: '6422',
    startMonth: '2026-01',
    months: 36,
    ...over,
  });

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

  // Reverses the entry that posted `month` for `assetId`: the member asks, the owner approves with a fresh second factor.
  async function reverseMonth(assetId: string, month: string) {
    const row = await admin(async (c) =>
      (await c.query(`SELECT d.entry_id, e.entry_date::text AS date FROM ludy_finance.depreciation_line d JOIN ludy_finance.journal_entry e ON e.org_id = d.org_id AND e.id = d.entry_id WHERE d.org_id = $1 AND d.asset_id = $2 AND d.month = $3`, [o.orgId, assetId, `${month}-01`])).rows[0],
    );
    const asked = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.journal.reverse', input: { entryId: row.entry_id, entryDate: row.date, reason: 'Khấu hao sai' } },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await approve(asked.proposalId);
  }
  const lineCount = () => admin(async (c) => Number((await c.query('SELECT count(*)::int AS n FROM ludy_finance.depreciation_line WHERE org_id = $1', [o.orgId])).rows[0]?.n));
  const request = (month: string) =>
    rt.execute<{ proposalId: string }>('kernel.proposal.request', { command: 'finance.depreciation.record', input: { month } }, { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() });
  const monthClose = (month: string) => rt.query<{ items: Array<{ key: string; count: number }> }>('finance.month_close', { month }, { actor: asUser(o.member), orgId: o.orgId });
  const yearEnd = (year: number) => rt.query<{ items: Array<{ key: string; state: string; count: number }> }>('finance.year_end', { year }, { actor: asUser(o.member), orgId: o.orgId });

  let cnc = '';
  let yearOpenBefore = 0;
  const yearOpen = async () => (await yearEnd(2026)).items.find((i) => i.key === 'depreciation')?.count ?? 0;

  it('counts only the months whose entry stands: the register after a reversed month', async () => {
    cnc = (await create(machine())).assetId;
    for (const month of ['2026-01', '2026-02', '2026-03']) await postMonth(month);
    expect(await list()).toEqual([expect.objectContaining({ id: cnc, posted: '3000000', postedMonths: 3, lastPostedMonth: '2026-03' })]);
    yearOpenBefore = await yearOpen();
    await reverseMonth(cnc, '2026-03');
    // One more asset month of the year is open than before the reversal.
    expect(await yearOpen()).toBe(yearOpenBefore + 1);
    // The line stays (the table is append-only) but the register no longer counts it.
    expect(await lineCount()).toBe(3);
    expect(await list()).toEqual([expect.objectContaining({ id: cnc, posted: '2000000', postedMonths: 2, lastPostedMonth: '2026-02', remaining: '34000000' })]);
  });

  it('offers a reversed month again, and names a standing month as done', async () => {
    // March is reversed, so it is open again (it is posted as the next generation of its line, see finance-fixed-asset-redepreciation.db.test.ts); only a proposal is made here.
    expect((await request('2026-03')).proposalId).toEqual(expect.any(String));
    await expect(request('2026-02')).rejects.toMatchObject({ code: 'DEPRECIATION_DONE', status: 409 });
    expect(await lineCount()).toBe(3);
  });

  it('keeps the next month postable while an earlier one is reversed', async () => {
    await postMonth('2026-04');
    expect(await lineCount()).toBe(4);
    expect(await list()).toEqual([expect.objectContaining({ id: cnc, posted: '3000000', postedMonths: 3, lastPostedMonth: '2026-04' })]);
  });

  it('reads a reversed month as open in the month and year-end checklists', async () => {
    expect((await monthClose('2026-03')).items.find((i) => i.key === 'depreciation')).toMatchObject({ count: 1 });
    expect((await monthClose('2026-02')).items.find((i) => i.key === 'depreciation')).toMatchObject({ count: 0 });
    // March is open again but April was posted since: the year has as many open asset months as before the reversal.
    expect(await yearOpen()).toBe(yearOpenBefore);
  });

  it('takes a reversed month out of 214 in the disposal voucher and leaves it to 811', async () => {
    // Posted and standing: January, February, April (3,000,000). March is reversed. Stopped in April: the schedule counts four months.
    const done = await end(cnc, '2026-04', 'disposed');
    const inbox = await voucher(done.proposalId as string);
    expect(inbox).toMatchObject({ issueDate: '2026-04-30', total: '36000000' });
    expect(inbox.journalVoucher.lines).toHaveLength(3);
    expect(inbox.journalVoucher.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account: '2141', debit: '3000000', credit: '0' }),
        expect.objectContaining({ account: '811', debit: '33000000', credit: '0' }),
        expect.objectContaining({ account: '2111', debit: '0', credit: '36000000' }),
      ]),
    );
    // The voucher balances and an approver can post it.
    expect((await approve(done.proposalId as string)).code).toMatch(/^NVK/);
  });

  it('lets an asset be stopped before a reversed month, and disposed of with the reversed month left out', async () => {
    const other = (await create(machine({ name: 'Máy tiện', cost: '12000000', months: 12, startMonth: '2026-05' }))).assetId;
    for (const month of ['2026-05', '2026-06']) await postMonth(month);
    await reverseMonth(other, '2026-06');
    // June is reversed and beyond the stop month: stopping in May needs only May, which stands.
    const done = await end(other, '2026-05', 'written_off');
    const inbox = await voucher(done.proposalId as string);
    expect(inbox.journalVoucher.lines).toHaveLength(3);
    expect(inbox.journalVoucher.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account: '2141', debit: '1000000', credit: '0' }),
        expect.objectContaining({ account: '811', debit: '11000000', credit: '0' }),
        expect.objectContaining({ account: '2111', debit: '0', credit: '12000000' }),
      ]),
    );
  });

  it('still refuses a disposal while a month with no line at all is open', async () => {
    const gap = (await create(machine({ name: 'Máy hàn', cost: '12000000', months: 12, startMonth: '2026-07' }))).assetId;
    await expect(end(gap, '2026-08', 'disposed')).rejects.toMatchObject({ code: 'ASSET_DEPRECIATION_OPEN', status: 409 });
  });
});
