// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for #12382: Server voucher print payload Global pack parity (US GAAP, UK GAAP, IFRS for SMEs)
// and 100% Vietnam TT133/TT99 zero-regression.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
import type { AccountingRegime, FinanceVoucherPrintPayloadResult } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';
import { money, sum } from '@ludy/l10n-vn';
import {
  buildUnpostedDocumentPrintLines,
  buildVoucherPrintLinesFromJournal,
  formatVoucherPrintAmountInWords,
  formatVoucherPrintPartyName,
  printPayload,
  voucherPrintPrefixesForRegime,
  voucherPrintSignatures,
  type JournalLineForPrint,
} from '../src/voucher-print.ts';

function assertExactAccountTotals(
  input: readonly JournalLineForPrint[],
  output: ReturnType<typeof buildVoucherPrintLinesFromJournal>,
) {
  const expectedDebits = new Map<string, ReturnType<typeof money>>();
  const expectedCredits = new Map<string, ReturnType<typeof money>>();
  for (const row of input) {
    const d = money(row.debit);
    const c = money(row.credit);
    if (d.greaterThan(0)) expectedDebits.set(row.account_code, (expectedDebits.get(row.account_code) ?? money(0)).plus(d));
    if (c.greaterThan(0)) expectedCredits.set(row.account_code, (expectedCredits.get(row.account_code) ?? money(0)).plus(c));
  }

  const actualDebits = new Map<string, ReturnType<typeof money>>();
  const actualCredits = new Map<string, ReturnType<typeof money>>();
  for (const line of output) {
    const amt = money(line.amount);
    if (line.debitAccount) actualDebits.set(line.debitAccount, (actualDebits.get(line.debitAccount) ?? money(0)).plus(amt));
    if (line.creditAccount) actualCredits.set(line.creditAccount, (actualCredits.get(line.creditAccount) ?? money(0)).plus(amt));
  }

  expect([...actualDebits.keys()].sort()).toEqual([...expectedDebits.keys()].sort());
  expect([...actualCredits.keys()].sort()).toEqual([...expectedCredits.keys()].sort());
  for (const [acct, total] of expectedDebits) {
    expect(actualDebits.get(acct)?.equals(total), `debit total for ${acct}`).toBe(true);
  }
  for (const [acct, total] of expectedCredits) {
    expect(actualCredits.get(acct)?.equals(total), `credit total for ${acct}`).toBe(true);
  }
  expect(sum([...actualDebits.values()]).equals(sum([...actualCredits.values()]))).toBe(true);
}

describe('voucherPrintPrefixesForRegime (#12382)', () => {
  it('resolves canonical 4-digit international prefixes for US GAAP, UK GAAP, and IFRS for SMEs', () => {
    for (const regime of ['us_gaap', 'uk_gaap', 'ifrs_sme'] as const) {
      expect(voucherPrintPrefixesForRegime(regime), regime).toEqual({
        vatInput: '1150',
        vatOutput: '2200',
        cashOnHand: '1000',
        bankAccount: '1010',
        accountsReceivable: '1100',
        accountsPayable: '2000',
        fxGain: '7050',
        fxLoss: '7150',
      });
    }
  });

  it('preserves exact VN TT133 and TT99 prefixes including 133* and 333* sub-account stems', () => {
    for (const regime of ['tt133', 'tt99'] as const) {
      expect(voucherPrintPrefixesForRegime(regime), regime).toEqual({
        vatInput: '133',
        vatOutput: '333',
        cashOnHand: '111',
        bankAccount: '112',
        accountsReceivable: '131',
        accountsPayable: '331',
        fxGain: '515',
        fxLoss: '635',
      });
    }
  });
});

describe('buildVoucherPrintLinesFromJournal Global regimes (#12382)', () => {
  const INTL_REGIMES: readonly AccountingRegime[] = ['us_gaap', 'uk_gaap', 'ifrs_sme'];

  it('pairs M-to-N international purchase VAT (1150) strictly with AP (2000) and never with discount/credit lines', () => {
    const rows: JournalLineForPrint[] = [
      { account_code: '1200', debit: '150.00', credit: '0', memo: 'Merchandise purchase' },
      { account_code: '6200', debit: '0', credit: '50.00', memo: 'Volume rebate' },
      { account_code: '1150', debit: '10.00', credit: '0', memo: 'Sales Tax / VAT' },
      { account_code: '2000', debit: '0', credit: '110.00', memo: 'Merchandise purchase' },
    ];
    for (const regime of INTL_REGIMES) {
      const lines = buildVoucherPrintLinesFromJournal(rows, 'USD', regime);
      expect(lines, regime).toEqual([
        { debitAccount: '1200', creditAccount: '6200', amount: '50', currency: 'USD', memo: 'Merchandise purchase' },
        { debitAccount: '1200', creditAccount: '2000', amount: '100', currency: 'USD', memo: 'Merchandise purchase' },
        { debitAccount: '1150', creditAccount: '2000', amount: '10', currency: 'USD', memo: 'Sales Tax / VAT' },
      ]);
      assertExactAccountTotals(rows, lines);
    }
  });

  it('pairs M-to-N international sales output VAT (2200) strictly with AR (1100) and never with sales deductions (4100)', () => {
    const rows: JournalLineForPrint[] = [
      { account_code: '1100', debit: '66.00', credit: '0', memo: 'Invoice INV-100' },
      { account_code: '4100', debit: '40.00', credit: '0', memo: 'Sales discount' },
      { account_code: '4000', debit: '0', credit: '100.00', memo: 'Invoice INV-100' },
      { account_code: '2200', debit: '0', credit: '6.00', memo: 'Tax Invoice INV-100' },
    ];
    for (const regime of INTL_REGIMES) {
      const lines = buildVoucherPrintLinesFromJournal(rows, 'GBP', regime);
      expect(lines, regime).toEqual([
        { debitAccount: '1100', creditAccount: '4000', amount: '60', currency: 'GBP', memo: 'Invoice INV-100' },
        { debitAccount: '4100', creditAccount: '4000', amount: '40', currency: 'GBP', memo: 'Sales discount' },
        { debitAccount: '1100', creditAccount: '2200', amount: '6', currency: 'GBP', memo: 'Tax Invoice INV-100' },
      ]);
      assertExactAccountTotals(rows, lines);
    }
  });

  it('pairs international FX gain (7050) against AP (2000) and prefers counterparty memos over bank (1010)', () => {
    const rows: JournalLineForPrint[] = [
      { account_code: '6200', debit: '500.25', credit: '0', memo: 'Cloud hosting' },
      { account_code: '2000', debit: '2450.50', credit: '0', memo: 'Pay EUR supplier' },
      { account_code: '7050', debit: '0', credit: '49.15', memo: 'Foreign exchange gain Inv 101' },
      { account_code: '1010', debit: '0', credit: '2901.60', memo: 'Wire batch payment' },
    ];
    const lines = buildVoucherPrintLinesFromJournal(rows, 'USD', 'us_gaap');
    expect(lines).toEqual([
      { debitAccount: '6200', creditAccount: '1010', amount: '500.25', currency: 'USD', memo: 'Cloud hosting' },
      { debitAccount: '2000', creditAccount: '1010', amount: '2401.35', currency: 'USD', memo: 'Pay EUR supplier' },
      { debitAccount: '2000', creditAccount: '7050', amount: '49.15', currency: 'USD', memo: 'Foreign exchange gain Inv 101' },
    ]);
    assertExactAccountTotals(rows, lines);
  });

  it('pairs international FX loss (7150) against AR (1100) and prefers counterparty memos over cash (1000)', () => {
    const rows: JournalLineForPrint[] = [
      { account_code: '1000', debit: '3000.00', credit: '0', memo: 'Cash collection' },
      { account_code: '1100', debit: '0', credit: '2450.00', memo: 'Collect GBP customer' },
      { account_code: '7150', debit: '50.00', credit: '0', memo: 'Foreign exchange loss Inv 202' },
      { account_code: '4000', debit: '0', credit: '600.00', memo: 'Consulting fee' },
    ];
    const lines = buildVoucherPrintLinesFromJournal(rows, 'USD', 'ifrs_sme');
    expect(lines).toEqual([
      { debitAccount: '1000', creditAccount: '1100', amount: '2400', currency: 'USD', memo: 'Collect GBP customer' },
      { debitAccount: '1000', creditAccount: '4000', amount: '600', currency: 'USD', memo: 'Consulting fee' },
      { debitAccount: '7150', creditAccount: '1100', amount: '50', currency: 'USD', memo: 'Foreign exchange loss Inv 202' },
    ]);
    assertExactAccountTotals(rows, lines);
  });

  it('maintains exact decimal precision without JS float rounding on Global journals', () => {
    const rows: JournalLineForPrint[] = [
      { account_code: '2000', debit: '1100000000000.1357', credit: '0', memo: 'Credit note' },
      { account_code: '6200', debit: '0', credit: '1000000000000.1234', memo: 'Credit note' },
      { account_code: '1150', debit: '0', credit: '100000000000.0123', memo: 'Sales Tax / VAT' },
    ];
    const lines = buildVoucherPrintLinesFromJournal(rows, 'USD', 'us_gaap');
    expect(lines).toEqual([
      { debitAccount: '2000', creditAccount: '6200', amount: '1000000000000.1234', currency: 'USD', memo: 'Credit note' },
      { debitAccount: '2000', creditAccount: '1150', amount: '100000000000.0123', currency: 'USD', memo: 'Sales Tax / VAT' },
    ]);
    assertExactAccountTotals(rows, lines);
  });
});

describe('buildUnpostedDocumentPrintLines (#12382)', () => {
  it('uses international fallback accounts (2000, 1150, 1100, 2200) and "Sales Tax / VAT" memo for Global orgs', () => {
    const purchaseLines = buildUnpostedDocumentPrintLines(
      'purchase',
      [
        {
          debit_account: '6200',
          credit_account: null,
          amount: '1000.25',
          description: 'Annual SaaS license',
          unit: 'seat',
          quantity: '5',
          unit_price: '200.05',
        },
      ],
      '80.02',
      'USD',
      'us_gaap',
      true,
    );
    expect(purchaseLines).toEqual([
      {
        debitAccount: '6200',
        creditAccount: '2000',
        amount: '1000.25',
        currency: 'USD',
        memo: 'Annual SaaS license',
        itemName: 'Annual SaaS license',
        unit: 'seat',
        quantity: '5',
        unitPrice: '200.05',
      },
      {
        debitAccount: '1150',
        creditAccount: '2000',
        amount: '80.02',
        currency: 'USD',
        memo: 'Sales Tax / VAT',
      },
    ]);

    const saleLines = buildUnpostedDocumentPrintLines(
      'sale',
      [
        {
          debit_account: null,
          credit_account: '4000',
          amount: '500.00',
          description: 'Advisory retainer',
          unit: null,
          quantity: null,
          unit_price: null,
        },
      ],
      '100.00',
      'GBP',
      'uk_gaap',
      true,
    );
    expect(saleLines).toEqual([
      {
        debitAccount: '1100',
        creditAccount: '4000',
        amount: '500',
        currency: 'GBP',
        memo: 'Advisory retainer',
        itemName: 'Advisory retainer',
        unit: null,
        quantity: undefined,
        unitPrice: undefined,
      },
      {
        debitAccount: '1100',
        creditAccount: '2200',
        amount: '100',
        currency: 'GBP',
        memo: 'Sales Tax / VAT',
      },
    ]);

    // Negative credit-memo reversal swaps debit & credit accurately.
    const creditMemoLines = buildUnpostedDocumentPrintLines(
      'sale',
      [
        {
          debit_account: null,
          credit_account: '4000',
          amount: '-250.50',
          description: 'Credit note refund',
          unit: null,
          quantity: null,
          unit_price: null,
        },
      ],
      '-25.05',
      'EUR',
      'ifrs_sme',
      true,
    );
    expect(creditMemoLines).toEqual([
      {
        debitAccount: '4000',
        creditAccount: '1100',
        amount: '250.5',
        currency: 'EUR',
        memo: 'Credit note refund',
        itemName: 'Credit note refund',
        unit: null,
        quantity: undefined,
        unitPrice: undefined,
      },
      {
        debitAccount: '2200',
        creditAccount: '1100',
        amount: '25.05',
        currency: 'EUR',
        memo: 'Sales Tax / VAT',
      },
    ]);
  });

  it('preserves 100% of VN TT133/TT99 fallback accounts (131, 331, 1331, 33311) and "Thuế GTGT" memo', () => {
    const vnPurchase = buildUnpostedDocumentPrintLines(
      'purchase',
      [
        {
          debit_account: '6422',
          credit_account: null,
          amount: '1000000',
          description: 'Dịch vụ văn phòng',
          unit: null,
          quantity: null,
          unit_price: null,
        },
      ],
      '100000',
      'VND',
      'tt133',
      false,
    );
    expect(vnPurchase[0]?.creditAccount).toBe('331');
    expect(vnPurchase[1]).toEqual({
      debitAccount: '1331',
      creditAccount: '331',
      amount: '100000',
      currency: 'VND',
      memo: 'Thuế GTGT',
    });

    const vnSale = buildUnpostedDocumentPrintLines(
      'sale',
      [
        {
          debit_account: null,
          credit_account: '5111',
          amount: '2000000',
          description: 'Bán hàng hóa',
          unit: null,
          quantity: null,
          unit_price: null,
        },
      ],
      '200000',
      'VND',
      'tt99',
      false,
    );
    expect(vnSale[0]?.debitAccount).toBe('131');
    expect(vnSale[1]).toEqual({
      debitAccount: '131',
      creditAccount: '33311',
      amount: '200000',
      currency: 'VND',
      memo: 'Thuế GTGT',
    });
  });
});

describe('signatures, partyName, and amountInWords (#12382)', () => {
  const ALL_TEMPLATES: readonly FinanceVoucherPrintPayloadResult['template'][] = ['01-TT', '02-TT', 'UNC', '01-VT', '02-VT'];

  it('emits international English signature blocks with zero Vietnamese labels for Global orgs', () => {
    expect(voucherPrintSignatures('01-TT', true)).toEqual(['Payer', 'Prepared By', 'Cashier', 'Chief Accountant', 'Director']);
    expect(voucherPrintSignatures('02-TT', true)).toEqual(['Payee', 'Prepared By', 'Cashier', 'Chief Accountant', 'Director']);
    expect(voucherPrintSignatures('UNC', true)).toEqual(['Chief Accountant', 'Account Holder', 'Teller', 'Controller', 'Director']);
    expect(voucherPrintSignatures('01-VT', true)).toEqual(['Deliverer', 'Prepared By', 'Warehouse Keeper', 'Chief Accountant', 'Director']);
    expect(voucherPrintSignatures('02-VT', true)).toEqual(['Receiver', 'Prepared By', 'Warehouse Keeper', 'Chief Accountant', 'Director']);

    for (const tpl of ALL_TEMPLATES) {
      const joined = voucherPrintSignatures(tpl, true).join(' | ');
      expect(joined).not.toMatch(/Người|Thủ quỹ|Kế toán trưởng|Giám đốc|Thủ kho|Chủ tài khoản/);
    }
  });

  it('preserves 100% of Vietnam TT133/TT99 signature arrays unchanged', () => {
    expect(voucherPrintSignatures('01-TT', false)).toEqual(['Người nộp tiền', 'Người lập phiếu', 'Thủ quỹ', 'Kế toán trưởng', 'Giám đốc']);
    expect(voucherPrintSignatures('02-TT', false)).toEqual(['Người nhận tiền', 'Người lập phiếu', 'Thủ quỹ', 'Kế toán trưởng', 'Giám đốc']);
    expect(voucherPrintSignatures('UNC', false)).toEqual(['Kế toán trưởng', 'Chủ tài khoản', 'Giao dịch viên', 'Kiểm soát viên', 'Giám đốc']);
    expect(voucherPrintSignatures('01-VT', false)).toEqual(['Người giao hàng', 'Người lập phiếu', 'Thủ kho', 'Kế toán trưởng', 'Giám đốc']);
    expect(voucherPrintSignatures('02-VT', false)).toEqual(['Người nhận hàng', 'Người lập phiếu', 'Thủ kho', 'Kế toán trưởng', 'Giám đốc']);
  });

  it('formats partyName with English person tag for Global orgs and preserves "(Ng: ...)" for VN orgs', () => {
    expect(formatVoucherPrintPartyName('Northwind LLC', 'Jane Doe', true)).toBe('Northwind LLC (Attn: Jane Doe)');
    expect(formatVoucherPrintPartyName('Northwind LLC', null, true)).toBe('Northwind LLC');
    expect(formatVoucherPrintPartyName(null, 'Jane Doe', true)).toBe('Jane Doe');
    expect(formatVoucherPrintPartyName(null, null, true)).toBeNull();

    expect(formatVoucherPrintPartyName('Công ty ABC', 'Nguyễn Văn An', false)).toBe('Công ty ABC (Ng: Nguyễn Văn An)');
  });

  it('emits English currency words for Global orgs and never emits Vietnamese "đồng"', () => {
    expect(formatVoucherPrintAmountInWords('1234.56', 'USD', true)).toBe(
      'One thousand two hundred thirty-four US dollars and fifty-six cents',
    );
    expect(formatVoucherPrintAmountInWords('1.01', 'GBP', true)).toBe('One pound sterling and one penny');
    expect(formatVoucherPrintAmountInWords('100', 'GBP', true)).toBe('One hundred pounds sterling only');
    expect(formatVoucherPrintAmountInWords('50000', 'JPY', true)).toBe('Fifty thousand Japanese yen only');
    expect(formatVoucherPrintAmountInWords('100.50', 'JPY', true)).toBeNull();
    expect(formatVoucherPrintAmountInWords('1.005', 'USD', true)).toBeNull();
    expect(formatVoucherPrintAmountInWords('1.234', 'KWD', true)).toBe('One KWD and 234/1000');
    expect(formatVoucherPrintAmountInWords('1000000', 'VND', true)).toBe('One million VND only');
    // Pure string digits preserve precision past JS MAX_SAFE_INTEGER (2^53 - 1 = 9007199254740991).
    expect(formatVoucherPrintAmountInWords('9007199254740993', 'USD', true)).toContain('three US dollars only');
    expect(formatVoucherPrintAmountInWords('-10', 'USD', true)).toBeNull();

    for (const [amount, currency] of [
      ['1234.56', 'USD'],
      ['500', 'EUR'],
      ['250.50', 'SGD'],
      ['1000000', 'VND'],
    ] as const) {
      expect(formatVoucherPrintAmountInWords(amount, currency, true)).not.toMatch(/đồng/i);
    }

    // Vietnam TT133/TT99 VND unchanged.
    expect(formatVoucherPrintAmountInWords('1500000', 'VND', false)).toBe('Một triệu năm trăm nghìn đồng chẵn');
    expect(formatVoucherPrintAmountInWords('1234.56', 'USD', false)).toBeNull();
  });
});

interface MockDbTables {
  cashVoucher?: Record<string, unknown> | undefined;
  purchaseDocument?: Record<string, unknown> | undefined;
  proposal?: Record<string, unknown> | undefined;
  journalLines?: Array<Record<string, unknown>>;
  purchaseLines?: Array<Record<string, unknown>>;
  regime: AccountingRegime;
}

function makeMockQueryContext(tables: MockDbTables): {
  ctx: QueryContext;
  queries: Array<{ sql: string; parameters: readonly unknown[] }>;
} {
  const ORG_ID = '0190a000-0000-7000-8000-000000000001';
  const queries: Array<{ sql: string; parameters: readonly unknown[] }> = [];
  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push({ sql: compiled.sql, parameters: compiled.parameters });
      const lower = compiled.sql.toLowerCase();
      if (lower.includes('ludy_finance.effective_books')) {
        return { rows: [{ regime: tables.regime, chart_version: '2026.1' }] as R[] };
      }
      if (lower.includes('from "ludy_finance"."cash_voucher"')) {
        return { rows: (tables.cashVoucher ? [tables.cashVoucher] : []) as R[] };
      }
      if (lower.includes('from "ludy_finance"."purchase_document"')) {
        return { rows: (tables.purchaseDocument ? [tables.purchaseDocument] : []) as R[] };
      }
      if (lower.includes('from "ludy_kernel"."proposal"')) {
        return { rows: (tables.proposal ? [tables.proposal] : []) as R[] };
      }
      if (lower.includes('from "ludy_finance"."journal_line"')) {
        return { rows: (tables.journalLines ?? []) as R[] };
      }
      if (lower.includes('from "ludy_finance"."purchase_line"')) {
        return { rows: (tables.purchaseLines ?? []) as R[] };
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

describe('finance.voucher.print_payload handler (#12382)', () => {
  const DOC_ID = '0190a000-0000-7000-8000-000000000010';
  const ENTITY_ID = '0190a000-0000-7000-8000-000000000020';

  it('returns Global posted cash voucher payload with 4-digit pairing, localized stored FX/fee memos, English signatures, Attn tag, and English words (zero VN leaks)', async () => {
    const { ctx, queries } = makeMockQueryContext({
      regime: 'us_gaap',
      cashVoucher: {
        voucher_type: 'cash_receipt',
        number: 7,
        voucher_date: '2026-12-15',
        cash_account: '1000',
        party_id: 'p-1',
        legal_entity_id: ENTITY_ID,
        fx_settlements: [
          {
            voucherLineNo: 1,
            settlementJournalLineNo: 3,
            diffJournalLineNo: 2,
            documentId: '0190a000-0000-7000-8000-000000000077',
            accountCode: '1100',
            invoiceSeries: 'US',
            invoiceNumber: '77',
            currency: 'GBP',
            foreignAmount: '850',
            bookRate: '1.2476',
            settlementRate: '1.2359',
            bookVnd: '1060.50',
            paidVnd: '1050.50',
            fxDiffAccount: '7150',
            fxDiffVnd: '10.00',
          },
        ],
        party_name: 'Acme Retail Inc.',
        party_tax_code: 'US-12-3456789',
        party_address: '100 Main St, Austin, TX',
        person_name: 'Sarah Lin',
        description: 'Customer payment INV-77',
        amount: '1250.50',
        company_name: 'Global Ops LLC',
        is_default_entity: true,
        tenant_address: '500 Market St, San Francisco, CA',
        book_currency: 'USD',
        localization_pack: 'global',
        company_tax_code: 'US-99-0000001',
        entry_id: 'je-1',
        reversed_by_id: null,
      },
      journalLines: [
        { line_no: 1, account_code: '1000', debit: '1250.50', credit: '0', memo: 'Cash receipt' },
        {
          line_no: 2,
          account_code: '7150',
          debit: '10.00',
          credit: '0',
          memo: 'Lỗ chênh lệch tỷ giá HĐ US/77 (GBP 850, tỷ giá 1.2359 vs 1.2476)',
        },
        { line_no: 3, account_code: '1100', debit: '0', credit: '1060.50', memo: 'Collect INV-77' },
        { line_no: 4, account_code: '4000', debit: '0', credit: '200.00', memo: 'Service fee' },
      ],
    });

    const result = await printPayload.handler(ctx, { id: DOC_ID });
    expect(result.template).toBe('01-TT');
    expect(result.partyName).toBe('Acme Retail Inc. (Attn: Sarah Lin)');
    expect(result.currency).toBe('USD');
    expect(result.amountInWords).toBe('One thousand two hundred fifty US dollars and fifty cents');
    expect(result.signatures).toEqual(['Payer', 'Prepared By', 'Cashier', 'Chief Accountant', 'Director']);
    expect(result.lines).toEqual([
      { debitAccount: '1000', creditAccount: '1100', amount: '1050.5', currency: 'USD', memo: 'Collect INV-77' },
      { debitAccount: '1000', creditAccount: '4000', amount: '200', currency: 'USD', memo: 'Service fee' },
      {
        debitAccount: '7150',
        creditAccount: '1100',
        amount: '10',
        currency: 'USD',
        memo: 'Foreign exchange loss Inv US/77 (GBP 850, rate 1.2359 vs 1.2476)',
      },
    ]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toMatch(/Người|Kế toán trưởng|Thủ quỹ|Giám đốc|Thuế GTGT|Lỗ chênh lệch|Lãi chênh lệch|Phí ngân hàng|đồng|\(Ng:/i);
    expect(queries.length).toBe(3);
    expect(queries.every((q) => q.parameters.includes(ctx.orgId))).toBe(true);

    // Posted Global bank voucher with stored generated VN bank fee memo is also localized at print time.
    const { ctx: postedFeeCtx } = makeMockQueryContext({
      regime: 'us_gaap',
      cashVoucher: {
        voucher_type: 'bank_credit',
        number: 8,
        voucher_date: '2026-12-16',
        cash_account: '1010',
        party_id: 'p-1',
        legal_entity_id: ENTITY_ID,
        fx_settlements: null,
        party_name: 'Acme Retail Inc.',
        party_tax_code: 'US-12-3456789',
        party_address: '100 Main St, Austin, TX',
        person_name: null,
        description: 'Net card payout',
        amount: '970.00',
        company_name: 'Global Ops LLC',
        is_default_entity: true,
        tenant_address: '500 Market St, San Francisco, CA',
        book_currency: 'USD',
        localization_pack: 'global',
        company_tax_code: 'US-99-0000001',
        entry_id: 'je-2',
        reversed_by_id: null,
      },
      journalLines: [
        { line_no: 1, account_code: '1010', debit: '970.00', credit: '0', memo: 'Net card payout' },
        { line_no: 2, account_code: '6300', debit: '30.00', credit: '0', memo: 'Phí ngân hàng / cổng thanh toán' },
        { line_no: 3, account_code: '1100', debit: '0', credit: '1000.00', memo: 'Settle INV-88' },
      ],
    });
    const postedFeeResult = await printPayload.handler(postedFeeCtx, { id: DOC_ID });
    expect(postedFeeResult.lines).toEqual([
      { debitAccount: '1010', creditAccount: '1100', amount: '970', currency: 'USD', memo: 'Settle INV-88' },
      { debitAccount: '6300', creditAccount: '1100', amount: '30', currency: 'USD', memo: 'Bank / payment gateway fee' },
    ]);
    expect(JSON.stringify(postedFeeResult)).not.toMatch(/Phí ngân hàng|đồng/i);
  });

  it('returns Global unposted purchase document fallback with 2000/1150, "Sales Tax / VAT", and English warehouse signatures', async () => {
    const { ctx } = makeMockQueryContext({
      regime: 'uk_gaap',
      purchaseDocument: {
        direction: 'purchase',
        invoice_series: 'INV-',
        invoice_number: '2026-88',
        invoice_date: '2026-12-18',
        legal_entity_id: ENTITY_ID,
        total: '1200.00',
        vat_amount: '200.00',
        party_name: 'Thames Supplies Ltd',
        party_tax_code: 'GB123456789',
        party_address: 'London EC1A',
        company_name: 'Britannia Co Ltd',
        is_default_entity: true,
        tenant_address: 'Manchester M1',
        book_currency: 'GBP',
        localization_pack: 'global',
        company_tax_code: 'GB999999999',
        entry_id: null,
        reversed_by_id: null,
        voided_id: null,
      },
      purchaseLines: [
        {
          debit_account: '1200',
          credit_account: null,
          amount: '1000.00',
          description: 'Inventory lot A',
          unit: 'box',
          quantity: '10',
          unit_price: '100.00',
        },
      ],
    });

    const result = await printPayload.handler(ctx, { id: DOC_ID });
    expect(result.template).toBe('01-VT');
    expect(result.draftWatermark).toBe(true);
    expect(result.watermarkKind).toBe('draft');
    expect(result.amountInWords).toBe('One thousand two hundred pounds sterling only');
    expect(result.signatures).toEqual(['Deliverer', 'Prepared By', 'Warehouse Keeper', 'Chief Accountant', 'Director']);
    expect(result.lines).toEqual([
      {
        debitAccount: '1200',
        creditAccount: '2000',
        amount: '1000',
        currency: 'GBP',
        memo: 'Inventory lot A',
        itemName: 'Inventory lot A',
        unit: 'box',
        quantity: '10',
        unitPrice: '100.00',
      },
      {
        debitAccount: '1150',
        creditAccount: '2000',
        amount: '200',
        currency: 'GBP',
        memo: 'Sales Tax / VAT',
      },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/Thuế GTGT|Thủ kho|Kế toán trưởng|đồng|1331|331/i);
  });

  it('returns Global pending cash voucher proposals with localized FX gain/loss and bank fee memos, English signatures, and Attn tag', async () => {
    const { ctx: fxGainCtx } = makeMockQueryContext({
      regime: 'us_gaap',
      proposal: {
        kind: 'finance.cash_voucher',
        status: 'pending',
        legal_entity_id: ENTITY_ID,
        company_name: 'Global Ops LLC',
        is_default_entity: true,
        tenant_address: '500 Market St',
        book_currency: 'USD',
        localization_pack: 'global',
        company_tax_code: 'US-99-0000001',
        payload: {
          type: 'bank_debit',
          date: '2026-12-20',
          cashAccount: '1010',
          party: { id: 'p-2', name: 'Euro Vendor GmbH' },
          personName: 'Lukas Weber',
          description: 'Settle EUR invoice',
          total: '950.00',
          lines: [
            {
              account: '2000',
              amount: '950.00',
              memo: 'Pay EUR-42',
              fxSettlement: {
                documentId: '0190a000-0000-7000-8000-000000000033',
                invoiceSeries: 'EUR',
                invoiceNumber: '42',
                currency: 'EUR',
                foreignAmount: '900',
                bookRate: '1.10',
                settlementRate: '1.0556',
                bookVnd: '990.00',
                paidVnd: '950.00',
                fxDiffVnd: '40.00',
                fxDiffAccount: '7050',
              },
            },
          ],
        },
      },
    });

    const fxGainResult = await printPayload.handler(fxGainCtx, { id: DOC_ID });
    expect(fxGainResult.template).toBe('UNC');
    expect(fxGainResult.partyName).toBe('Euro Vendor GmbH (Attn: Lukas Weber)');
    expect(fxGainResult.amountInWords).toBe('Nine hundred fifty US dollars only');
    expect(fxGainResult.signatures).toEqual(['Chief Accountant', 'Account Holder', 'Teller', 'Controller', 'Director']);
    expect(fxGainResult.lines).toEqual([
      { debitAccount: '2000', creditAccount: '1010', amount: '950', currency: 'USD', memo: 'Pay EUR-42' },
      {
        debitAccount: '2000',
        creditAccount: '7050',
        amount: '40',
        currency: 'USD',
        memo: 'Foreign exchange gain Inv EUR/42 (EUR 900, rate 1.0556 vs 1.10)',
      },
    ]);
    expect(JSON.stringify(fxGainResult)).not.toMatch(/Lãi chênh lệch|Phí ngân hàng|Kế toán trưởng|đồng|\(Ng:/i);

    const { ctx: fxLossCtx } = makeMockQueryContext({
      regime: 'ifrs_sme',
      proposal: {
        kind: 'finance.cash_voucher',
        status: 'pending',
        legal_entity_id: ENTITY_ID,
        company_name: 'Global Ops LLC',
        is_default_entity: true,
        tenant_address: '500 Market St',
        book_currency: 'USD',
        localization_pack: 'global',
        company_tax_code: 'US-99-0000001',
        payload: {
          type: 'bank_credit',
          date: '2026-12-20',
          cashAccount: '1010',
          party: { id: 'p-3', name: 'UK Client Ltd' },
          personName: null,
          description: 'Collect GBP invoice',
          total: '960.00',
          lines: [
            {
              account: '1100',
              amount: '960.00',
              memo: 'Collect GBP-19',
              fxSettlement: {
                documentId: '0190a000-0000-7000-8000-000000000034',
                invoiceSeries: '',
                invoiceNumber: 'GBP-19',
                currency: 'GBP',
                foreignAmount: '800',
                bookRate: '1.25',
                settlementRate: '1.20',
                bookVnd: '1000.00',
                paidVnd: '960.00',
                fxDiffVnd: '40.00',
                fxDiffAccount: '7150',
              },
            },
          ],
        },
      },
    });
    const fxLossResult = await printPayload.handler(fxLossCtx, { id: DOC_ID });
    expect(fxLossResult.lines).toEqual([
      { debitAccount: '1010', creditAccount: '1100', amount: '960', currency: 'USD', memo: 'Collect GBP-19' },
      {
        debitAccount: '7150',
        creditAccount: '1100',
        amount: '40',
        currency: 'USD',
        memo: 'Foreign exchange loss Inv GBP-19 (GBP 800, rate 1.20 vs 1.25)',
      },
    ]);

    const { ctx: feeCtx } = makeMockQueryContext({
      regime: 'us_gaap',
      proposal: {
        kind: 'finance.cash_voucher',
        status: 'pending',
        legal_entity_id: ENTITY_ID,
        company_name: 'Global Ops LLC',
        is_default_entity: true,
        tenant_address: '500 Market St',
        book_currency: 'USD',
        localization_pack: 'global',
        company_tax_code: 'US-99-0000001',
        payload: {
          type: 'bank_credit',
          date: '2026-12-21',
          cashAccount: '1010',
          party: { id: 'p-4', name: 'Stripe Customer' },
          personName: null,
          description: 'Net card payout',
          total: '970.00',
          feeSettlement: {
            documentId: '0190a000-0000-7000-8000-000000000035',
            feeAccount: '6300',
            feeAmount: '30.00',
            invoiceOpenAmount: '1000.00',
          },
          lines: [{ account: '1100', amount: '970.00', memo: 'Settle INV-99' }],
        },
      },
    });
    const feeResult = await printPayload.handler(feeCtx, { id: DOC_ID });
    expect(feeResult.lines).toEqual([
      { debitAccount: '1010', creditAccount: '1100', amount: '970', currency: 'USD', memo: 'Settle INV-99' },
      { debitAccount: '6300', creditAccount: '1100', amount: '30', currency: 'USD', memo: 'Bank / payment gateway fee' },
    ]);
    expect(JSON.stringify(feeResult)).not.toMatch(/Phí ngân hàng|đồng/i);
  });

  it('preserves 100% Vietnam TT133 cash voucher payload unchanged', async () => {
    const { ctx } = makeMockQueryContext({
      regime: 'tt133',
      cashVoucher: {
        voucher_type: 'cash_payment',
        number: 3,
        voucher_date: '2026-12-15',
        cash_account: '1111',
        party_id: 'p-vn',
        legal_entity_id: ENTITY_ID,
        fx_settlements: null,
        party_name: 'Công ty TNHH Hoa Mai',
        party_tax_code: '0109999999',
        party_address: 'Hà Nội',
        person_name: 'Nguyễn Văn An',
        description: 'Chi trả tiền hàng',
        amount: '1500000',
        company_name: 'Cửa hàng Hoa Mai',
        is_default_entity: true,
        tenant_address: 'Hà Nội',
        book_currency: 'VND',
        localization_pack: 'vn',
        company_tax_code: '0109999999',
        entry_id: 'je-vn',
        reversed_by_id: null,
      },
      journalLines: [
        { line_no: 1, account_code: '331', debit: '1500000', credit: '0', memo: 'Trả nợ NCC' },
        { line_no: 2, account_code: '1111', debit: '0', credit: '1500000', memo: 'Chi tiền mặt' },
      ],
    });

    const result = await printPayload.handler(ctx, { id: DOC_ID });
    expect(result.template).toBe('02-TT');
    expect(result.partyName).toBe('Công ty TNHH Hoa Mai (Ng: Nguyễn Văn An)');
    expect(result.amountInWords).toBe('Một triệu năm trăm nghìn đồng chẵn');
    expect(result.signatures).toEqual(['Người nhận tiền', 'Người lập phiếu', 'Thủ quỹ', 'Kế toán trưởng', 'Giám đốc']);
    expect(result.lines).toEqual([
      { debitAccount: '331', creditAccount: '1111', amount: '1500000', currency: 'VND', memo: 'Trả nợ NCC' },
    ]);
  });
});

describe('Source guardrails (#12382)', () => {
  it('enforces SPDX header and zero em dashes or coworker chat strings in voucher-print server files', () => {
    const files = [
      resolve(import.meta.dirname, '../src/voucher-print.ts'),
      resolve(import.meta.dirname, './voucher-print-global.test.ts'),
    ];
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), file).toBe(true);
      expect(src, file).not.toMatch(/\u2014|Hỏi\s+(Ly|Uy|Dy|My|Ty)|Ask\s+(Ly|Uy|Dy|My|Ty)/i);
    }
  });
});
