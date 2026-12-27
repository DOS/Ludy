// SPDX-License-Identifier: AGPL-3.0-only
// Global .xlsx ledger workbook parity tests (issue #12346):
// verifies Global orgs (localizationPack === 'global') emit clean English international sheet names,
// headers, chrome, signature footers, and regime AR/AP labels (1100 / 2000) with zero Vietnamese text
// or hardcoded TK 131 / TK 331 strings, while Vietnam TT133/TT99 workbooks stay 100% unchanged.
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import {
  BOOK_SIGNATURE_DATE_LINE,
  BOOK_SIGNATURE_HINTS,
  BOOK_SIGNATURE_ROLES,
  accountLedger,
  buildLedgerWorkbook,
  ledgerPeriod,
  partyLedger,
  trialBalance,
  type BookExportUnit,
  type ChartAccount,
  type LedgerBook,
  type OpeningBalance,
  type PeriodLine,
} from '../src/index.ts';
import { expectExcelSheetNames } from './sheet-names.ts';

const GLOBAL_CHART: ChartAccount[] = [
  { code: '1010', name: 'Cash in Bank', parentCode: null },
  { code: '1100', name: 'Accounts Receivable', parentCode: null },
  { code: '2000', name: 'Accounts Payable', parentCode: null },
  { code: '4000', name: 'Operating Revenue', parentCode: null },
  { code: '6100', name: 'Operating Expenses', parentCode: null },
];

const VN_CHART: ChartAccount[] = [
  { code: '111', name: 'Tiền mặt', parentCode: null },
  { code: '131', name: 'Phải thu của khách hàng', parentCode: null },
  { code: '331', name: 'Phải trả cho người bán', parentCode: null },
  { code: '642', name: 'Chi phí quản lý kinh doanh', parentCode: null },
];

const CUSTOMER = '00000000-0000-7000-8000-000000000101';
const VENDOR = '00000000-0000-7000-8000-000000000102';

function buildGlobalBook(options?: {
  opening?: OpeningBalance[];
  lines?: PeriodLine[];
  customerName?: string;
  vendorName?: string;
  unit?: BookExportUnit;
  omitCodes?: boolean;
}): LedgerBook {
  const opening = options?.opening ?? [
    { accountCode: '1010', partyId: null, debit: '10000.00', credit: '0' },
    { accountCode: '2000', partyId: VENDOR, debit: '0', credit: '10000.00' },
  ];
  const lines = options?.lines ?? [
    {
      entryId: 'e1',
      entryDate: '2026-09-10',
      reference: 'INV-1001',
      description: 'Consulting services',
      reversal: false,
      lineNo: 1,
      accountCode: '1100',
      partyId: CUSTOMER,
      debit: '2500.75',
      credit: '0',
    },
    {
      entryId: 'e1',
      entryDate: '2026-09-10',
      reference: 'INV-1001',
      description: 'Consulting services',
      reversal: false,
      lineNo: 2,
      accountCode: '4000',
      partyId: null,
      debit: '0',
      credit: '2500.75',
    },
    {
      entryId: 'e2',
      entryDate: '2026-09-15',
      reference: 'BILL-204',
      description: 'Cloud hosting',
      reversal: false,
      lineNo: 1,
      accountCode: '6100',
      partyId: null,
      debit: '1250.50',
      credit: '0',
    },
    {
      entryId: 'e2',
      entryDate: '2026-09-15',
      reference: 'BILL-204',
      description: 'Cloud hosting',
      reversal: false,
      lineNo: 2,
      accountCode: '2000',
      partyId: VENDOR,
      debit: '0',
      credit: '1250.50',
    },
  ];
  const parties = new Map([
    [CUSTOMER, { name: options?.customerName ?? 'Northwind Trading LLC', taxCode: 'US-94-1234567' }],
    [VENDOR, { name: options?.vendorName ?? 'Acme Cloud Inc', taxCode: 'US-12-7654321' }],
  ]);
  const tb = trialBalance(GLOBAL_CHART, opening, lines, ['1100', '2000']);
  const period = ledgerPeriod('2026-09');
  const ledgers = tb.rows
    .filter((r) => r.level === 0)
    .map((r) => {
      const ledger = accountLedger(GLOBAL_CHART, opening, lines, r.accountCode);
      return {
        period,
        ...ledger,
        lines: ledger.lines.map(({ partyId, ...l }) => ({
          ...l,
          partyName: partyId ? (parties.get(partyId)?.name ?? null) : null,
        })),
      };
    });
  return {
    period,
    trialBalance: tb,
    receivables: partyLedger(GLOBAL_CHART, opening, lines, '1100', parties, 'receivable'),
    payables: partyLedger(GLOBAL_CHART, opening, lines, '2000', parties, 'payable'),
    ledgers,
    lines: lines.length,
    localizationPack: 'global',
    ...(options?.omitCodes ? {} : { receivableCode: '1100', payableCode: '2000' }),
    ...(options?.unit ? { unit: options.unit } : {}),
  };
}

function buildVnBook(): LedgerBook {
  const opening: OpeningBalance[] = [
    { accountCode: '111', partyId: null, debit: '5000000', credit: '0' },
    { accountCode: '331', partyId: VENDOR, debit: '0', credit: '5000000' },
  ];
  const lines: PeriodLine[] = [
    {
      entryId: 'vn1',
      entryDate: '2026-09-12',
      reference: 'HD-001',
      description: 'Chi phí văn phòng',
      reversal: false,
      lineNo: 1,
      accountCode: '642',
      partyId: null,
      debit: '1000000',
      credit: '0',
    },
    {
      entryId: 'vn1',
      entryDate: '2026-09-12',
      reference: 'HD-001',
      description: 'Chi phí văn phòng',
      reversal: false,
      lineNo: 2,
      accountCode: '331',
      partyId: VENDOR,
      debit: '0',
      credit: '1000000',
    },
  ];
  const parties = new Map([[VENDOR, { name: 'Công ty TNHH Minh Anh', taxCode: '0101234564' }]]);
  const tb = trialBalance(VN_CHART, opening, lines);
  const period = ledgerPeriod('2026-09');
  const ledgers = tb.rows
    .filter((r) => r.level === 0)
    .map((r) => {
      const ledger = accountLedger(VN_CHART, opening, lines, r.accountCode);
      return {
        period,
        ...ledger,
        lines: ledger.lines.map(({ partyId, ...l }) => ({
          ...l,
          partyName: partyId ? (parties.get(partyId)?.name ?? null) : null,
        })),
      };
    });
  return {
    period,
    trialBalance: tb,
    receivables: partyLedger(VN_CHART, opening, lines, '131', parties, 'receivable'),
    payables: partyLedger(VN_CHART, opening, lines, '331', parties, 'payable'),
    ledgers,
    lines: lines.length,
    localizationPack: 'vn',
    receivableCode: '131',
    payableCode: '331',
  };
}

async function readBack(book: LedgerBook, orgName = 'global-co', unit?: BookExportUnit): Promise<ExcelJS.Workbook> {
  const bytes = await buildLedgerWorkbook(book, orgName, 'Ludy', unit);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  return workbook;
}

const rowsOf = (sheet: ExcelJS.Worksheet | undefined) =>
  (sheet?.getRows(1, sheet.rowCount) ?? []).map((row) => (row.values as unknown[]).slice(1));

function allTextCells(workbook: ExcelJS.Workbook): string[] {
  const out: string[] = [];
  for (const sheet of workbook.worksheets) {
    for (const row of rowsOf(sheet)) {
      for (const cell of row) {
        if (typeof cell === 'string') out.push(cell);
      }
    }
  }
  return out;
}

describe('buildLedgerWorkbook Global parity (#12346)', () => {
  it('emits clean English international sheets, headers, chrome, footers, and 1100/2000 labels for Global orgs', async () => {
    const unit: BookExportUnit = {
      name: 'Global Operations LLC',
      taxCode: 'EIN-99-1234567',
      address: '500 Market St, San Francisco, CA',
    };
    const workbook = await readBack(buildGlobalBook({ unit }), 'global-co');

    expect(workbook.worksheets.map((s) => s.name)).toEqual([
      'Trial Balance',
      'General Ledger',
      'Accounts Receivable',
      'Accounts Payable',
    ]);
    expectExcelSheetNames(workbook);
    expect(workbook.title).toBe('Ledgers 2026-09 global-co');

    // Zero Vietnamese sheet names, labels, or hardcoded TK 131 / TK 331 strings anywhere in the workbook.
    const texts = allTextCells(workbook);
    const forbiddenPatterns = [
      /Cân đối phát sinh/i,
      /Sổ cái/i,
      /Phải thu/i,
      /Phải trả/i,
      /TK\s*131/i,
      /TK\s*331/i,
      /Đơn vị:/i,
      /Kỳ báo cáo:/i,
      /Tổng cộng/i,
      /Số âm:/i,
      /Người lập biểu/i,
      /Kế toán trưởng/i,
      /Chưa gắn đối tượng/i,
      /Tài khoản\s+\d+/i,
    ];
    for (const text of texts) {
      for (const pattern of forbiddenPatterns) {
        expect(text, `Global workbook must not contain ${pattern}`).not.toMatch(pattern);
      }
    }

    const tbSheet = workbook.getWorksheet('Trial Balance');
    const tbRows = rowsOf(tbSheet);
    expect(tbRows.slice(0, 6)).toEqual([
      ['Entity: Global Operations LLC'],
      ['Tax ID: EIN-99-1234567'],
      ['Address: 500 Market St, San Francisco, CA'],
      ['Trial Balance'],
      ['Reporting Period: 2026-09 (2026-09-01 to 2026-09-30)'],
      [
        'Account Code',
        'Account Name',
        'Opening Debit',
        'Opening Credit',
        'Period Debit',
        'Period Credit',
        'Closing Debit',
        'Closing Credit',
      ],
    ]);
    expect(tbSheet?.views[0]).toMatchObject({ state: 'frozen', ySplit: 6 });
    expect(tbRows.find((r) => r[1] === 'Total')).toEqual([
      undefined,
      'Total',
      10000,
      10000,
      3751.25,
      3751.25,
      13751.25,
      13751.25,
    ]);
    expect(tbRows.at(-2)).toContain('Prepared by');
    expect(tbRows.at(-2)).toContain('Chief Accountant');
    expect(tbRows.at(-2)).toContain('Authorized Signatory');

    const glRows = rowsOf(workbook.getWorksheet('General Ledger'));
    expect(glRows.slice(3, 6)).toEqual([
      ['General Ledger'],
      ['Reporting Period: 2026-09 (2026-09-01 to 2026-09-30)'],
      [
        'Posting Date',
        'Document',
        'Description',
        'Account',
        'Counter Account',
        'Party',
        'Debit',
        'Credit',
        'Debit Balance',
        'Credit Balance',
      ],
    ]);
    const arAccountIdx = glRows.findIndex((r) => r[2] === 'Account 1100: Accounts Receivable');
    expect(arAccountIdx).toBeGreaterThan(-1);
    expect(glRows.slice(arAccountIdx, arAccountIdx + 5)).toEqual([
      [undefined, undefined, 'Account 1100: Accounts Receivable'],
      [undefined, undefined, 'Opening balance'],
      ['2026-09-10', 'INV-1001', 'Consulting services', '1100', '4000', 'Northwind Trading LLC', 2500.75, undefined, 2500.75],
      [undefined, undefined, 'Period total', undefined, undefined, undefined, 2500.75, 0],
      [undefined, undefined, 'Closing balance', undefined, undefined, undefined, undefined, undefined, 2500.75],
    ]);

    const arRows = rowsOf(workbook.getWorksheet('Accounts Receivable'));
    expect(arRows.slice(3, 9)).toEqual([
      ['Accounts Receivable (1100)'],
      ['Reporting Period: 2026-09 (2026-09-01 to 2026-09-30)'],
      ['Tax ID', 'Customer', 'Opening Balance', 'Increase', 'Decrease', 'Closing Balance'],
      ['US-94-1234567', 'Northwind Trading LLC', 0, 2500.75, 0, 2500.75],
      [undefined, 'Total', 0, 2500.75, 0, 2500.75],
      [undefined, 'Negative: customer advance / credit'],
    ]);

    const apRows = rowsOf(workbook.getWorksheet('Accounts Payable'));
    expect(apRows.slice(3, 9)).toEqual([
      ['Accounts Payable (2000)'],
      ['Reporting Period: 2026-09 (2026-09-01 to 2026-09-30)'],
      ['Tax ID', 'Vendor', 'Opening Balance', 'Increase', 'Decrease', 'Closing Balance'],
      ['US-12-7654321', 'Acme Cloud Inc', 10000, 1250.5, 0, 11250.5],
      [undefined, 'Total', 10000, 1250.5, 0, 11250.5],
      [undefined, 'Negative: vendor advance / credit'],
    ]);
  });

  it('derives 1100/2000 from partyLedgers when receivableCode/payableCode are omitted on a Global book and preserves precision and formula safety', async () => {
    const bigAmount = '1234567890123456.75';
    const workbook = await readBack(
      buildGlobalBook({
        omitCodes: true,
        customerName: '=HYPERLINK("https://evil.example","Click")',
        vendorName: '+cmd|" /C calc"!A0',
        opening: [],
        lines: [
          {
            entryId: 'big1',
            entryDate: '2026-09-20',
            reference: 'INV-BIG',
            description: '@SUM(1,2)',
            reversal: false,
            lineNo: 1,
            accountCode: '1100',
            partyId: CUSTOMER,
            debit: bigAmount,
            credit: '0',
          },
          {
            entryId: 'big1',
            entryDate: '2026-09-20',
            reference: 'INV-BIG',
            description: '@SUM(1,2)',
            reversal: false,
            lineNo: 2,
            accountCode: '4000',
            partyId: null,
            debit: '0',
            credit: bigAmount,
          },
          {
            entryId: 'noparty',
            entryDate: '2026-09-21',
            reference: 'BILL-NP',
            description: 'Unassigned vendor bill',
            reversal: false,
            lineNo: 1,
            accountCode: '6100',
            partyId: null,
            debit: '50.25',
            credit: '0',
          },
          {
            entryId: 'noparty',
            entryDate: '2026-09-21',
            reference: 'BILL-NP',
            description: 'Unassigned vendor bill',
            reversal: false,
            lineNo: 2,
            accountCode: '2000',
            partyId: null,
            debit: '0',
            credit: '50.25',
          },
        ],
      }),
    );

    const arSheet = workbook.getWorksheet('Accounts Receivable');
    expect(rowsOf(arSheet)[1]).toEqual(['Accounts Receivable (1100)']);
    const formulaCell = arSheet?.getRow(5).getCell(2);
    expect(formulaCell?.value).toBe('=HYPERLINK("https://evil.example","Click")');
    expect(formulaCell?.type).toBe(ExcelJS.ValueType.String);
    expect(formulaCell?.numFmt).toBe('@');

    // Beyond 15 significant digits stays exact as text with '@' format.
    const bigCell = arSheet?.getRow(5).getCell(4);
    expect(bigCell?.value).toBe(bigAmount);
    expect(bigCell?.numFmt).toBe('@');

    // Unassigned party renders English "No party", never Vietnamese.
    const apRows = rowsOf(workbook.getWorksheet('Accounts Payable'));
    expect(apRows[1]).toEqual(['Accounts Payable (2000)']);
    expect(apRows[4]?.[1]).toBe('No party');
  });

  it('keeps Vietnam TT133/TT99 ledger workbooks 100% unchanged', async () => {
    const workbook = await readBack(buildVnBook(), 'vn-demo');
    expect(workbook.worksheets.map((s) => s.name)).toEqual([
      'Cân đối phát sinh',
      'Sổ cái',
      'Phải thu',
      'Phải trả',
    ]);
    expect(workbook.title).toBe('Sổ sách 2026-09 vn-demo');
    expect(rowsOf(workbook.getWorksheet('Phải thu'))[1]).toEqual(['Công nợ phải thu khách hàng (TK 131)']);
    expect(rowsOf(workbook.getWorksheet('Phải trả'))[1]).toEqual(['Công nợ phải trả người bán (TK 331)']);
    const tbRows = rowsOf(workbook.getWorksheet('Cân đối phát sinh'));
    expect(tbRows[0]).toEqual(['Đơn vị: vn-demo']);
    expect(tbRows.at(-3)).toContain(BOOK_SIGNATURE_DATE_LINE);
    expect(tbRows.at(-2)).toContain(BOOK_SIGNATURE_ROLES[0]);
    expect(tbRows.at(-1)).toContain(BOOK_SIGNATURE_HINTS[0]);
  });
});
