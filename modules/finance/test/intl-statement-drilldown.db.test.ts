// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for International Financial Statement Line Drilldown (#12511):
// - US GAAP, UK GAAP, and IFRS for SMEs Balance Sheet (b01) and Income Statement (b02) leaf & summary/total drilldown
// - 100% reconciliation with finance.statements.period (buildInternationalBalanceSheet / buildInternationalIncomeStatement)
// - Contra accounts, party-split AR (1100) / AP (2000) reclassifications + duplicate party folding, reversals
// - 8900 (pnl_summary) closing-entry exclusion on IS while BS current_period_net_income remains exact
// - Multi-tenant org_id & legal_entity_id RLS isolation
// - Vietnam TT133 and TT99 B01/B02 zero-regression
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zStatementLineDrilldown,
  type InternationalAccountingRegime,
  type StatementLineDrilldown,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  financeCommands,
  financeManifest,
  financeQueries,
  type FinancialStatements,
} from '../src/index.ts';
import { resolveInternationalStatementLine } from '../src/domain/intl-reports.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('International Financial Statement Line Drilldown (#12511)', () => {
  const dbName = `ludy_test_intl_drill_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      issuer: 'intl-drilldown-test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@intl-drill.test`,
      name: null,
    });

  type OrgCtx = { orgId: string; owner: string; entity: string };

  async function makeGlobalOrg(
    label: string,
    regime: InternationalAccountingRegime,
    countryCode: string,
    baseCurrency: string,
  ): Promise<OrgCtx> {
    const owner = await identity(`owner-${label}`);
    const { orgId } = await createOrg(
      rt,
      asUser(owner),
      `Global Corp ${label}`,
      undefined,
      undefined,
      {
        countryCode,
        localizationPack: 'global',
        baseCurrency,
      },
    );
    const entities = await adminQuery<{ id: string }>(
      'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default',
      [orgId],
    );
    const entity = entities[0]?.id;
    if (!entity) throw new Error('default legal entity missing');
    await rt.execute(
      'finance.books.configure_global',
      { legalEntityId: entity, regime },
      { actor: asUser(owner), orgId },
    );
    return { orgId, owner, entity };
  }

  async function makeVnOrg(label: string): Promise<OrgCtx> {
    const owner = await identity(`vn-owner-${label}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Cong ty VN ${label}`);
    const entities = await adminQuery<{ id: string }>(
      'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default',
      [orgId],
    );
    const entity = entities[0]?.id;
    if (!entity) throw new Error('default legal entity missing');
    return { orgId, owner, entity };
  }

  async function seedParty(
    org: OrgCtx,
    name: string,
    opts: { taxCode?: string | null; duplicateOf?: string | null } = {},
  ): Promise<string> {
    const id = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code, duplicate_of)
       VALUES ($1::uuid, $2::uuid, 'organization', $3, $4, $5::uuid)`,
      [org.orgId, id, name, opts.taxCode ?? null, opts.duplicateOf ?? null],
    );
    return id;
  }

  async function seedEntry(
    org: OrgCtx,
    entityId: string,
    opts: {
      date: string;
      description: string;
      sourceType?: string;
      sourceId?: string;
      reversesEntryId?: string | null;
      lines: Array<{ account: string; debit: string; credit: string; partyId?: string | null; memo?: string | null }>;
    },
  ): Promise<string> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const entryId = randomUUID();
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::date, $4, $5, $6::uuid, $7::uuid, $8::uuid)`,
        [
          org.orgId,
          entryId,
          opts.date,
          opts.description,
          opts.sourceType ?? 'finance.journal_voucher',
          opts.sourceId ?? randomUUID(),
          opts.reversesEntryId ?? null,
          entityId,
        ],
      );
      for (let i = 0; i < opts.lines.length; i += 1) {
        const line = opts.lines[i]!;
        await client.query(
          `INSERT INTO ludy_finance.journal_line
             (org_id, entry_id, line_no, account_code, debit, credit, party_id, memo, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::uuid, $8, $9::uuid)`,
          [
            org.orgId,
            entryId,
            i + 1,
            line.account,
            line.debit,
            line.credit,
            line.partyId ?? null,
            line.memo ?? null,
            entityId,
          ],
        );
      }
      await client.query(
        `INSERT INTO ludy_finance.period_balance_delta
           (org_id, entry_id, account_code, period_month, debit, credit, line_count, legal_entity_id)
         SELECT
           org_id,
           entry_id,
           account_code,
           pg_catalog.date_trunc('month', $3::date)::date,
           pg_catalog.sum(debit),
           pg_catalog.sum(credit),
           pg_catalog.count(*)::int,
           legal_entity_id
         FROM ludy_finance.journal_line
         WHERE org_id = $1::uuid AND entry_id = $2::uuid
         GROUP BY org_id, entry_id, account_code, legal_entity_id`,
        [org.orgId, entryId, opts.date],
      );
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
    await setRolePasswords(adminUrl, { ludy_app: 'intl-drill-app-pw', ludy_worker: 'intl-drill-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'intl-drill-app-pw';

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

  it('reconciles 100% of US GAAP BS and IS leaf/summary drilldowns with statements, excludes 8900 closing entries on IS, handles party reclassifications, and isolates tenants', async () => {
    const org = await makeGlobalOrg('us-gaap', 'us_gaap', 'US', 'USD');
    const otherOrg = await makeGlobalOrg('us-other', 'us_gaap', 'US', 'USD');

    // Second legal entity inside same org to verify legal_entity_id isolation
    const secondEntityRows = await adminQuery<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
       VALUES ($1::uuid, 'US Subsidiary LLC', 'company', $2::uuid)
       RETURNING id`,
      [org.orgId, org.owner],
    );
    const secondEntity = secondEntityRows[0]!.id;
    await rt.execute(
      'finance.books.configure_global',
      { legalEntityId: secondEntity, regime: 'us_gaap' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    const custMain = await seedParty(org, 'Acme Buyer Corp');
    const custDup = await seedParty(org, 'Acme Buyer Duplicate', { duplicateOf: custMain });
    const custAdvance = await seedParty(org, 'Prepay Customer LLC');
    const vendorMain = await seedParty(org, 'Cloud Vendor Inc');
    const vendorPrepay = await seedParty(org, 'Prepaid Supplier Co');

    // Prior-year 2025 opening & Q3 activity (for BS start-of-year and IS last-year comparison)
    await seedEntry(org, org.entity, {
      date: '2025-07-15',
      description: 'Prior year Q3 operating sale',
      lines: [
        { account: '1010', debit: '10000.00', credit: '0' },
        { account: '4000', debit: '0', credit: '10000.00' },
      ],
    });
    await seedEntry(org, org.entity, {
      date: '2025-12-31',
      description: 'Prior year opening equity and PPE',
      lines: [
        { account: '1010', debit: '40000.00', credit: '0' },
        { account: '1500', debit: '20000.00', credit: '0' },
        { account: '1510', debit: '0', credit: '2000.00' },
        { account: '3000', debit: '0', credit: '50000.00' },
        { account: '3100', debit: '0', credit: '8000.00' },
      ],
    });
    // Close 2025 revenue to 8900 -> 3100
    await seedEntry(org, org.entity, {
      date: '2025-12-31',
      description: 'Close 2025 P&L to retained earnings via 8900',
      lines: [
        { account: '4000', debit: '10000.00', credit: '0' },
        { account: '8900', debit: '0', credit: '10000.00' },
      ],
    });
    await seedEntry(org, org.entity, {
      date: '2025-12-31',
      description: 'Transfer 8900 to retained earnings 3100',
      lines: [
        { account: '8900', debit: '10000.00', credit: '0' },
        { account: '3100', debit: '0', credit: '10000.00' },
      ],
    });

    // 2026-Q3 activity:
    // 1. Revenue on AR (posted on duplicate party -> folds to custMain) + partial receipt on custMain
    const saleEntryId = await seedEntry(org, org.entity, {
      date: '2026-07-10',
      description: 'Q3 SaaS invoice to Acme Buyer',
      lines: [
        { account: '1100', debit: '25000.50', credit: '0', partyId: custDup },
        { account: '4000', debit: '0', credit: '25000.50' },
      ],
    });
    // Erroneous extra sale + reversal entry (must net cleanly to 0)
    const errSaleId = await seedEntry(org, org.entity, {
      date: '2026-07-12',
      description: 'Erroneous duplicate invoice',
      lines: [
        { account: '1100', debit: '1000.00', credit: '0', partyId: custMain },
        { account: '4000', debit: '0', credit: '1000.00' },
      ],
    });
    await seedEntry(org, org.entity, {
      date: '2026-07-13',
      description: 'Reversal of erroneous duplicate invoice',
      reversesEntryId: errSaleId,
      lines: [
        { account: '4000', debit: '1000.00', credit: '0' },
        { account: '1100', debit: '0', credit: '1000.00', partyId: custMain },
      ],
    });
    // Receipt from custMain
    await seedEntry(org, org.entity, {
      date: '2026-07-20',
      description: 'Customer receipt from Acme Buyer',
      lines: [
        { account: '1010', debit: '10000.00', credit: '0' },
        { account: '1100', debit: '0', credit: '10000.00', partyId: custMain },
      ],
    });
    // Customer advance (credit balance on 1100 -> reclassified to customer_deposits!)
    await seedEntry(org, org.entity, {
      date: '2026-07-22',
      description: 'Customer advance deposit from Prepay Customer',
      lines: [
        { account: '1010', debit: '3000.00', credit: '0' },
        { account: '1100', debit: '0', credit: '3000.00', partyId: custAdvance },
      ],
    });
    // Sales return / deduction (contra-revenue 4100)
    await seedEntry(org, org.entity, {
      date: '2026-08-02',
      description: 'Sales allowance granted',
      lines: [
        { account: '4100', debit: '500.50', credit: '0' },
        { account: '1100', debit: '0', credit: '500.50', partyId: custMain },
      ],
    });
    // COGS 5000 + Inventory 1200 + AP 2000 (credit -> accounts_payable) + Vendor prepayment on 2000 (debit -> prepaid_and_deposits)
    await seedEntry(org, org.entity, {
      date: '2026-08-05',
      description: 'Inventory purchase on credit from Cloud Vendor',
      lines: [
        { account: '1200', debit: '9000.00', credit: '0' },
        { account: '2000', debit: '0', credit: '9000.00', partyId: vendorMain },
      ],
    });
    await seedEntry(org, org.entity, {
      date: '2026-08-06',
      description: 'Vendor prepayment to Prepaid Supplier',
      lines: [
        { account: '2000', debit: '1200.00', credit: '0', partyId: vendorPrepay },
        { account: '1010', debit: '0', credit: '1200.00' },
      ],
    });
    await seedEntry(org, org.entity, {
      date: '2026-08-10',
      description: 'COGS recognition for Q3 shipment',
      lines: [
        { account: '5000', debit: '7500.00', credit: '0' },
        { account: '1200', debit: '0', credit: '7500.00' },
      ],
    });
    // Operating expenses (6100, 6200, 6300), Depreciation (1510 contra-asset), Bad debt allowance (1110 contra-asset)
    await seedEntry(org, org.entity, {
      date: '2026-08-18',
      description: 'Q3 operating expenses and depreciation',
      lines: [
        { account: '6100', debit: '2000.00', credit: '0' },
        { account: '6200', debit: '3000.00', credit: '0' },
        { account: '6300', debit: '500.00', credit: '0' },
        { account: '1510', debit: '0', credit: '1000.00' },
        { account: '1110', debit: '0', credit: '250.00' },
        { account: '1010', debit: '0', credit: '4250.00' },
      ],
    });
    // Finance, FX, Other income/expense, Income tax
    await seedEntry(org, org.entity, {
      date: '2026-09-10',
      description: 'Interest, FX, other income/expense, and tax accrual',
      lines: [
        { account: '1010', debit: '400.00', credit: '0' },
        { account: '7000', debit: '0', credit: '300.00' },
        { account: '7050', debit: '0', credit: '100.00' },
        { account: '7100', debit: '150.00', credit: '0' },
        { account: '7150', debit: '50.00', credit: '0' },
        { account: '1010', debit: '0', credit: '200.00' },
        { account: '1010', debit: '600.00', credit: '0' },
        { account: '4900', debit: '0', credit: '600.00' },
        { account: '7900', debit: '100.00', credit: '0' },
        { account: '1010', debit: '0', credit: '100.00' },
        { account: '8000', debit: '2200.00', credit: '0' },
        { account: '2210', debit: '0', credit: '2200.00' },
      ],
    });
    // Closing entry touching 8900 (pnl_summary) inside 2026-Q3 -> MUST be excluded from IS drilldown!
    const closingEntryId = await seedEntry(org, org.entity, {
      date: '2026-09-30',
      description: 'Q3 closing entry into 8900 Income Summary',
      sourceType: 'finance.year_closing',
      lines: [
        { account: '4000', debit: '25000.50', credit: '0' },
        { account: '8900', debit: '0', credit: '25000.50' },
      ],
    });

    // Seed noise in second entity AND another org to verify strict RLS & legal_entity_id isolation
    await seedEntry(org, secondEntity, {
      date: '2026-08-01',
      description: 'Subsidiary revenue noise',
      lines: [
        { account: '1010', debit: '99999.00', credit: '0' },
        { account: '4000', debit: '0', credit: '99999.00' },
      ],
    });
    await seedEntry(otherOrg, otherOrg.entity, {
      date: '2026-08-01',
      description: 'Other tenant revenue noise',
      lines: [
        { account: '1010', debit: '88888.00', credit: '0' },
        { account: '4000', debit: '0', credit: '88888.00' },
      ],
    });

    const periodStmt = await rt.query<FinancialStatements>(
      'finance.statements.period',
      { period: '2026-Q3', legalEntityId: org.entity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(periodStmt.regime).toBe('us_gaap');
    expect(periodStmt.b01.balanced).toBe(true);
    expect(periodStmt.international?.regime).toBe('us_gaap');

    // Reconcile EVERY BS line (leaf + section total + grand total) against finance.statements.period
    const bsExpectedByCode = new Map(periodStmt.b01.lines.map((l) => [l.code, l.amount]));
    const bsStartByCode = periodStmt.comparison.startOfYear?.amounts ?? {};
    const bsLinesToCheck = [
      'cash_and_equivalents',
      'accounts_receivable',
      'allowance_doubtful_accounts',
      'inventory',
      'prepaid_and_deposits',
      'current_assets_total',
      'fixed_assets',
      'accumulated_depreciation',
      'non_current_assets_total',
      'total_assets',
      'accounts_payable',
      'tax_payable',
      'customer_deposits',
      'current_liabilities_total',
      'total_liabilities',
      'share_capital',
      'retained_earnings',
      'current_period_net_income',
      'total_equity',
      'total_liabilities_and_equity',
    ] as const;

    for (const lineCode of bsLinesToCheck) {
      const drill = await rt.query<StatementLineDrilldown>(
        'finance.statement.line_drilldown',
        {
          legalEntityId: org.entity,
          statement: 'b01',
          lineCode,
          fromDate: '2026-07-01',
          toDate: '2026-09-30',
          compareToDate: '2025-12-31',
        },
        { actor: asUser(org.owner), orgId: org.orgId },
      );
      expect(() => zStatementLineDrilldown.parse(drill)).not.toThrow();
      expect(drill.regime).toBe('us_gaap');
      expect(drill.lineTotal.current, `BS ${lineCode} current`).toBe(bsExpectedByCode.get(lineCode));
      expect(drill.lineTotal.prior, `BS ${lineCode} prior`).toBe(bsStartByCode[lineCode] ?? '0');
    }

    // Verify equity_total alias also reconciles with total_equity
    const drillEquityAlias = await rt.query<StatementLineDrilldown>(
      'finance.statement.line_drilldown',
      {
        legalEntityId: org.entity,
        statement: 'b01',
        lineCode: 'equity_total',
        fromDate: '2026-07-01',
        toDate: '2026-09-30',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(drillEquityAlias.lineTotal.current).toBe(bsExpectedByCode.get('total_equity'));

    // Verify party-split AR (duplicate folded onto custMain), contra depreciation, and customer advance
    const drillAr = await rt.query<StatementLineDrilldown>(
      'finance.statement.line_drilldown',
      {
        legalEntityId: org.entity,
        statement: 'b01',
        lineCode: 'accounts_receivable',
        fromDate: '2026-07-01',
        toDate: '2026-09-30',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(drillAr.lineTotal.current).toBe('14500');
    expect(drillAr.vouchers.some((v) => v.entryId === saleEntryId && v.partyName === 'Acme Buyer Corp')).toBe(true);

    const drillCustDeposits = await rt.query<StatementLineDrilldown>(
      'finance.statement.line_drilldown',
      {
        legalEntityId: org.entity,
        statement: 'b01',
        lineCode: 'customer_deposits',
        fromDate: '2026-07-01',
        toDate: '2026-09-30',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(drillCustDeposits.lineTotal.current).toBe('3000');

    const drillPrepaid = await rt.query<StatementLineDrilldown>(
      'finance.statement.line_drilldown',
      {
        legalEntityId: org.entity,
        statement: 'b01',
        lineCode: 'prepaid_and_deposits',
        fromDate: '2026-07-01',
        toDate: '2026-09-30',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(drillPrepaid.lineTotal.current).toBe('1200');

    const drillAccumDep = await rt.query<StatementLineDrilldown>(
      'finance.statement.line_drilldown',
      {
        legalEntityId: org.entity,
        statement: 'b01',
        lineCode: 'accumulated_depreciation',
        fromDate: '2026-07-01',
        toDate: '2026-09-30',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(drillAccumDep.lineTotal.current).toBe('-3000');
    expect(drillAccumDep.accounts[0]?.accountName).toBe('Accumulated Depreciation');

    // Reconcile EVERY IS line (all 21 leaf + summary lines) against finance.statements.period AND verify 8900 exclusion
    const isExpectedByCode = new Map(periodStmt.b02.lines.map((l) => [l.code, l.amount]));
    const isLastYearByCode = periodStmt.comparison.lastYear?.amounts ?? {};

    for (const line of periodStmt.b02.lines) {
      const drill = await rt.query<StatementLineDrilldown>(
        'finance.statement.line_drilldown',
        {
          legalEntityId: org.entity,
          statement: 'b02',
          lineCode: line.code,
          fromDate: '2026-07-01',
          toDate: '2026-09-30',
          compareFromDate: '2025-07-01',
          compareToDate: '2025-09-30',
        },
        { actor: asUser(org.owner), orgId: org.orgId },
      );
      expect(() => zStatementLineDrilldown.parse(drill)).not.toThrow();
      expect(drill.regime).toBe('us_gaap');
      expect(drill.lineTotal.current, `IS ${line.code} current`).toBe(isExpectedByCode.get(line.code));
      expect(drill.lineTotal.prior, `IS ${line.code} prior`).toBe(isLastYearByCode[line.code] ?? '0');
      // 8900 closing entry MUST NEVER appear in IS drilldown vouchers or accounts!
      expect(drill.vouchers.some((v) => v.entryId === closingEntryId), `IS ${line.code} excludes 8900 voucher`).toBe(
        false,
      );
      expect(drill.accounts.some((a) => a.accountCode.startsWith('8900')), `IS ${line.code} excludes 8900 acct`).toBe(
        false,
      );
      // Other org / subsidiary noise must NEVER leak!
      expect(drill.vouchers.some((v) => v.description.includes('noise')), `IS ${line.code} tenant isolation`).toBe(
        false,
      );
    }

    // Specific numerical assertions on IS lines (25000.50 - 500.50 = 24500 net rev; - 7500 COGS = 17000 GP; - 5500 OpEx = 11500 OpInc; + 200 FinFX + 500 Other = 12200 PBT; - 2200 Tax = 10000 Net Income)
    expect(isExpectedByCode.get('revenue')).toBe('25000.5');
    expect(isExpectedByCode.get('sales_deductions')).toBe('-500.5');
    expect(isExpectedByCode.get('net_revenue')).toBe('24500');
    expect(isExpectedByCode.get('gross_profit')).toBe('17000');
    expect(isExpectedByCode.get('total_operating_expenses')).toBe('5500');
    expect(isExpectedByCode.get('operating_income')).toBe('11500');
    expect(isExpectedByCode.get('net_finance_and_fx')).toBe('200');
    expect(isExpectedByCode.get('net_other_income')).toBe('500');
    expect(isExpectedByCode.get('profit_before_tax')).toBe('12200');
    expect(isExpectedByCode.get('net_income')).toBe('10000');

    // Validation guards: b03 -> 422, unknown lineCode -> 404, >366-day span -> 422
    await expect(
      rt.query(
        'finance.statement.line_drilldown',
        {
          legalEntityId: org.entity,
          statement: 'b03',
          lineCode: 'op_receipts_customers',
          fromDate: '2026-07-01',
          toDate: '2026-09-30',
        },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'INVALID', status: 422 });

    await expect(
      rt.query(
        'finance.statement.line_drilldown',
        {
          legalEntityId: org.entity,
          statement: 'b02',
          lineCode: 'nonexistent_line_code',
          fromDate: '2026-07-01',
          toDate: '2026-09-30',
        },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await expect(
      rt.query(
        'finance.statement.line_drilldown',
        {
          legalEntityId: org.entity,
          statement: 'b02',
          lineCode: 'revenue',
          fromDate: '2025-01-01',
          toDate: '2026-06-01',
        },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'INVALID', status: 422 });
  });

  it('supports UK GAAP (GBP) and IFRS for SMEs (SGD) BS/IS drilldown with standard-specific labels and preserves Vietnam TT133/TT99 zero-regression', async () => {
    // 1. UK GAAP (GBP)
    const ukOrg = await makeGlobalOrg('uk-gaap', 'uk_gaap', 'GB', 'GBP');
    const ukCust = await seedParty(ukOrg, 'Thames Client Ltd');
    await seedEntry(ukOrg, ukOrg.entity, {
      date: '2026-05-10',
      description: 'UK consulting turnover',
      lines: [
        { account: '1100', debit: '8500.25', credit: '0', partyId: ukCust },
        { account: '4000', debit: '0', credit: '8500.25' },
      ],
    });
    await seedEntry(ukOrg, ukOrg.entity, {
      date: '2026-05-12',
      description: 'UK cost of sales',
      lines: [
        { account: '5000', debit: '2500.25', credit: '0' },
        { account: '1010', debit: '0', credit: '2500.25' },
      ],
    });
    await seedEntry(ukOrg, ukOrg.entity, {
      date: '2026-05-31',
      description: 'UK closing 8900 (must be excluded from IS)',
      lines: [
        { account: '4000', debit: '8500.25', credit: '0' },
        { account: '8900', debit: '0', credit: '8500.25' },
      ],
    });

    const ukStmt = await rt.query<FinancialStatements>(
      'finance.statements.period',
      { period: '2026-05', legalEntityId: ukOrg.entity },
      { actor: asUser(ukOrg.owner), orgId: ukOrg.orgId },
    );
    const ukRevDrill = await rt.query<StatementLineDrilldown>(
      'finance.statement.line_drilldown',
      {
        legalEntityId: ukOrg.entity,
        statement: 'b02',
        lineCode: 'revenue',
        fromDate: '2026-05-01',
        toDate: '2026-05-31',
      },
      { actor: asUser(ukOrg.owner), orgId: ukOrg.orgId },
    );
    expect(() => zStatementLineDrilldown.parse(ukRevDrill)).not.toThrow();
    expect(ukRevDrill.regime).toBe('uk_gaap');
    expect(ukRevDrill.lineLabel).toBe('Turnover');
    expect(ukRevDrill.lineTotal.current).toBe('8500.25');
    expect(ukRevDrill.vouchers).toHaveLength(1);

    const ukGpDrill = await rt.query<StatementLineDrilldown>(
      'finance.statement.line_drilldown',
      {
        legalEntityId: ukOrg.entity,
        statement: 'b02',
        lineCode: 'gross_profit',
        fromDate: '2026-05-01',
        toDate: '2026-05-31',
      },
      { actor: asUser(ukOrg.owner), orgId: ukOrg.orgId },
    );
    expect(ukGpDrill.lineTotal.current).toBe(ukStmt.b02.lines.find((l) => l.code === 'gross_profit')?.amount);
    expect(ukGpDrill.lineTotal.current).toBe('6000');

    const ukArDrill = await rt.query<StatementLineDrilldown>(
      'finance.statement.line_drilldown',
      {
        legalEntityId: ukOrg.entity,
        statement: 'b01',
        lineCode: 'accounts_receivable',
        fromDate: '2026-05-01',
        toDate: '2026-05-31',
      },
      { actor: asUser(ukOrg.owner), orgId: ukOrg.orgId },
    );
    expect(ukArDrill.lineLabel).toBe('Trade Debtors');
    expect(ukArDrill.lineTotal.current).toBe('8500.25');
    expect(ukArDrill.accounts[0]?.accountName).toBe('Trade Debtors');

    // 2. IFRS for SMEs (SGD)
    const ifrsOrg = await makeGlobalOrg('ifrs-sme', 'ifrs_sme', 'SG', 'SGD');
    await seedEntry(ifrsOrg, ifrsOrg.entity, {
      date: '2026-06-08',
      description: 'Singapore SaaS revenue',
      lines: [
        { account: '1010', debit: '12000.00', credit: '0' },
        { account: '4000', debit: '0', credit: '12000.00' },
      ],
    });
    const ifrsBsDrill = await rt.query<StatementLineDrilldown>(
      'finance.statement.line_drilldown',
      {
        legalEntityId: ifrsOrg.entity,
        statement: 'b01',
        lineCode: 'total_assets',
        fromDate: '2026-06-01',
        toDate: '2026-06-30',
      },
      { actor: asUser(ifrsOrg.owner), orgId: ifrsOrg.orgId },
    );
    expect(() => zStatementLineDrilldown.parse(ifrsBsDrill)).not.toThrow();
    expect(ifrsBsDrill.regime).toBe('ifrs_sme');
    expect(ifrsBsDrill.lineLabel).toBe('Total Assets');
    expect(ifrsBsDrill.lineTotal.current).toBe('12000');

    const ifrsNetDrill = await rt.query<StatementLineDrilldown>(
      'finance.statement.line_drilldown',
      {
        legalEntityId: ifrsOrg.entity,
        statement: 'b02',
        lineCode: 'net_income',
        fromDate: '2026-06-01',
        toDate: '2026-06-30',
      },
      { actor: asUser(ifrsOrg.owner), orgId: ifrsOrg.orgId },
    );
    expect(ifrsNetDrill.lineLabel).toBe('Profit for the Period');
    expect(ifrsNetDrill.lineTotal.current).toBe('12000');

    // Pure resolver bilingual coverage check across all 3 international standards
    for (const regime of ['us_gaap', 'uk_gaap', 'ifrs_sme'] as const) {
      const cashLine = resolveInternationalStatementLine(regime, 'b01', 'cash_and_equivalents');
      expect(cashLine?.labelEn.length).toBeGreaterThan(0);
      expect(cashLine?.labelVi.length).toBeGreaterThan(0);
      const netLine = resolveInternationalStatementLine(regime, 'b02', 'net_income');
      expect(netLine?.total).toBe(true);
      expect(netLine?.rules.length).toBeGreaterThan(0);
    }

    // 3. Vietnam TT133 & TT99 zero-regression
    const vnOrg = await makeVnOrg('regression');
    await seedEntry(vnOrg, vnOrg.entity, {
      date: '2026-07-05',
      description: 'Doanh thu ban hang TT133',
      lines: [
        { account: '1121', debit: '15000000', credit: '0' },
        { account: '5111', debit: '0', credit: '15000000' },
      ],
    });
    const vnB01 = await rt.query<StatementLineDrilldown>(
      'finance.statement.line_drilldown',
      {
        legalEntityId: vnOrg.entity,
        statement: 'b01',
        lineCode: '110',
        fromDate: '2026-07-01',
        toDate: '2026-07-31',
      },
      { actor: asUser(vnOrg.owner), orgId: vnOrg.orgId },
    );
    expect(vnB01.regime).toBe('tt133');
    expect(vnB01.lineTotal.current).toBe('15000000');

    const vnB02 = await rt.query<StatementLineDrilldown>(
      'finance.statement.line_drilldown',
      {
        legalEntityId: vnOrg.entity,
        statement: 'b02',
        lineCode: '01',
        fromDate: '2026-07-01',
        toDate: '2026-07-31',
      },
      { actor: asUser(vnOrg.owner), orgId: vnOrg.orgId },
    );
    expect(vnB02.regime).toBe('tt133');
    expect(vnB02.lineTotal.current).toBe('15000000');

    // TT99 entity zero-regression
    const tt99Rows = await adminQuery<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
       VALUES ($1::uuid, 'Cong ty TT99 Regression', 'company', $2::uuid)
       RETURNING id`,
      [vnOrg.orgId, vnOrg.owner],
    );
    const tt99Entity = tt99Rows[0]!.id;
    await adminQuery(
      `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
       VALUES ($1::uuid, $2::uuid, 'tt99', '2026.1', '2026-01-01')`,
      [vnOrg.orgId, tt99Entity],
    );
    await seedEntry(vnOrg, tt99Entity, {
      date: '2026-07-08',
      description: 'Doanh thu ban hang TT99',
      lines: [
        { account: '1121', debit: '22000000', credit: '0' },
        { account: '511', debit: '0', credit: '22000000' },
      ],
    });
    const tt99B02 = await rt.query<StatementLineDrilldown>(
      'finance.statement.line_drilldown',
      {
        legalEntityId: tt99Entity,
        statement: 'b02',
        lineCode: '01',
        fromDate: '2026-07-01',
        toDate: '2026-07-31',
      },
      { actor: asUser(vnOrg.owner), orgId: vnOrg.orgId },
    );
    expect(tt99B02.regime).toBe('tt99');
    expect(tt99B02.lineTotal.current).toBe('22000000');
  });
});
