// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Wave 16-1 (#12437): Costing & Profitability Hub Global pack parity
// (US GAAP, UK GAAP, IFRS for SMEs) and 100% Vietnam TT133/TT99 zero-regression.
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
  type Transaction,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database } from '@ludy/db';
import {
  ACCOUNTING_REGIMES,
  INTERNATIONAL_ACCOUNTING_REGIMES,
  isInternationalRegime,
  zCostingProfitabilityReport,
  type AccountingRegime,
} from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { financeCostingProfitability } from '../src/costing.ts';
import {
  buildCostingProfitability,
  costingAccountPrefixesFor,
} from '../src/domain/costing.ts';
import {
  buildInternationalIncomeStatement,
  trialBalanceFromEntries,
} from '../src/domain/intl-reports.ts';
import { canonical } from '../src/domain/money.ts';
import type { ReportEntry } from '../src/domain/tt133-reports.ts';

const ORG_ID = '0190a000-0000-7000-8000-000000000001';
const ENTITY_ID = '0190a000-0000-7000-8000-000000000010';
const STOCK_PERIOD_CUR = '0190a000-0000-7000-8000-000000000021';
const STOCK_PERIOD_PREV = '0190a000-0000-7000-8000-000000000022';
const CUST_ID = '0190a000-0000-7000-8000-000000000031';
const SKU_ID_1 = '0190a000-0000-7000-8000-000000000041';
const SKU_ID_2 = '0190a000-0000-7000-8000-000000000042';

interface RecordedQuery {
  sql: string;
  parameters: readonly unknown[];
}

interface SyntheticEntry {
  readonly id: string;
  readonly date: string;
  readonly isReversal: boolean;
  readonly channel: 'direct' | 'shopee' | null;
  readonly partyId: string | null;
  readonly lines: ReadonlyArray<{
    readonly accountCode: string;
    readonly debit: string;
    readonly credit: string;
    readonly partyId?: string | null;
  }>;
}

/**
 * Pure reference evaluator mirroring the SQL rollup in modules/finance/src/costing.ts
 * for verifying revenue, sales deductions, COGS, reversal, and closing-entry (8900 vs 911)
 * exclusion semantics across Global and VN regimes.
 */
function evaluateSyntheticEntries(
  entries: readonly SyntheticEntry[],
  from: string,
  last: string,
  regime: AccountingRegime,
): {
  ledger: { net_revenue: string; cogs: string };
  customers: Array<{ party_id: string; customer_name: string; net_revenue: string; cogs: string }>;
  channels: Array<{ channel: string; net_revenue: string; ledger_cogs: string }>;
} {
  const prefixes = costingAccountPrefixesFor(regime);
  const isIntl = isInternationalRegime(regime);
  const dedPrefix = prefixes.salesDeductions;
  const hasDed = dedPrefix !== null;
  let ledgerRev = money('0');
  let ledgerCogs = money('0');
  const custRev = new Map<string, ReturnType<typeof money>>();
  const custCogs = new Map<string, ReturnType<typeof money>>();
  const chanRev = new Map<string, ReturnType<typeof money>>();
  const chanCogs = new Map<string, ReturnType<typeof money>>();

  for (const e of entries) {
    if (e.date < from || e.date > last) continue;
    const touchesClosing = e.lines.some((l) => l.accountCode.startsWith(prefixes.closing));
    if (touchesClosing) continue;
    const touchesDed = hasDed && e.lines.some((l) => l.accountCode.startsWith(dedPrefix));

    let drRev = money('0');
    let crRev = money('0');
    let drDed = money('0');
    let crDed = money('0');
    let netCogs = money('0');

    for (const l of e.lines) {
      const dr = money(l.debit);
      const cr = money(l.credit);
      if (l.accountCode.startsWith(prefixes.revenue)) {
        drRev = drRev.plus(dr);
        crRev = crRev.plus(cr);
      }
      if (dedPrefix !== null && l.accountCode.startsWith(dedPrefix)) {
        drDed = drDed.plus(dr);
        crDed = crDed.plus(cr);
      }
      if (l.accountCode.startsWith(prefixes.cogs)) {
        netCogs = netCogs.plus(dr.minus(cr));
      }
    }

    const entryNetRev = isIntl
      ? crRev.minus(drRev).plus(crDed.minus(drDed))
      : e.isReversal
        ? drRev
            .negated()
            .minus(hasDed && touchesDed ? money('0') : crRev.negated())
            .plus(hasDed ? crDed : money('0'))
        : crRev
            .minus(hasDed && touchesDed ? money('0') : drRev)
            .minus(hasDed ? drDed : money('0'));

    ledgerRev = ledgerRev.plus(entryNetRev);
    ledgerCogs = ledgerCogs.plus(netCogs);

    if (e.partyId) {
      custRev.set(e.partyId, (custRev.get(e.partyId) ?? money('0')).plus(entryNetRev));
      custCogs.set(e.partyId, (custCogs.get(e.partyId) ?? money('0')).plus(netCogs));
    }
    if (e.channel) {
      chanRev.set(e.channel, (chanRev.get(e.channel) ?? money('0')).plus(entryNetRev));
      chanCogs.set(e.channel, (chanCogs.get(e.channel) ?? money('0')).plus(netCogs));
    }
  }

  const customers: Array<{ party_id: string; customer_name: string; net_revenue: string; cogs: string }> = [];
  for (const [partyId, rev] of custRev.entries()) {
    if (rev.isZero()) continue;
    customers.push({
      party_id: partyId,
      customer_name: 'Northwind Traders Inc',
      net_revenue: canonical(rev),
      cogs: canonical(custCogs.get(partyId) ?? money('0')),
    });
  }

  const channels: Array<{ channel: string; net_revenue: string; ledger_cogs: string }> = [];
  for (const [channel, rev] of chanRev.entries()) {
    const c = chanCogs.get(channel) ?? money('0');
    if (rev.isZero() && c.isZero()) continue;
    channels.push({
      channel,
      net_revenue: canonical(rev),
      ledger_cogs: canonical(c),
    });
  }

  return {
    ledger: { net_revenue: canonical(ledgerRev), cogs: canonical(ledgerCogs) },
    customers,
    channels,
  };
}

function makeCostingMockContext(opts: {
  regime: AccountingRegime;
  stockClosed?: boolean;
  entries: readonly SyntheticEntry[];
  skuRowsByMonth?: Readonly<
    Record<
      string,
      Array<{ item_id: string; sku_code: string; item_name: string; net_revenue: string; cogs: string }>
    >
  >;
}): { ctx: QueryContext; queries: RecordedQuery[] } {
  const queries: RecordedQuery[] = [];
  const stockClosed = opts.stockClosed ?? false;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> => {
      const sqlText = compiledQuery.sql;
      const params = compiledQuery.parameters;
      queries.push({ sql: sqlText, parameters: params });
      const lower = sqlText.toLowerCase();

      const dateParams = params.filter(
        (p): p is string => typeof p === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p),
      );

      // resolveLegalEntity
      if (lower.includes('from "ludy_kernel"."legal_entity"')) {
        return { rows: [{ id: ENTITY_ID }] as R[] };
      }
      // effectiveBooksRegime
      if (lower.includes('ludy_finance.effective_books(')) {
        return { rows: [{ regime: opts.regime, chart_version: '2026.1' }] as R[] };
      }
      // stock_period lookup
      if (lower.includes('from "ludy_finance"."stock_period"')) {
        if (!stockClosed) return { rows: [] as R[] };
        const periodMonth = dateParams[0] ?? '';
        const id = periodMonth === '2026-10-01' ? STOCK_PERIOD_CUR : STOCK_PERIOD_PREV;
        return { rows: [{ id }] as R[] };
      }
      // readSkuCostingRows
      if (lower.includes('from all_items ai')) {
        const from = dateParams[0] ?? '';
        const monthKey = from.slice(0, 7);
        return { rows: (opts.skuRowsByMonth?.[monthKey] ?? []) as R[] };
      }
      // readCustomerCostingRows
      if (lower.includes('from rev_by_party rp')) {
        const from = dateParams[0] ?? '';
        const last = dateParams[1] ?? '';
        const evaluated = evaluateSyntheticEntries(opts.entries, from, last, opts.regime);
        return { rows: evaluated.customers as R[] };
      }
      // readChannelCostingRows (ledger rollup)
      if (lower.includes('from by_channel bc')) {
        const from = dateParams[0] ?? '';
        const last = dateParams[1] ?? '';
        const evaluated = evaluateSyntheticEntries(opts.entries, from, last, opts.regime);
        return { rows: evaluated.channels as R[] };
      }
      // readChannelCostingRows (stock_period COGS lookup)
      if (lower.includes('from ludy_finance.stock_move m') && lower.includes('group by 1')) {
        return { rows: [] as R[] };
      }
      // readLedgerCostingTotals
      if (lower.includes('from entry_rollup er') && lower.includes('as net_revenue')) {
        const from = dateParams[0] ?? '';
        const last = dateParams[1] ?? '';
        const evaluated = evaluateSyntheticEntries(opts.entries, from, last, opts.regime);
        return { rows: [evaluated.ledger] as R[] };
      }

      return { rows: [] as R[] };
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented');
    }) as DatabaseConnection['streamQuery'],
  };

  const driver: Driver = {
    init: async () => undefined,
    acquireConnection: async () => conn,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  };

  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => driver,
    },
  });

  return {
    ctx: {
      orgId: ORG_ID,
      actor: { type: 'user', userId: '0190a000-0000-7000-8000-000000000099', aal: 'aal1' },
      trx: db as unknown as Transaction<Database>,
    } as unknown as QueryContext,
    queries,
  };
}

describe('Costing & Profitability Hub Global pack parity (#12437)', () => {
  it('resolves canonical 4000/4100/5000/8900 prefixes for Global regimes and preserves VN 511/521/632/911', () => {
    for (const regime of INTERNATIONAL_ACCOUNTING_REGIMES) {
      expect(costingAccountPrefixesFor(regime), regime).toEqual({
        revenue: '4000',
        salesDeductions: '4100',
        cogs: '5000',
        closing: '8900',
      });
    }
    expect(costingAccountPrefixesFor('tt133')).toEqual({
      revenue: '511',
      salesDeductions: null,
      cogs: '632',
      closing: '911',
    });
    expect(costingAccountPrefixesFor('tt99')).toEqual({
      revenue: '511',
      salesDeductions: '521',
      cogs: '632',
      closing: '911',
    });
  });

  it('validates zCostingProfitabilityReport for all 5 accounting regimes and rejects unknown regimes', () => {
    for (const regime of ACCOUNTING_REGIMES) {
      const built = buildCostingProfitability({
        month: '2026-10',
        priorMonth: '2026-09',
        legalEntityId: ENTITY_ID,
        regime,
        stockClosePending: false,
        ledgerRevenue: '12000.25',
        ledgerCogs: '7200.15',
        priorLedgerRevenue: '10000.00',
        priorLedgerCogs: '6500.00',
        skus: [
          { key: SKU_ID_1, code: 'PRO-1', label: 'Pro Widget', revenue: '9000.25', cogs: '4000.15' },
          { key: SKU_ID_2, code: 'STD-2', label: 'Starter Pack', revenue: '3000.00', cogs: '3200.00' },
        ],
        priorSkus: [
          { key: SKU_ID_1, code: 'PRO-1', label: 'Pro Widget', revenue: '10000.00', cogs: '6500.00' },
        ],
        customers: [
          { key: CUST_ID, code: null, label: 'Northwind Traders Inc', revenue: '12000.25', cogs: '7200.15' },
        ],
        channels: [
          { key: 'direct', code: 'direct', label: 'direct', revenue: '12000.25', cogs: '7200.15' },
        ],
      });
      const parsed = zCostingProfitabilityReport.parse(built);
      expect(parsed.regime).toBe(regime);
      expect(parsed.totals.totalRevenue).toBe('12000.25');
      expect(parsed.totals.totalCogs).toBe('7200.15');
      expect(parsed.totals.totalGrossProfit).toBe('4800.1');
      expect(parsed.totals.overallMarginPct).toBe('40.00');
      expect(parsed.totals.priorOverallMarginPct).toBe('35.00');
      expect(parsed.totals.overallMarginDeltaPct).toBe('5.00');
      expect(parsed.totals.lossItemCount).toBe(1);
    }

    expect(() =>
      zCostingProfitabilityReport.parse({
        month: '2026-10',
        priorMonth: '2026-09',
        legalEntityId: ENTITY_ID,
        regime: 'unknown_gaap',
        stockClosePending: false,
        totals: {
          totalRevenue: '0',
          totalCogs: '0',
          totalGrossProfit: '0',
          overallMarginPct: null,
          priorOverallMarginPct: null,
          overallMarginDeltaPct: null,
          lossItemCount: 0,
          thinItemCount: 0,
        },
        bySku: [],
        byCustomer: [],
        byChannel: [],
      }),
    ).toThrow();
  });

  it.each(INTERNATIONAL_ACCOUNTING_REGIMES)(
    'compiles leakproof 4000/4100/5000/8900 SQL via effectiveBooksRegime for %s and excludes 8900 closing entries',
    async (regime) => {
      const globalEntries: SyntheticEntry[] = [
        // Prior month 2026-09: revenue 10000.00, COGS 6500.00 -> 35.00% margin
        {
          id: 'e-sep-sale',
          date: '2026-09-12',
          isReversal: false,
          channel: 'direct',
          partyId: CUST_ID,
          lines: [
            { accountCode: '1100', debit: '10000.00', credit: '0', partyId: CUST_ID },
            { accountCode: '4000', debit: '0', credit: '10000.00' },
          ],
        },
        {
          id: 'e-sep-cogs',
          date: '2026-09-12',
          isReversal: false,
          channel: 'direct',
          partyId: CUST_ID,
          lines: [
            { accountCode: '5000', debit: '6500.00', credit: '0' },
            { accountCode: '1200', debit: '0', credit: '6500.00' },
          ],
        },
        // Current month 2026-10:
        // - Gross revenue 12550.50 (4000.01)
        // - Return 500.25 (Dr 4100), corrected by ordinary non-reversal voucher (Cr 4100 100.00 -> net return 400.25)
        // - Combined voucher Dr 4000 100.00 + Dr 4100 50.00 / Cr 1100 150.00 (both 100 and 50 must reduce net revenue)
        // - Contra transfer Dr 4000 450.25 / Cr 4100 450.25 (nets to 0, must NOT double-count)
        // => Net revenue = 12550.50 - 500.25 + 100.00 - 100.00 - 50.00 = 12000.25
        // => COGS = 7200.15 (5000)
        {
          id: 'e-oct-sale',
          date: '2026-10-10',
          isReversal: false,
          channel: 'direct',
          partyId: CUST_ID,
          lines: [
            { accountCode: '1100', debit: '12550.50', credit: '0', partyId: CUST_ID },
            { accountCode: '4000.01', debit: '0', credit: '12550.50' },
          ],
        },
        {
          id: 'e-oct-ded',
          date: '2026-10-15',
          isReversal: false,
          channel: 'direct',
          partyId: CUST_ID,
          lines: [
            { accountCode: '4100', debit: '500.25', credit: '0' },
            { accountCode: '1100', debit: '0', credit: '500.25', partyId: CUST_ID },
          ],
        },
        {
          id: 'e-oct-ded-credit-adj',
          date: '2026-10-16',
          isReversal: false,
          channel: 'direct',
          partyId: CUST_ID,
          lines: [
            { accountCode: '1100', debit: '100.00', credit: '0', partyId: CUST_ID },
            { accountCode: '4100', debit: '0', credit: '100.00' },
          ],
        },
        {
          id: 'e-oct-combined-rev-ded',
          date: '2026-10-17',
          isReversal: false,
          channel: 'direct',
          partyId: CUST_ID,
          lines: [
            { accountCode: '4000', debit: '100.00', credit: '0' },
            { accountCode: '4100', debit: '50.00', credit: '0' },
            { accountCode: '1100', debit: '0', credit: '150.00', partyId: CUST_ID },
          ],
        },
        {
          id: 'e-oct-ded-transfer',
          date: '2026-10-31',
          isReversal: false,
          channel: 'direct',
          partyId: CUST_ID,
          lines: [
            { accountCode: '4000', debit: '450.25', credit: '0' },
            { accountCode: '4100', debit: '0', credit: '450.25' },
          ],
        },
        {
          id: 'e-oct-cogs',
          date: '2026-10-10',
          isReversal: false,
          channel: 'direct',
          partyId: CUST_ID,
          lines: [
            { accountCode: '5000', debit: '7200.15', credit: '0' },
            { accountCode: '1200', debit: '0', credit: '7200.15' },
          ],
        },
        // Closing entry touching 8900 MUST be excluded from revenue and COGS
        {
          id: 'e-oct-close-rev',
          date: '2026-10-31',
          isReversal: false,
          channel: 'direct',
          partyId: CUST_ID,
          lines: [
            { accountCode: '4000', debit: '12000.25', credit: '0' },
            { accountCode: '8900', debit: '0', credit: '12000.25' },
          ],
        },
        {
          id: 'e-oct-close-cogs',
          date: '2026-10-31',
          isReversal: false,
          channel: 'direct',
          partyId: CUST_ID,
          lines: [
            { accountCode: '8900', debit: '7200.15', credit: '0' },
            { accountCode: '5000', debit: '0', credit: '7200.15' },
          ],
        },
        // Reversed erroneous sale + reversal in 2026-10 nets to 0
        {
          id: 'e-oct-err',
          date: '2026-10-20',
          isReversal: false,
          channel: 'direct',
          partyId: CUST_ID,
          lines: [
            { accountCode: '1100', debit: '9999.00', credit: '0', partyId: CUST_ID },
            { accountCode: '4000', debit: '0', credit: '9999.00' },
          ],
        },
        {
          id: 'e-oct-err-rev',
          date: '2026-10-20',
          isReversal: true,
          channel: 'direct',
          partyId: CUST_ID,
          lines: [
            { accountCode: '1100', debit: '0', credit: '9999.00', partyId: CUST_ID },
            { accountCode: '4000', debit: '9999.00', credit: '0' },
          ],
        },
      ];

      const { ctx, queries } = makeCostingMockContext({
        regime,
        stockClosed: false,
        entries: globalEntries,
        skuRowsByMonth: {
          '2026-10': [
            { item_id: SKU_ID_1, sku_code: 'PRO-1', item_name: 'Pro Widget', net_revenue: '12000.25', cogs: '7200.15' },
          ],
          '2026-09': [
            { item_id: SKU_ID_1, sku_code: 'PRO-1', item_name: 'Pro Widget', net_revenue: '10000.00', cogs: '6500.00' },
          ],
        },
      });

      const report = await financeCostingProfitability(ctx, { month: '2026-10', legalEntityId: ENTITY_ID });
      const parsed = zCostingProfitabilityReport.parse(report);

      // Reconcile costing net revenue & COGS against the real Global Income Statement engine
      const stmtEntries: ReportEntry[] = globalEntries.map((e) => ({
        legalEntityId: ENTITY_ID,
        entryDate: e.date,
        currency: 'USD',
        reversal: e.isReversal,
        lines: e.lines.map((l) => ({
          accountCode: l.accountCode,
          partyId: l.partyId ?? null,
          debit: l.debit,
          credit: l.credit,
        })),
      }));
      const tb = trialBalanceFromEntries(stmtEntries, {
        legalEntityId: ENTITY_ID,
        from: '2026-10-01',
        to: '2026-10-31',
        bookCurrency: 'USD',
        excludeAccountPrefixes: ['8900'],
      });
      const incomeStmt = buildInternationalIncomeStatement(regime, tb, { currency: 'USD' });
      const stmtNetRev = incomeStmt.lines.find((l) => l.key === 'net_revenue')?.amount;
      const stmtCogs = incomeStmt.lines.find((l) => l.key === 'cost_of_goods_sold')?.amount;
      const stmtGrossProfit = incomeStmt.lines.find((l) => l.key === 'gross_profit')?.amount;

      expect(parsed.regime).toBe(regime);
      expect(parsed.totals.totalRevenue).toBe('12000.25');
      expect(parsed.totals.totalRevenue).toBe(stmtNetRev);
      expect(parsed.totals.totalCogs).toBe('7200.15');
      expect(parsed.totals.totalCogs).toBe(stmtCogs);
      expect(parsed.totals.totalGrossProfit).toBe('4800.1');
      expect(parsed.totals.totalGrossProfit).toBe(stmtGrossProfit);
      expect(parsed.totals.overallMarginPct).toBe('40.00');
      expect(parsed.totals.priorOverallMarginPct).toBe('35.00');
      expect(parsed.totals.overallMarginDeltaPct).toBe('5.00');
      expect(parsed.byCustomer).toHaveLength(1);
      expect(parsed.byCustomer[0]).toMatchObject({
        key: CUST_ID,
        revenue: '12000.25',
        cogs: '7200.15',
        grossProfit: '4800.1',
        grossMarginPct: '40.00',
        priorGrossMarginPct: '35.00',
        marginDeltaPct: '5.00',
        status: 'healthy',
      });
      expect(parsed.byChannel).toHaveLength(1);
      expect(parsed.byChannel[0]).toMatchObject({
        key: 'direct',
        revenue: '12000.25',
        cogs: '7200.15',
        grossMarginPct: '40.00',
      });

      // Verify effectiveBooksRegime was called (never statementsBooks / legal_entity_books coercion)
      expect(queries.some((q) => q.sql.includes('ludy_finance.effective_books('))).toBe(true);
      expect(queries.some((q) => q.sql.includes('legal_entity_books'))).toBe(false);

      // Verify all ledger, customer, and channel SQL queries use leakproof 4000/4100/5000/8900
      // predicates, plain net credit (credit - debit) matching the Global Income Statement,
      // org_id + legal_entity_id scoping, and ZERO VN 511/521/632/911 prefixes
      const ledgerQueries = queries.filter(
        (q) =>
          q.sql.includes('FROM entry_rollup er') ||
          q.sql.includes('FROM rev_by_party rp') ||
          q.sql.includes('FROM by_channel bc'),
      );
      expect(ledgerQueries).toHaveLength(6);
      for (const q of ledgerQueries) {
        expect(q.sql).toContain('COLLATE pg_catalog.ucs_basic');
        expect(q.sql).toContain('e.org_id =');
        expect(q.sql).toContain('e.legal_entity_id =');
        expect(q.sql).toContain("'4000'");
        expect(q.sql).toContain("'4001'");
        expect(q.sql).toContain("'4100'");
        expect(q.sql).toContain("'4101'");
        expect(q.sql).toContain("'5000'");
        expect(q.sql).toContain("'5001'");
        expect(q.sql).toContain("'8900'");
        expect(q.sql).toContain("'8901'");
        expect(q.sql).toContain('touches_closing IS NOT TRUE');
        expect(q.sql).not.toContain("'511'");
        expect(q.sql).not.toContain("'521'");
        expect(q.sql).not.toContain("'632'");
        expect(q.sql).not.toContain("'911'");
        if (q.sql.includes('FROM rev_by_party rp')) {
          expect(q.sql).toContain('el.credit - el.debit');
          expect(q.sql).not.toContain('el.touches_ded');
        } else {
          expect(q.sql).toContain('pg_catalog.sum(jl.credit - jl.debit)');
          expect(q.sql).not.toContain('er.touches_ded');
        }
      }
    },
  );

  it('preserves 100% Vietnam TT133 (511/632/911, no separate 521) and TT99 (511/521/632/911) zero-regression', async () => {
    const vnEntries: SyntheticEntry[] = [
      {
        id: 'vn-sale',
        date: '2026-10-10',
        isReversal: false,
        channel: 'direct',
        partyId: CUST_ID,
        lines: [
          { accountCode: '131', debit: '30000000', credit: '0', partyId: CUST_ID },
          { accountCode: '5111', debit: '0', credit: '30000000' },
        ],
      },
      {
        id: 'vn-521-ded',
        date: '2026-10-12',
        isReversal: false,
        channel: 'direct',
        partyId: CUST_ID,
        lines: [
          { accountCode: '5211', debit: '2000000', credit: '0' },
          { accountCode: '131', debit: '0', credit: '2000000', partyId: CUST_ID },
        ],
      },
      {
        id: 'vn-521-transfer',
        date: '2026-10-31',
        isReversal: false,
        channel: 'direct',
        partyId: CUST_ID,
        lines: [
          { accountCode: '5111', debit: '2000000', credit: '0' },
          { accountCode: '5211', debit: '0', credit: '2000000' },
        ],
      },
      {
        id: 'vn-cogs',
        date: '2026-10-10',
        isReversal: false,
        channel: 'direct',
        partyId: CUST_ID,
        lines: [
          { accountCode: '632', debit: '18000000', credit: '0' },
          { accountCode: '156', debit: '0', credit: '18000000' },
        ],
      },
      // Closing entry touching 911 MUST be excluded
      {
        id: 'vn-close-911',
        date: '2026-10-31',
        isReversal: false,
        channel: 'direct',
        partyId: CUST_ID,
        lines: [
          { accountCode: '5111', debit: '28000000', credit: '0' },
          { accountCode: '911', debit: '0', credit: '28000000' },
        ],
      },
    ];

    // TT99: separate 521 deduction counted once (30M - 2M = 28M, transfer not double-counted, 911 excluded)
    const { ctx: tt99Ctx, queries: tt99Queries } = makeCostingMockContext({
      regime: 'tt99',
      stockClosed: false,
      entries: vnEntries,
    });
    const tt99Report = await financeCostingProfitability(tt99Ctx, { month: '2026-10', legalEntityId: ENTITY_ID });
    expect(tt99Report.regime).toBe('tt99');
    expect(tt99Report.totals.totalRevenue).toBe('28000000');
    expect(tt99Report.totals.totalCogs).toBe('18000000');
    expect(tt99Report.totals.totalGrossProfit).toBe('10000000');

    const tt99LedgerSql = tt99Queries.filter(
      (q) =>
        q.sql.includes('FROM entry_rollup er') ||
        q.sql.includes('FROM rev_by_party rp') ||
        q.sql.includes('FROM by_channel bc'),
    );
    expect(tt99LedgerSql).toHaveLength(6);
    for (const q of tt99LedgerSql) {
      expect(q.sql).toContain("'511'");
      expect(q.sql).toContain("'521'");
      expect(q.sql).toContain("'632'");
      expect(q.sql).toContain("'911'");
      expect(q.sql).not.toContain("'4000'");
      expect(q.sql).not.toContain("'8900'");
      expect(q.parameters).toContain(true);
    }

    // TT133: 511 direct deductions only (no separate 521), 632 COGS, 911 excluded
    const tt133Entries: SyntheticEntry[] = [
      vnEntries[0]!,
      {
        id: 'vn133-direct-ded',
        date: '2026-10-12',
        isReversal: false,
        channel: 'direct',
        partyId: CUST_ID,
        lines: [
          { accountCode: '5111', debit: '1500000', credit: '0' },
          { accountCode: '131', debit: '0', credit: '1500000', partyId: CUST_ID },
        ],
      },
      vnEntries[3]!,
      vnEntries[4]!,
    ];
    const { ctx: tt133Ctx, queries: tt133Queries } = makeCostingMockContext({
      regime: 'tt133',
      stockClosed: false,
      entries: tt133Entries,
    });
    const tt133Report = await financeCostingProfitability(tt133Ctx, { month: '2026-10', legalEntityId: ENTITY_ID });
    expect(tt133Report.regime).toBe('tt133');
    expect(tt133Report.totals.totalRevenue).toBe('28500000');
    expect(tt133Report.totals.totalCogs).toBe('18000000');
    expect(tt133Report.totals.totalGrossProfit).toBe('10500000');

    const tt133LedgerSql = tt133Queries.filter(
      (q) =>
        q.sql.includes('FROM entry_rollup er') ||
        q.sql.includes('FROM rev_by_party rp') ||
        q.sql.includes('FROM by_channel bc'),
    );
    expect(tt133LedgerSql).toHaveLength(6);
    for (const q of tt133LedgerSql) {
      expect(q.sql).toContain("'511'");
      expect(q.sql).toContain("'632'");
      expect(q.sql).toContain("'911'");
      expect(q.sql).not.toContain("'521'");
      expect(q.sql).not.toContain("'4000'");
      expect(q.sql).not.toContain("'8900'");
      expect(q.parameters).toContain(false);
    }
  });
});
