// SPDX-License-Identifier: AGPL-3.0-only
// International Accounting Standards Slice 4B (#11595, Refs #11253) PostgreSQL 17 DB integration tests:
// - Proves configured us_gaap (USD) and ifrs_sme (EUR) entities return balanced International Balance Sheet
//   (Assets = Liabilities + Equity), Multi-Step Income Statement, Direct Cash Flow (ASC 230 vs IFRS interest
//   classification), Trial Balance / Party Ledgers, Overview KPIs, Working Capital Workbench, and AR/AP Aging.
// - Proves Vietnam tt133 (VND) statements, ledger reports, overview KPIs, working capital, and aging remain
//   100% unchanged with international === undefined.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zFinanceOverview,
  zFinanceWorkingCapitalOut,
  zFinancialStatements,
  type FinanceOverview,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import {
  financeCommands,
  financeQueries,
  type FinanceAging,
  type FinancialStatements,
  type LedgerReport,
  type WorkingCapitalWorkbench,
} from '@ludy/mod-finance';
import { runAskBooksEntry } from '../src/finance-ask-books.ts';
import { contextToken } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface EntryLineInput {
  accountCode: string;
  debit: string;
  credit: string;
  partyId?: string | null;
}

suite('International Accounting Standards Slice 4B: Statements, Ledger & Regime-Aware KPIs (#11595)', () => {
  const dbName = `ludy_test_intl_std_s4b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let ownerId = '';

  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const withAdmin = <T>(fn: (c: pg.Client) => Promise<T>) => withClient(adminUrl, fn);

  async function asTenant<T>(orgId: string, userId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    return withClient(appUrl, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
        const result = await fn(c);
        await c.query('COMMIT');
        return result;
      } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        throw err;
      }
    });
  }

  async function setupOrg(
    name: string,
    locale?: { countryCode: string; localizationPack: 'vn' | 'global'; baseCurrency: string },
  ) {
    const creatorTag = randomUUID();
    const creatorId = await upsertIdentity(db, {
      issuer: 'test',
      subject: `intl-s4b-creator-${creatorTag}`,
      email: `creator-${creatorTag}@intl-s4b.test`,
      name: 'Creator',
    });
    const created = await createOrg(rt, asMfa(creatorId), name, randomUUID(), 'team', locale);
    const orgId = created.orgId;
    let entityId = '';
    const customerAId = randomUUID();
    const customerBId = randomUUID();
    const supplierAId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'owner')`,
        [orgId, ownerId],
      );
      entityId = (
        await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name)
         VALUES ($1, $2, 'organization', 'Customer Alpha'),
                ($1, $3, 'organization', 'Customer Beta'),
                ($1, $4, 'organization', 'Supplier Acme')`,
        [orgId, customerAId, customerBId, supplierAId],
      );
    });
    return { orgId, entityId, customerAId, customerBId, supplierAId };
  }

  async function postEntry(
    orgId: string,
    entityId: string,
    entryDate: string,
    description: string,
    lines: readonly EntryLineInput[],
  ): Promise<string> {
    const entryId = randomUUID();
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
           VALUES ($1, $2, $3, $4::date, $5, 'finance.journal_voucher', $6)`,
          [orgId, entryId, entityId, entryDate, description, randomUUID()],
        );
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!;
          await c.query(
            `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id)
             VALUES ($1, $2, $3, $4, $5::numeric, $6::numeric, $7::uuid)`,
            [orgId, entryId, i + 1, line.accountCode, line.debit, line.credit, line.partyId ?? null],
          );
        }
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        throw err;
      }
    });
    return entryId;
  }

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
    appUrl = app.toString();

    pool = createPool({ connectionString: appUrl, max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    ownerId = await upsertIdentity(db, {
      issuer: 'test',
      subject: 'intl-s4b-owner',
      email: 'owner@intl-s4b.test',
      name: 'Owner',
    });
  });

  afterAll(async () => {
    await pool?.end().catch(() => {});
    if (adminUrl) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
      await root.end();
    }
  });

  it('returns balanced US GAAP (USD) statements, direct cash flow, ledger reports, overview KPIs, working capital, and AR/AP aging', async () => {
    const usOrg = await setupOrg('US GAAP Statements Co', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });

    await asTenant(usOrg.orgId, ownerId, async (c) => {
      await c.query(`SELECT * FROM ludy_finance.configure_global_books($1::uuid, 'us_gaap', 12)`, [usOrg.entityId]);
    });

    // Post balanced US GAAP 4-digit journal entries in 2026-06:
    // Cash = 50000 + 15000 + 1200 - 7000 - 2500 + 300 = 57000
    // AR = 20000 - 15000 = 5000 (Customer Alpha); AR Advance = 1200 (Customer Beta)
    // Inventory = 12000 - 8000 = 4000
    // Total Assets = 57000 + 5000 + 4000 = 66000
    // AP = 12000 - 7000 = 5000 (Supplier Acme); Customer Deposits = 1200 -> Total Liabilities = 6200
    // Equity = 50000 + Net Income (20000 - 8000 - 2500 + 300 = 9800) = 59800
    // Total Liabilities + Equity = 6200 + 59800 = 66000
    await postEntry(usOrg.orgId, usOrg.entityId, '2026-06-01', 'Owner capital contribution', [
      { accountCode: '1010', debit: '50000', credit: '0' },
      { accountCode: '3000', debit: '0', credit: '50000' },
    ]);
    await postEntry(usOrg.orgId, usOrg.entityId, '2026-06-05', 'Inventory purchase on credit', [
      { accountCode: '1200', debit: '12000', credit: '0' },
      { accountCode: '2000', debit: '0', credit: '12000', partyId: usOrg.supplierAId },
    ]);
    await postEntry(usOrg.orgId, usOrg.entityId, '2026-06-10', 'Credit sale to Customer Alpha', [
      { accountCode: '1100', debit: '20000', credit: '0', partyId: usOrg.customerAId },
      { accountCode: '4000', debit: '0', credit: '20000' },
    ]);
    await postEntry(usOrg.orgId, usOrg.entityId, '2026-06-10', 'COGS for sale', [
      { accountCode: '5000', debit: '8000', credit: '0' },
      { accountCode: '1200', debit: '0', credit: '8000' },
    ]);
    await postEntry(usOrg.orgId, usOrg.entityId, '2026-06-15', 'Customer Alpha partial payment', [
      { accountCode: '1010', debit: '15000', credit: '0' },
      { accountCode: '1100', debit: '0', credit: '15000', partyId: usOrg.customerAId },
    ]);
    await postEntry(usOrg.orgId, usOrg.entityId, '2026-06-16', 'Customer Beta advance payment', [
      { accountCode: '1010', debit: '1200', credit: '0' },
      { accountCode: '1100', debit: '0', credit: '1200', partyId: usOrg.customerBId },
    ]);
    await postEntry(usOrg.orgId, usOrg.entityId, '2026-06-18', 'Supplier Acme partial payment', [
      { accountCode: '2000', debit: '7000', credit: '0', partyId: usOrg.supplierAId },
      { accountCode: '1010', debit: '0', credit: '7000' },
    ]);
    await postEntry(usOrg.orgId, usOrg.entityId, '2026-06-20', 'General and administrative expense', [
      { accountCode: '6200', debit: '2500', credit: '0' },
      { accountCode: '1010', debit: '0', credit: '2500' },
    ]);
    await postEntry(usOrg.orgId, usOrg.entityId, '2026-06-25', 'Bank interest received', [
      { accountCode: '1010', debit: '300', credit: '0' },
      { accountCode: '7000', debit: '0', credit: '300' },
    ]);

    const scope = { actor: asMfa(ownerId), orgId: usOrg.orgId };

    // 1. Financial Statements (Balance Sheet, Income Statement, Direct Cash Flow)
    const stmt = await rt.query<FinancialStatements>(
      'finance.statements.period',
      { period: '2026-06', legalEntityId: usOrg.entityId },
      scope,
    );
    const parsedStmt = zFinancialStatements.parse(stmt);
    expect(parsedStmt.regime).toBe('us_gaap');
    expect(parsedStmt.currency).toBe('USD');
    expect(parsedStmt.b01.balanced).toBe(true);
    expect(parsedStmt.b01.unmapped).toEqual([]);
    expect(parsedStmt.b02.unmapped).toEqual([]);
    expect(parsedStmt.international).toBeDefined();

    const intl = parsedStmt.international!;
    expect(intl.regime).toBe('us_gaap');
    expect(intl.currency).toBe('USD');
    expect(intl.balanceSheet.titleEn).toBe('Balance Sheet');
    expect(intl.balanceSheet.balanced).toBe(true);
    expect(intl.balanceSheet.diff).toBe('0');
    expect(intl.balanceSheet.totalAssets).toBe('66000');
    expect(intl.balanceSheet.totalLiabilities).toBe('6200');
    expect(intl.balanceSheet.totalEquity).toBe('59800');
    expect(intl.balanceSheet.totalLiabilitiesAndEquity).toBe('66000');
    expect(intl.balanceSheet.currentAssets.lines.find((l) => l.key === 'cash_and_equivalents')?.amount).toBe('57000');
    expect(intl.balanceSheet.currentAssets.lines.find((l) => l.key === 'accounts_receivable')?.amount).toBe('5000');
    expect(intl.balanceSheet.currentLiabilities.lines.find((l) => l.key === 'customer_deposits')?.amount).toBe('1200');
    expect(intl.balanceSheet.currentLiabilities.lines.find((l) => l.key === 'accounts_payable')?.amount).toBe('5000');

    expect(intl.incomeStatement.titleEn).toBe('Income Statement');
    expect(intl.incomeStatement.netRevenue).toBe('20000');
    expect(intl.incomeStatement.costOfGoodsSold).toBe('8000');
    expect(intl.incomeStatement.grossProfit).toBe('12000');
    expect(intl.incomeStatement.operatingIncome).toBe('9500');
    expect(intl.incomeStatement.financeIncome).toBe('300');
    expect(intl.incomeStatement.profitBeforeTax).toBe('9800');
    expect(intl.incomeStatement.netIncome).toBe('9800');

    expect(intl.cashFlow).toBeDefined();
    expect(intl.cashFlow!.balanced).toBe(true);
    expect(intl.cashFlow!.diff).toBe('0');
    expect(intl.cashFlow!.openingCash).toBe('0');
    expect(intl.cashFlow!.closingCash).toBe('57000');
    expect(intl.cashFlow!.actualClosingCash).toBe('57000');
    // US GAAP ASC 230 classifies interest received under Operating Activities
    expect(intl.cashFlow!.operating.lines.find((l) => l.key === 'op_receipts_customers')?.amount).toBe('16200');
    expect(intl.cashFlow!.operating.lines.find((l) => l.key === 'op_payments_suppliers')?.amount).toBe('-9500');
    expect(intl.cashFlow!.operating.lines.find((l) => l.key === 'op_interest_dividends_received')?.amount).toBe('300');
    expect(intl.cashFlow!.financing.lines.find((l) => l.key === 'fin_proceeds_equity')?.amount).toBe('50000');

    // 2. Ledger Reports (Trial Balance + Party Ledgers on 1100 / 2000)
    const ledger = await rt.query<LedgerReport>(
      'finance.ledger.period',
      { period: '2026-06', legalEntityId: usOrg.entityId },
      scope,
    );
    expect(ledger.trialBalance.rows.find((r) => r.accountCode === '1010')?.accountName).toBe('Cash in Bank');
    const arTbRow = ledger.trialBalance.rows.find((r) => r.accountCode === '1100');
    expect(arTbRow?.accountName).toBe('Accounts Receivable');
    // Party-split trial balance: Customer Alpha Dr 5000 and Customer Beta Cr 1200 stay distinct (not netted to 3800)
    expect(arTbRow?.closingDebit).toBe('5000');
    expect(arTbRow?.closingCredit).toBe('1200');
    expect(ledger.receivables.rows.find((r) => r.partyId === usOrg.customerAId)?.closing).toBe('5000');
    expect(ledger.receivables.rows.find((r) => r.partyId === usOrg.customerBId)?.closing).toBe('-1200');
    expect(ledger.payables.rows.find((r) => r.partyId === usOrg.supplierAId)?.closing).toBe('5000');

    // 3. Overview KPIs
    const overview = await rt.query<FinanceOverview>(
      'finance.overview',
      { range: 'this_month', asOf: '2026-06-30', legalEntityId: usOrg.entityId },
      scope,
    );
    const parsedOverview = zFinanceOverview.parse(overview);
    expect(parsedOverview.empty).toBe(false);
    expect(parsedOverview.cash.amount).toBe('57000');
    expect(parsedOverview.receivables.amount).toBe('5000');
    expect(parsedOverview.payables.amount).toBe('5000');
    expect(parsedOverview.profit.amount).toBe('9800');
    expect(parsedOverview.unmapped).toBe(0);
    expect(parsedOverview.expenses.find((e) => e.group === '632')?.amount).toBe('8000');
    expect(parsedOverview.expenses.find((e) => e.group === '642')?.amount).toBe('2500');

    // 4. Working Capital Workbench
    const wc = await rt.query<WorkingCapitalWorkbench>(
      'finance.working_capital.workbench',
      { period: '2026-06', asOf: '2026-06-30', legalEntityId: usOrg.entityId },
      scope,
    );
    const parsedWc = zFinanceWorkingCapitalOut.parse(wc);
    expect(parsedWc.regime).toBe('us_gaap');
    expect(parsedWc.ratios.closingAr).toBe('5000');
    expect(parsedWc.ratios.closingAp).toBe('5000');
    expect(parsedWc.ratios.periodRevenue).toBe('20000');
    expect(parsedWc.ratios.periodCogs).toBe('8000');
    expect(parsedWc.arAging.advances).toBe('1200');

    // 5. AR and AP Aging
    const arAging = await rt.query<FinanceAging>(
      'finance.aging',
      { side: 'receivable', asOf: '2026-06-30', legalEntityId: usOrg.entityId },
      scope,
    );
    expect(arAging.undated).toBe('5000');
    expect(arAging.advances).toBe('1200');

    const apAging = await rt.query<FinanceAging>(
      'finance.aging',
      { side: 'payable', asOf: '2026-06-30', legalEntityId: usOrg.entityId },
      scope,
    );
    expect(apAging.undated).toBe('5000');
    expect(apAging.advances).toBe('0');

    // 6. Ask Books (profit_loss and cash_balance) for international entity
    const askQuery = <T>(name: string, input: unknown) => rt.query<T>(name, input, scope);
    const askPeriod = { kind: 'month' as const, value: '2026-06', from: '2026-06-01', to: '2026-06-30', partial: false };
    const plCard = await runAskBooksEntry(askQuery, 'profit_loss', askPeriod, usOrg.entityId, '2026-06-30');
    expect(plCard.figures).toEqual([
      { key: 'revenue', amount: '20000' },
      { key: 'cost_of_goods', amount: '8000' },
      { key: 'profit_before_tax', amount: '9800' },
      { key: 'profit_after_tax', amount: '9800' },
    ]);
    const cashCard = await runAskBooksEntry(askQuery, 'cash_balance', askPeriod, usOrg.entityId, '2026-06-30');
    expect(cashCard.figures).toEqual([{ key: 'cash', amount: '57000' }]);
  });

  it('returns balanced IFRS for SMEs (EUR) statements with decimal cents, investing interest classification, and regime-aware KPIs', async () => {
    const euOrg = await setupOrg('IFRS SME Statements GmbH', {
      countryCode: 'DE',
      localizationPack: 'global',
      baseCurrency: 'EUR',
    });

    await asTenant(euOrg.orgId, ownerId, async (c) => {
      await c.query(`SELECT * FROM ludy_finance.configure_global_books($1::uuid, 'ifrs_sme', 12)`, [euOrg.entityId]);
    });

    // Cash = 10000.00 + 150.00 = 10150
    // AR = 1250.50; Inventory = 600.25 - 400.25 = 200
    // Total Assets = 10150 + 1250.50 + 200 = 11600.5
    // AP = 600.25 -> Total Liabilities = 600.25
    // Equity = 10000 + Net Income (1250.50 - 400.25 + 150.00 = 1000.25) = 11000.25
    // Total Liabilities + Equity = 600.25 + 11000.25 = 11600.5
    await postEntry(euOrg.orgId, euOrg.entityId, '2026-07-01', 'Issued capital', [
      { accountCode: '1010', debit: '10000.00', credit: '0' },
      { accountCode: '3000', debit: '0', credit: '10000.00' },
    ]);
    await postEntry(euOrg.orgId, euOrg.entityId, '2026-07-05', 'Merchandise purchase', [
      { accountCode: '1200', debit: '600.25', credit: '0' },
      { accountCode: '2000', debit: '0', credit: '600.25', partyId: euOrg.supplierAId },
    ]);
    await postEntry(euOrg.orgId, euOrg.entityId, '2026-07-10', 'Credit sale EUR', [
      { accountCode: '1100', debit: '1250.50', credit: '0', partyId: euOrg.customerAId },
      { accountCode: '4000', debit: '0', credit: '1250.50' },
    ]);
    await postEntry(euOrg.orgId, euOrg.entityId, '2026-07-10', 'Cost of sales EUR', [
      { accountCode: '5000', debit: '400.25', credit: '0' },
      { accountCode: '1200', debit: '0', credit: '400.25' },
    ]);
    await postEntry(euOrg.orgId, euOrg.entityId, '2026-07-20', 'Finance interest received EUR', [
      { accountCode: '1010', debit: '150.00', credit: '0' },
      { accountCode: '7000', debit: '0', credit: '150.00' },
    ]);

    const scope = { actor: asMfa(ownerId), orgId: euOrg.orgId };

    const stmt = await rt.query<FinancialStatements>(
      'finance.statements.period',
      { period: '2026-07', legalEntityId: euOrg.entityId },
      scope,
    );
    const parsedStmt = zFinancialStatements.parse(stmt);
    expect(parsedStmt.regime).toBe('ifrs_sme');
    expect(parsedStmt.currency).toBe('EUR');
    expect(parsedStmt.b01.balanced).toBe(true);

    const intl = parsedStmt.international!;
    expect(intl.balanceSheet.titleEn).toBe('Statement of Financial Position');
    expect(intl.balanceSheet.balanced).toBe(true);
    expect(intl.balanceSheet.diff).toBe('0');
    expect(intl.balanceSheet.totalAssets).toBe('11600.5');
    expect(intl.balanceSheet.totalLiabilities).toBe('600.25');
    expect(intl.balanceSheet.totalEquity).toBe('11000.25');
    expect(intl.balanceSheet.totalLiabilitiesAndEquity).toBe('11600.5');

    expect(intl.incomeStatement.titleEn).toBe('Statement of Comprehensive Income');
    expect(intl.incomeStatement.netRevenue).toBe('1250.5');
    expect(intl.incomeStatement.costOfGoodsSold).toBe('400.25');
    expect(intl.incomeStatement.grossProfit).toBe('850.25');
    expect(intl.incomeStatement.profitBeforeTax).toBe('1000.25');
    expect(intl.incomeStatement.netIncome).toBe('1000.25');

    // IFRS for SMEs classifies interest received under Investing Activities
    expect(intl.cashFlow!.balanced).toBe(true);
    expect(intl.cashFlow!.closingCash).toBe('10150');
    expect(intl.cashFlow!.investing.lines.find((l) => l.key === 'inv_interest_dividends_received')?.amount).toBe('150');
    expect(intl.cashFlow!.financing.lines.find((l) => l.key === 'fin_proceeds_equity')?.amount).toBe('10000');

    const overview = await rt.query<FinanceOverview>(
      'finance.overview',
      { range: 'this_month', asOf: '2026-07-31', legalEntityId: euOrg.entityId },
      scope,
    );
    expect(overview.cash.amount).toBe('10150');
    expect(overview.receivables.amount).toBe('1250.5');
    expect(overview.payables.amount).toBe('600.25');
    expect(overview.profit.amount).toBe('1000.25');

    const arAging = await rt.query<FinanceAging>(
      'finance.aging',
      { side: 'receivable', asOf: '2026-07-31', legalEntityId: euOrg.entityId },
      scope,
    );
    expect(arAging.undated).toBe('1250.5');
    const apAging = await rt.query<FinanceAging>(
      'finance.aging',
      { side: 'payable', asOf: '2026-07-31', legalEntityId: euOrg.entityId },
      scope,
    );
    expect(apAging.undated).toBe('600.25');
  });

  it('preserves 100% Vietnam TT133 (VND) parity across statements, ledger, overview, working capital, and aging', async () => {
    const vnOrg = await setupOrg('Cong ty TNHH TT133 Parity', {
      countryCode: 'VN',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    });

    await postEntry(vnOrg.orgId, vnOrg.entityId, '2026-06-01', 'Gop von dieu le', [
      { accountCode: '1121', debit: '100000000', credit: '0' },
      { accountCode: '4111', debit: '0', credit: '100000000' },
    ]);
    await postEntry(vnOrg.orgId, vnOrg.entityId, '2026-06-05', 'Mua hang hoa chua thanh toan', [
      { accountCode: '156', debit: '30000000', credit: '0' },
      { accountCode: '331', debit: '0', credit: '30000000', partyId: vnOrg.supplierAId },
    ]);
    await postEntry(vnOrg.orgId, vnOrg.entityId, '2026-06-10', 'Ban hang chua thu tien', [
      { accountCode: '131', debit: '50000000', credit: '0', partyId: vnOrg.customerAId },
      { accountCode: '5111', debit: '0', credit: '50000000' },
    ]);
    await postEntry(vnOrg.orgId, vnOrg.entityId, '2026-06-10', 'Gia von hang ban', [
      { accountCode: '632', debit: '20000000', credit: '0' },
      { accountCode: '156', debit: '0', credit: '20000000' },
    ]);
    // TT133 B01 maps balance-sheet accounts 1xx..4xx; close P&L into 911 -> 4212 (B02 excludes 911 entries).
    await postEntry(vnOrg.orgId, vnOrg.entityId, '2026-06-30', 'Ket chuyen doanh thu', [
      { accountCode: '5111', debit: '50000000', credit: '0' },
      { accountCode: '911', debit: '0', credit: '50000000' },
    ]);
    await postEntry(vnOrg.orgId, vnOrg.entityId, '2026-06-30', 'Ket chuyen gia von', [
      { accountCode: '911', debit: '20000000', credit: '0' },
      { accountCode: '632', debit: '0', credit: '20000000' },
    ]);
    await postEntry(vnOrg.orgId, vnOrg.entityId, '2026-06-30', 'Ket chuyen lai lo', [
      { accountCode: '911', debit: '30000000', credit: '0' },
      { accountCode: '4212', debit: '0', credit: '30000000' },
    ]);

    const scope = { actor: asMfa(ownerId), orgId: vnOrg.orgId };

    const stmt = await rt.query<FinancialStatements>(
      'finance.statements.period',
      { period: '2026-06', legalEntityId: vnOrg.entityId },
      scope,
    );
    const parsedStmt = zFinancialStatements.parse(stmt);
    expect(parsedStmt.regime).toBe('tt133');
    expect(parsedStmt.currency).toBe('VND');
    expect(parsedStmt.international).toBeUndefined();
    expect(parsedStmt.b01.balanced).toBe(true);
    expect(parsedStmt.b01.lines.find((l) => l.code === '110')?.amount).toBe('100000000');
    expect(parsedStmt.b01.lines.find((l) => l.code === '131')?.amount).toBe('50000000');
    expect(parsedStmt.b01.lines.find((l) => l.code === '311')?.amount).toBe('30000000');
    expect(parsedStmt.b02.lines.find((l) => l.code === '10')?.amount).toBe('50000000');
    expect(parsedStmt.b02.lines.find((l) => l.code === '11')?.amount).toBe('20000000');
    expect(parsedStmt.b02.lines.find((l) => l.code === '50')?.amount).toBe('30000000');
    expect(parsedStmt.b03).toBeDefined();
    expect(parsedStmt.b03!.method).toBe('direct');
    expect(stmt.b03!.closingCash).toBe('100000000');
    expect(parsedStmt.b03!.lines.find((l) => l.code === '70')?.amount).toBe('100000000');
    expect(parsedStmt.b09).toBeDefined();

    const overview = await rt.query<FinanceOverview>(
      'finance.overview',
      { range: 'this_month', asOf: '2026-06-30', legalEntityId: vnOrg.entityId },
      scope,
    );
    expect(overview.cash.amount).toBe('100000000');
    expect(overview.receivables.amount).toBe('50000000');
    expect(overview.payables.amount).toBe('30000000');
    expect(overview.profit.amount).toBe('30000000');

    const ledger = await rt.query<LedgerReport>(
      'finance.ledger.period',
      { period: '2026-06', legalEntityId: vnOrg.entityId },
      scope,
    );
    expect(ledger.receivables.rows.find((r) => r.partyId === vnOrg.customerAId)?.closing).toBe('50000000');
    expect(ledger.payables.rows.find((r) => r.partyId === vnOrg.supplierAId)?.closing).toBe('30000000');

    const wc = await rt.query<WorkingCapitalWorkbench>(
      'finance.working_capital.workbench',
      { period: '2026-06', asOf: '2026-06-30', legalEntityId: vnOrg.entityId },
      scope,
    );
    expect(wc.regime).toBe('tt133');
    expect(wc.ratios.closingAr).toBe('50000000');
    expect(wc.ratios.closingAp).toBe('30000000');
    expect(wc.ratios.periodRevenue).toBe('50000000');
    expect(wc.ratios.periodCogs).toBe('20000000');

    const arAging = await rt.query<FinanceAging>(
      'finance.aging',
      { side: 'receivable', asOf: '2026-06-30', legalEntityId: vnOrg.entityId },
      scope,
    );
    expect(arAging.undated).toBe('50000000');
    const apAging = await rt.query<FinanceAging>(
      'finance.aging',
      { side: 'payable', asOf: '2026-06-30', legalEntityId: vnOrg.entityId },
      scope,
    );
    expect(apAging.undated).toBe('30000000');
  });
});
