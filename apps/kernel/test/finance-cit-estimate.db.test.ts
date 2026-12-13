// SPDX-License-Identifier: AGPL-3.0-only
// The quarterly CIT estimate worksheet (#6710, slice 1) on PostgreSQL 17: known entries are posted and finance.cit.estimate must give the profit before tax of the year to date (the CIT expense 821 and the closing entries
// left out), the rate of the dated table from the prior year's revenue base (511 less 521 plus 515 and 711: exempt up to 1 billion from 2026, 15%, 17%, the standard 20% above the top band, and the standard 20% where the books do not cover the whole prior year), the estimate of the
// year to date and of the quarter (a loss quarter lowers it), and what 3334 holds (a true-up of a prior year, tagged [cit-prior:YEAR], is not an accrual of the year); refuse a household, a year before the table and a quarter that has not begun; read a quarter that is running up to today; keep to the
// entities a member may read and to the org; and write nothing. The rules themselves are unit-tested in modules/finance/test/cit-estimate.test.ts.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database (CI only: a run without it is skipped, not passed).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { FinanceCitEstimate } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the quarterly CIT estimate worksheet (#6710)', () => {
  const dbName = `ludy_test_cit_estimate_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let orgId = '';
  let owner = '';
  let member = '';
  let main = '';
  let mid = '';
  let big = '';
  let fresh = '';
  let exemptCo = '';
  let trueUpCo = '';
  let youngCo = '';
  let newCo = '';
  let relatedCo = '';
  let filedCo = '';
  let empty = '';
  let home = '';
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  // A balanced entry of one entity, written by the database owner (the triggers fire as for any writer).
  async function entry(entity: string, date: string, lines: Array<[string, number, number]>, description = 'Bút toán thử'): Promise<void> {
    await admin(async (a) => {
      await a.query('BEGIN');
      try {
        const id = (
          await a.query<{ id: string }>(
            `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, $5, 'finance.journal_voucher', $3, $4) RETURNING id`,
            [orgId, date, randomUUID(), entity, description],
          )
        ).rows[0]?.id as string;
        let no = 1;
        for (const [account, debit, credit] of lines) {
          await a.query('INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, $3, $4, $5, $6)', [orgId, id, no++, account, debit, credit]);
        }
        await a.query('COMMIT');
      } catch (error) {
        await a.query('ROLLBACK');
        throw error;
      }
    });
  }

  const estimate = (input: { quarter?: string; legalEntityId?: string }, user = owner, org = orgId) =>
    rt.query<FinanceCitEstimate>('finance.cit.estimate', { quarter: '2026-Q3', ...input }, { actor: asUser(user), orgId: org });
  const refusal = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as { code?: string; status?: number });
  const counts = () =>
    admin(async (a) => ({
      entries: (await a.query<{ n: string }>('SELECT count(*) AS n FROM ludy_finance.journal_entry')).rows[0]?.n,
      lines: (await a.query<{ n: string }>('SELECT count(*) AS n FROM ludy_finance.journal_line')).rows[0]?.n,
      audit: (await a.query<{ n: string }>('SELECT count(*) AS n FROM ludy_kernel.audit_event')).rows[0]?.n,
      outbox: (await a.query<{ n: string }>('SELECT count(*) AS n FROM ludy_kernel.outbox_event')).rows[0]?.n,
    }));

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
    const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@cit-estimate.test`, name: null });
    owner = await person('owner');
    member = await person('member');
    ({ orgId } = await createOrg(rt, asUser(owner), 'Ước tính TNDN'));
    await admin(async (a) => {
      main = (await a.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string;
      const entity = async (name: string, kind = 'company') =>
        (await a.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, $2, $3, $4) RETURNING id`, [orgId, name, kind, owner])).rows[0]?.id as string;
      mid = await entity('Công ty doanh thu vừa');
      big = await entity('Công ty doanh thu lớn');
      fresh = await entity('Công ty mới có sổ từ 2026');
      exemptCo = await entity('Công ty doanh thu 1 tỷ');
      trueUpCo = await entity('Công ty có điều chỉnh thuế năm trước');
      youngCo = await entity('Công ty lập giữa năm 2025');
      newCo = await entity('Công ty lập năm 2026');
      relatedCo = await entity('Công ty liên kết');
      filedCo = await entity('Công ty có tờ khai');
      empty = await entity('Pháp nhân chưa có sổ');
      home = await entity('Hộ kinh doanh', 'household');
      // The exempt company keeps TT99 books from the start of 2025 (its chart has 521 and 511, the TT133 chart has neither 521 nor 5111 split), set before it has any entry.
      await a.query(`INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from) VALUES ($1, $2, 'tt99', '2026.1', '2025-01-01')`, [orgId, exemptCo]);
      await a.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgId, member]);
      // The member reads the fresh company only.
      await a.query(`INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`, [orgId, member, fresh, owner]);
    });

    // The main company. Its books begin on 1 January 2025, so the whole prior year is in them. 2025: sales of 2,000,000,000 (within the 3 billion band: 15%), then the year closed to 911 on 31 December, which
    // must not take the revenue away, and 10,000,000 owed on 3334 at the end of the year (booked as CIT expense on 821: the TT133 chart has no 8211).
    await entry(main, '2025-01-01', [['131', 2000000000, 0], ['5111', 0, 2000000000]]);
    await entry(main, '2025-12-31', [['821', 10000000, 0], ['3334', 0, 10000000]]);
    await entry(main, '2025-12-31', [['5111', 2000000000, 0], ['911', 0, 2000000000]]);
    // 2026. Q1: sales 1,000,000,000 and cost 400,000,000 (profit 600,000,000). Q2: sales 500,000,000 and cost 800,000,000 (a loss of 300,000,000), and a provisional payment of 50,000,000 on 3334 on 30 April.
    // Q3: sales 700,000,000, cost of goods 100,000,000 (profit 600,000,000) and the CIT expense of 120,000,000 booked on 821 / 3334 on 30 September, which is not part of the profit before tax.
    await entry(main, '2026-02-10', [['131', 1000000000, 0], ['5111', 0, 1000000000]]);
    await entry(main, '2026-02-20', [['6422', 400000000, 0], ['331', 0, 400000000]]);
    await entry(main, '2026-04-30', [['3334', 50000000, 0], ['1121', 0, 50000000]]);
    await entry(main, '2026-05-10', [['131', 500000000, 0], ['5111', 0, 500000000]]);
    await entry(main, '2026-05-20', [['6422', 800000000, 0], ['331', 0, 800000000]]);
    await entry(main, '2026-08-10', [['131', 700000000, 0], ['5111', 0, 700000000]]);
    await entry(main, '2026-08-20', [['632', 100000000, 0], ['156', 0, 100000000]]);
    await entry(main, '2026-09-30', [['821', 120000000, 0], ['3334', 0, 120000000]]);

    // A company of 10 billion in 2025 (the 17% band) and one of 60 billion (above the top band), each with a profit of the first quarter of 2026.
    await entry(mid, '2025-01-01', [['131', 10000000000, 0], ['5111', 0, 10000000000]]);
    await entry(mid, '2026-02-10', [['131', 1000000000, 0], ['5111', 0, 1000000000]]);
    await entry(mid, '2026-02-20', [['6422', 200000000, 0], ['331', 0, 200000000]]);
    await entry(big, '2025-01-01', [['131', 60000000000, 0], ['5111', 0, 60000000000]]);
    await entry(big, '2026-02-10', [['131', 300000000, 0], ['5111', 0, 300000000]]);
    await entry(big, '2026-02-20', [['6422', 200000000, 0], ['331', 0, 200000000]]);

    // A company whose 2025 revenue base is exactly 1,000,000,000: sales 1,200,000,000 less deductions 300,000,000 (521), plus financial income 80,000,000 (515) and other income 20,000,000 (711). It is exempt in 2026 (the edge is
    // included), so its first quarter's profit of 80,000,000 estimates no tax.
    await entry(exemptCo, '2025-01-01', [['131', 1200000000, 0], ['511', 0, 1200000000]]);
    await entry(exemptCo, '2025-03-01', [['521', 300000000, 0], ['131', 0, 300000000]]);
    await entry(exemptCo, '2025-06-01', [['112', 80000000, 0], ['515', 0, 80000000]]);
    await entry(exemptCo, '2025-09-01', [['112', 20000000, 0], ['711', 0, 20000000]]);
    await entry(exemptCo, '2026-02-10', [['131', 100000000, 0], ['511', 0, 100000000]]);
    await entry(exemptCo, '2026-02-20', [['6422', 20000000, 0], ['331', 0, 20000000]]);

    // A company of 2,000,000,000 in 2025 (15%) with a profit of 600,000,000 in the first quarter of 2026 (estimate 90,000,000). On 3334 it holds an accrual of 20,000,000 and a true-up of 2025's tax of 7,000,000 tagged
    // [cit-prior:2025]: only the accrual counts as this year's.
    await entry(trueUpCo, '2025-01-01', [['131', 2000000000, 0], ['5111', 0, 2000000000]]);
    await entry(trueUpCo, '2026-02-10', [['131', 1000000000, 0], ['5111', 0, 1000000000]]);
    await entry(trueUpCo, '2026-02-20', [['6422', 400000000, 0], ['331', 0, 400000000]]);
    await entry(trueUpCo, '2026-03-10', [['821', 20000000, 0], ['3334', 0, 20000000]], 'Trích trước thuế TNDN tạm tính');
    await entry(trueUpCo, '2026-03-15', [['821', 7000000, 0], ['3334', 0, 7000000]], 'Điều chỉnh thuế TNDN năm 2025 [cit-prior:2025]');
    // A tag that names the year being estimated is not a true-up of a prior year: it stays an accrual of 2026.
    await entry(trueUpCo, '2026-03-20', [['821', 3000000, 0], ['3334', 0, 3000000]], 'Trích trước thuế TNDN năm 2026 [cit-prior:2026]');

    // A company set up in the middle of 2025 (its books begin on 20 June, 400,000,000 of sales to the end of the year) with a profit of 800,000,000 in the first quarter of 2026.
    await entry(youngCo, '2025-06-20', [['131', 400000000, 0], ['5111', 0, 400000000]]);
    await entry(youngCo, '2026-02-10', [['131', 1000000000, 0], ['5111', 0, 1000000000]]);
    await entry(youngCo, '2026-02-20', [['6422', 200000000, 0], ['331', 0, 200000000]]);
    // A company set up in March 2026 (its books begin then): a first period, with a profit of 800,000,000 in the first quarter.
    await entry(newCo, '2026-03-10', [['131', 1000000000, 0], ['5111', 0, 1000000000]]);
    await entry(newCo, '2026-03-20', [['6422', 200000000, 0], ['331', 0, 200000000]]);
    // A company with 500,000,000 of sales in 2025 (exempt in 2026) and a profit of 800,000,000 in the first quarter of 2026; and a company whose books begin in 2026 (prior year unknown) with the same profit.
    await entry(relatedCo, '2025-01-01', [['131', 500000000, 0], ['5111', 0, 500000000]]);
    await entry(relatedCo, '2026-02-10', [['131', 1000000000, 0], ['5111', 0, 1000000000]]);
    await entry(relatedCo, '2026-02-20', [['6422', 200000000, 0], ['331', 0, 200000000]]);
    await entry(filedCo, '2026-02-10', [['131', 1000000000, 0], ['5111', 0, 1000000000]]);
    await entry(filedCo, '2026-02-20', [['6422', 200000000, 0], ['331', 0, 200000000]]);

    // A company whose books begin on 10 January 2026: it has no prior year in them, so the standard rate is used and the worksheet says so.
    await entry(fresh, '2026-01-10', [['131', 500000000, 0], ['5111', 0, 500000000]]);
    // The household has books too; a household pays no CIT.
    await entry(home, '2026-04-10', [['111', 600000, 0], ['511', 0, 600000]]);
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('reads the first quarter: profit before tax, the 15% rate from the prior year\'s revenue and the estimate', async () => {
    const s = await estimate({ quarter: '2026-Q1', legalEntityId: main });
    expect(s).toMatchObject({
      quarter: '2026-Q1',
      legalEntityId: main,
      year: 2026,
      from: '2026-01-01',
      to: '2026-03-31',
      quarterEnded: true,
      calendarYear: true,
      empty: false,
      profitYtd: '600000000',
      profitQuarter: '600000000',
      estimateYtd: '90000000',
      estimateQuarter: '90000000',
      booked: { debit: '0', credit: '0', balance: '10000000', priorYearTrueUps: '0' },
      toBook: '90000000',
    });
    // The prior year's sales revenue is read with the year's closing entries left out, so it is 2,000,000,000 and not 0.
    expect(s.rate).toEqual({
      percent: '15',
      basis: 'reduced_15',
      priorYearRevenue: '2000000000',
      revenueSource: 'books',
      scaledMonths: null,
      unscaledRevenue: null,
      priorYearParts: { sales: '2000000000', deductions: '0', financial: '0', other: '0' },
      source: 'Luật 67/2025/QH15 Điều 10 khoản 2',
    });
    expect(s.notCounted).toEqual(['non_deductible', 'incentives', 'loss_carry_forward', 'related_party', 'excluded_income']);
  });

  it('lets a loss quarter lower the estimate of the year to date, and keeps the quarters adding up', async () => {
    const q2 = await estimate({ quarter: '2026-Q2', legalEntityId: main });
    expect(q2).toMatchObject({ profitYtd: '300000000', profitQuarter: '-300000000', estimateYtd: '45000000', estimateQuarter: '-45000000' });
    const q3 = await estimate({ quarter: '2026-Q3', legalEntityId: main });
    expect(q3).toMatchObject({ profitYtd: '900000000', profitQuarter: '600000000', estimateYtd: '135000000', estimateQuarter: '90000000', toBook: '15000000' });
    // 90,000,000 + (-45,000,000) + 90,000,000 is the 135,000,000 of the year to date.
    const q1 = await estimate({ quarter: '2026-Q1', legalEntityId: main });
    expect([q1, q2, q3].reduce((t, s) => t + Number(s.estimateQuarter), 0)).toBe(Number(q3.estimateYtd));
  });

  it('leaves the CIT expense 821 out of the profit and shows 3334 as the books hold it', async () => {
    // The 821 / 3334 entry of 120,000,000 on 30 September does not change the profit before tax (900,000,000 above).
    const q3 = await estimate({ quarter: '2026-Q3', legalEntityId: main });
    expect(q3.profitYtd).toBe('900000000');
    // This year: the payment of 50,000,000 debited and the 120,000,000 credited; the balance holds the 10,000,000 of the end of 2025 too (credit positive: owed).
    expect(q3.booked).toEqual({ debit: '50000000', credit: '120000000', balance: '80000000', priorYearTrueUps: '0' });
    // The credits of the year (120,000,000) are what was accrued; the debit (a payment) does not reduce what is still to book: 135,000,000 less 120,000,000.
    expect(q3.toBook).toBe('15000000');
    const q2 = await estimate({ quarter: '2026-Q2', legalEntityId: main });
    expect(q2.booked).toEqual({ debit: '50000000', credit: '0', balance: '-40000000', priorYearTrueUps: '0' });
  });

  it('uses 17% for a prior year between 3 and 50 billion, and the standard 20% above the top band', async () => {
    const m = await estimate({ quarter: '2026-Q1', legalEntityId: mid });
    expect(m.rate).toMatchObject({ percent: '17', basis: 'reduced_17', priorYearRevenue: '10000000000', source: 'Luật 67/2025/QH15 Điều 10 khoản 3' });
    expect(m).toMatchObject({ profitYtd: '800000000', estimateYtd: '136000000' });
    const b = await estimate({ quarter: '2026-Q1', legalEntityId: big });
    expect(b.rate).toMatchObject({ percent: '20', basis: 'standard_over_ceiling', priorYearRevenue: '60000000000', source: 'Luật 67/2025/QH15 Điều 10 khoản 1' });
    expect(b).toMatchObject({ profitYtd: '100000000', estimateYtd: '20000000' });
  });

  it('is exempt from 2026 when the prior year\'s revenue base (511 less 521 plus 515 and 711) is exactly 1 billion, and estimates no tax', async () => {
    const s = await estimate({ quarter: '2026-Q1', legalEntityId: exemptCo });
    expect(s.rate).toEqual({
      percent: '0',
      basis: 'exempt',
      priorYearRevenue: '1000000000',
      revenueSource: 'books',
      scaledMonths: null,
      unscaledRevenue: null,
      priorYearParts: { sales: '1200000000', deductions: '300000000', financial: '80000000', other: '20000000' },
      source: 'Nghị định 320/2025/NĐ-CP Điều 4 khoản 15.3 (thêm bởi Nghị định 141/2026/NĐ-CP Điều 2)',
    });
    expect(s).toMatchObject({ profitYtd: '80000000', estimateYtd: '0', estimateQuarter: '0', toBook: '0' });
  });

  it('leaves a true-up tagged [cit-prior:YEAR] out of what the year has accrued, so it does not lower the year-end amount', async () => {
    const s = await estimate({ quarter: '2026-Q1', legalEntityId: trueUpCo });
    expect(s).toMatchObject({ profitYtd: '600000000', estimateYtd: '90000000' });
    // Three credits on 3334: the accrual of 20,000,000, the true-up of 2025 (7,000,000) and an entry tagged with the year itself (3,000,000, an accrual). Only the true-up is left out: 90,000,000 less 23,000,000.
    expect(s.booked).toMatchObject({ credit: '30000000', priorYearTrueUps: '7000000' });
    expect(s.toBook).toBe('67000000');
  });

  const setInput = (entity: string, year: number, patch: Partial<{ foundedOn: string | null; filedRevenue: string | null; expectedRevenue: string | null; relatedCompany: boolean }> = {}, user = owner) =>
    rt.execute<{ year: number; legalEntityId: string }>(
      'finance.cit.year_input.set',
      { year, legalEntityId: entity, foundedOn: null, filedRevenue: null, expectedRevenue: null, relatedCompany: false, ...patch },
      { actor: asUser(user), orgId, idempotencyKey: randomUUID() },
    );

  it('scales a prior year of fewer than 12 months once a person gives the founding date, and not before', async () => {
    // Books begin on 20 June 2025: without the founding date the prior year is not known, so the standard rate.
    const before = await estimate({ quarter: '2026-Q1', legalEntityId: youngCo });
    expect(before.rate).toMatchObject({ percent: '20', basis: 'standard_unknown_revenue', priorYearRevenue: null });
    expect(before.estimateYtd).toBe('160000000');
    expect((await setInput(youngCo, 2025, { foundedOn: '2025-06-15' }))).toEqual({ year: 2025, legalEntityId: youngCo });
    const after = await estimate({ quarter: '2026-Q1', legalEntityId: youngCo });
    // 400,000,000 over the 7 months of June to December is 685,714,286 a year: exempt.
    expect(after.rate).toMatchObject({ percent: '0', basis: 'exempt', priorYearRevenue: '685714286', revenueSource: 'books', scaledMonths: 7, unscaledRevenue: '400000000' });
    expect(after.estimateYtd).toBe('0');
    expect(after.inputs.priorYear).toEqual({
      foundedOn: '2025-06-15',
      filedRevenue: null,
      expectedRevenue: null,
      relatedCompany: false,
      hasRelatedPartyTransactions: false,
      priorDisallowedInterestCarryforward: [],
      registeredCharterCapital: null,
    });
    expect(after.inputs.thisYear.foundedOn).toBeNull();
    // The filed return's figure takes the books' place, and is scaled the same way: 600,000,000 in 7 months is 1,028,571,429, just above the exemption.
    await setInput(youngCo, 2025, { foundedOn: '2025-06-15', filedRevenue: '600000000' });
    const filed = await estimate({ quarter: '2026-Q1', legalEntityId: youngCo });
    expect(filed.rate).toMatchObject({ percent: '15', basis: 'reduced_15', priorYearRevenue: '1028571429', revenueSource: 'filed_return', scaledMonths: 7, unscaledRevenue: '600000000' });
    expect(filed.rate.priorYearParts).toBeNull();
    expect(filed.estimateYtd).toBe('120000000');
  });

  it('rests a first period on the revenue a person expects, exempt up to 1 billion, 15% above', async () => {
    // No founding date entered: the books begin in 2026 and the prior year is not known.
    expect((await estimate({ quarter: '2026-Q1', legalEntityId: newCo })).rate).toMatchObject({ percent: '20', basis: 'standard_unknown_revenue' });
    await setInput(newCo, 2026, { foundedOn: '2026-03-01', expectedRevenue: '2500000000' });
    const fifteen = await estimate({ quarter: '2026-Q1', legalEntityId: newCo });
    expect(fifteen.rate).toMatchObject({ percent: '15', basis: 'reduced_15', priorYearRevenue: '2500000000', revenueSource: 'expected', scaledMonths: null });
    expect(fifteen.estimateYtd).toBe('120000000');
    expect(fifteen.inputs.thisYear).toEqual({
      foundedOn: '2026-03-01',
      filedRevenue: null,
      expectedRevenue: '2500000000',
      relatedCompany: false,
      hasRelatedPartyTransactions: false,
      priorDisallowedInterestCarryforward: [],
      registeredCharterCapital: null,
    });
    await setInput(newCo, 2026, { foundedOn: '2026-03-01', expectedRevenue: '800000000' });
    const exempt = await estimate({ quarter: '2026-Q1', legalEntityId: newCo });
    expect(exempt.rate).toMatchObject({ percent: '0', basis: 'exempt', priorYearRevenue: '800000000', revenueSource: 'expected' });
    expect(exempt.estimateYtd).toBe('0');
    // A first period with no expected revenue entered uses the standard rate.
    await setInput(newCo, 2026, { foundedOn: '2026-03-01' });
    expect((await estimate({ quarter: '2026-Q1', legalEntityId: newCo })).rate).toMatchObject({ percent: '20', basis: 'standard_unknown_revenue', revenueSource: null });
  });

  it('forces the standard rate on a related company, whatever its revenue, and takes the flag back', async () => {
    expect((await estimate({ quarter: '2026-Q1', legalEntityId: relatedCo })).rate).toMatchObject({ percent: '0', basis: 'exempt' });
    await setInput(relatedCo, 2026, { relatedCompany: true });
    const related = await estimate({ quarter: '2026-Q1', legalEntityId: relatedCo });
    expect(related.rate).toMatchObject({
      percent: '20',
      basis: 'standard_related_company',
      priorYearRevenue: null,
      source: 'Nghị định 320/2025/NĐ-CP Điều 11 khoản 4 điểm c; Nghị định 320/2025/NĐ-CP Điều 4 khoản 15.3 điểm d',
    });
    expect(related.estimateYtd).toBe('160000000');
    expect(related.inputs.thisYear.relatedCompany).toBe(true);
    await setInput(relatedCo, 2026, { relatedCompany: false });
    expect((await estimate({ quarter: '2026-Q1', legalEntityId: relatedCo })).rate).toMatchObject({ percent: '0', basis: 'exempt' });
  });

  it('takes the revenue of the filed return where the books do not know the prior year', async () => {
    await setInput(filedCo, 2025, { filedRevenue: '2000000000' });
    const s = await estimate({ quarter: '2026-Q1', legalEntityId: filedCo });
    expect(s.rate).toMatchObject({ percent: '15', basis: 'reduced_15', priorYearRevenue: '2000000000', revenueSource: 'filed_return', scaledMonths: null, unscaledRevenue: null });
    expect(s.estimateYtd).toBe('120000000');
    expect(s.inputs.priorYear.filedRevenue).toBe('2000000000');
  });

  it('audits every change of the facts with the ones it replaced, and no name or text', async () => {
    const rows = await admin(async (a) => (await a.query<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.cit.year_input.set' AND outcome = 'ok' ORDER BY occurred_at, id", [orgId])).rows.map((r) => r.detail));
    expect(rows.length).toBeGreaterThanOrEqual(8);
    const related = rows.find((d) => d.legal_entity_id === relatedCo && d.related_company === true);
    expect(related).toMatchObject({ year: 2026, previous_related_company: false, founded_on: null, filed_revenue: null });
    const back = rows.find((d) => d.legal_entity_id === relatedCo && d.related_company === false && d.previous_related_company === true);
    expect(back).toBeDefined();
  });

  it('refuses a household, a founding date in the future or in another year, an amount that is not whole, a year too early, a member and a system actor', async () => {
    expect(await refusal(setInput(home, 2026))).toMatchObject({ code: 'CIT_NOT_FOR_COMPANY', status: 422 });
    expect(await refusal(setInput(main, 2099, { foundedOn: '2099-01-01' }))).toMatchObject({ code: 'CIT_FOUNDED_FUTURE', status: 422 });
    expect(await refusal(setInput(main, 2026, { foundedOn: '2025-06-01' }))).toMatchObject({ status: 422 });
    expect(await refusal(setInput(main, 2026, { expectedRevenue: '10.5' }))).toMatchObject({ status: 422 });
    expect(await refusal(setInput(main, 2023))).toMatchObject({ status: 422 });
    expect(await refusal(setInput(fresh, 2026, {}, member))).toMatchObject({ status: 403 });
    expect(await refusal(rt.execute('finance.cit.year_input.set', { year: 2026, foundedOn: null, filedRevenue: null, expectedRevenue: null, relatedCompany: false }, { actor: { type: 'system' as const, component: 'finance.cit_year_input.test' }, orgId, idempotencyKey: randomUUID() }))).toMatchObject({ status: 403 });
  });

  it('keeps one row per entity and year: setting a year again changes the row, never adds one', async () => {
    const count = () => admin(async (a) => Number((await a.query<{ n: string }>('SELECT count(*) AS n FROM ludy_finance.cit_year_input WHERE legal_entity_id = $1 AND tax_year = 2026', [relatedCo])).rows[0]?.n));
    expect(await count()).toBe(1);
    await setInput(relatedCo, 2026, { relatedCompany: true });
    await setInput(relatedCo, 2026, { relatedCompany: false });
    expect(await count()).toBe(1);
  });

  it('uses the standard rate and says why when the books do not cover the whole prior year', async () => {
    const s = await estimate({ quarter: '2026-Q1', legalEntityId: fresh });
    expect(s.rate).toEqual({ percent: '20', basis: 'standard_unknown_revenue', priorYearRevenue: null, revenueSource: null, scaledMonths: null, unscaledRevenue: null, priorYearParts: null, source: 'Luật 67/2025/QH15 Điều 10 khoản 1' });
    expect(s).toMatchObject({ profitYtd: '500000000', estimateYtd: '100000000' });
  });

  it('gives an entity with no books an empty worksheet of zeros', async () => {
    const s = await estimate({ quarter: '2026-Q1', legalEntityId: empty });
    expect(s).toMatchObject({ empty: true, profitYtd: '0', profitQuarter: '0', estimateYtd: '0', estimateQuarter: '0', toBook: '0', booked: { debit: '0', credit: '0', balance: '0', priorYearTrueUps: '0' } });
    expect(s.rate.basis).toBe('standard_unknown_revenue');
  });

  it('reads a quarter that is running up to today and says so', async () => {
    const now = await admin(async (a) => (await a.query<{ today: string; quarter: string }>(`SELECT to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS today, to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY"-Q"Q') AS quarter`)).rows[0]);
    const s = await estimate({ quarter: now?.quarter as string, legalEntityId: main });
    expect(s).toMatchObject({ quarterEnded: false, to: now?.today });
  });

  it('refuses a household, a year before the table and a quarter that has not begun', async () => {
    expect(await refusal(estimate({ legalEntityId: home }))).toMatchObject({ code: 'CIT_NOT_FOR_COMPANY', status: 422 });
    expect(await refusal(estimate({ quarter: '2024-Q4', legalEntityId: main }))).toMatchObject({ code: 'CIT_YEAR_UNSUPPORTED', status: 422 });
    expect(await refusal(estimate({ quarter: '2099-Q4', legalEntityId: main }))).toMatchObject({ code: 'CIT_QUARTER_NOT_STARTED', status: 422 });
    expect(await refusal(estimate({ quarter: '2026-Q5', legalEntityId: main }))).toMatchObject({ code: 'VALIDATION', status: 422 });
  });

  it('keeps a member to the entities they may read and another org out', async () => {
    expect(await refusal(estimate({ legalEntityId: main }, member))).toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });
    const own = await estimate({ quarter: '2026-Q1', legalEntityId: fresh }, member);
    expect(own).toMatchObject({ legalEntityId: fresh, profitYtd: '500000000' });
    // With no entity named, the one entity the member sees is the one read.
    expect((await estimate({ quarter: '2026-Q1' }, member)).legalEntityId).toBe(fresh);
    // Another org: its owner cannot name this org's entity.
    const stranger = await person2();
    expect(await refusal(estimate({ legalEntityId: main }, stranger.user, stranger.orgId))).toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });
  });

  it('writes nothing: no entry, no line, no audit row, no outbox row', async () => {
    const before = await counts();
    await estimate({ quarter: '2026-Q3', legalEntityId: main });
    await refusal(estimate({ quarter: '2099-Q4', legalEntityId: main }));
    expect(await counts()).toEqual(before);
  });

  async function person2() {
    const user = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `stranger-${randomUUID().slice(0, 8)}@cit-estimate.test`, name: null });
    const { orgId: other } = await createOrg(rt, asUser(user), 'Tổ chức khác');
    return { user, orgId: other };
  }
});
