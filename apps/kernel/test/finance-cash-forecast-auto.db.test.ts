// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for Wave 6C-1A auto-populated cash forecast (#10610):
// - Zero-state 1-person company returns clean 0 buckets with AI off;
// - Active recurring_expense_template schedules project automatically and deduplicate against executed vouchers, purchase docs, and manual items;
// - Latest posted payroll outflow (TK 334 + TK 3383/3384/3386) projects automatically without touching ludy_hr, and deduplicates when current month is paid or manually entered;
// - 30-day cashDipAlert detects shortfall with overdue_ar and ap_batch deep-link flags;
// - Strict (org_id, legal_entity_id) tenancy isolation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { CashForecast } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { cashForecastAi, explainCashForecast } from '../src/finance-cash-forecast-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';
import { syncPeriodBalanceDelta } from './finance-period-delta-sync.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const AS_OF = '2026-10-10';

suite('cash-flow forecast auto-populated recurring expenses & payroll (#10610)', () => {
  const dbName = `ludy_test_cash_forecast_auto_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  const identity = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@forecast-auto.test`, name: null });

  type Org = { orgId: string; owner: string; viewer: string; entity: string };

  async function setupOrg(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Dự báo ${randomUUID().slice(0, 6)}`);
    const viewer = await identity('viewer');
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')", [orgId, viewer]));
    const entity = await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string);
    return { orgId, owner, viewer, entity };
  }

  async function addSecondEntity(o: Org): Promise<string> {
    return admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            "INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh 2', 'branch', $2) RETURNING id",
            [o.orgId, o.owner],
          )
        ).rows[0]?.id as string,
    );
  }

  async function seedOpeningCash(o: Org, entity: string, date: string, amount: string): Promise<void> {
    const entryId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3, 'Số dư tiền đầu kỳ', 'finance.opening_balance', $2, $4)`,
        [o.orgId, entryId, date, entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '112', $3, 0, $4), ($1, $2, 2, '411', 0, $3, $4)`,
        [o.orgId, entryId, amount, entity],
      );
      await syncPeriodBalanceDelta(c, o.orgId, entryId);
      await c.query('COMMIT');
    });
  }

  async function seedPayrollPayment(o: Org, entity: string, date: string, wages: string, insurance: string): Promise<void> {
    const entryId = randomUUID();
    const hasInsurance = BigInt(insurance) > 0n;
    const total = String(BigInt(wages) + BigInt(insurance));
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3, 'Chi lương và BHXH', 'finance.cash_voucher', $2, $4)`,
        [o.orgId, entryId, date, entity],
      );
      if (hasInsurance) {
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
           VALUES ($1, $2, 1, '334', $3, 0, $6), ($1, $2, 2, '3383', $4, 0, $6), ($1, $2, 3, '112', 0, $5, $6)`,
          [o.orgId, entryId, wages, insurance, total, entity],
        );
      } else {
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
           VALUES ($1, $2, 1, '334', $3, 0, $4), ($1, $2, 2, '112', 0, $3, $4)`,
          [o.orgId, entryId, wages, entity],
        );
      }
      await syncPeriodBalanceDelta(c, o.orgId, entryId);
      await c.query('COMMIT');
    });
  }

  async function seedRecurringTemplate(
    o: Org,
    entity: string,
    opts: { label: string; category: string; amount: string; dayOfMonth: number; expenseAccount?: string; partyId?: string | null; active?: boolean },
  ): Promise<string> {
    const id = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.recurring_expense_template
          (org_id, id, legal_entity_id, label, category, voucher_type, amount, party_id, expense_account, cash_account, day_of_month, active, created_by)
         VALUES ($1, $2, $3, $4, $5, 'bank_debit', $6, $7, $8, '112', $9, $10, $11)`,
        [
          o.orgId,
          id,
          entity,
          opts.label,
          opts.category,
          opts.amount,
          opts.partyId ?? null,
          opts.expenseAccount ?? '6422',
          opts.dayOfMonth,
          opts.active ?? true,
          o.owner,
        ],
      ),
    );
    return id;
  }

  const forecast = (o: Org, input: Record<string, unknown> = {}, user = o.owner) =>
    rt.query<CashForecast>('finance.cash_forecast', { asOf: AS_OF, ...input }, { actor: asUser(user), orgId: o.orgId });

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
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('returns clean zero buckets for a 1-person company with no templates or payroll, and works 100% with AI off', async () => {
    const o = await setupOrg();
    await seedOpeningCash(o, o.entity, '2026-10-01', '50000000');

    const f = await forecast(o);
    expect(f.recurringExpenses).toEqual([]);
    expect(f.payrollEstimate).toEqual({
      baselinePeriod: null,
      payDayOfMonth: 31,
      monthlyNetPay: '0',
      monthlyStatutoryInsurance: '0',
      monthlyTotal: '0',
      occurrences: [],
    });
    expect(f.cashDipAlert).toBeNull();
    expect(f.notIncluded).toEqual(['payroll', 'insurance', 'tax', 'rent', 'loans', 'recurring']);

    // AI-off check: explainCashForecast returns ai: 'off' with no call while forecast data is complete.
    const note = await explainCashForecast(cashForecastAi(null, new DraftBudget()), o.orgId, o.owner, f, 'vi');
    expect(note).toEqual({ ai: 'off', text: null });
  });

  it('projects active recurring templates and latest payroll, and deduplicates against paid vouchers, purchase docs, and manual items', async () => {
    const o = await setupOrg();
    const partyId = randomUUID();
    await admin((c) => c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'Chủ nhà A')", [o.orgId, partyId]));
    await seedOpeningCash(o, o.entity, '2026-09-01', '200000000');
    await seedPayrollPayment(o, o.entity, '2026-09-25', '30000000', '7000000');

    const rentId = await seedRecurringTemplate(o, o.entity, {
      label: 'Tiền thuê văn phòng',
      category: 'rent',
      amount: '15000000',
      dayOfMonth: 15,
      expenseAccount: '6422',
      partyId,
    });
    await seedRecurringTemplate(o, o.entity, {
      label: 'Mẫu đã tạm ngưng',
      category: 'ads',
      amount: '5000000',
      dayOfMonth: 12,
      expenseAccount: '6421',
      active: false,
    });

    // Seed an already-posted purchase document (with balanced journal entry) for the landlord in 2026-10 (deduplicates Oct rent).
    const docId = randomUUID();
    const docEntryId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.purchase_document
          (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1, $2, $3, 'C26TAA', 'P-001', '2026-10-05', 'VND', '15000000', '0', '15000000', 'purchase', $4)`,
        [o.orgId, docId, partyId, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-10-05', 'Hóa đơn thuê văn phòng tháng 10', 'finance.purchase_document', $3, $4)`,
        [o.orgId, docEntryId, docId, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '6422', '15000000', 0, NULL, $4), ($1, $2, 2, '331', 0, '15000000', $3, $4)`,
        [o.orgId, docEntryId, partyId, o.entity],
      );
      await syncPeriodBalanceDelta(c, o.orgId, docEntryId);
      await c.query('COMMIT');
    });

    // Seed a manual cash_forecast_item for Nov payroll (deduplicates Nov net pay, leaves Nov insurance).
    await rt.execute(
      'finance.cash_forecast_item_set',
      { label: 'Lương tháng 11', category: 'payroll', direction: 'out', amount: '32000000', firstDate: '2026-11-25', recurrence: 'once' },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    const f = await forecast(o);
    // Inactive template excluded; Oct rent deduped by purchase_document; Nov & Dec rent projected.
    expect(f.recurringExpenses?.map((r) => [r.templateId, r.period, r.dueDate, r.amount])).toEqual([
      [rentId, '2026-11', '2026-11-15', '15000000'],
      [rentId, '2026-12', '2026-12-15', '15000000'],
    ]);
    // Payroll baseline derived from 2026-09-25 settlement: net 30M + insurance 7M = 37M on day 25.
    // Nov net pay deduped by manual item -> only 7M insurance projected for Nov; Oct & Dec are full 37M.
    expect(f.payrollEstimate?.baselinePeriod).toBe('2026-09');
    expect(f.payrollEstimate?.payDayOfMonth).toBe(25);
    expect(f.payrollEstimate?.occurrences).toEqual([
      { period: '2026-10', dueDate: '2026-10-25', netPayAmount: '30000000', statutoryInsuranceAmount: '7000000', totalAmount: '37000000', source: 'payroll_estimate' },
      { period: '2026-11', dueDate: '2026-11-25', netPayAmount: '0', statutoryInsuranceAmount: '7000000', totalAmount: '7000000', source: 'payroll_estimate' },
      { period: '2026-12', dueDate: '2026-12-25', netPayAmount: '30000000', statutoryInsuranceAmount: '7000000', totalAmount: '37000000', source: 'payroll_estimate' },
    ]);
    // Viewers can read the exact same deterministic forecast.
    expect(await forecast(o, {}, o.viewer)).toEqual(f);
  });

  it('detects 30-day cashDipAlert with overdue_ar and enforces strict (org_id, legal_entity_id) isolation', async () => {
    const orgA = await setupOrg();
    const orgB = await setupOrg();
    const entityA2 = await addSecondEntity(orgA);

    // Org A Entity 1: low opening cash (20M) + 2026-09 payroll (30M net + 5M insurance = 35M on day 25) -> cash dip on Oct 25 (-15M).
    await seedOpeningCash(orgA, orgA.entity, '2026-09-01', '55000000');
    await seedPayrollPayment(orgA, orgA.entity, '2026-09-25', '30000000', '5000000');
    // After Sep 25 payment of 35M, opening cash on Oct 10 is 20M.

    // Seed an overdue sales invoice on Org A Entity 1 to trigger overdue_ar action link.
    const custId = randomUUID();
    const saleDocId = randomUUID();
    const saleEntryId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'Khách nợ quá hạn')", [orgA.orgId, custId]);
      await c.query(
        `INSERT INTO ludy_finance.purchase_document
          (org_id, id, party_id, invoice_series, invoice_number, invoice_date, due_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1, $2, $3, 'C26TAA', 'S-OD1', '2026-09-02', '2026-10-01', 'VND', '10000000', '0', '10000000', 'sale', $4)`,
        [orgA.orgId, saleDocId, custId, orgA.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-09-02', 'Bán chịu quá hạn', 'finance.purchase_document', $3, $4)`,
        [orgA.orgId, saleEntryId, saleDocId, orgA.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '131', '10000000', 0, $3, $4), ($1, $2, 2, '511', 0, '10000000', NULL, $4)`,
        [orgA.orgId, saleEntryId, custId, orgA.entity],
      );
      await syncPeriodBalanceDelta(c, orgA.orgId, saleEntryId);
      await c.query('COMMIT');
    });

    // Seed template & payroll on Org A Entity 2 and Org B (must NOT leak into Org A Entity 1 or vice versa).
    await seedRecurringTemplate(orgA, entityA2, { label: 'Thuê chi nhánh 2', category: 'rent', amount: '9000000', dayOfMonth: 12 });
    await seedRecurringTemplate(orgB, orgB.entity, { label: 'Thuê Org B', category: 'rent', amount: '12000000', dayOfMonth: 14 });
    await seedPayrollPayment(orgB, orgB.entity, '2026-09-20', '80000000', '20000000');

    const fA1 = await forecast(orgA, { legalEntityId: orgA.entity, includeTaxEstimates: false });
    expect(fA1.openingCash).toBe('20000000');
    expect(fA1.recurringExpenses).toEqual([]);
    expect(fA1.payrollEstimate?.monthlyTotal).toBe('35000000');
    expect(fA1.cashDipAlert).toEqual({
      date: '2026-10-25',
      projectedBalance: '-15000000',
      shortfall: '15000000',
      obligations: {
        payroll: '35000000',
        tax: '0',
        total: '35000000',
      },
      actionLinks: ['overdue_ar'],
    });

    // Org A Entity 2 has its own recurring template and zero payroll from Entity 1.
    const fA2 = await forecast(orgA, { legalEntityId: entityA2, includeTaxEstimates: false });
    expect(fA2.recurringExpenses?.length).toBe(3);
    expect(fA2.payrollEstimate?.baselinePeriod).toBeNull();
    expect(fA2.payrollEstimate?.occurrences).toEqual([]);
  });

  it('ignores TK 3386 deposit entries on a TT133 entity when deriving statutory insurance', async () => {
    const o = await setupOrg();
    await seedOpeningCash(o, o.entity, '2026-09-01', '100000000');
    // Seed a TT133 deposit refund (Dr 3386 / Cr 112) alongside a 334 wage payment (no 3383/3384/3385 insurance).
    const depEntryId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-09-25', 'Hoàn trả tiền ký quỹ', 'finance.cash_voucher', $2, $3)`,
        [o.orgId, depEntryId, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '3386', '12000000', 0, $3), ($1, $2, 2, '112', 0, '12000000', $3)`,
        [o.orgId, depEntryId, o.entity],
      );
      await syncPeriodBalanceDelta(c, o.orgId, depEntryId);
      await c.query('COMMIT');
    });
    await seedPayrollPayment(o, o.entity, '2026-09-25', '25000000', '0');

    const f = await forecast(o, { includeTaxEstimates: false });
    expect(f.payrollEstimate?.monthlyNetPay).toBe('25000000');
    // Under TT133, 3386 is deposits received (NOT BHTN), so monthlyStatutoryInsurance must stay 0.
    expect(f.payrollEstimate?.monthlyStatutoryInsurance).toBe('0');
    expect(f.payrollEstimate?.monthlyTotal).toBe('25000000');
  });

  it('splits wages & insurance pay dates (P1-1), excludes opening_balance & inactive-regime 3385/3386 (P1-4), and skips executed payroll_bhxh templates (P1-3)', async () => {
    const o = await setupOrg();

    // Seed ONE balanced opening-balance entry carrying both opening cash (112) and TK 334/3383 payables
    // (one finance.opening_balance per entity; TK 334/3383 must be excluded by je.source_type <> 'finance.opening_balance').
    const obEntryId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-09-01', 'Số dư đầu kỳ tiền và 334/3383', 'finance.opening_balance', $2, $3)`,
        [o.orgId, obEntryId, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '112', '200000000', 0, $3), ($1, $2, 2, '334', 0, '80000000', $3), ($1, $2, 3, '3383', 0, '19000000', $3), ($1, $2, 4, '411', 0, '101000000', $3)`,
        [o.orgId, obEntryId, o.entity],
      );
      await syncPeriodBalanceDelta(c, o.orgId, obEntryId);
      await c.query('COMMIT');
    });

    // Before any real payroll entry, opening_balance alone must NOT produce a payroll baseline.
    const fBefore = await forecast(o, { includeTaxEstimates: false });
    expect(fBefore.payrollEstimate?.baselinePeriod).toBeNull();
    expect(fBefore.payrollEstimate?.occurrences).toEqual([]);

    // Seed separate cash-settled wages (day 25) and BHXH (day 30) -> P1-1 emits two split occurrences per month.
    await seedPayrollPayment(o, o.entity, '2026-09-25', '30000000', '0');
    const insEntryId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-09-30', 'Nộp BHXH tháng 9', 'finance.cash_voucher', $2, $3)`,
        [o.orgId, insEntryId, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '3383', '7000000', 0, $3), ($1, $2, 2, '112', 0, '7000000', $3)`,
        [o.orgId, insEntryId, o.entity],
      );
      await syncPeriodBalanceDelta(c, o.orgId, insEntryId);
      await c.query('COMMIT');
    });

    const fSplit = await forecast(o, { includeTaxEstimates: false });
    expect(fSplit.payrollEstimate?.occurrences).toEqual([
      { period: '2026-10', dueDate: '2026-10-25', netPayAmount: '30000000', statutoryInsuranceAmount: '0', totalAmount: '30000000', source: 'payroll_estimate' },
      { period: '2026-10', dueDate: '2026-10-30', netPayAmount: '0', statutoryInsuranceAmount: '7000000', totalAmount: '7000000', source: 'payroll_estimate' },
      { period: '2026-11', dueDate: '2026-11-25', netPayAmount: '30000000', statutoryInsuranceAmount: '0', totalAmount: '30000000', source: 'payroll_estimate' },
      { period: '2026-11', dueDate: '2026-11-30', netPayAmount: '0', statutoryInsuranceAmount: '7000000', totalAmount: '7000000', source: 'payroll_estimate' },
      { period: '2026-12', dueDate: '2026-12-25', netPayAmount: '30000000', statutoryInsuranceAmount: '0', totalAmount: '30000000', source: 'payroll_estimate' },
      { period: '2026-12', dueDate: '2026-12-30', netPayAmount: '0', statutoryInsuranceAmount: '7000000', totalAmount: '7000000', source: 'payroll_estimate' },
    ]);

    // P1-4 TT99-only entity includes 3386 (BHTN under TT99) and excludes 3385 from the payroll CTE prefix list.
    const tt99Entity = await addSecondEntity(o);
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
         VALUES ($1, $2, 'tt99', '2026.1', '2026-01-01')`,
        [o.orgId, tt99Entity],
      );
      await c.query('BEGIN');
      const e2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-09-25', 'Chi lương và BHTN TT99', 'finance.cash_voucher', $2, $3)`,
        [o.orgId, e2, tt99Entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '334', '20000000', 0, $3), ($1, $2, 2, '3386', '2000000', 0, $3), ($1, $2, 3, '112', 0, '22000000', $3)`,
        [o.orgId, e2, tt99Entity],
      );
      await syncPeriodBalanceDelta(c, o.orgId, e2);
      await c.query('COMMIT');
    });
    const fTt99 = await forecast(o, { legalEntityId: tt99Entity, includeTaxEstimates: false });
    expect(fTt99.payrollEstimate?.monthlyNetPay).toBe('20000000');
    expect(fTt99.payrollEstimate?.monthlyStatutoryInsurance).toBe('2000000');
    expect(fTt99.payrollEstimate?.monthlyTotal).toBe('22000000');

    // P1-3: Create & execute an active payroll_bhxh recurring template on o.entity for 2026-10 (debiting 6422, not 334).
    // Even after 2026-10 is deduplicated from recurringExpenses, payrollEstimate must NOT double-count 2026-10.
    const savedTpl = await rt.execute<{ id: string }>(
      'finance.recurring_expense_template.set',
      {
        label: 'Lương & BHXH cố định',
        category: 'payroll_bhxh',
        voucherType: 'bank_debit',
        amount: '37000000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 10,
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const gen = await rt.execute<{ created: Array<{ templateId: string; proposalId: string }> }>(
      'finance.recurring_expense.generate_drafts',
      { month: '2026-10' },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const propId = gen.created.find((c) => c.templateId === savedTpl.id)?.proposalId as string;
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: propId }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('kernel.proposal.approve', { id: propId, revision: detail.revision }, { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });

    const fDedupedPayroll = await forecast(o, { includeTaxEstimates: false });
    expect(fDedupedPayroll.recurringExpenses?.map((r) => r.period)).toEqual(['2026-11', '2026-12']);
    expect(fDedupedPayroll.payrollEstimate?.occurrences).toEqual([]);
  });

  it('excludes Dr 331 AP-settlement vouchers (P1-2), unrelated-party account vouchers, and future-posted/voided docs while keeping FX book-currency docs (P2-D)', async () => {
    const o = await setupOrg();
    const landlord = randomUUID();
    const otherVendor = randomUUID();
    const fxVendor = randomUUID();
    await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'Chủ nhà B'), ($1, $3, 'organization', 'Nhà cung cấp khác'), ($1, $4, 'organization', 'NCC Cloud USD')",
        [o.orgId, landlord, otherVendor, fxVendor],
      );
    });
    await seedOpeningCash(o, o.entity, '2026-09-01', '200000000');

    const rentId = await seedRecurringTemplate(o, o.entity, {
      label: 'Thuê văn phòng B',
      category: 'rent',
      amount: '15000000',
      dayOfMonth: 15,
      expenseAccount: '6422',
      partyId: landlord,
    });
    const fxTplId = await seedRecurringTemplate(o, o.entity, {
      label: 'Cloud USD cố định',
      category: 'saas_software',
      amount: '12500000',
      dayOfMonth: 18,
      expenseAccount: '6422',
      partyId: fxVendor,
    });

    await admin(async (c) => {
      await c.query('BEGIN');
      // 1. P1-2: AP-settlement voucher (Dr 331 / Cr 112) in 2026-10 paying prior-month AP for `landlord` (15M) -> must NOT suppress Oct rent.
      const apVoucherId = randomUUID();
      const apEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.cash_voucher (org_id, id, voucher_type, voucher_date, cash_account, party_id, description, amount, legal_entity_id)
         VALUES ($1, $2, 'bank_debit', '2026-10-03', '1121', $3, 'Thanh toán công nợ tháng 9', '15000000', $4)`,
        [o.orgId, apVoucherId, landlord, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-10-03', 'Thanh toán công nợ tháng 9', 'finance.cash_voucher', $3, $4)`,
        [o.orgId, apEntryId, apVoucherId, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '331', '15000000', 0, $3, $4), ($1, $2, 2, '1121', 0, '15000000', NULL, $4)`,
        [o.orgId, apEntryId, landlord, o.entity],
      );
      await syncPeriodBalanceDelta(c, o.orgId, apEntryId);

      // 2. P2-D: Direct voucher for `otherVendor` debiting 6422 for 15M in 2026-10 -> must NOT suppress `landlord`'s party-bound Oct rent.
      const otherVoucherId = randomUUID();
      const otherEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.cash_voucher (org_id, id, voucher_type, voucher_date, cash_account, party_id, description, amount, legal_entity_id)
         VALUES ($1, $2, 'bank_debit', '2026-10-04', '1121', $3, 'Chi dịch vụ nhà cung cấp khác', '15000000', $4)`,
        [o.orgId, otherVoucherId, otherVendor, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-10-04', 'Chi dịch vụ nhà cung cấp khác', 'finance.cash_voucher', $3, $4)`,
        [o.orgId, otherEntryId, otherVoucherId, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '6422', '15000000', 0, NULL, $3), ($1, $2, 2, '1121', 0, '15000000', NULL, $3)`,
        [o.orgId, otherEntryId, o.entity],
      );
      await syncPeriodBalanceDelta(c, o.orgId, otherEntryId);

      // 3a. P2-D: Future-posted purchase_document for `landlord` (invoice_date Oct 5, entry_date Oct 12 > AS_OF Oct 10) -> must NOT suppress Oct rent.
      const futureDocId = randomUUID();
      const futureEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.purchase_document
          (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1, $2, $3, 'C26TAA', 'FUTURE-1', '2026-10-05', 'VND', '15000000', '0', '15000000', 'purchase', $4)`,
        [o.orgId, futureDocId, landlord, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-10-12', 'Hóa đơn ghi sổ sau ngày dự báo', 'finance.purchase_document', $3, $4)`,
        [o.orgId, futureEntryId, futureDocId, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '6422', '15000000', 0, NULL, $4), ($1, $2, 2, '331', 0, '15000000', $3, $4)`,
        [o.orgId, futureEntryId, landlord, o.entity],
      );
      await syncPeriodBalanceDelta(c, o.orgId, futureEntryId);

      // 3b. P2-D: Voided/reversed purchase_document for `landlord` (15M on Oct 5) -> must NOT suppress Oct rent.
      const voidDocId = randomUUID();
      const voidOrigEntryId = randomUUID();
      const voidRevEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.purchase_document
          (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1, $2, $3, 'C26TAA', 'VOID-1', '2026-10-05', 'VND', '15000000', '0', '15000000', 'purchase', $4)`,
        [o.orgId, voidDocId, landlord, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-10-05', 'Hóa đơn sẽ hủy', 'finance.purchase_document', $3, $4)`,
        [o.orgId, voidOrigEntryId, voidDocId, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '6422', '15000000', 0, NULL, $4), ($1, $2, 2, '331', 0, '15000000', $3, $4)`,
        [o.orgId, voidOrigEntryId, landlord, o.entity],
      );
      await syncPeriodBalanceDelta(c, o.orgId, voidOrigEntryId);
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id)
         VALUES ($1, $2, '2026-10-06', 'Đảo hóa đơn hủy', 'finance.reversal', $3, $4, $5)`,
        [o.orgId, voidRevEntryId, voidRevEntryId, voidOrigEntryId, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '6422', 0, '15000000', NULL, $4), ($1, $2, 2, '331', '15000000', 0, $3, $4)`,
        [o.orgId, voidRevEntryId, landlord, o.entity],
      );
      await syncPeriodBalanceDelta(c, o.orgId, voidRevEntryId);
      await c.query(
        `INSERT INTO ludy_finance.purchase_document_void (org_id, document_id, reversal_entry_id, reason)
         VALUES ($1, $2, $3, 'Hủy hóa đơn sai')`,
        [o.orgId, voidDocId, voidRevEntryId],
      );

      // 4. P2-D: Posted FX (USD) purchase_document for `fxVendor` whose book-currency `total` is 12,500,000 VND -> MUST deduplicate Oct Cloud USD template!
      const fxDocId = randomUUID();
      const fxEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.purchase_document
          (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1, $2, $3, 'INV', 'USD-001', '2026-10-06', 'USD', '25000', 'invoice', '500', '0', '500', '12500000', '0', '12500000', 'purchase', $4)`,
        [o.orgId, fxDocId, fxVendor, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-10-06', 'Hóa đơn Cloud USD tháng 10', 'finance.purchase_document', $3, $4)`,
        [o.orgId, fxEntryId, fxDocId, o.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '6422', '12500000', 0, NULL, $4), ($1, $2, 2, '331', 0, '12500000', $3, $4)`,
        [o.orgId, fxEntryId, fxVendor, o.entity],
      );
      await syncPeriodBalanceDelta(c, o.orgId, fxEntryId);
      await c.query('COMMIT');
    });

    const f = await forecast(o, { includeTaxEstimates: false });
    const rentPeriods = f.recurringExpenses?.filter((r) => r.templateId === rentId).map((r) => r.period);
    const fxPeriods = f.recurringExpenses?.filter((r) => r.templateId === fxTplId).map((r) => r.period);
    // Landlord Oct rent is NOT suppressed by Dr 331 AP settlement, unrelated-party 6422 voucher, or future-posted/voided docs.
    expect(rentPeriods).toEqual(['2026-10', '2026-11', '2026-12']);
    // FX USD posted purchase_document with VND book total DOES deduplicate Oct Cloud USD template.
    expect(fxPeriods).toEqual(['2026-11', '2026-12']);
  });
});
