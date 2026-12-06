// SPDX-License-Identifier: AGPL-3.0-only
// A reversed month of depreciation no longer counts (#6715) and can be re-posted for an active asset (#6861),
// on PostgreSQL 17. `depreciation_line` is append-only, so when the journal entry of a month is reversed its line
// stays. The register, the disposal voucher and the month and year-end checklists count only the lines whose entry
// has no reversing entry; an active asset can re-post a reversed month (clearing the checklists on its own), while
// an asset already ended/disposed cannot re-post a reversed month (its disposal voucher already expensed it to 811).
// An advisory-locked BEFORE INSERT trigger guarantees at most one live line per (org_id, asset_id, month).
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
  let o: { orgId: string; owner: string; member: string };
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
    rt.execute<{ assetId: string; proposalId: string | null }>('finance.fixed_asset.end', { assetId, month, reason: 'Hỏng không sửa được', ...(disposal ? { disposal } : {}) }, { actor: asUser(o.member), orgId: o.orgId });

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
    o = { orgId, owner, member: await person('member') };
    // A second approver, so the owner may approve what the member asked for (P10, four-eyes).
    const second = await person('admin');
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

  // Reverses the live entry that posted `month` for `assetId`: the member asks, the owner approves with a fresh second factor.
  async function reverseMonth(assetId: string, month: string) {
    const row = await admin(async (c) =>
      (
        await c.query(
          `SELECT d.entry_id, e.entry_date::text AS date
           FROM ludy_finance.depreciation_line d
           JOIN ludy_finance.journal_entry e ON e.org_id = d.org_id AND e.id = d.entry_id
           WHERE d.org_id = $1 AND d.asset_id = $2 AND d.month = $3
             AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = d.org_id AND r.reverses_entry_id = d.entry_id)`,
          [o.orgId, assetId, `${month}-01`],
        )
      ).rows[0],
    );
    const asked = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.journal.reverse', input: { entryId: row.entry_id, entryDate: row.date, reason: 'Khấu hao sai' } },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await approve(asked.proposalId);
  }
  const lineCount = () => admin(async (c) => Number((await c.query('SELECT count(*)::int AS n FROM ludy_finance.depreciation_line WHERE org_id = $1', [o.orgId])).rows[0]?.n));
  const liveLineCountFor = (assetId: string, month: string) =>
    admin(async (c) =>
      Number(
        (
          await c.query(
            `SELECT count(*)::int AS n
             FROM ludy_finance.depreciation_line d
             WHERE d.org_id = $1 AND d.asset_id = $2 AND d.month = $3
               AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = d.org_id AND r.reverses_entry_id = d.entry_id)`,
            [o.orgId, assetId, `${month}-01`],
          )
        ).rows[0]?.n,
      ),
    );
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

  it('keeps a standing month done and the next month postable while an earlier one is reversed', async () => {
    await expect(request('2026-02')).rejects.toMatchObject({ code: 'DEPRECIATION_DONE', status: 409 });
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

  it('re-posts a reversed month for an active asset, clears checklists, and disposes accurately (#6861)', async () => {
    await postMonth('2026-03');
    // Both the reversed line and the new live line stay in the append-only table; only the live line counts.
    expect(await lineCount()).toBe(5);
    expect(await liveLineCountFor(cnc, '2026-03')).toBe(1);
    expect(await list()).toEqual([expect.objectContaining({ id: cnc, posted: '4000000', postedMonths: 4, lastPostedMonth: '2026-04', remaining: '32000000' })]);
    // Both checklists clear on their own once the reversed month is re-posted.
    expect((await monthClose('2026-03')).items.find((i) => i.key === 'depreciation')).toMatchObject({ count: 0 });
    expect(await yearOpen()).toBe(yearOpenBefore - 1);
    // Posting the re-posted month again is refused as already done.
    await expect(request('2026-03')).rejects.toMatchObject({ code: 'DEPRECIATION_DONE', status: 409 });

    // Disposal after re-post uses the exact 4 live months in 2141 (no double depreciation for March).
    const done = await end(cnc, '2026-04', 'disposed');
    const inbox = await voucher(done.proposalId as string);
    expect(inbox).toMatchObject({ issueDate: '2026-04-30', total: '36000000' });
    expect(inbox.journalVoucher.lines).toHaveLength(3);
    expect(inbox.journalVoucher.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account: '2141', debit: '4000000', credit: '0' }),
        expect.objectContaining({ account: '811', debit: '32000000', credit: '0' }),
        expect.objectContaining({ account: '2111', debit: '0', credit: '36000000' }),
      ]),
    );
    expect((await approve(done.proposalId as string)).code).toMatch(/^NVK/);
  });

  it('takes a reversed month out of 214 in the disposal voucher and refuses re-depreciating it after disposal (#6860, #6861)', async () => {
    const lathe = (await create(machine({ name: 'Máy phay CNC', cost: '36000000', months: 36, startMonth: '2026-05' }))).assetId;
    for (const month of ['2026-05', '2026-06', '2026-07']) await postMonth(month);
    await reverseMonth(lathe, '2026-06');
    // Posted and standing: May, July (2,000,000). June is reversed and goes to 811.
    const done = await end(lathe, '2026-07', 'disposed');
    const inbox = await voucher(done.proposalId as string);
    expect(inbox).toMatchObject({ issueDate: '2026-07-31', total: '36000000' });
    expect(inbox.journalVoucher.lines).toHaveLength(3);
    expect(inbox.journalVoucher.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account: '2141', debit: '2000000', credit: '0' }),
        expect.objectContaining({ account: '811', debit: '34000000', credit: '0' }),
        expect.objectContaining({ account: '2111', debit: '0', credit: '36000000' }),
      ]),
    );
    expect((await approve(done.proposalId as string)).code).toMatch(/^NVK/);

    // Re-depreciating June after disposal would expense it twice: strictly refused at both app and DB levels.
    await expect(request('2026-06')).rejects.toMatchObject({ code: 'DEPRECIATION_REVERSED', status: 409 });
    const entity = (await admin((c) => c.query<{ legal_entity_id: string }>('SELECT legal_entity_id FROM ludy_finance.fixed_asset WHERE org_id = $1 AND id = $2', [o.orgId, lathe]))).rows[0]?.legal_entity_id;
    await expect(
      admin((c) =>
        c.query('INSERT INTO ludy_finance.depreciation_line (org_id, asset_id, month, amount, entry_id, legal_entity_id) VALUES ($1, $2, $3, 1000000, $4, $5)', [o.orgId, lathe, '2026-06-01', randomUUID(), entity]),
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('counts distinct months on disposal so a re-posted month cannot mask an unposted month (#6861)', async () => {
    const drill = (await create(machine({ name: 'Máy khoan', cost: '12000000', months: 12, startMonth: '2026-08' }))).assetId;
    await postMonth('2026-08');
    await reverseMonth(drill, '2026-08');
    await postMonth('2026-08');
    // Two rows exist for 2026-08, zero for 2026-09: disposal at 2026-09 must still refuse.
    await expect(end(drill, '2026-09', 'disposed')).rejects.toMatchObject({ code: 'ASSET_DEPRECIATION_OPEN', status: 409 });
    await end(drill, '2026-08');
  });

  it('lets an asset be stopped before a reversed month, and disposed of with the reversed month left out', async () => {
    const other = (await create(machine({ name: 'Máy tiện', cost: '12000000', months: 12, startMonth: '2026-10' }))).assetId;
    for (const month of ['2026-10', '2026-11']) await postMonth(month);
    await reverseMonth(other, '2026-11');
    // November is reversed and beyond the stop month: stopping in October needs only October, which stands.
    const done = await end(other, '2026-10', 'written_off');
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
    const gap = (await create(machine({ name: 'Máy hàn', cost: '12000000', months: 12, startMonth: '2026-12' }))).assetId;
    await expect(end(gap, '2027-01', 'disposed')).rejects.toMatchObject({ code: 'ASSET_DEPRECIATION_OPEN', status: 409 });
    await end(gap, '2026-11');
  });

  it('serializes two concurrent re-posts for the same asset and month: exactly one wins (#6861)', async () => {
    // Command-level concurrency: two proposals requested while reversed, approved concurrently.
    const press = (await create(machine({ name: 'Máy ép thủy lực', cost: '12000000', months: 12, startMonth: '2027-01' }))).assetId;
    await postMonth('2027-01');
    await reverseMonth(press, '2027-01');
    const [p1, p2] = await Promise.all([request('2027-01'), request('2027-01')]);
    const settled = await Promise.allSettled([approve(p1.proposalId), approve(p2.proposalId)]);
    const won = settled.filter((r) => r.status === 'fulfilled');
    const lost = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]?.reason).toMatchObject({ code: 'DEPRECIATION_DONE', status: 409 });
    expect(await liveLineCountFor(press, '2027-01')).toBe(1);
    await end(press, '2027-01');

    // Database-trigger-level concurrency: two concurrent direct inserts for a reversed month serialize via advisory lock.
    const mill = (await create(machine({ name: 'Máy bào', cost: '12000000', months: 12, startMonth: '2027-02' }))).assetId;
    await postMonth('2027-02');
    await reverseMonth(mill, '2027-02');
    const entity = (await admin((c) => c.query<{ legal_entity_id: string }>('SELECT legal_entity_id FROM ludy_finance.fixed_asset WHERE org_id = $1 AND id = $2', [o.orgId, mill]))).rows[0]?.legal_entity_id;
    const directInsert = () =>
      admin((c) =>
        c.query('INSERT INTO ludy_finance.depreciation_line (org_id, asset_id, month, amount, entry_id, legal_entity_id) VALUES ($1, $2, $3, 1000000, $4, $5)', [o.orgId, mill, '2027-02-01', randomUUID(), entity]),
      );
    const dbSettled = await Promise.allSettled([directInsert(), directInsert()]);
    const dbWon = dbSettled.filter((r) => r.status === 'fulfilled');
    const dbLost = dbSettled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(dbWon).toHaveLength(1);
    expect(dbLost).toHaveLength(1);
    expect(dbLost[0]?.reason).toMatchObject({ code: '23505' });
    expect(await liveLineCountFor(mill, '2027-02')).toBe(1);
  });
});
