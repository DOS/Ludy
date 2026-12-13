// SPDX-License-Identifier: AGPL-3.0-only
// A month of depreciation whose entry was reversed is depreciated again (#6715, slice 2a), on PostgreSQL 17.
// depreciation_line keeps one line per asset, month and generation; the database lets generation n above 1 in only when generation n - 1 of the same asset and month exists with its
// entry reversed, so at most one line of a month is live. A month of an asset that has ended is not posted again: its disposal voucher takes it.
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

suite('re-depreciation of a reversed month (#6715)', () => {
  const dbName = `ludy_test_frp_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  type Org = { orgId: string; owner: string; admin: string; member: string };
  let o: Org;
  let b: Org;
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

  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@frp.test`, name: null });
  // Everything one org does, bound to that org: the member asks, the owner approves with a fresh second factor (P10, P11).
  const kit = (org: Org) => {
    const run = <T>(command: string, input: unknown, user = org.member) => rt.execute<T>(command, input, { actor: asUser(user), orgId: org.orgId, idempotencyKey: randomUUID() });
    const approve = async (proposalId: string) => {
      const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(org.owner), orgId: org.orgId });
      return rt.execute<{ code: string }>('kernel.proposal.approve', { id: proposalId, revision: detail.revision }, { actor: asMfa(org.owner), orgId: org.orgId });
    };
    const request = (month: string) => run<{ proposalId: string }>('kernel.proposal.request', { command: 'finance.depreciation.record', input: { month } });
    const postMonth = async (month: string) => approve((await request(month)).proposalId);
    const create = (input: FixedAssetCreate) => run<{ assetId: string }>('finance.fixed_asset.create', input);
    const list = () => rt.query<FixedAsset[]>('finance.fixed_assets.list', {}, { actor: asUser(org.member), orgId: org.orgId });
    const end = (assetId: string, month: string, disposal?: 'disposed' | 'written_off') =>
      run<{ assetId: string; proposalId: string | null }>('finance.fixed_asset.end', { assetId, month, reason: 'Hỏng không sửa được', ...(disposal ? { disposal } : {}) }, org.admin);
    // Reverses the entry of the latest line of `assetId` for `month`.
    const reverseMonth = async (assetId: string, month: string) => {
      const row = await admin(async (c) =>
        (
          await c.query(
            `SELECT d.entry_id, e.entry_date::text AS date FROM ludy_finance.depreciation_line d JOIN ludy_finance.journal_entry e ON e.org_id = d.org_id AND e.id = d.entry_id
              WHERE d.org_id = $1 AND d.asset_id = $2 AND d.month = $3 ORDER BY d.generation DESC LIMIT 1`,
            [org.orgId, assetId, `${month}-01`],
          )
        ).rows[0],
      );
      const asked = await run<{ proposalId: string }>('kernel.proposal.request', { command: 'finance.journal.reverse', input: { entryId: row.entry_id, entryDate: row.date, reason: 'Khấu hao sai' } });
      await approve(asked.proposalId);
    };
    const lines = (assetId: string, month: string) =>
      admin(async (c) => (await c.query(`SELECT generation, entry_id FROM ludy_finance.depreciation_line WHERE org_id = $1 AND asset_id = $2 AND month = $3 ORDER BY generation`, [org.orgId, assetId, `${month}-01`])).rows as Array<{ generation: number; entry_id: string }>);
    return { run, approve, request, postMonth, create, list, end, reverseMonth, lines };
  };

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
    const makeOrg = async (label: string): Promise<Org> => {
      const owner = await person(`${label}-owner`);
      const { orgId } = await createOrg(rt, asUser(owner), `Org ${label} ${randomUUID().slice(0, 6)}`);
      // A second approver, so the owner may approve what the admin asked for (P10, four-eyes).
      const second = await person(`${label}-admin`);
      const org = { orgId, owner, admin: second, member: await person(`${label}-member`) };
      for (const [user, role] of [
        [org.member, 'member'],
        [second, 'admin'],
      ] as const) {
        await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, user, role]));
      }
      return org;
    };
    o = await makeOrg('a');
    b = await makeOrg('b');
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });


  const voucher = (org: Org, proposalId: string) =>
    rt.query<{
      journalVoucher: {
        total: string;
        lines: Array<{ account: string; debit: string; credit: string }>;
        heldBack?: Array<{ assetId: string; name: string; month: string }>;
      };
    }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(org.owner), orgId: org.orgId });
  // The entry of the i-th line of a month (the tests name lines they know exist).
  const entryAt = (rows: Array<{ entry_id: string }>, i: number): string => {
    const row = rows[i];
    if (!row) throw new Error(`no line at ${i}`);
    return row.entry_id;
  };
  // An insert as the table's owner (the trigger fires for every writer): a line for the month with a given generation, naming any entry.
  const insertLine = (org: Org, assetId: string, month: string, generation: number, entryId: string) =>
    admin((c) =>
      c.query(`INSERT INTO ludy_finance.depreciation_line (org_id, asset_id, month, amount, entry_id, generation) VALUES ($1, $2, $3, 1000000, $4, $5)`, [org.orgId, assetId, `${month}-01`, entryId, generation]),
    );

  let press = '';

  it('posts a reversed month again as the next generation, one live line at a time', async () => {
    const A = kit(o);
    press = (await A.create(machine({ name: 'Máy ép', cost: '12000000', months: 12 }))).assetId;
    await A.postMonth('2026-01');
    const first = await A.lines(press, '2026-01');
    expect(first.map((l) => l.generation)).toEqual([1]);
    // The month stands: it is done, and the database refuses a second generation while the first is live.
    await expect(A.request('2026-01')).rejects.toMatchObject({ code: 'DEPRECIATION_DONE' });
    await expect(insertLine(o, press, '2026-01', 2, entryAt(first, 0))).rejects.toMatchObject({ code: '23514' });
    // Reversed: posting it again is allowed, and the register counts the new line only.
    await A.reverseMonth(press, '2026-01');
    expect((await A.list()).find((a) => a.id === press)).toMatchObject({ posted: '0', postedMonths: 0, lastPostedMonth: null });
    await A.postMonth('2026-01');
    const second = await A.lines(press, '2026-01');
    expect(second.map((l) => l.generation)).toEqual([1, 2]);
    expect(entryAt(second, 1)).not.toBe(entryAt(second, 0));
    expect((await A.list()).find((a) => a.id === press)).toMatchObject({ posted: '1000000', postedMonths: 1, lastPostedMonth: '2026-01', remaining: '11000000' });
    await expect(A.request('2026-01')).rejects.toMatchObject({ code: 'DEPRECIATION_DONE' });
  });

  it('lets generation 3 in after generation 2 is reversed, and refuses a generation that skips or repeats one', async () => {
    const A = kit(o);
    const rows = await A.lines(press, '2026-01');
    const one = entryAt(rows, 0);
    const two = entryAt(rows, 1);
    // Generation 2 is live: generation 3 is refused. Generation 4 has no generation 3 to follow.
    await expect(insertLine(o, press, '2026-01', 3, two)).rejects.toMatchObject({ code: '23514' });
    await expect(insertLine(o, press, '2026-01', 4, one)).rejects.toMatchObject({ code: '23514' });
    // A generation is written once.
    await expect(insertLine(o, press, '2026-01', 2, one)).rejects.toMatchObject({ code: '23505' });
    await A.reverseMonth(press, '2026-01');
    await A.postMonth('2026-01');
    expect((await A.lines(press, '2026-01')).map((l) => l.generation)).toEqual([1, 2, 3]);
    expect((await A.list()).find((a) => a.id === press)).toMatchObject({ posted: '1000000', postedMonths: 1 });
  });

  it('lets one of two concurrent re-posts of a reversed month in', async () => {
    const A = kit(o);
    await A.reverseMonth(press, '2026-01');
    const three = entryAt(await A.lines(press, '2026-01'), 2);
    const results = await Promise.allSettled([insertLine(o, press, '2026-01', 4, three), insertLine(o, press, '2026-01', 4, three)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ code: '23505' });
    expect((await A.lines(press, '2026-01')).map((l) => l.generation)).toEqual([1, 2, 3, 4]);
  });

  it('never lets the reversed line of another org satisfy the check', async () => {
    const B = kit(b);
    const mine = (await B.create(machine({ name: 'Máy ép B', cost: '12000000', months: 2 }))).assetId;
    await B.postMonth('2026-01');
    const live = entryAt(await B.lines(mine, '2026-01'), 0);
    // Org A has a reversed month 2026-01 for its own asset; org B's line is live, so its second generation is refused all the same.
    await expect(insertLine(b, mine, '2026-01', 2, live)).rejects.toMatchObject({ code: '23514' });
    expect(await B.lines(mine, '2026-01')).toHaveLength(1);
  });

  it('does not depreciate again a reversed month of an asset ended with a disposal: its voucher takes it', async () => {
    const B = kit(b);
    const lathe = (await B.create(machine({ name: 'Máy tiện', cost: '12000000', months: 12, startMonth: '2026-03' }))).assetId;
    await B.postMonth('2026-03');
    await B.reverseMonth(lathe, '2026-03');
    const done = await B.end(lathe, '2026-03', 'written_off');
    const inbox = await voucher(b, done.proposalId as string);
    // Nothing of March stands: the whole cost goes to 811.
    expect(inbox.journalVoucher.lines).toEqual(
      expect.arrayContaining([expect.objectContaining({ account: '811', debit: '12000000', credit: '0' }), expect.objectContaining({ account: '2111', debit: '0', credit: '12000000' })]),
    );
    // Approve the disposal proposal so the asset is ended (#8506), then verify March cannot be depreciated again.
    await B.approve(done.proposalId as string);
    await expect(B.request('2026-03')).rejects.toMatchObject({ code: 'DEPRECIATION_REVERSED', status: 409 });
    expect(await B.lines(lathe, '2026-03')).toHaveLength(1);
  });

  it('does not depreciate again a reversed month of an asset that has ended, whatever it ended as', async () => {
    const B = kit(b);
    const saw = (await B.create(machine({ name: 'Máy cưa', cost: '12000000', months: 12, startMonth: '2026-04' }))).assetId;
    await B.postMonth('2026-04');
    await B.reverseMonth(saw, '2026-04');
    await B.end(saw, '2026-04');
    await expect(B.request('2026-04')).rejects.toMatchObject({ code: 'DEPRECIATION_REVERSED', status: 409 });
    expect((await B.lines(saw, '2026-04')).map((l) => l.generation)).toEqual([1]);
  });

  it('lists reversed months held back for ended assets when active assets are proposed in the same month (#6909)', async () => {
    const B = kit(b);
    const drill = (await B.create(machine({ name: 'Máy khoan', cost: '12000000', months: 12, startMonth: '2026-05' }))).assetId;
    const grinder = (await B.create(machine({ name: 'Máy mài', cost: '12000000', months: 12, startMonth: '2026-05' }))).assetId;
    const first = await B.request('2026-05');
    // No ended asset is held back yet: heldBack is omitted.
    expect((await voucher(b, first.proposalId)).journalVoucher.heldBack).toBeUndefined();
    await B.approve(first.proposalId);
    // Reverse May and end the grinder so only the active drill is re-posted while the grinder is held back.
    await B.reverseMonth(grinder, '2026-05');
    await B.end(grinder, '2026-05');
    const second = await B.request('2026-05');
    const detail = await voucher(b, second.proposalId);
    expect(detail.journalVoucher.total).toBe('1000000');
    expect(detail.journalVoucher.heldBack).toEqual([{ assetId: grinder, name: 'Máy mài', month: '2026-05' }]);
    await B.approve(second.proposalId);
    expect((await B.lines(drill, '2026-05')).map((l) => l.generation)).toEqual([1, 2]);
    expect((await B.lines(grinder, '2026-05')).map((l) => l.generation)).toEqual([1]);
  });

  it('counts distinct months on disposal so a re-posted month never bypasses an unposted month (#8439)', async () => {
    const B = kit(b);
    const cutter = (await B.create(machine({ name: 'Máy cắt 2 gen', cost: '12000000', months: 12, startMonth: '2026-07' }))).assetId;
    await B.postMonth('2026-07');
    await B.reverseMonth(cutter, '2026-07');
    await B.postMonth('2026-07');
    expect((await B.lines(cutter, '2026-07')).map((l) => l.generation)).toEqual([1, 2]);
    // Two rows exist for 2026-07 (gen 1 and gen 2), but 2026-08 has not been posted: disposal through 2026-08 must be refused.
    await expect(B.end(cutter, '2026-08', 'disposed')).rejects.toMatchObject({ code: 'ASSET_DEPRECIATION_OPEN', status: 409 });
  });
});
