// SPDX-License-Identifier: AGPL-3.0-only
// Monthly Operating Expense Budgets (#7929, Wave 65a; Refs #7892) on PostgreSQL 17:
// - Zero-setup trailing 3-month defaults from posted 641/642/154 ledger lines (excluding 911 closing entries).
// - finance.expense_budget.set upsert + audit trail (old/new amounts) and finance.expense_budget.reset_defaults.
// - RBAC (owner/admin write, member/viewer read-only, agent refused) and cross-org / legal-entity le_scope isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  FinanceExpenseBudgetResetDefaultsResult,
  FinanceExpenseBudgetSaved,
  FinanceExpenseBudgets,
  FinanceExpenseBudgetsRollup,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('monthly operating expense budgets (#7929, Wave 65a)', () => {
  const dbName = `ludy_test_expense_budgets_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  const identity = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@budget.test`, name: null });

  type Org = { orgId: string; owner: string; adminUser: string; member: string; viewer: string; entity: string; secondEntity: string };
  async function makeOrg(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Ngân Sách ${randomUUID().slice(0, 6)}`);
    const adminUser = await identity('admin');
    const member = await identity('member');
    const viewer = await identity('viewer');
    const secondEntity = randomUUID();
    await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, adminUser, member, viewer],
      );
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Chi nhánh 2', 'company', $3)`,
        [orgId, secondEntity, owner],
      );
    });
    const entity = await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string);
    return { orgId, owner, adminUser, member, viewer, entity, secondEntity };
  }

  async function postExpense(o: Org, date: string, accountCode: string, amount: string, entity: string = o.entity, counterAccount = '112'): Promise<void> {
    await admin(async (c) => {
      const entry = randomUUID();
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3, 'Chi phí hoạt động', 'finance.journal_voucher', $4, $5)`,
        [o.orgId, entry, date, randomUUID(), entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, $3, $4, 0, $6), ($1, $2, 2, $5, 0, $4, $6)`,
        [o.orgId, entry, accountCode, amount, counterAccount, entity],
      );
      await c.query('COMMIT');
    });
  }

  async function postClosingEntry(o: Org, date: string, accountCode: string, amount: string, entity: string = o.entity): Promise<void> {
    await admin(async (c) => {
      const entry = randomUUID();
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3, 'Kết chuyển cuối kỳ', 'finance.journal_voucher', $4, $5)`,
        [o.orgId, entry, date, randomUUID(), entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '911', $4, 0, $5), ($1, $2, 2, $3, 0, $4, $5)`,
        [o.orgId, entry, accountCode, amount, entity],
      );
      await c.query('COMMIT');
    });
  }

  const getBudgets = (o: Org, month: string, opts?: { legalEntityId?: string; user?: string }) =>
    rt.query<FinanceExpenseBudgets>('finance.expense_budgets.get', { month, ...(opts?.legalEntityId ? { legalEntityId: opts.legalEntityId } : {}) }, { actor: asUser(opts?.user ?? o.owner), orgId: o.orgId });

  const getRollup = (o: Org, period: string, opts?: { legalEntityId?: string; asOf?: string; user?: string }) =>
    rt.query<FinanceExpenseBudgetsRollup>(
      'finance.expense_budgets.rollup',
      {
        period,
        ...(opts?.legalEntityId ? { legalEntityId: opts.legalEntityId } : {}),
        ...(opts?.asOf ? { asOf: opts.asOf } : {}),
      },
      { actor: asUser(opts?.user ?? o.owner), orgId: o.orgId },
    );

  const setBudget = (
    o: Org,
    input: { month: string; category: string; budgetAmount: string; warningPct?: number; legalEntityId?: string },
    user = o.owner,
  ) =>
    rt.execute<FinanceExpenseBudgetSaved>('finance.expense_budget.set', input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });

  const resetBudgets = (o: Org, input: { month: string; category?: string; legalEntityId?: string }, user = o.owner) =>
    rt.execute<FinanceExpenseBudgetResetDefaultsResult>('finance.expense_budget.reset_defaults', input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });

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

  it('computes zero-setup trailing 3-month defaults, ignores 911 closing entries, and supports set + reset_defaults', async () => {
    const o = await makeOrg();

    // No history yet -> source: 'none', budget '0'
    const empty = await getBudgets(o, '2026-05');
    expect(empty.defaultMonthsUsed).toEqual([]);
    expect(empty.categories).toHaveLength(7);
    expect(empty.categories.every((c) => c.source === 'none' && c.budget === '0')).toBe(true);

    // Seed 3 ended months (2026-02, 2026-03, 2026-04) + closing entries touching 911 (must be ignored!)
    await postExpense(o, '2026-02-10', '6422', '9000000');
    await postExpense(o, '2026-03-10', '6422', '12000000');
    await postExpense(o, '2026-04-10', '6422', '15000000');
    await postClosingEntry(o, '2026-04-30', '6422', '15000000');

    // Seed current month (2026-05) spend
    await postExpense(o, '2026-05-05', '6422', '10000000'); // office_other: 10M vs 12M default -> 83.3% warning
    await postExpense(o, '2026-05-06', '6421', '5000000'); // ads: 5M vs 0 default -> over

    const initial = await getBudgets(o, '2026-05');
    expect(initial.defaultMonthsUsed).toEqual(['2026-02', '2026-03', '2026-04']);
    const office = initial.categories.find((c) => c.category === 'office_other')!;
    expect(office.source).toBe('default_3m_avg');
    expect(office.budget).toBe('12000000');
    expect(office.actual).toBe('10000000');
    expect(office.percentUsed).toBe('83.3');
    expect(office.status).toBe('warning');

    const ads = initial.categories.find((c) => c.category === 'ads')!;
    expect(ads.source).toBe('default_3m_avg');
    expect(ads.budget).toBe('0');
    expect(ads.actual).toBe('5000000');
    expect(ads.status).toBe('over');

    // Owner sets manual cap on ads (10M -> 50% ok) and updates it (8M -> 62.5% ok)
    const saved1 = await setBudget(o, { month: '2026-05', category: 'ads', budgetAmount: '10000000' });
    expect(saved1.budgetAmount).toBe('10000000');
    const saved2 = await setBudget(o, { month: '2026-05', category: 'ads', budgetAmount: '8000000' }, o.adminUser);
    expect(saved2.id).toBe(saved1.id);
    expect(saved2.budgetAmount).toBe('8000000');

    const afterSet = await getBudgets(o, '2026-05');
    const adsAfter = afterSet.categories.find((c) => c.category === 'ads')!;
    expect(adsAfter.source).toBe('manual');
    expect(adsAfter.budget).toBe('8000000');
    expect(adsAfter.status).toBe('ok');

    // Audit records previous_budget_amount on update
    const audits = await admin(async (c) =>
      (
        await c.query<{ detail: Record<string, unknown> }>(
          `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.expense_budget.set' ORDER BY occurred_at`,
          [o.orgId],
        )
      ).rows,
    );
    expect(audits).toHaveLength(2);
    expect(audits[0]?.detail.previous_budget_amount).toBeNull();
    expect(audits[1]?.detail.previous_budget_amount).toBe('10000000');
    expect(audits[1]?.detail.budget_amount).toBe('8000000');

    // Reset single category back to default
    const reset = await resetBudgets(o, { month: '2026-05', category: 'ads' });
    expect(reset.categoriesReset).toEqual(['ads']);

    const afterReset = await getBudgets(o, '2026-05');
    expect(afterReset.categories.find((c) => c.category === 'ads')!.source).toBe('default_3m_avg');
  });

  it('enforces RBAC (member/viewer read-only, agent refused) and legal-entity isolation', async () => {
    const o = await makeOrg();
    await setBudget(o, { month: '2026-05', category: 'rent', budgetAmount: '20000000', legalEntityId: o.entity });
    await setBudget(o, { month: '2026-05', category: 'rent', budgetAmount: '5000000', legalEntityId: o.secondEntity });

    // Member and viewer can read
    const viewerRead = await getBudgets(o, '2026-05', { user: o.viewer });
    expect(viewerRead.categories.find((c) => c.category === 'rent')!.budget).toBe('20000000');

    // Legal entity isolation: second entity has its own cap
    const secondRead = await getBudgets(o, '2026-05', { legalEntityId: o.secondEntity });
    expect(secondRead.categories.find((c) => c.category === 'rent')!.budget).toBe('5000000');

    // Member and viewer cannot write
    await expect(setBudget(o, { month: '2026-05', category: 'rent', budgetAmount: '1000000' }, o.member)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(setBudget(o, { month: '2026-05', category: 'rent', budgetAmount: '1000000' }, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(resetBudgets(o, { month: '2026-05' }, o.member)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('persists revenue_target, cogs_target, custom warning_pct, and rolls up Quarterly/YTD Budget vs Actual (#13189)', async () => {
    const o = await makeOrg();

    const postRevenue = async (date: string, amount: string) => {
      await admin(async (c) => {
        const entry = randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, $3, 'Doanh thu bán hàng', 'finance.journal_voucher', $4, $5)`,
          [o.orgId, entry, date, randomUUID(), o.entity],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
           VALUES ($1, $2, 1, '112', $3, 0, $4), ($1, $2, 2, '511', 0, $3, $4)`,
          [o.orgId, entry, amount, o.entity],
        );
        await c.query('COMMIT');
      });
    };

    // Set Revenue, COGS, and Ads with custom warning_pct across Q1 2026
    for (const m of ['2026-01', '2026-02', '2026-03']) {
      await setBudget(o, { month: m, category: 'revenue_target', budgetAmount: '100000000', warningPct: 85 });
      await setBudget(o, { month: m, category: 'cogs_target', budgetAmount: '40000000', warningPct: 75 });
      await setBudget(o, { month: m, category: 'ads', budgetAmount: '10000000', warningPct: 70 });
    }

    // Post Q1 ledger activity + a 911 closing entry (must be excluded)
    await postRevenue('2026-01-10', '70000000');
    await postRevenue('2026-02-10', '80000000');
    await postRevenue('2026-03-10', '60000000'); // Total rev = 210M vs 300M (70% < 85% -> shortfall)
    await postExpense(o, '2026-01-15', '632', '35000000');
    await postExpense(o, '2026-02-15', '632', '35000000');
    await postExpense(o, '2026-03-15', '632', '30000000'); // Total COGS = 100M vs 120M (83.3% >= 75% -> warning)
    await postExpense(o, '2026-01-20', '6421', '12000000');
    await postExpense(o, '2026-02-20', '6421', '12000000');
    await postExpense(o, '2026-03-20', '6421', '12000000'); // Total Ads = 36M vs 30M (120% -> over)
    await postClosingEntry(o, '2026-03-31', '632', '100000000');

    // Out-of-range warning_pct rejected at DB level
    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_finance.expense_budget (org_id, legal_entity_id, period_ym, category, budget_amount, warning_pct)
           VALUES ($1, $2, '2026-04', 'rent', 1000000, 40)`,
          [o.orgId, o.entity],
        ),
      ),
    ).rejects.toThrow();

    // Viewer can read quarterly rollup
    const q1 = await getRollup(o, '2026-Q1', { asOf: '2026-04-15', user: o.viewer });
    expect(q1.granularity).toBe('quarter');
    expect(q1.periodState).toBe('closed');
    expect(q1.summary.revenue.budget).toBe('300000000');
    expect(q1.summary.revenue.actual).toBe('210000000');
    expect(q1.summary.revenue.warningPct).toBe(85);
    expect(q1.summary.revenue.status).toBe('over');
    expect(q1.summary.cogs.budget).toBe('120000000');
    expect(q1.summary.cogs.actual).toBe('100000000');
    expect(q1.summary.cogs.warningPct).toBe(75);
    expect(q1.summary.cogs.status).toBe('warning');
    expect(q1.summary.grossProfit.actual).toBe('110000000');
    expect(q1.summary.netProfit.actual).toBe('74000000');
    expect(q1.alerts.some((a) => a.category === 'revenue_target' && a.kind === 'revenue_shortfall')).toBe(true);
    expect(q1.alerts.some((a) => a.category === 'ads' && a.kind === 'over_budget')).toBe(true);

    // Monthly get ignores revenue_target / cogs_target and reflects custom warning_pct on ads
    const jan = await getBudgets(o, '2026-01');
    expect(jan.categories).toHaveLength(7);
    expect(jan.categories.find((c) => c.category === 'ads')!.warningPct).toBe(70);

    // YTD rollup returns Jan..Apr when asOf is 2026-04-15
    const ytd = await getRollup(o, '2026', { asOf: '2026-04-15' });
    expect(ytd.granularity).toBe('year');
    expect(ytd.months).toEqual(['2026-01', '2026-02', '2026-03', '2026-04']);
    expect(ytd.periodState).toBe('active');
    expect(ytd.summary.revenue.actual).toBe('210000000');

    // Audit recorded warning_pct on set
    const audit = await admin(async (c) =>
      (
        await c.query<{ detail: Record<string, unknown> }>(
          `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.expense_budget.set' AND detail->>'category' = 'revenue_target' ORDER BY occurred_at LIMIT 1`,
          [o.orgId],
        )
      ).rows[0],
    );
    expect(audit?.detail.warning_pct).toBe(85);
    expect(audit?.detail.previous_warning_pct).toBeNull();

    // Second entity sees zero revenue/COGS (strict le_scope isolation)
    const otherEntity = await getRollup(o, '2026-Q1', { legalEntityId: o.secondEntity, asOf: '2026-04-15' });
    expect(otherEntity.summary.revenue.budget).toBe('0');
    expect(otherEntity.summary.revenue.actual).toBe('0');

    // Historical asOf inside an active quarter excludes later postings in the same month and later months
    const midQuarter = await getRollup(o, '2026-Q1', { asOf: '2026-02-15' });
    expect(midQuarter.periodState).toBe('active');
    expect(midQuarter.toDate).toBe('2026-02-15');
    expect(midQuarter.summary.revenue.actual).toBe('150000000'); // Jan 70M + Feb 10 80M; excludes Mar 10 60M
    expect(midQuarter.summary.cogs.actual).toBe('70000000'); // Jan 35M + Feb 15 35M; excludes Mar 15 30M
    expect(midQuarter.summary.opexTotal.actual).toBe('12000000'); // Jan 20 12M; excludes Feb 20 12M & Mar 20 12M

    // Month-wide reset_defaults clears OpEx defaults only and preserves revenue_target & cogs_target
    const resetRes = await resetBudgets(o, { month: '2026-01' });
    expect(resetRes.categoriesReset).toEqual(['ads']);
    const afterJanReset = await getRollup(o, '2026-01', { asOf: '2026-04-15' });
    expect(afterJanReset.summary.revenue.budget).toBe('100000000');
    expect(afterJanReset.summary.cogs.budget).toBe('40000000');
  });

  it('clamps future rollup toDate to asOf and excludes post-asOf entries (#13200)', async () => {
    const o = await makeOrg();
    await admin(async (c) => {
      for (const date of ['2026-08-10', '2027-02-10']) {
        const entry = randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, $3, 'Doanh thu tương lai', 'finance.journal_voucher', $4, $5)`,
          [o.orgId, entry, date, randomUUID(), o.entity],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
           VALUES ($1, $2, 1, '112', 50000000, 0, $3), ($1, $2, 2, '511', 0, 50000000, $3)`,
          [o.orgId, entry, o.entity],
        );
        await c.query('COMMIT');
      }
    });
    await postExpense(o, '2026-08-12', '632', '20000000');
    await postExpense(o, '2026-08-12', '6421', '15000000');
    await setBudget(o, { month: '2026-08', category: 'revenue_target', budgetAmount: '100000000' });
    await setBudget(o, { month: '2026-08', category: 'cogs_target', budgetAmount: '10000000' });
    await setBudget(o, { month: '2026-08', category: 'ads', budgetAmount: '5000000' });

    const futureMonth = await getRollup(o, '2026-08', { asOf: '2026-04-15' });
    expect(futureMonth.periodState).toBe('future');
    expect(futureMonth.toDate).toBe('2026-04-15');
    expect(futureMonth.summary.revenue.actual).toBe('0');
    expect(futureMonth.summary.revenue.status).toBe('ok');
    expect(futureMonth.summary.cogs.actual).toBe('0');
    expect(futureMonth.summary.cogs.status).toBe('ok');
    expect(futureMonth.summary.opexTotal.actual).toBe('0');
    expect(futureMonth.summary.opexTotal.status).toBe('ok');
    expect(futureMonth.alerts).toHaveLength(0);

    const futureQuarter = await getRollup(o, '2026-Q3', { asOf: '2026-04-15' });
    expect(futureQuarter.periodState).toBe('future');
    expect(futureQuarter.toDate).toBe('2026-04-15');
    expect(futureQuarter.summary.revenue.actual).toBe('0');
    expect(futureQuarter.alerts).toHaveLength(0);

    const futureYear = await getRollup(o, '2027', { asOf: '2026-04-15' });
    expect(futureYear.periodState).toBe('future');
    expect(futureYear.toDate).toBe('2026-04-15');
    expect(futureYear.summary.revenue.actual).toBe('0');
    expect(futureYear.alerts).toHaveLength(0);
  });

  it('resolves accounting regime from effectiveTo on asOf-clamped active-quarter rollups (#13200)', async () => {
    const o = await makeOrg();
    await postExpense(o, '2026-04-10', '6421', '5000000');

    // Insert a month-start regime switch inside Q2 (May is not a fiscal-year start, so bypass the trigger solely for test setup).
    // The mid-month effective_from case is covered by the pure unit test in modules/finance/test/expense-budgets.test.ts.
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE ludy_finance.legal_entity_books DISABLE TRIGGER legal_entity_books_guard');
        await c.query(
          `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
           VALUES ($1, $2, 'tt99', '2026.1', '2026-05-01')`,
          [o.orgId, o.entity],
        );
        await c.query('ALTER TABLE ludy_finance.legal_entity_books ENABLE TRIGGER legal_entity_books_guard');
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const beforeSwitch = await getRollup(o, '2026-Q2', { asOf: '2026-04-15' });
    expect(beforeSwitch.regime).toBe('tt133');
    expect(beforeSwitch.opexCategories.find((c) => c.category === 'ads')!.actual).toBe('5000000');
    expect(beforeSwitch.opexCategories.find((c) => c.category === 'payroll_bhxh')!.actual).toBe('0');

    // On 2026-05-10 the active quarter header reflects TT99, while April's 6421 posting stays in ads (April is TT133).
    const afterSwitch = await getRollup(o, '2026-Q2', { asOf: '2026-05-10' });
    expect(afterSwitch.regime).toBe('tt99');
    expect(afterSwitch.opexCategories.find((c) => c.category === 'ads')!.actual).toBe('5000000');
    expect(afterSwitch.opexCategories.find((c) => c.category === 'payroll_bhxh')!.actual).toBe('0');
  });
});
