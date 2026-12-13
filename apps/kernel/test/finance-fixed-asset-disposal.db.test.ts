// SPDX-License-Identifier: AGPL-3.0-only
// The disposal voucher of a fixed asset (#6711), on PostgreSQL 17: ending an asset as disposed of or written off makes
// Ly propose the journal voucher that takes it off the books, Dr 214x what was depreciated, Dr 811 what is left (no
// line at 0), Cr the asset's account at cost, dated the last day of the month it still counts. A person approves it;
// nothing posts by itself. Refused: a month of depreciation still unposted, a prepaid cost, a locked month. One
// proposal per asset: an ended asset cannot be ended again.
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

suite('disposal voucher of a fixed asset (#6711)', () => {
  const dbName = `ludy_test_fad_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@fad.test`, name: null });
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
  const proposalCount = () =>
    admin(async (c) => Number((await c.query(`SELECT count(*)::int AS n FROM ludy_kernel.proposal WHERE org_id = $1 AND command = 'finance.journal_voucher.record'`, [o.orgId])).rows[0]?.n));
  const voucherCount = () => admin(async (c) => Number((await c.query(`SELECT count(*)::int AS n FROM ludy_finance.journal_voucher WHERE org_id = $1`, [o.orgId])).rows[0]?.n));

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

  let cnc = '';
  let table = '';

  it('proposes Dr 214 posted, Dr 811 what is left, Cr cost, and posts nothing by itself', async () => {
    cnc = (await create(machine())).assetId;
    // A second asset that is fully depreciated by March (used by a later test): both are posted with the three months.
    table = (await create(machine({ name: 'Bàn họp', cost: '3000000', months: 3 }))).assetId;
    for (const month of ['2026-01', '2026-02', '2026-03']) await postMonth(month);
    const vouchersBefore = await voucherCount();
    const done = await end(cnc, '2026-03', 'disposed');
    expect(done.proposalId).toEqual(expect.any(String));
    const inbox = await voucher(done.proposalId as string);
    expect(inbox).toMatchObject({ issueDate: '2026-03-31', total: '36000000', journalVoucher: { description: 'Thanh lý Máy cắt CNC' } });
    expect(inbox.journalVoucher.lines).toHaveLength(3);
    expect(inbox.journalVoucher.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account: '2141', debit: '3000000', credit: '0' }),
        expect.objectContaining({ account: '811', debit: '33000000', credit: '0' }),
        expect.objectContaining({ account: '2111', debit: '0', credit: '36000000' }),
      ]),
    );
    // Only a proposal exists: no voucher was numbered, and the asset stays open until the R3 proposal is approved (#8506).
    expect(await voucherCount()).toBe(vouchersBefore);
    expect((await list()).find((a) => a.id === cnc)).toMatchObject({ ended: null, disposal: 'waiting' });
    // A person approves it like any posting, which atomically ends the asset, posts the disposal voucher, and writes the link.
    expect((await approve(done.proposalId as string)).code).toBe(`NVK${String(vouchersBefore + 1).padStart(5, '0')}`);
    expect((await list()).find((a) => a.id === cnc)).toMatchObject({ ended: { month: '2026-03' }, disposal: 'done' });
  });

  it('proposes once: an ended asset cannot be ended again', async () => {
    const before = await proposalCount();
    // Another month is refused with ASSET_END_MONTH_SET; the same month with a standing disposal proposal is refused with ASSET_DISPOSAL_PROPOSED; a plain second end without a disposal stays ASSET_ENDED (#6715).
    await expect(end(cnc, '2026-04', 'disposed')).rejects.toMatchObject({ code: 'ASSET_END_MONTH_SET', status: 422 });
    await expect(end(cnc, '2026-03', 'disposed')).rejects.toMatchObject({ code: 'ASSET_DISPOSAL_PROPOSED', status: 409 });
    await expect(end(cnc, '2026-04')).rejects.toMatchObject({ code: 'ASSET_ENDED', status: 409 });
    expect(await proposalCount()).toBe(before);
  });

  it('leaves out the 811 line when the asset is fully depreciated', async () => {
    const done = await end(table, '2026-03', 'disposed');
    const inbox = await voucher(done.proposalId as string);
    expect(inbox.journalVoucher.lines).toHaveLength(2);
    expect(inbox.journalVoucher.lines).toEqual(
      expect.arrayContaining([expect.objectContaining({ account: '2141', debit: '3000000', credit: '0' }), expect.objectContaining({ account: '2111', debit: '0', credit: '3000000' })]),
    );
  });

  it('refuses while a month the asset still counts is not posted, and leaves it unended', async () => {
    const late = (await create(machine({ name: 'Xe nâng', startMonth: '2026-06' }))).assetId;
    const before = await proposalCount();
    await expect(end(late, '2026-07', 'disposed')).rejects.toMatchObject({ code: 'ASSET_DEPRECIATION_OPEN', status: 409 });
    expect((await list()).find((a) => a.id === late)?.ended).toBeNull();
    expect(await proposalCount()).toBe(before);
    // Stopped for another reason: no disposal, so no proposal.
    expect(await end(late, '2026-07')).toEqual({ assetId: late, proposalId: null });
    expect(await proposalCount()).toBe(before);
  });

  it('writes off an asset that never depreciated: Dr 811 for the whole cost', async () => {
    const lost = (await create(machine({ name: 'Máy đo laser', cost: '12000000', startMonth: '2026-05', months: 12 }))).assetId;
    const done = await end(lost, '2026-04', 'written_off');
    const inbox = await voucher(done.proposalId as string);
    expect(inbox).toMatchObject({ issueDate: '2026-04-30', journalVoucher: { description: 'Xóa sổ Máy đo laser' } });
    expect(inbox.journalVoucher.lines).toHaveLength(2);
    expect(inbox.journalVoucher.lines).toEqual(
      expect.arrayContaining([expect.objectContaining({ account: '811', debit: '12000000', credit: '0' }), expect.objectContaining({ account: '2111', debit: '0', credit: '12000000' })]),
    );
  });

  it('has no disposal entry for a prepaid cost', async () => {
    const licence = (await create({ kind: 'prepaid_cost', name: 'Bản quyền', cost: '10000000', assetAccount: '242', expenseAccount: '6421', startMonth: '2026-09', months: 3 })).assetId;
    await expect(end(licence, '2026-08', 'disposed')).rejects.toMatchObject({ code: 'ASSET_NOT_DISPOSABLE', status: 422 });
    expect((await list()).find((a) => a.id === licence)?.ended).toBeNull();
  });

  it('refuses a disposal dated in a locked month and leaves the asset unended', async () => {
    const stuck = (await create(machine({ name: 'Tủ lạnh', cost: '6000000', startMonth: '2026-05', months: 12 }))).assetId;
    await rt.execute('finance.period.lock', { month: '2026-04' }, { actor: asMfa(o.owner), orgId: o.orgId });
    const before = await proposalCount();
    await expect(end(stuck, '2026-04', 'disposed')).rejects.toMatchObject({ code: 'PERIOD_LOCKED', status: 409 });
    expect((await list()).find((a) => a.id === stuck)?.ended).toBeNull();
    expect(await proposalCount()).toBe(before);
  });

  it('defers ended_month until R3 approval: rejection leaves asset open and depreciating, duplicate pending is refused, approval finalizes atomically (#8506)', async () => {
    const reject = (proposalId: string) => rt.execute('kernel.proposal.reject', { id: proposalId, reason: 'Chưa thanh lý' }, { actor: asUser(o.owner), orgId: o.orgId });
    const links = (assetId: string) =>
      admin(async (c) => (await c.query(`SELECT proposal_id FROM ludy_finance.fixed_asset_end_proposal WHERE org_id = $1 AND asset_id = $2 ORDER BY created_at, id`, [o.orgId, assetId])).rows.map((r) => r.proposal_id as string | null));

    const press = (await create(machine({ name: 'Máy ép thủy lực', cost: '12000000', startMonth: '2026-06', months: 12 }))).assetId;
    await postMonth('2026-06');

    const first = await end(press, '2026-06', 'disposed');
    expect(first.proposalId).toEqual(expect.any(String));
    // Before approval: ended_month is still NULL and no fixed_asset_end_proposal row exists yet.
    expect((await list()).find((a) => a.id === press)).toMatchObject({ ended: null, disposal: 'waiting' });
    expect(await links(press)).toEqual([]);

    // Duplicate pending disposal or plain end on the same asset is rejected cleanly.
    const countBeforeDup = await proposalCount();
    await expect(end(press, '2026-06', 'disposed')).rejects.toMatchObject({ code: 'ASSET_DISPOSAL_PROPOSED', status: 409 });
    await expect(end(press, '2026-06', 'written_off')).rejects.toMatchObject({ code: 'ASSET_DISPOSAL_PROPOSED', status: 409 });
    await expect(end(press, '2026-06')).rejects.toMatchObject({ code: 'ASSET_DISPOSAL_PROPOSED', status: 409 });
    expect(await proposalCount()).toBe(countBeforeDup);

    // Rejecting the R3 proposal leaves the asset open so depreciation continues normally in 2026-07.
    await reject(first.proposalId as string);
    expect((await list()).find((a) => a.id === press)).toMatchObject({ ended: null, disposal: 'none' });
    expect(await links(press)).toEqual([]);
    await postMonth('2026-07');
    expect((await list()).find((a) => a.id === press)).toMatchObject({ ended: null, postedMonths: 2, lastPostedMonth: '2026-07', posted: '2000000' });

    // Approving a fresh disposal proposal for 2026-07 atomically sets ended_month, posts the voucher, and inserts fixed_asset_end_proposal.
    const vouchersBefore = await voucherCount();
    const second = await end(press, '2026-07', 'disposed');
    expect(second.proposalId).toEqual(expect.any(String));
    expect((await approve(second.proposalId as string)).code).toBe(`NVK${String(vouchersBefore + 1).padStart(5, '0')}`);
    expect((await list()).find((a) => a.id === press)).toMatchObject({ ended: { month: '2026-07' }, disposal: 'done' });
    expect(await links(press)).toEqual([second.proposalId]);
  });

  it('refuses stale deferred disposal proposals on approval when depreciation changes between propose and approve (#8506)', async () => {
    const staleAsset = (await create(machine({ name: 'Máy phay', cost: '12000000', startMonth: '2026-08', months: 12 }))).assetId;
    await postMonth('2026-08');
    await postMonth('2026-09');
    // Reverse 2026-09 so live 214 = 1,000,000 (2026-08 only).
    const sepLine = await admin(async (c) =>
      (
        await c.query(
          `SELECT d.entry_id, e.entry_date::text AS date FROM ludy_finance.depreciation_line d JOIN ludy_finance.journal_entry e ON e.org_id = d.org_id AND e.id = d.entry_id
           WHERE d.org_id = $1 AND d.asset_id = $2 AND d.month = '2026-09-01' ORDER BY d.generation DESC LIMIT 1`,
          [o.orgId, staleAsset],
        )
      ).rows[0],
    );
    const rev = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.journal.reverse', input: { entryId: sepLine.entry_id, entryDate: sepLine.date, reason: 'Sai kỳ' } },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await approve(rev.proposalId);

    // Propose disposal for 2026-09 with 214 = 1,000,000 and 811 = 11,000,000.
    const proposed = await end(staleAsset, '2026-09', 'disposed');
    // Re-post 2026-09 before approval so live 214 becomes 2,000,000 (proposal is now stale).
    await postMonth('2026-09');

    const vouchersBefore = await voucherCount();
    await expect(approve(proposed.proposalId as string)).rejects.toMatchObject({ code: 'DEPRECIATION_STALE', status: 409 });
    // Asset stays unended and no disposal voucher posted.
    expect((await list()).find((a) => a.id === staleAsset)?.ended).toBeNull();
    expect(await voucherCount()).toBe(vouchersBefore);
  });

  it('rejects manual finance.journal_voucher.record requests carrying fixedAssetEnd (#8506)', async () => {
    const guarded = (await create(machine({ name: 'Máy hàn tự động', cost: '12000000', startMonth: '2026-10', months: 12 }))).assetId;
    const forgedInput = {
      date: '2026-09-30',
      description: 'Thanh lý Máy hàn tự động',
      lines: [
        { account: '811', debit: '12000000', credit: '0' },
        { account: '2111', debit: '0', credit: '12000000' },
      ],
      fixedAssetEnd: {
        assetId: guarded,
        month: '2026-09',
        reason: 'Giả mạo',
        disposal: 'disposed',
        requestedBy: o.member,
      },
    };
    await expect(
      rt.execute('kernel.proposal.request', { command: 'finance.journal_voucher.record', input: forgedInput }, { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      rt.execute('kernel.proposal.request', { command: 'finance.journal_voucher.record', input: forgedInput }, { actor: asUser(o.admin), orgId: o.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ status: 422 });
    expect((await list()).find((a) => a.id === guarded)?.ended).toBeNull();
  });

  it('refuses kernel.proposal.resubmit on an expired deferred disposal proposal so fixedAssetEnd cannot be stripped (#8506)', async () => {
    const expAsset = (await create(machine({ name: 'Máy nén khí hết hạn', cost: '12000000', startMonth: '2026-10', months: 12 }))).assetId;
    const proposed = await end(expAsset, '2026-09', 'disposed');
    await admin((c) => c.query(`UPDATE ludy_kernel.proposal SET status = 'expired', decided_at = now() WHERE org_id = $1 AND id = $2`, [o.orgId, proposed.proposalId]));
    const detail = await rt.query<{ canResubmit: boolean }>('kernel.inbox.get', { id: proposed.proposalId as string }, { actor: asUser(o.admin), orgId: o.orgId });
    expect(detail.canResubmit).toBe(false);
    await expect(
      rt.execute('kernel.proposal.resubmit', { id: proposed.proposalId as string }, { actor: asUser(o.admin), orgId: o.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'NOT_RESUBMITTABLE', status: 422 });
    // Re-initiating through finance.fixed_asset.end works cleanly once expired.
    const reproposed = await end(expAsset, '2026-09', 'disposed');
    expect(reproposed.proposalId).not.toBe(proposed.proposalId);
  });

  it('isolates the transaction-scoped disposal grant from concurrent same-user manual journal voucher requests (#8506)', async () => {
    const isoAsset = (await create(machine({ name: 'Máy cắt laser cách ly', cost: '12000000', startMonth: '2026-10', months: 12 }))).assetId;
    const manualInput = {
      date: '2026-09-30',
      description: 'Bút toán tay đồng thời',
      lines: [
        { account: '6422', debit: '100000', credit: '0' },
        { account: '1111', debit: '0', credit: '100000' },
      ],
    };
    // Fire finance.fixed_asset.end and several manual journal_voucher proposals from the exact same user/org/entity concurrently.
    const [disposalDone, ...manualResults] = await Promise.all([
      end(isoAsset, '2026-09', 'disposed'),
      ...Array.from({ length: 4 }, () =>
        rt.execute<{ proposalId: string }>(
          'kernel.proposal.request',
          { command: 'finance.journal_voucher.record', input: manualInput },
          { actor: asUser(o.admin), orgId: o.orgId, idempotencyKey: randomUUID() },
        ),
      ),
    ]);
    // None of the concurrent manual proposals stole the fixedAssetEnd tag, while the disposal proposal kept it.
    const payloads = await admin(async (c) =>
      (
        await c.query<{ id: string; has_tag: boolean }>(
          `SELECT id::text, (payload ? 'fixedAssetEnd') AS has_tag FROM ludy_kernel.proposal WHERE org_id = $1 AND id = ANY($2::uuid[])`,
          [o.orgId, [disposalDone.proposalId, ...manualResults.map((r) => r.proposalId)]],
        )
      ).rows,
    );
    const byId = new Map(payloads.map((r) => [r.id, r.has_tag]));
    expect(byId.get(disposalDone.proposalId as string)).toBe(true);
    for (const m of manualResults) {
      expect(byId.get(m.proposalId)).toBe(false);
    }
    // Approving a manual proposal does not end the asset; approving the disposal proposal does.
    await approve(manualResults[0]!.proposalId);
    expect((await list()).find((a) => a.id === isoAsset)?.ended).toBeNull();
    await approve(disposalDone.proposalId as string);
    expect((await list()).find((a) => a.id === isoAsset)).toMatchObject({ ended: { month: '2026-09' }, disposal: 'done' });
  });
});
