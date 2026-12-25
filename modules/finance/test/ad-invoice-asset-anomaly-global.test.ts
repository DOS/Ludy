// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Wave 16-6 (#12442): Global pack cleanup for Ad Invoice Posting,
// Fixed-Asset Opening Check / Summary, and Supplier Cash Anomaly Detection across all 5 regimes.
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
  BF_214_MISMATCH,
  BF_OPENING_MOVED,
  type AccountingRegime,
  type AdInvoicePostingSource,
  type InternationalAccountingRegime,
} from '@ludy/kernel-contract';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import { adInvoicePostingVoucherRequest, resolveAdInvoiceAccounts } from '../src/ad-invoice-posting.ts';
import { accountFor } from '../src/domain/account-map.ts';
import {
  GLOBAL_SUPPLIER_CASH_ACCOUNT_PREFIXES,
  SUPPLIER_CASH_ACCOUNT_PREFIXES,
  VN_SUPPLIER_CASH_ACCOUNT_PREFIXES,
  isSupplierCashAccount,
  supplierCashAccountPrefixesFor,
  supplierCashCheck,
} from '../src/domain/anomaly.ts';
import { countUnregisteredByKind } from '../src/domain/fixed-assets-summary.ts';
import {
  defaultAccumulatedAccount,
  openingDepreciationCheck,
  type BroughtForwardAsset,
} from '../src/domain/opening-depreciation.ts';
import { openingDepreciationFor } from '../src/fixed-asset-opening-check.ts';

const ORG_ID = '00000000-0000-4000-8000-0000000000a1';
const ENTITY_ID = '00000000-0000-4000-8000-0000000000e1';
const PARTY_ID = '00000000-0000-4000-8000-0000000000b1';
const AD_INVOICE_ID = '00000000-0000-4000-8000-0000000000d1';
const AD_ACCOUNT_ID = '00000000-0000-4000-8000-0000000000c1';
const OPENING_ENTRY_ID = '00000000-0000-4000-8000-0000000000f1';
const USER_ID = '00000000-0000-4000-8000-0000000000a2';

const INTERNATIONAL_REGIMES: readonly InternationalAccountingRegime[] = ['us_gaap', 'uk_gaap', 'ifrs_sme'];
const VN_REGIMES: readonly AccountingRegime[] = ['tt133', 'tt99'];
const ALL_REGIMES: readonly AccountingRegime[] = ['us_gaap', 'uk_gaap', 'ifrs_sme', 'tt133', 'tt99'];

function makeKyselyContext(
  executeQuery: <R>(compiled: CompiledQuery) => Promise<QueryResult<R>>,
  queryFn?: QueryContext['query'],
): QueryContext {
  const conn: DatabaseConnection = {
    executeQuery,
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
    orgId: ORG_ID,
    actor: { type: 'user', userId: USER_ID, aal: 'aal1' },
    trx: db as unknown as Transaction<Database>,
    query:
      queryFn ??
      ((async () => ({
        status: 'not_installed' as const,
        module: 'ads',
      })) as unknown as QueryContext['query']),
  } as unknown as QueryContext;
}

function makeAdInvoiceContext(opts: {
  regime: AccountingRegime;
  baseCurrency: string;
  source: Partial<AdInvoicePostingSource>;
  partyExists?: boolean;
}): { ctx: QueryContext; queries: CompiledQuery[] } {
  const queries: CompiledQuery[] = [];
  const source: AdInvoicePostingSource = {
    adInvoiceId: AD_INVOICE_ID,
    adAccountId: AD_ACCOUNT_ID,
    provider: 'meta',
    accountName: 'Main Ads Account',
    legalEntityId: ENTITY_ID,
    externalInvoiceId: 'META-2026-1001',
    month: '2026-10',
    issueDate: '2026-10-31',
    amount: opts.baseCurrency === 'VND' ? '15000000' : '1250.50',
    currency: opts.baseCurrency,
    invoiceType: 'invoice',
    expenseAccountCode: null,
    fileId: null,
    ...opts.source,
  };

  const ctx = makeKyselyContext(
    async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const lower = compiled.sql.toLowerCase();
      if (lower.includes('from "ludy_kernel"."tenant"')) {
        return { rows: [{ base_currency: opts.baseCurrency }] as R[] };
      }
      if (lower.includes('from "ludy_kernel"."legal_entity"')) {
        return { rows: [{ id: ENTITY_ID, is_default: true }] as R[] };
      }
      if (lower.includes('from "ludy_finance"."legal_entity_books"')) {
        return { rows: [{ regime: opts.regime, chart_version: '2026.1' }] as R[] };
      }
      if (lower.includes('from "ludy_kernel"."party"')) {
        return { rows: (opts.partyExists ?? true) ? ([{ id: PARTY_ID }] as R[]) : ([] as R[]) };
      }
      if (lower.includes('from "ludy_kernel"."proposal"')) {
        return { rows: [] as R[] };
      }
      if (lower.includes('from "ludy_finance"."ad_invoice_posting"')) {
        return { rows: [] as R[] };
      }
      return { rows: [] as R[] };
    },
    (async (name: string) => {
      if (name === 'ads.invoice.posting_source') {
        return { status: 'ok' as const, value: source };
      }
      return { status: 'not_installed' as const, module: 'ads' };
    }) as unknown as QueryContext['query'],
  );

  return { ctx, queries };
}

function makeOpeningCheckContext(opts: {
  regime: AccountingRegime;
  registeredRows: ReadonlyArray<{
    accumulated_account: string | null;
    asset_account: string;
    regime: string;
    registered: string;
  }>;
  openingEntry: { id: string; entry_date: string } | null;
  openingLines?: ReadonlyArray<{ account_code: string; net_credit: string }>;
  movedRows?: ReadonlyArray<{ id: string; name: string; scheduled_from: string }>;
}): { ctx: QueryContext; queries: CompiledQuery[] } {
  const queries: CompiledQuery[] = [];
  const ctx = makeKyselyContext(async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
    queries.push(compiled);
    const lower = compiled.sql.toLowerCase();
    if (lower.includes('from ludy_finance.fixed_asset') && lower.includes('group by')) {
      return { rows: [...opts.registeredRows] as R[] };
    }
    if (lower.includes('from "ludy_finance"."journal_entry"')) {
      return { rows: opts.openingEntry ? ([opts.openingEntry] as R[]) : ([] as R[]) };
    }
    if (lower.includes('from "ludy_finance"."legal_entity_books"')) {
      return { rows: [{ regime: opts.regime, chart_version: '2026.1' }] as R[] };
    }
    if (lower.includes('from ludy_finance.journal_line')) {
      return { rows: [...(opts.openingLines ?? [])] as R[] };
    }
    if (lower.includes('from ludy_finance.fixed_asset') && lower.includes('scheduled_from')) {
      return { rows: [...(opts.movedRows ?? [])] as R[] };
    }
    return { rows: [] as R[] };
  });

  return { ctx, queries };
}

describe('Ad Invoice Posting Global pack cleanup (#12442)', () => {
  it('resolves canonical expense and payable accounts across all 5 regimes', () => {
    for (const regime of INTERNATIONAL_REGIMES) {
      expect(resolveAdInvoiceAccounts(regime)).toEqual({
        defaultExpenseAccount: accountFor(regime, 'selling_expense'),
        payableAccount: accountFor(regime, 'accounts_payable'),
      });
      expect(resolveAdInvoiceAccounts(regime)).toEqual({
        defaultExpenseAccount: '6100',
        payableAccount: '2000',
      });
    }
    expect(resolveAdInvoiceAccounts('tt133')).toEqual({
      defaultExpenseAccount: '6421',
      payableAccount: '331',
    });
    expect(resolveAdInvoiceAccounts('tt99')).toEqual({
      defaultExpenseAccount: '6418',
      payableAccount: '331',
    });
  });

  it('builds 6100/2000 proposals for US GAAP, UK GAAP, and IFRS for SMEs and preserves 6421/6418 + 331 for VN', async () => {
    const cases: ReadonlyArray<{
      regime: AccountingRegime;
      currency: string;
      amount: string;
      expectedAmount: string;
      expectedExpense: string;
      expectedPayable: string;
    }> = [
      { regime: 'us_gaap', currency: 'USD', amount: '1250.50', expectedAmount: '1250.5', expectedExpense: '6100', expectedPayable: '2000' },
      { regime: 'uk_gaap', currency: 'GBP', amount: '980.25', expectedAmount: '980.25', expectedExpense: '6100', expectedPayable: '2000' },
      { regime: 'ifrs_sme', currency: 'EUR', amount: '1100.75', expectedAmount: '1100.75', expectedExpense: '6100', expectedPayable: '2000' },
      { regime: 'tt133', currency: 'VND', amount: '15000000', expectedAmount: '15000000', expectedExpense: '6421', expectedPayable: '331' },
      { regime: 'tt99', currency: 'VND', amount: '15000000', expectedAmount: '15000000', expectedExpense: '6418', expectedPayable: '331' },
    ];

    for (const tc of cases) {
      const { ctx } = makeAdInvoiceContext({
        regime: tc.regime,
        baseCurrency: tc.currency,
        source: { amount: tc.amount, currency: tc.currency, invoiceType: 'invoice' },
      });
      const req = await adInvoicePostingVoucherRequest(ctx, {
        adInvoicePosting: { adInvoiceId: AD_INVOICE_ID, supplierPartyId: PARTY_ID },
      });
      expect(req.date).toBe('2026-10-31');
      expect(req.legalEntityId).toBe(ENTITY_ID);
      expect(req.lines).toEqual([
        { account: tc.expectedExpense, debit: tc.expectedAmount, credit: '0', memo: 'Invoice META-2026-1001' },
        { account: tc.expectedPayable, debit: '0', credit: tc.expectedAmount, partyId: PARTY_ID, memo: 'Invoice META-2026-1001' },
      ]);
    }
  });

  it('reverses credit memos using regime-aware payable and expense accounts and respects explicit expense override', async () => {
    for (const regime of INTERNATIONAL_REGIMES) {
      const { ctx } = makeAdInvoiceContext({
        regime,
        baseCurrency: 'USD',
        source: {
          amount: '100.00',
          currency: 'EUR',
          invoiceType: 'credit_memo',
          expenseAccountCode: '6300',
        },
      });
      const req = await adInvoicePostingVoucherRequest(ctx, {
        adInvoicePosting: { adInvoiceId: AD_INVOICE_ID, rate: '1.085', supplierPartyId: PARTY_ID },
      });
      expect(req.lines).toEqual([
        { account: '2000', debit: '108.5', credit: '0', partyId: PARTY_ID, memo: 'Credit memo META-2026-1001' },
        { account: '6300', debit: '0', credit: '108.5', memo: 'Credit memo META-2026-1001' },
      ]);
    }

    for (const regime of VN_REGIMES) {
      const { ctx } = makeAdInvoiceContext({
        regime,
        baseCurrency: 'VND',
        source: {
          amount: '5000000',
          currency: 'VND',
          invoiceType: 'credit_memo',
          expenseAccountCode: null,
        },
      });
      const req = await adInvoicePostingVoucherRequest(ctx, {
        adInvoicePosting: { adInvoiceId: AD_INVOICE_ID, supplierPartyId: PARTY_ID },
      });
      const expectedExpense = regime === 'tt133' ? '6421' : '6418';
      expect(req.lines).toEqual([
        { account: '331', debit: '5000000', credit: '0', partyId: PARTY_ID, memo: 'Credit memo META-2026-1001' },
        { account: expectedExpense, debit: '0', credit: '5000000', memo: 'Credit memo META-2026-1001' },
      ]);
    }
  });

  it('references the regime payable account in PARTY_REQUIRED errors', async () => {
    const { ctx: intlCtx } = makeAdInvoiceContext({
      regime: 'us_gaap',
      baseCurrency: 'USD',
      source: { amount: '250.00', currency: 'USD' },
    });
    const intlErr = await adInvoicePostingVoucherRequest(intlCtx, {
      adInvoicePosting: { adInvoiceId: AD_INVOICE_ID },
    }).catch((err: unknown) => err);
    expect(intlErr).toBeInstanceOf(DomainError);
    expect((intlErr as DomainError).code).toBe('PARTY_REQUIRED');
    expect((intlErr as DomainError).message).toContain('2000');
    expect((intlErr as DomainError).message).not.toContain('331');

    const { ctx: vnCtx } = makeAdInvoiceContext({
      regime: 'tt133',
      baseCurrency: 'VND',
      source: { amount: '5000000', currency: 'VND' },
    });
    const vnErr = await adInvoicePostingVoucherRequest(vnCtx, {
      adInvoicePosting: { adInvoiceId: AD_INVOICE_ID },
    }).catch((err: unknown) => err);
    expect(vnErr).toBeInstanceOf(DomainError);
    expect((vnErr as DomainError).code).toBe('PARTY_REQUIRED');
    expect((vnErr as DomainError).message).toContain('331');

    const { ctx: missingIntlPartyCtx } = makeAdInvoiceContext({
      regime: 'uk_gaap',
      baseCurrency: 'GBP',
      source: { amount: '120.55', currency: 'GBP' },
      partyExists: false,
    });
    const missingIntlErr = await adInvoicePostingVoucherRequest(missingIntlPartyCtx, {
      adInvoicePosting: { adInvoiceId: AD_INVOICE_ID, supplierPartyId: PARTY_ID },
    }).catch((err: unknown) => err);
    expect(missingIntlErr).toBeInstanceOf(DomainError);
    expect((missingIntlErr as DomainError).code).toBe('PARTY_NOT_FOUND');
    expect((missingIntlErr as DomainError).message).toBe('Selected supplier party was not found.');

    const { ctx: missingVnPartyCtx } = makeAdInvoiceContext({
      regime: 'tt99',
      baseCurrency: 'VND',
      source: { amount: '5000000', currency: 'VND' },
      partyExists: false,
    });
    const missingVnErr = await adInvoicePostingVoucherRequest(missingVnPartyCtx, {
      adInvoicePosting: { adInvoiceId: AD_INVOICE_ID, supplierPartyId: PARTY_ID },
    }).catch((err: unknown) => err);
    expect(missingVnErr).toBeInstanceOf(DomainError);
    expect((missingVnErr as DomainError).code).toBe('PARTY_NOT_FOUND');
    expect((missingVnErr as DomainError).message).toContain('Không tìm thấy đối tượng nhà cung cấp');
  });
});

describe('Fixed-Asset Opening Depreciation & Check Global fallbacks (#12442)', () => {
  it('resolves null accumulated_account defaults by regime and tangible vs intangible asset account', () => {
    for (const regime of INTERNATIONAL_REGIMES) {
      expect(defaultAccumulatedAccount(regime, '1500')).toBe('1510');
      expect(defaultAccumulatedAccount(regime, null)).toBe('1510');
      expect(defaultAccumulatedAccount(regime, undefined)).toBe('1510');
      expect(defaultAccumulatedAccount(regime, '1600')).toBe('1610');
      expect(defaultAccumulatedAccount(regime, ' 1600 ')).toBe('1610');
      expect(defaultAccumulatedAccount(regime, '16001')).toBe('1610');
    }
    for (const regime of VN_REGIMES) {
      expect(defaultAccumulatedAccount(regime, '2111')).toBe('214');
      expect(defaultAccumulatedAccount(regime, '2131')).toBe('214');
      expect(defaultAccumulatedAccount(regime, null)).toBe('214');
    }
    expect(defaultAccumulatedAccount()).toBe('214');
  });

  it('reconciles null accumulatedAccount without false 214 mismatches in openingDepreciationCheck across all 5 regimes', () => {
    const baseAsset = (over: Partial<BroughtForwardAsset>): BroughtForwardAsset => ({
      id: 'a1',
      name: 'Asset',
      accumulatedAccount: null,
      amount: '1000.25',
      broughtMonths: 24,
      startMonth: '2024-01-01',
      ...over,
    });

    for (const regime of INTERNATIONAL_REGIMES) {
      const check = openingDepreciationCheck(
        [
          baseAsset({ id: 'tangible-null', assetAccount: '1500', accumulatedAccount: null, amount: '1200.50' }),
          baseAsset({ id: 'tangible-explicit', assetAccount: '1500', accumulatedAccount: '1510', amount: '300.25' }),
          baseAsset({ id: 'intangible-null', assetAccount: '1600', accumulatedAccount: null, amount: '450.75' }),
        ],
        {
          entryDate: '2025-12-31',
          byAccount: new Map([
            ['1510', '1500.75'],
            ['1610', '450.75'],
          ]),
        },
        regime,
      );
      expect(check.open).toBe(0);
      expect(check.differences).toEqual([]);
      expect(check.moved).toEqual([]);
      expect(check.accounts).toEqual([
        { account: '1510', registered: '1500.75', opening: '1500.75', difference: '0' },
        { account: '1610', registered: '450.75', opening: '450.75', difference: '0' },
      ]);
    }

    for (const regime of VN_REGIMES) {
      const check = openingDepreciationCheck(
        [baseAsset({ id: 'vn-null', assetAccount: '2111', accumulatedAccount: null, amount: '48000000' })],
        { entryDate: '2025-12-31', byAccount: new Map([['214', '48000000']]) },
        regime,
      );
      expect(check.open).toBe(0);
      expect(check.accounts).toEqual([{ account: '214', registered: '48000000', opening: '48000000', difference: '0' }]);
    }
  });

  it('reconciles null accumulated_account in openingDepreciationFor SQL handler for all 5 regimes', async () => {
    for (const regime of INTERNATIONAL_REGIMES) {
      const { ctx, queries } = makeOpeningCheckContext({
        regime,
        registeredRows: [
          { accumulated_account: null, asset_account: '1500', regime, registered: '1200.50' },
          { accumulated_account: '1510', asset_account: '1500', regime, registered: '299.50' },
          { accumulated_account: null, asset_account: '1600', regime, registered: '600.25' },
        ],
        openingEntry: { id: OPENING_ENTRY_ID, entry_date: '2025-12-31' },
        openingLines: [
          { account_code: '1510', net_credit: '1500.00' },
          { account_code: '1610', net_credit: '600.25' },
        ],
      });
      const result = await openingDepreciationFor(ctx, ENTITY_ID);
      expect(result).toEqual({
        openingDate: '2025-12-31',
        accounts: [
          { account: '1510', registered: '1500', opening: '1500', difference: '0' },
          { account: '1610', registered: '600.25', opening: '600.25', difference: '0' },
        ],
        differences: [],
        moved: [],
        open: 0,
      });

      const booksQuery = queries.find((q) => q.sql.toLowerCase().includes('legal_entity_books'));
      expect(booksQuery?.parameters).toContain('2026-01-01');
      const lineQuery = queries.find((q) => q.sql.toLowerCase().includes('from ludy_finance.journal_line'));
      expect(lineQuery?.sql).toContain("'1510'");
      expect(lineQuery?.sql).toContain("'1610'");
      expect(lineQuery?.sql).not.toContain("'214'");
    }

    for (const regime of VN_REGIMES) {
      const { ctx } = makeOpeningCheckContext({
        regime,
        registeredRows: [{ accumulated_account: null, asset_account: '2111', regime, registered: '30000000' }],
        openingEntry: { id: OPENING_ENTRY_ID, entry_date: '2025-12-31' },
        openingLines: [{ account_code: '214', net_credit: '25000000' }],
      });
      const result = await openingDepreciationFor(ctx, ENTITY_ID);
      expect(result).toEqual({
        openingDate: '2025-12-31',
        accounts: [{ account: '214', registered: '30000000', opening: '25000000', difference: '5000000' }],
        differences: [
          { code: BF_214_MISMATCH, account: '214', registered: '30000000', opening: '25000000', difference: '5000000' },
        ],
        moved: [],
        open: 1,
      });
    }
  });

  it('uses the asset row regime fallback (1510/1610) when no opening entry is in force', async () => {
    const { ctx } = makeOpeningCheckContext({
      regime: 'ifrs_sme',
      registeredRows: [
        { accumulated_account: null, asset_account: '1500', regime: 'ifrs_sme', registered: '500.50' },
        { accumulated_account: null, asset_account: '1600', regime: 'ifrs_sme', registered: '250.25' },
      ],
      openingEntry: null,
      movedRows: [{ id: 'asset-1', name: 'Server', scheduled_from: '2026-01' }],
    });
    const result = await openingDepreciationFor(ctx, ENTITY_ID);
    expect(result).toEqual({
      openingDate: null,
      accounts: [
        { account: '1510', registered: '500.5', opening: '0', difference: '500.5' },
        { account: '1610', registered: '250.25', opening: '0', difference: '250.25' },
      ],
      differences: [],
      moved: [{ code: BF_OPENING_MOVED, assetId: 'asset-1', name: 'Server', scheduledFrom: '2026-01', openingFrom: null }],
      open: 1,
    });
  });
});

describe('countUnregisteredByKind Global & VN accounts (#12442)', () => {
  it('recognizes Global 1300/1500/1600 accounts alongside VN 242/211/213 without false matches', () => {
    const globalResult = countUnregisteredByKind([
      { account: '1300' },
      { account: ' 1300 ' },
      { account: '1500' },
      { account: '1600' },
      { account: '15001' },
      { account: '1350' },
      { account: '1510' },
      { account: '1610' },
      { account: '1200' },
      { account: '6100' },
    ]);
    expect(globalResult).toEqual({
      total: 10,
      fixedAssetCount: 3,
      prepaidCount: 2,
    });

    const mixedResult = countUnregisteredByKind([
      { account: '2111' },
      { account: '2131' },
      { account: '242' },
      { account: '2421' },
      { account: '1500' },
      { account: '1600' },
      { account: '1300' },
      { account: '1561' },
    ]);
    expect(mixedResult).toEqual({
      total: 8,
      fixedAssetCount: 4,
      prepaidCount: 3,
    });
  });
});

describe('Supplier Cash Anomaly Global prefixes & VN Decree 181 scope (#12442)', () => {
  it('exports combined VN and Global supplier cash prefixes and resolves per regime', () => {
    expect(SUPPLIER_CASH_ACCOUNT_PREFIXES).toEqual(['331', '15', '6', '2000', '12', '5']);
    expect(VN_SUPPLIER_CASH_ACCOUNT_PREFIXES).toEqual(['331', '15', '6']);
    expect(GLOBAL_SUPPLIER_CASH_ACCOUNT_PREFIXES).toEqual(['2000', '12', '5', '6']);

    for (const regime of INTERNATIONAL_REGIMES) {
      expect(supplierCashAccountPrefixesFor(regime)).toEqual(['2000', '12', '5', '6']);
    }
    for (const regime of VN_REGIMES) {
      expect(supplierCashAccountPrefixesFor(regime)).toEqual(['331', '15', '6']);
    }
    expect(supplierCashAccountPrefixesFor()).toEqual(['331', '15', '6']);
  });

  it('classifies Global supplier/inventory/COGS/expense prefixes cleanly across all 3 international regimes', () => {
    for (const regime of INTERNATIONAL_REGIMES) {
      for (const code of ['2000', ' 2000 ', '1200', '1210', '1220', '1230', '5000', '6100', '6200', '6300']) {
        expect(isSupplierCashAccount(code, regime), `${regime}:${code}`).toBe(true);
      }
      for (const code of ['1000', '1010', '1100', '1130', '1300', '1500', '2110', '3000', '4000', '331', '156', '']) {
        expect(isSupplierCashAccount(code, regime), `${regime}:${code}`).toBe(false);
      }
    }
  });

  it('preserves Vietnam TT133/TT99 classification without flagging VN revenue (511/515) or short-term investments (128)', () => {
    for (const regime of [...VN_REGIMES, undefined] as const) {
      for (const code of ['331', '3311', '152', '156', '1561', '632', '6418', '6421', '6422', ' 331 ']) {
        expect(isSupplierCashAccount(code, regime), `${String(regime)}:${code}`).toBe(true);
      }
      for (const code of ['1111', '1121', '128', '131', '141', '244', '334', '3383', '511', '515', '521', '']) {
        expect(isSupplierCashAccount(code, regime), `${String(regime)}:${code}`).toBe(false);
      }
    }
  });

  it('keeps Vietnam Decree 181 VND cash threshold strictly scoped to VN orgs and VN regimes', () => {
    for (const regime of ALL_REGIMES) {
      const globalPackResult = supplierCashCheck(
        {
          type: 'cash_payment',
          date: '2026-10-15',
          amount: '50000000',
          isSupplier: true,
          lines: [{ account: '2000' }, { account: '1200' }, { account: '5000' }],
          regime,
        },
        undefined,
        'global',
      );
      expect(globalPackResult, `global:${regime}`).toBeNull();
    }

    for (const regime of INTERNATIONAL_REGIMES) {
      const intlRegimeResult = supplierCashCheck(
        {
          type: 'cash_payment',
          date: '2026-10-15',
          amount: '50000000',
          isSupplier: true,
          lines: [{ account: '2000' }],
          regime,
        },
        undefined,
        'vn',
      );
      expect(intlRegimeResult, `intl-regime:${regime}`).toBeNull();
    }

    for (const regime of VN_REGIMES) {
      const vnWarn = supplierCashCheck(
        {
          type: 'cash_payment',
          date: '2026-10-15',
          amount: '5000000',
          isSupplier: false,
          lines: [{ account: '331' }],
          regime,
        },
        undefined,
        'vn',
      );
      expect(vnWarn).toMatchObject({
        id: 'anomaly_cash',
        status: 'warn',
        code: 'anomaly_cash.supplier_limit',
        params: { threshold: '5000000' },
      });

      const vnRevenueNoWarn = supplierCashCheck(
        {
          type: 'cash_payment',
          date: '2026-10-15',
          amount: '50000000',
          isSupplier: false,
          lines: [{ account: '511' }, { account: '128' }],
          regime,
        },
        undefined,
        'vn',
      );
      expect(vnRevenueNoWarn).toBeNull();
    }
  });
});
