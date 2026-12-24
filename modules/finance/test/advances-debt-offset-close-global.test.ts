// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Wave 15-1 (#12381): Staff Advances, Debt Offset, and Period/Year-End Close
// Global pack (US GAAP, UK GAAP, IFRS for SMEs) account parity (1000/1100/1130/2000/2300) and
// Vietnam TT133/TT99 (111/131/141/331/3387) zero-regression.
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
import { zDebtOffsetProposeInput, type AccountingRegime } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';
import { staffAdvanceAccountForRegime, staffAdvances } from '../src/advance-list.ts';
import {
  advanceSettleCandidates,
  advanceSettlePrepare,
  advanceSettlementAccountsForRegime,
} from '../src/advance-settle-candidates.ts';
import {
  debtOffsetAccountsForRegime,
  debtOffsetCandidates,
  debtOffsetPropose,
} from '../src/debt-offset.ts';
import { accountFor } from '../src/domain/account-map.ts';
import { monthBounds } from '../src/domain/month-close.ts';
import { financeMonthClose } from '../src/month-close.ts';
import { readSharedOpenStaffAdvances, readSharedPeriodReads } from '../src/period-shared.ts';
import { financeYearEnd, yearEndReviewPrefixes } from '../src/year-end.ts';

const ORG_ID = '00000000-0000-4000-8000-0000000000a1';
const ENTITY_ID = '00000000-0000-4000-8000-0000000000e1';
const PARTY_ID = '00000000-0000-4000-8000-0000000000b1';
const SUPPLIER_ID = '00000000-0000-4000-8000-0000000000c1';
const DOC_ID_1 = '00000000-0000-4000-8000-0000000000d1';
const DOC_ID_2 = '00000000-0000-4000-8000-0000000000d2';

const INTERNATIONAL_REGIMES: readonly AccountingRegime[] = ['us_gaap', 'uk_gaap', 'ifrs_sme'];
const VN_REGIMES: readonly AccountingRegime[] = ['tt133', 'tt99'];

interface FakeQueryOpts {
  regime: AccountingRegime;
  baseCurrency?: string;
  today?: string;
  entityKind?: 'company' | 'household';
  openAdvancePeople?: Array<{ party_id: string; name: string; balance: string }>;
  advanceUnnamed?: string | null;
  advanceOverCount?: string;
  advanceOverTotal?: string | null;
  oldestDate?: string | null;
  openAdvanceBalance?: string | null;
  purchaseDocs?: Array<{
    id: string;
    total: string;
    supplier_party_id: string;
    invoice_series?: string;
    invoice_number?: string;
    invoice_date?: string;
    supplier_name?: string;
    named_party?: boolean;
    uploader?: boolean;
    creator?: boolean;
    first_line?: string | null;
  }>;
  debtOffsetRows?: Array<{
    kept_id: string;
    kept_name: string;
    open131: string;
    open331: string;
  }>;
  debtProposeBalance?: { open131: string; open331: string };
  dailyCashRows?: Array<{ account_code: string; day: string; net: string }>;
  openAdvanceCount?: string;
  yearEndBalances?: { n: string; partyless: string };
}

function makeFakeContext(opts: FakeQueryOpts): {
  ctx: QueryContext;
  queries: Array<{ sql: string; parameters: readonly unknown[] }>;
} {
  const queries: Array<{ sql: string; parameters: readonly unknown[] }> = [];
  const today = opts.today ?? '2026-12-20';
  const baseCurrency = opts.baseCurrency ?? (opts.regime === 'tt133' || opts.regime === 'tt99' ? 'VND' : 'USD');

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      const text = compiled.sql;
      queries.push({ sql: text, parameters: compiled.parameters });
      const lower = text.toLowerCase();

      if (lower.includes('ludy_finance.effective_books')) {
        return { rows: [{ regime: opts.regime, chart_version: '2026.1' }] as R[] };
      }
      if (lower.includes('as today')) {
        return { rows: [{ today }] as R[] };
      }
      if (lower.includes('from "ludy_kernel"."legal_entity"') || lower.includes('from ludy_kernel.legal_entity')) {
        return {
          rows: [{ id: ENTITY_ID, is_default: true, kind: opts.entityKind ?? 'company' }] as R[],
        };
      }
      if (lower.includes('from "ludy_kernel"."tenant"')) {
        return {
          rows: [{ base_currency: baseCurrency, vat_filing_period: 'month' }] as R[],
        };
      }
      if (
        (lower.includes('as "kept_id"') || lower.includes('as kept_id')) &&
        lower.includes('from "ludy_kernel"."party"')
      ) {
        return {
          rows: [{ kept_id: PARTY_ID, kept_name: 'Alex Morgan' }] as R[],
        };
      }
      if (lower.includes('as open_people')) {
        return {
          rows: [
            {
              unnamed: opts.advanceUnnamed ?? null,
              over_count: opts.advanceOverCount ?? '0',
              over_total: opts.advanceOverTotal ?? null,
              open_people: opts.openAdvancePeople ?? [],
            },
          ] as R[],
        };
      }
      if (lower.includes('as oldest') && lower.includes('cum_debit')) {
        if (lower.includes('group by s.party_id')) {
          const rows = (opts.openAdvancePeople ?? []).map((p) => ({
            party_id: p.party_id,
            oldest: opts.oldestDate ?? '2026-11-01',
          }));
          return { rows: rows as R[] };
        }
        return { rows: [{ oldest: opts.oldestDate ?? '2026-11-01' }] as R[] };
      }
      if (lower.includes('sum(l.debit) - sum(l.credit) as balance') && !lower.includes('group by')) {
        return { rows: [{ balance: opts.openAdvanceBalance ?? '0' }] as R[] };
      }
      if (lower.includes('from ludy_finance.purchase_document d') && lower.includes('as document_id')) {
        const docs = (opts.purchaseDocs ?? []).map((d) => ({
          document_id: d.id,
          invoice_series: d.invoice_series ?? 'INV',
          invoice_number: d.invoice_number ?? '2026-001',
          invoice_date: d.invoice_date ?? '2026-11-15',
          supplier_party_id: d.supplier_party_id,
          supplier_name: d.supplier_name ?? 'Acme Vendor LLC',
          total: d.total,
          named_party: d.named_party ?? true,
          uploader: d.uploader ?? false,
          creator: d.creator ?? false,
          first_line: d.first_line ?? 'Travel expense receipt',
        }));
        return { rows: docs as R[] };
      }
      if (lower.includes('from "ludy_finance"."purchase_document" as "d"')) {
        const docs = (opts.purchaseDocs ?? []).map((d) => ({
          id: d.id,
          total: d.total,
          supplier_party_id: d.supplier_party_id,
        }));
        return { rows: docs as R[] };
      }
      if (lower.includes('as open131') && lower.includes('as open331')) {
        if (lower.includes('with balances as')) {
          return { rows: (opts.debtOffsetRows ?? []) as R[] };
        }
        return {
          rows: [opts.debtProposeBalance ?? { open131: '0', open331: '0' }] as R[],
        };
      }
      if (lower.includes('as partyless') && lower.includes('from ludy_finance.journal_line')) {
        return { rows: [opts.yearEndBalances ?? { n: '0', partyless: '0' }] as R[] };
      }
      if (lower.includes('pg_catalog.sum(l.debit) - pg_catalog.sum(l.credit) as balance') && lower.includes('where g.party_id is not null and g.balance > 0')) {
        return { rows: [{ n: opts.openAdvanceCount ?? '0' }] as R[] };
      }
      if (lower.includes('pg_catalog.sum(l.debit - l.credit)::text as "net"')) {
        return { rows: (opts.dailyCashRows ?? []) as R[] };
      }
      if (lower.includes('as pending') && lower.includes('ludy_finance.stock_move')) {
        return { rows: [{ pending: false }] as R[] };
      }
      if (lower.includes('as has_assets')) {
        return { rows: [{ has_assets: false, has_open: false, open_months: '0' }] as R[] };
      }
      if (lower.includes('as kept') && lower.includes('as counted')) {
        return { rows: [{ kept: false, counted: false }] as R[] };
      }
      if (lower.includes('as n')) {
        return { rows: [{ n: '0' }] as R[] };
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

  const ctx = {
    orgId: ORG_ID,
    actor: { type: 'user', userId: '00000000-0000-4000-8000-0000000000u1', aal: 'aal1' },
    trx: db as unknown as Transaction<Database>,
  } as unknown as QueryContext;

  return { ctx, queries };
}

describe('Regime COA account resolution across all 5 standards (#12381)', () => {
  it('resolves international regimes via accountFor to 1000/1100/1130/2000/2300', () => {
    for (const regime of INTERNATIONAL_REGIMES) {
      expect(staffAdvanceAccountForRegime(regime)).toBe(accountFor(regime, 'employee_advances'));
      expect(staffAdvanceAccountForRegime(regime)).toBe('1130');

      expect(advanceSettlementAccountsForRegime(regime)).toEqual({
        advance: '1130',
        payable: '2000',
        cash: '1000',
      });

      expect(debtOffsetAccountsForRegime(regime)).toEqual({
        receivable: '1100',
        payable: '2000',
      });

      expect(yearEndReviewPrefixes(regime)).toEqual({
        receivable: '1100',
        payable: '2000',
        unearnedRevenue: '2300',
        employeeAdvances: '1130',
      });
    }
  });

  it('preserves exact Vietnam TT133 and TT99 codes (111/131/141/331/3387) with zero regression', () => {
    for (const regime of VN_REGIMES) {
      expect(staffAdvanceAccountForRegime(regime)).toBe('141');
      expect(advanceSettlementAccountsForRegime(regime)).toEqual({
        advance: '141',
        payable: '331',
        cash: '111',
      });
      expect(debtOffsetAccountsForRegime(regime)).toEqual({
        receivable: '131',
        payable: '331',
      });
      expect(yearEndReviewPrefixes(regime)).toEqual({
        receivable: '131',
        payable: '331',
        unearnedRevenue: '3387',
        employeeAdvances: '141',
      });
    }
  });
});

describe('Staff Advances register & settlement proposals Global parity (#12381)', () => {
  it('queries 1130 employee_advances in finance.advance.list for Global regimes and computes exact decimal.js totals', async () => {
    for (const regime of INTERNATIONAL_REGIMES) {
      const { ctx, queries } = makeFakeContext({
        regime,
        baseCurrency: 'USD',
        today: '2026-12-20',
        openAdvancePeople: [
          { party_id: PARTY_ID, name: 'Alex Morgan', balance: '1250.75' },
        ],
        advanceUnnamed: '45.25',
        advanceOverCount: '1',
        advanceOverTotal: '10.50',
        oldestDate: '2026-11-10',
      });

      const res = await staffAdvances(ctx, { legalEntityId: ENTITY_ID });
      expect(res.persons).toHaveLength(1);
      expect(res.persons[0]?.balance).toBe('1250.75');
      expect(res.persons[0]?.oldestDate).toBe('2026-11-10');
      expect(res.persons[0]?.isOverdue).toBe(true);
      expect(res.total).toBe('1250.75');
      expect(res.unnamed).toBe('45.25');
      expect(res.overSettled).toEqual({ count: 1, total: '10.5' });

      const summarySql = queries.find((q) => q.sql.toLowerCase().includes('as open_people'))?.sql ?? '';
      expect(summarySql).toContain("'1130%'");
      expect(summarySql).not.toContain("'141%'");

      const fifoSql = queries.find((q) => q.sql.toLowerCase().includes('cum_debit'))?.sql ?? '';
      expect(fifoSql).toContain("'1130%'");
      expect(fifoSql).not.toContain("'141%'");
    }
  });

  it('keeps finance.advance.list on 141 for Vietnam TT133/TT99', async () => {
    for (const regime of VN_REGIMES) {
      const { ctx, queries } = makeFakeContext({
        regime,
        baseCurrency: 'VND',
        openAdvancePeople: [{ party_id: PARTY_ID, name: 'Nguyen Van A', balance: '5000000' }],
        oldestDate: '2026-12-01',
      });

      const res = await staffAdvances(ctx, { legalEntityId: ENTITY_ID });
      expect(res.total).toBe('5000000');

      const summarySql = queries.find((q) => q.sql.toLowerCase().includes('as open_people'))?.sql ?? '';
      expect(summarySql).toContain("'141%'");
      expect(summarySql).not.toContain("'1130%'");
    }
  });

  it('queries 1130 in advanceSettleCandidates and builds balanced Dr 2000 / Dr 1000 / Cr 1130 proposals for Global orgs', async () => {
    const { ctx: candCtx, queries: candQueries } = makeFakeContext({
      regime: 'us_gaap',
      baseCurrency: 'USD',
      today: '2026-12-20',
      openAdvanceBalance: '500.00',
      oldestDate: '2026-11-01',
      purchaseDocs: [
        { id: DOC_ID_1, total: '300.25', supplier_party_id: SUPPLIER_ID },
      ],
    });

    const candidates = await advanceSettleCandidates(candCtx, {
      partyId: PARTY_ID,
      legalEntityId: ENTITY_ID,
    });
    expect(candidates.openBalance).toBe('500');
    expect(candidates.candidates).toHaveLength(1);
    expect(candidates.candidates[0]?.total).toBe('300.25');

    const balSql = candQueries.find((q) => q.sql.toLowerCase().includes('sum(l.debit) - sum(l.credit) as balance'))?.sql ?? '';
    expect(balSql).toContain("'1130%'");
    expect(balSql).not.toContain("'141%'");
    const oldestSql = candQueries.find((q) => q.sql.toLowerCase().includes('cum_debit'))?.sql ?? '';
    expect(oldestSql).toContain("'1130%'");
    expect(oldestSql).not.toContain("'141%'");

    const { ctx: prepCtx, queries: prepQueries } = makeFakeContext({
      regime: 'ifrs_sme',
      baseCurrency: 'USD',
      today: '2026-12-20',
      openAdvanceBalance: '500.00',
      purchaseDocs: [
        { id: DOC_ID_1, total: '300.25', supplier_party_id: SUPPLIER_ID },
        { id: DOC_ID_2, total: '74.25', supplier_party_id: SUPPLIER_ID },
      ],
    });

    const proposal = await advanceSettlePrepare(prepCtx, {
      partyId: PARTY_ID,
      legalEntityId: ENTITY_ID,
      selectedIds: [DOC_ID_1, DOC_ID_2],
      refundAmount: '125.50',
    });

    expect(proposal.description).toBe('Staff advance settlement');
    expect(proposal.lines).toEqual([
      { account: '2000', partyId: SUPPLIER_ID, debit: '300.25', credit: '0' },
      { account: '2000', partyId: SUPPLIER_ID, debit: '74.25', credit: '0' },
      { account: '1000', partyId: null, debit: '125.5', credit: '0' },
      { account: '1130', partyId: PARTY_ID, debit: '0', credit: '500' },
    ]);

    const prepBalSql = prepQueries.find((q) => q.sql.toLowerCase().includes('sum(l.debit) - sum(l.credit) as balance'))?.sql ?? '';
    expect(prepBalSql).toContain("'1130%'");
    expect(prepBalSql).not.toContain("'141%'");

    // Enforces open 1130 balance cap without allowing over-settlement.
    const { ctx: overCtx } = makeFakeContext({
      regime: 'uk_gaap',
      baseCurrency: 'GBP',
      openAdvanceBalance: '100.00',
      purchaseDocs: [],
    });
    await expect(
      advanceSettlePrepare(overCtx, {
        partyId: PARTY_ID,
        legalEntityId: ENTITY_ID,
        selectedIds: [],
        refundAmount: '100.01',
      }),
    ).rejects.toThrow(/Account 1130/);
  });

  it('keeps VN advanceSettlePrepare strictly on Dr 331 / Dr 111 / Cr 141 with Vietnamese wording', async () => {
    const { ctx, queries } = makeFakeContext({
      regime: 'tt133',
      baseCurrency: 'VND',
      today: '2026-12-20',
      openAdvanceBalance: '1000000',
      purchaseDocs: [{ id: DOC_ID_1, total: '600000', supplier_party_id: SUPPLIER_ID }],
    });

    const proposal = await advanceSettlePrepare(ctx, {
      partyId: PARTY_ID,
      legalEntityId: ENTITY_ID,
      selectedIds: [DOC_ID_1],
      refundAmount: '400000',
    });

    expect(proposal.description).toBe('Quyết toán tạm ứng');
    expect(proposal.lines).toEqual([
      { account: '331', partyId: SUPPLIER_ID, debit: '600000', credit: '0' },
      { account: '111', partyId: null, debit: '400000', credit: '0' },
      { account: '141', partyId: PARTY_ID, debit: '0', credit: '1000000' },
    ]);

    const balSql = queries.find((q) => q.sql.toLowerCase().includes('sum(l.debit) - sum(l.credit) as balance'))?.sql ?? '';
    expect(balSql).toContain("'141%'");
    expect(balSql).not.toContain("'1130%'");
  });
});

describe('Bilateral Debt Offset Global parity (#12381)', () => {
  it('queries 1100 AR and 2000 AP and proposes balanced Dr 2000 / Cr 1100 offsets for Global regimes', async () => {
    for (const regime of INTERNATIONAL_REGIMES) {
      const { ctx: candCtx, queries: candQueries } = makeFakeContext({
        regime,
        baseCurrency: 'USD',
        debtOffsetRows: [
          { kept_id: PARTY_ID, kept_name: 'Northwind Traders Inc', open131: '1250.75', open331: '840.25' },
        ],
      });

      const list = await debtOffsetCandidates(candCtx, { legalEntityId: ENTITY_ID });
      expect(list.candidates).toEqual([
        {
          partyId: PARTY_ID,
          partyName: 'Northwind Traders Inc',
          open131: '1250.75',
          open331: '840.25',
          offsetable: '840.25',
        },
      ]);

      const listSql = candQueries.find((q) => q.sql.toLowerCase().includes('with balances as'))?.sql ?? '';
      expect(listSql).toContain("'1100%'");
      expect(listSql).toContain("'2000%'");
      expect(listSql).not.toContain("'131%'");
      expect(listSql).not.toContain("'331%'");

      const { ctx: propCtx, queries: propQueries } = makeFakeContext({
        regime,
        baseCurrency: 'USD',
        debtProposeBalance: { open131: '1250.75', open331: '840.25' },
      });

      const parsedProposeInput = zDebtOffsetProposeInput.parse({
        partyId: PARTY_ID,
        legalEntityId: ENTITY_ID,
        amount: '840.25',
      });
      const proposal = await debtOffsetPropose(propCtx, parsedProposeInput);
      expect(proposal.description).toBe('Bilateral debt offset');
      expect(proposal.lines).toEqual([
        { account: '2000', partyId: PARTY_ID, debit: '840.25', credit: '0' },
        { account: '1100', partyId: PARTY_ID, debit: '0', credit: '840.25' },
      ]);

      const propSql = propQueries.find((q) => q.sql.toLowerCase().includes('as open131'))?.sql ?? '';
      expect(propSql).toContain("'1100%'");
      expect(propSql).toContain("'2000%'");
      expect(propSql).not.toContain("'131%'");
      expect(propSql).not.toContain("'331%'");

      // Cap enforcement on international regimes
      const { ctx: capCtx } = makeFakeContext({
        regime,
        baseCurrency: 'USD',
        debtProposeBalance: { open131: '1250.75', open331: '840.25' },
      });
      await expect(
        debtOffsetPropose(capCtx, {
          partyId: PARTY_ID,
          legalEntityId: ENTITY_ID,
          amount: '840.26',
        }),
      ).rejects.toThrow(/maximum offsetable balance/);

      // Scale enforcement: rejects 3 decimals on 2-decimal USD book currency
      const { ctx: scaleCtx } = makeFakeContext({
        regime,
        baseCurrency: 'USD',
        debtProposeBalance: { open131: '1250.75', open331: '840.25' },
      });
      await expect(
        debtOffsetPropose(scaleCtx, {
          partyId: PARTY_ID,
          legalEntityId: ENTITY_ID,
          amount: '100.123',
        }),
      ).rejects.toThrow(/USD/);
    }
  });

  it('keeps VN TT133/TT99 debt offset strictly on 131/331, Dr 331 / Cr 131, and rejects fractional VND', async () => {
    for (const regime of VN_REGIMES) {
      const { ctx, queries } = makeFakeContext({
        regime,
        baseCurrency: 'VND',
        debtProposeBalance: { open131: '1000000', open331: '400000' },
      });

      const proposal = await debtOffsetPropose(ctx, {
        partyId: PARTY_ID,
        legalEntityId: ENTITY_ID,
        amount: '400000',
      });
      expect(proposal.description).toBe('Bù trừ công nợ');
      expect(proposal.lines).toEqual([
        { account: '331', partyId: PARTY_ID, debit: '400000', credit: '0' },
        { account: '131', partyId: PARTY_ID, debit: '0', credit: '400000' },
      ]);

      const propSql = queries.find((q) => q.sql.toLowerCase().includes('as open131'))?.sql ?? '';
      expect(propSql).toContain("'131%'");
      expect(propSql).toContain("'331%'");
      expect(propSql).not.toContain("'1100%'");
      expect(propSql).not.toContain("'2000%'");

      const { ctx: vndFracCtx } = makeFakeContext({
        regime,
        baseCurrency: 'VND',
        debtProposeBalance: { open131: '1000000', open331: '400000' },
      });
      await expect(
        debtOffsetPropose(vndFracCtx, {
          partyId: PARTY_ID,
          legalEntityId: ENTITY_ID,
          amount: '400000.5',
        }),
      ).rejects.toThrow(/VND/);
    }
  });
});

describe('Period Close & Year-End Close open-balance checks Global parity (#12381)', () => {
  it('detects open 1130 staff advances and 1000/1000.* negative cash days in month-close and period-shared for Global orgs', async () => {
    const { ctx: mcCtx, queries: mcQueries } = makeFakeContext({
      regime: 'us_gaap',
      baseCurrency: 'USD',
      today: '2026-12-20',
      openAdvanceCount: '3',
      dailyCashRows: [{ account_code: '1000.USD', day: '2026-11-28', net: '-120.50' }],
    });

    const checklist = await financeMonthClose(mcCtx, { month: '2026-11', legalEntityId: ENTITY_ID });
    expect(checklist.items.find((i) => i.key === 'advances')?.count).toBe(3);
    expect(checklist.items.find((i) => i.key === 'cash')?.count).toBe(3);

    const advSql = mcQueries.find((q) => q.sql.toLowerCase().includes('where g.party_id is not null and g.balance > 0'))?.sql ?? '';
    expect(advSql).toContain("'1130%'");
    expect(advSql).not.toContain("'141%'");

    const cashQuery = mcQueries.find((q) => q.sql.toLowerCase().includes('sum(l.debit - l.credit)::text as "net"'));
    expect(cashQuery?.sql).toContain("'1000%'");
    expect(cashQuery?.sql).not.toContain("'111%'");

    // Shared period reads use the same regime-resolved account prefixes (1130% and 1000%).
    const { ctx: sharedCtx, queries: sharedQueries } = makeFakeContext({
      regime: 'ifrs_sme',
      baseCurrency: 'EUR',
      today: '2026-12-20',
      openAdvanceCount: '2',
      dailyCashRows: [{ account_code: '1000', day: '2026-11-30', net: '-15.00' }],
    });

    const shared = await readSharedPeriodReads(sharedCtx, ENTITY_ID, '2026-11');
    expect(shared.openStaffAdvances).toBe(2);
    expect(shared.negativeCashDays).toBe(1);

    const sharedAdvSql = sharedQueries.find((q) => q.sql.toLowerCase().includes('where g.party_id is not null and g.balance > 0'))?.sql ?? '';
    expect(sharedAdvSql).toContain("'1130%'");
    expect(sharedAdvSql).not.toContain("'141%'");

    const sharedCashQuery = sharedQueries.find((q) => q.sql.toLowerCase().includes('sum(l.debit - l.credit)::text as "net"'));
    expect(sharedCashQuery?.sql).toContain("'1000%'");
    expect(sharedCashQuery?.sql).not.toContain("'111%'");

    // Direct readSharedOpenStaffAdvances resolves regime itself when advanceAccount is omitted.
    const { ctx: directCtx, queries: directQueries } = makeFakeContext({
      regime: 'uk_gaap',
      openAdvanceCount: '4',
    });
    const directCount = await readSharedOpenStaffAdvances(directCtx, ENTITY_ID, monthBounds('2026-11'));
    expect(directCount).toBe(4);
    const directSql = directQueries.find((q) => q.sql.toLowerCase().includes('where g.party_id is not null and g.balance > 0'))?.sql ?? '';
    expect(directSql).toContain("'1130%'");
    expect(directSql).not.toContain("'141%'");
  });

  it('keeps VN month-close and period-shared strictly on 141 advances and 111 cash prefix', async () => {
    const { ctx, queries } = makeFakeContext({
      regime: 'tt133',
      baseCurrency: 'VND',
      today: '2026-12-20',
      openAdvanceCount: '1',
      dailyCashRows: [{ account_code: '1111', day: '2026-11-30', net: '-100000' }],
    });

    const checklist = await financeMonthClose(ctx, { month: '2026-11', legalEntityId: ENTITY_ID });
    expect(checklist.items.find((i) => i.key === 'advances')?.count).toBe(1);
    expect(checklist.items.find((i) => i.key === 'cash')?.count).toBe(1);

    const advSql = queries.find((q) => q.sql.toLowerCase().includes('where g.party_id is not null and g.balance > 0'))?.sql ?? '';
    expect(advSql).toContain("'141%'");
    expect(advSql).not.toContain("'1130%'");

    const cashQuery = queries.find((q) => q.sql.toLowerCase().includes('sum(l.debit - l.credit)::text as "net"'));
    expect(cashQuery?.sql).toContain("'111%'");
    expect(cashQuery?.sql).not.toContain("'1000%'");
  });

  it('queries 1100/2000/2300/1130 in year-end balancesToReview for Global regimes and 131/331/3387/141 for VN', async () => {
    for (const regime of INTERNATIONAL_REGIMES) {
      const { ctx, queries } = makeFakeContext({
        regime,
        baseCurrency: 'USD',
        today: '2027-01-15',
        yearEndBalances: { n: '5', partyless: '2' },
      });

      const ye = await financeYearEnd(ctx, { year: 2026, legalEntityId: ENTITY_ID });
      const balItem = ye.items.find((i) => i.key === 'balances');
      expect(balItem?.state).toBe('open');
      expect(balItem?.count).toBe(5);
      expect(balItem?.partyless).toBe(2);

      const balSql = queries.find((q) => q.sql.toLowerCase().includes('as partyless'))?.sql ?? '';
      expect(balSql).toContain("'1100%'");
      expect(balSql).toContain("'2000%'");
      expect(balSql).toContain("'2300%'");
      expect(balSql).toContain("'1130%'");
      expect(balSql).not.toContain("'131%'");
      expect(balSql).not.toContain("'331%'");
      expect(balSql).not.toContain("'3387%'");
      expect(balSql).not.toContain("'141%'");
    }

    for (const regime of VN_REGIMES) {
      const { ctx, queries } = makeFakeContext({
        regime,
        baseCurrency: 'VND',
        today: '2027-01-15',
        yearEndBalances: { n: '3', partyless: '1' },
      });

      const ye = await financeYearEnd(ctx, { year: 2026, legalEntityId: ENTITY_ID });
      const balItem = ye.items.find((i) => i.key === 'balances');
      expect(balItem?.state).toBe('open');
      expect(balItem?.count).toBe(3);
      expect(balItem?.partyless).toBe(1);

      const balSql = queries.find((q) => q.sql.toLowerCase().includes('as partyless'))?.sql ?? '';
      expect(balSql).toContain("'131%'");
      expect(balSql).toContain("'331%'");
      expect(balSql).toContain("'3387%'");
      expect(balSql).toContain("'141%'");
      expect(balSql).not.toContain("'1100%'");
      expect(balSql).not.toContain("'2000%'");
      expect(balSql).not.toContain("'2300%'");
      expect(balSql).not.toContain("'1130%'");
    }
  });
});
