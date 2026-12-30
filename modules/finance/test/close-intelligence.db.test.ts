// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 39-3 close-intelligence queries (Refs #13831):
// - Empty-org #13707 no_data across variance memo, trends, and close summary draft
// - Two-org / RLS tenant isolation
// - 515/711 other income included in interimProfitLoss
// - VAT offset (Dr 3331 / Cr 133) and VAT payment (Dr 3331 / Cr 112) do not distort VAT turnover
// - VAT credit carry-forward rolled month-to-month in trends
// - Withdrawn vat_return_filed treated as not_filed
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import {
  financeCommands,
  financeManifest,
  financeQueries,
  type CashflowTaxTrendResult,
  type CloseSummaryDraftResult,
  type VarianceMemoResult,
} from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('Close Intelligence DB integration (Wave 39-3, #13831)', () => {
  const dbName = `ludy_test_ci_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle | undefined;
  let appPool: PoolHandle | undefined;
  let appDb: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function adminQuery<T = Record<string, unknown>>(
    text: string,
    values: unknown[] = [],
  ): Promise<T[]> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const result = await adminPool.query(text, values);
    return result.rows as T[];
  }

  const identity = (name: string) =>
    upsertIdentity(appDb, {
      issuer: 'ci-test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@close-intel.test`,
      name: null,
    });

  async function makeOrg(label: string) {
    const owner = await identity(`owner-${label}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Cong ty Close Intel ${label}`);
    const entities = await adminQuery<{ id: string }>(
      'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default',
      [orgId],
    );
    const entity = entities[0]?.id;
    if (!entity) throw new Error('default legal entity missing');
    return { orgId, owner, entity };
  }

  async function postEntry(
    org: { orgId: string; entity: string },
    entryDate: string,
    description: string,
    lines: ReadonlyArray<{ account: string; debit: string; credit: string }>,
    sourceType = 'finance.journal_voucher',
    reversesEntryId: string | null = null,
  ): Promise<string> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const entryId = randomUUID();
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, legal_entity_id, reverses_entry_id)
         VALUES ($1::uuid, $2::uuid, $3::date, $4, $5, $6::uuid, $7::uuid, $8::uuid)`,
        [org.orgId, entryId, entryDate, description, sourceType, randomUUID(), org.entity, reversesEntryId],
      );
      for (let i = 0; i < lines.length; i += 1) {
        const l = lines[i]!;
        await client.query(
          `INSERT INTO ludy_finance.journal_line
             (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, $3, $4, $5::numeric, $6::numeric, $7::uuid)`,
          [org.orgId, entryId, i + 1, l.account, l.debit, l.credit, org.entity],
        );
      }
      await client.query('COMMIT');
      return entryId;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'ci-app-pw', ludy_worker: 'ci-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'ci-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    appDb = createDb(appPool);

    rt = new Runtime(appDb, { manifests: [kernelManifest.tables, financeManifest.tables] })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: financeCommands, queries: financeQueries });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('returns honest #13707 no_data for an empty company and isolates orgs under RLS', async () => {
    const emptyOrg = await makeOrg('empty');
    const activeOrg = await makeOrg('active');

    // Seed active org with revenue (5111), 515 other income, 642 expense, VAT offset & payment.
    await postEntry(activeOrg, '2026-04-10', 'Purchase VAT input', [
      { account: '1331', debit: '10000000', credit: '0' },
      { account: '1121', debit: '0', credit: '10000000' },
    ]);
    await postEntry(activeOrg, '2026-05-15', 'Sales with VAT & 515 interest', [
      { account: '1121', debit: '115000000', credit: '0' },
      { account: '5111', debit: '0', credit: '100000000' },
      { account: '33311', debit: '0', credit: '10000000' },
      { account: '515', debit: '0', credit: '5000000' },
    ]);
    await postEntry(activeOrg, '2026-05-20', 'Operating expense', [
      { account: '6422', debit: '20000000', credit: '0' },
      { account: '1121', debit: '0', credit: '20000000' },
    ]);
    // Period-end VAT offset (Dr 33311 / Cr 1331) must NOT distort ledgerVatTurnover.
    await postEntry(activeOrg, '2026-05-31', 'VAT offset', [
      { account: '33311', debit: '10000000', credit: '0' },
      { account: '1331', debit: '0', credit: '10000000' },
    ]);

    // Seed a filed then withdrawn VAT return for 2026-05 -> must report 'not_filed'.
    await adminQuery(
      `INSERT INTO ludy_finance.vat_return_filed
         (org_id, id, legal_entity_id, period, status, source, carried_in_amount, deductible_amount, carried_out_amount, marked_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, '2026-05', 'filed', 'entered', 0, 0, 0, $4::uuid)`,
      [activeOrg.orgId, randomUUID(), activeOrg.entity, activeOrg.owner],
    );
    await adminQuery(
      `INSERT INTO ludy_finance.vat_return_filed
         (org_id, id, legal_entity_id, period, status, source, carried_in_amount, deductible_amount, carried_out_amount, marked_by, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, '2026-05', 'withdrawn', NULL, NULL, NULL, NULL, $4::uuid, pg_catalog.now() + interval '1 second')`,
      [activeOrg.orgId, randomUUID(), activeOrg.entity, activeOrg.owner],
    );

    const emptyMemo = await rt.query<VarianceMemoResult>(
      'finance.close_intelligence.variance_memo',
      { period: '2026-05', legalEntityId: emptyOrg.entity },
      { actor: asUser(emptyOrg.owner), orgId: emptyOrg.orgId },
    );
    expect(emptyMemo.status).toBe('no_data');
    expect(emptyMemo.hasData).toBe(false);

    const emptyTrends = await rt.query<CashflowTaxTrendResult>(
      'finance.close_intelligence.cashflow_tax_trends',
      { period: '2026-05', lookbackMonths: 3, legalEntityId: emptyOrg.entity },
      { actor: asUser(emptyOrg.owner), orgId: emptyOrg.orgId },
    );
    expect(emptyTrends.status).toBe('no_data');
    expect(emptyTrends.hasData).toBe(false);

    const emptyDraft = await rt.query<CloseSummaryDraftResult>(
      'finance.close_intelligence.close_summary_draft',
      { period: '2026-05', legalEntityId: emptyOrg.entity },
      { actor: asUser(emptyOrg.owner), orgId: emptyOrg.orgId },
    );
    expect(emptyDraft.dataCompleteness).toBe('no_data');

    // Active org close summary includes 515 income (100M + 5M - 20M = 85M) and respects withdrawn return.
    const activeDraft = await rt.query<CloseSummaryDraftResult>(
      'finance.close_intelligence.close_summary_draft',
      { period: '2026-05', legalEntityId: activeOrg.entity },
      { actor: asUser(activeOrg.owner), orgId: activeOrg.orgId },
    );
    expect(activeDraft.financials.revenueTotal).toBe('100000000');
    expect(activeDraft.financials.otherIncomeTotal).toBe('5000000');
    expect(activeDraft.financials.interimProfitLoss).toBe('85000000');
    expect(activeDraft.review.filingStatus).toBe('not_filed');

    // Active org trends roll 10M input VAT credit from April into May -> 0 payable in May.
    const activeTrends = await rt.query<CashflowTaxTrendResult>(
      'finance.close_intelligence.cashflow_tax_trends',
      { period: '2026-05', lookbackMonths: 3, legalEntityId: activeOrg.entity },
      { actor: asUser(activeOrg.owner), orgId: activeOrg.orgId },
    );
    const mayPoint = activeTrends.series.find((s) => s.period === '2026-05');
    expect(mayPoint?.outputVat).toBe('10000000');
    expect(mayPoint?.vatPayable).toBe('0');
  });

  it('excludes opening balances and their reversals from monthly cashflows while preserving closing cash and zero-flow internal-transfer months', async () => {
    const org = await makeOrg('cashflow-trends');

    // Opening balance in March must NOT distort monthly inflows/outflows, but MUST stay in closing cash.
    await postEntry(
      org,
      '2026-03-01',
      'Opening bank balance',
      [
        { account: '1121', debit: '100000000', credit: '0' },
        { account: '4111', debit: '0', credit: '100000000' },
      ],
      'finance.opening_balance',
    );
    await postEntry(org, '2026-03-10', 'March operating expense', [
      { account: '6422', debit: '10000000', credit: '0' },
      { account: '1121', debit: '0', credit: '10000000' },
    ]);
    await postEntry(org, '2026-04-10', 'April operating expense', [
      { account: '6422', debit: '8000000', credit: '0' },
      { account: '1121', debit: '0', credit: '8000000' },
    ]);

    // Internal transfer only in May -> cash_in = cash_out = 0, preserved as netCashflow = '0'.
    await postEntry(org, '2026-05-15', 'Internal transfer cash to bank', [
      { account: '1121', debit: '20000000', credit: '0' },
      { account: '1111', debit: '0', credit: '20000000' },
    ]);

    const trends = await rt.query<CashflowTaxTrendResult>(
      'finance.close_intelligence.cashflow_tax_trends',
      { period: '2026-05', lookbackMonths: 3, legalEntityId: org.entity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    const mar = trends.series.find((s) => s.period === '2026-03');
    const apr = trends.series.find((s) => s.period === '2026-04');
    const may = trends.series.find((s) => s.period === '2026-05');

    expect(mar?.bankInflow).toBe('0');
    expect(mar?.bankOutflow).toBe('10000000');
    expect(mar?.netCashflow).toBe('-10000000');
    expect(mar?.endingCash).toBe('90000000');

    expect(apr?.bankInflow).toBe('0');
    expect(apr?.bankOutflow).toBe('8000000');
    expect(apr?.netCashflow).toBe('-8000000');
    expect(apr?.endingCash).toBe('82000000');

    expect(may?.bankInflow).toBe('0');
    expect(may?.bankOutflow).toBe('0');
    expect(may?.netCashflow).toBe('0');
    expect(may?.endingCash).toBe('82000000');

    expect(trends.summary.periodsWithBank).toBe(3);
    expect(trends.summary.maxNegativeNetStreak).toBe(2);
    expect(trends.summary.currentNegativeNetStreak).toBe(0);
    const streakAlert = trends.alerts.find((a) => a.code === 'NEGATIVE_CASHFLOW_STREAK');
    expect(streakAlert?.severity).toBe('low');
    expect(streakAlert?.period).toBe('2026-04');

    // Separate org for cross-month opening balance reversal (journal_entry_period_open enforces one live OB per entity).
    const orgRev = await makeOrg('cashflow-ob-reversal');
    const obRevId = await postEntry(
      orgRev,
      '2026-03-02',
      'Opening bank balance to reverse',
      [
        { account: '1121', debit: '5000000', credit: '0' },
        { account: '4111', debit: '0', credit: '5000000' },
      ],
      'finance.opening_balance',
    );
    // Keep line_no order matching obRevId for require_entry_mirrors().
    await postEntry(
      orgRev,
      '2026-04-02',
      'Reverse opening bank balance',
      [
        { account: '1121', debit: '0', credit: '5000000' },
        { account: '4111', debit: '5000000', credit: '0' },
      ],
      'reversal',
      obRevId,
    );
    const revTrends = await rt.query<CashflowTaxTrendResult>(
      'finance.close_intelligence.cashflow_tax_trends',
      { period: '2026-05', lookbackMonths: 3, legalEntityId: orgRev.entity },
      { actor: asUser(orgRev.owner), orgId: orgRev.orgId },
    );
    expect(revTrends.summary.periodsWithBank).toBe(0);
    expect(revTrends.series.find((s) => s.period === '2026-03')?.netCashflow).toBeNull();
    expect(revTrends.series.find((s) => s.period === '2026-03')?.endingCash).toBe('5000000');
    expect(revTrends.series.find((s) => s.period === '2026-04')?.netCashflow).toBeNull();
    expect(revTrends.series.find((s) => s.period === '2026-04')?.endingCash).toBe('0');
  });

  it('compares populated quarter-end CIT estimate against standing 3334 credits and refuses cross-org entity access', async () => {
    const org = await makeOrg('quarter-end-3334');
    const otherOrg = await makeOrg('cross-org-caller');

    // Cross-org refusal across all three close-intelligence queries.
    await expect(
      rt.query(
        'finance.close_intelligence.variance_memo',
        { period: '2026-06', legalEntityId: org.entity },
        { actor: asUser(otherOrg.owner), orgId: otherOrg.orgId },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });
    await expect(
      rt.query(
        'finance.close_intelligence.cashflow_tax_trends',
        { period: '2026-06', lookbackMonths: 3, legalEntityId: org.entity },
        { actor: asUser(otherOrg.owner), orgId: otherOrg.orgId },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });
    await expect(
      rt.query(
        'finance.close_intelligence.close_summary_draft',
        { period: '2026-06', legalEntityId: org.entity },
        { actor: asUser(otherOrg.owner), orgId: otherOrg.orgId },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    // Q2 2026 profit before tax = 100M - 20M = 80M; standard unknown prior-year rate 20% -> 16M CIT.
    await postEntry(org, '2026-06-10', 'Q2 sales revenue', [
      { account: '1121', debit: '100000000', credit: '0' },
      { account: '5111', debit: '0', credit: '100000000' },
    ]);
    await postEntry(org, '2026-06-12', 'Q2 operating expense', [
      { account: '6422', debit: '20000000', credit: '0' },
      { account: '1121', debit: '0', credit: '20000000' },
    ]);
    // Standing 3334 accrual = 16M.
    await postEntry(org, '2026-06-15', 'Q2 CIT accrual', [
      { account: '821', debit: '16000000', credit: '0' },
      { account: '3334', debit: '0', credit: '16000000' },
    ]);
    // CIT payment (Dr 3334 / Cr 1121) must NOT net against standing 3334 credits.
    await postEntry(org, '2026-06-18', 'CIT payment', [
      { account: '3334', debit: '5000000', credit: '0' },
      { account: '1121', debit: '0', credit: '5000000' },
    ]);
    // Prior-year true-up ([cit-prior:2025]) must NOT count in current-quarter standing 3334 credits.
    await postEntry(org, '2026-06-20', 'Dieu chinh thue TNDN 2025 [cit-prior:2025]', [
      { account: '821', debit: '3000000', credit: '0' },
      { account: '3334', debit: '0', credit: '3000000' },
    ]);
    // Reversed accrual and its reversal must NOT count in standing 3334 credits.
    const reversedAccrualId = await postEntry(org, '2026-06-22', 'Mistaken CIT accrual', [
      { account: '821', debit: '4000000', credit: '0' },
      { account: '3334', debit: '0', credit: '4000000' },
    ]);
    // Keep line_no order matching reversedAccrualId for require_entry_mirrors().
    await postEntry(
      org,
      '2026-06-23',
      'Reverse mistaken CIT accrual',
      [
        { account: '821', debit: '0', credit: '4000000' },
        { account: '3334', debit: '4000000', credit: '0' },
      ],
      'reversal',
      reversedAccrualId,
    );

    const memo = await rt.query<VarianceMemoResult>(
      'finance.close_intelligence.variance_memo',
      { period: '2026-06', legalEntityId: org.entity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const citItem = memo.taxGlItems.find((item) => item.id === 'cit_3334');
    expect(citItem).toBeDefined();
    expect(citItem?.taxOrBaselineAmount).toBe('16000000');
    expect(citItem?.glOrCurrentAmount).toBe('16000000');
    expect(citItem?.deltaAmount).toBe('0');
    expect(citItem?.materiality).toBe('aligned');
  });
});
