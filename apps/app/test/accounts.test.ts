// The chart of accounts on screen (#319, #12112): what pickers offer, where a sub-account may go, the settings list,
// account class classification across VN and Global charts, diacritic-insensitive filtering, and formula-safe CSV export.
import { describe, expect, it } from 'vitest';
import {
  accountLabel,
  buildChartOfAccountsCsv,
  CHART_OF_ACCOUNTS_CSV_UTF8_BOM,
  chartOfAccountsCsvFilename,
  classifyAccountClass,
  countChartOfAccountsByFilter,
  detectChartStyle,
  escapeChartCsvCell,
  filterChartOfAccounts,
  foldAccountSearchText,
  parentChoices,
  pickableAccounts,
  subAccounts,
  type ChartAccount,
} from '../src/lib/accounts.ts';

const tt133 = (code: string, name: string, parentCode: string | null = null): ChartAccount => ({
  code,
  name,
  parentCode,
  // Real backend sets rootCode = code for every standard TT133/TT99 account (modules/finance/src/accounts.ts).
  rootCode: code,
  active: true,
  custom: false,
});
const own = (code: string, parentCode: string, rootCode: string, active = true, name = `TK ${code}`): ChartAccount => ({
  code,
  name,
  parentCode,
  rootCode,
  active,
  custom: true,
});
const globalStd = (code: string, name: string): ChartAccount => ({
  code,
  name,
  parentCode: null,
  rootCode: code,
  active: true,
  custom: false,
});

const CHART: ChartAccount[] = [
  tt133('112', 'Tiền gửi ngân hàng'),
  own('1121', '112', '112'),
  own('1121.ACB', '1121', '112', false),
  own('1121.VCB', '1121', '112'),
  tt133('6422', 'Chi phí quản lý doanh nghiệp', '642'),
];

const VN_FULL_CHART: ChartAccount[] = [
  tt133('111', 'Tiền mặt'),
  tt133('112', 'Tiền gửi ngân hàng'),
  own('1121.VCB', '112', '112', true, 'Ngân hàng Vietcombank'),
  own('1121.ACB', '112', '112', false, 'Ngân hàng ACB đã đóng'),
  tt133('211', 'Tài sản cố định hữu hình'),
  tt133('331', 'Phải trả cho người bán'),
  tt133('411', 'Vốn đầu tư của chủ sở hữu'),
  tt133('511', 'Doanh thu bán hàng và cung cấp dịch vụ'),
  tt133('642', 'Chi phí quản lý kinh doanh'),
  tt133('6422', 'Chi phí quản lý doanh nghiệp', '642'),
  tt133('711', 'Thu nhập khác'),
  tt133('811', 'Chi phí khác'),
  tt133('911', 'Xác định kết quả kinh doanh'),
];

const GLOBAL_FULL_CHART: ChartAccount[] = [
  globalStd('1000', 'Cash on Hand'),
  globalStd('1010', 'Cash in Bank'),
  own('1010.USD', '1010', '1010', true, 'USD Operating Bank'),
  own('1010.OLD', '1010', '1010', false, 'Closed Bank Account'),
  globalStd('2000', 'Accounts Payable'),
  globalStd('3000', 'Common Stock and Paid-In Capital'),
  globalStd('4000', 'Operating Revenue'),
  globalStd('5000', 'Cost of Goods Sold'),
  globalStd('6200', 'General and Administrative Expenses'),
  globalStd('7000', 'Interest and Finance Income'),
  globalStd('7100', 'Interest and Finance Expense'),
  globalStd('8000', 'Income Tax Expense'),
  globalStd('8900', 'Income Summary'),
];

describe('chart of accounts on screen', () => {
  it('offers accounts in use, and keeps a deactivated one the line or vendor already has', () => {
    expect(pickableAccounts(CHART).map((a) => a.code)).toEqual(['112', '1121', '1121.VCB', '6422']);
    expect(pickableAccounts(CHART, '1121.ACB').map((a) => a.code)).toEqual(['112', '1121', '1121.ACB', '1121.VCB', '6422']);
    // A code the chart does not know yet (the list is still loading) still shows.
    expect(pickableAccounts([], '6422').map((a) => accountLabel(a))).toEqual(['6422']);
  });

  it('offers revenue accounts on a sale line and every other account on a purchase line (#430)', () => {
    const chart = [...CHART, tt133('511', 'Doanh thu bán hàng và cung cấp dịch vụ'), own('5113', '511', '511'), tt133('711', 'Thu nhập khác'), tt133('3387', 'Doanh thu chưa thực hiện')];
    expect(pickableAccounts(chart, '511', 'sale').map((a) => a.code)).toEqual(['511', '5113', '711', '3387']);
    expect(pickableAccounts(chart, '6422', 'purchase').map((a) => a.code)).toEqual(['112', '1121', '1121.VCB', '6422']);
    // The line's own account stays, even when it does not fit, so the picker shows what the proposal holds.
    expect(pickableAccounts(chart, '6422', 'sale').map((a) => a.code)).toEqual(['6422', '511', '5113', '711', '3387']);
  });

  it('puts sub-accounts only under accounts in use without a tag', () => {
    expect(parentChoices(CHART).map((a) => a.code)).toEqual(['112', '1121', '6422']);
  });

  it('lists the org sub-accounts, inactive ones included', () => {
    expect(subAccounts(CHART).map((a) => a.code)).toEqual(['1121', '1121.ACB', '1121.VCB']);
    expect(accountLabel(CHART[0] as ChartAccount)).toBe('112 · Tiền gửi ngân hàng');
  });
});

describe('chart of accounts browser classification, filtering, and CSV export (#12112)', () => {
  it('classifies Vietnam (TT133/TT99 root digits 1-9) and Global (1xxx-8xxx) accounts accurately', () => {
    expect(detectChartStyle(VN_FULL_CHART)).toBe('vn');
    expect(detectChartStyle(GLOBAL_FULL_CHART)).toBe('global');

    // VN classification (by code or ChartAccount)
    expect(classifyAccountClass('111', 'vn')).toBe('asset');
    expect(classifyAccountClass('211', 'vn')).toBe('asset');
    expect(classifyAccountClass('331', 'vn')).toBe('liability');
    expect(classifyAccountClass('411', 'vn')).toBe('equity');
    expect(classifyAccountClass('511', 'vn')).toBe('revenue');
    expect(classifyAccountClass('6422', 'vn')).toBe('expense');
    expect(classifyAccountClass('711', 'vn')).toBe('revenue');
    expect(classifyAccountClass('811', 'vn')).toBe('expense');
    expect(classifyAccountClass('911', 'vn')).toBe('equity');
    expect(classifyAccountClass('1121.VCB', 'vn')).toBe('asset');

    // Backend-accurate 4-digit VN level-2 standard accounts (rootCode === code) and sub-accounts without explicit style
    const vnLevel2Only: ChartAccount[] = [
      tt133('2111', 'Nhà cửa, vật kiến trúc', '211'),
      tt133('3331', 'Thuế giá trị gia tăng phải nộp', '333'),
      own('3331.VAT', '3331', '3331', true, 'Thuế GTGT đầu ra'),
      tt133('4211', 'Lợi nhuận sau thuế chưa phân phối năm trước', '421'),
      tt133('5111', 'Doanh thu bán hàng hóa', '511'),
      own('5111.ONLINE', '5111', '5111', true, 'Doanh thu sàn TMĐT'),
    ];
    expect(detectChartStyle(vnLevel2Only)).toBe('vn');
    expect(classifyAccountClass(vnLevel2Only[0]!)).toBe('asset');
    expect(classifyAccountClass(vnLevel2Only[1]!)).toBe('liability');
    expect(classifyAccountClass(vnLevel2Only[2]!)).toBe('liability');
    expect(classifyAccountClass(vnLevel2Only[3]!)).toBe('equity');
    expect(classifyAccountClass(vnLevel2Only[4]!)).toBe('revenue');
    expect(classifyAccountClass(vnLevel2Only[5]!)).toBe('revenue');

    // Global classification (explicit and auto-inferred 4-digit seeds)
    expect(classifyAccountClass('1000')).toBe('asset');
    expect(classifyAccountClass(GLOBAL_FULL_CHART[2]!)).toBe('asset');
    expect(classifyAccountClass('2000')).toBe('liability');
    expect(classifyAccountClass('3000')).toBe('equity');
    expect(classifyAccountClass('4000')).toBe('revenue');
    expect(classifyAccountClass('5000')).toBe('expense');
    expect(classifyAccountClass('6200')).toBe('expense');
    expect(classifyAccountClass('7000', 'global')).toBe('revenue');
    expect(classifyAccountClass('7050', 'global')).toBe('revenue');
    expect(classifyAccountClass('7100', 'global')).toBe('expense');
    expect(classifyAccountClass('8000', 'global')).toBe('expense');
    expect(classifyAccountClass('8900', 'global')).toBe('equity');
    expect(classifyAccountClass('')).toBe('other');
  });

  it('filters VN chart with diacritic-insensitive search, class pills, and inactive toggle', () => {
    expect(foldAccountSearchText('Xác định kết quả kinh doanh')).toBe('xac dinh ket qua kinh doanh');
    expect(foldAccountSearchText('Đầu tư')).toBe('dau tu');

    // Default excludes inactive accounts
    expect(filterChartOfAccounts(VN_FULL_CHART).map((a) => a.code)).not.toContain('1121.ACB');
    expect(filterChartOfAccounts(VN_FULL_CHART, { includeInactive: true }).map((a) => a.code)).toContain('1121.ACB');

    // Diacritic-insensitive search across name and code (including đ/Đ)
    expect(filterChartOfAccounts(VN_FULL_CHART, { query: 'tien gui' }).map((a) => a.code)).toEqual(['112']);
    expect(filterChartOfAccounts(VN_FULL_CHART, { query: 'xac dinh' }).map((a) => a.code)).toEqual(['911']);
    expect(filterChartOfAccounts(VN_FULL_CHART, { query: '1121.vcb' }).map((a) => a.code)).toEqual(['1121.VCB']);
    expect(filterChartOfAccounts(VN_FULL_CHART, { query: 'acb', includeInactive: true }).map((a) => a.code)).toEqual(['1121.ACB']);

    // Class & custom scope filters
    expect(filterChartOfAccounts(VN_FULL_CHART, { filter: 'custom' }).map((a) => a.code)).toEqual(['1121.VCB']);
    expect(filterChartOfAccounts(VN_FULL_CHART, { filter: 'custom', includeInactive: true }).map((a) => a.code)).toEqual(['1121.VCB', '1121.ACB']);
    expect(filterChartOfAccounts(VN_FULL_CHART, { filter: 'asset' }).map((a) => a.code)).toEqual(['111', '112', '1121.VCB', '211']);
    expect(filterChartOfAccounts(VN_FULL_CHART, { filter: 'liability' }).map((a) => a.code)).toEqual(['331']);
    expect(filterChartOfAccounts(VN_FULL_CHART, { filter: 'equity' }).map((a) => a.code)).toEqual(['411', '911']);
    expect(filterChartOfAccounts(VN_FULL_CHART, { filter: 'revenue' }).map((a) => a.code)).toEqual(['511', '711']);
    expect(filterChartOfAccounts(VN_FULL_CHART, { filter: 'expense' }).map((a) => a.code)).toEqual(['642', '6422', '811']);

    // Single-pass filter counts agree with filtered lengths
    const counts = countChartOfAccountsByFilter(VN_FULL_CHART, { includeInactive: false });
    expect(counts).toEqual({
      all: 12,
      custom: 1,
      asset: 4,
      liability: 1,
      equity: 2,
      revenue: 2,
      expense: 3,
    });
  });

  it('filters Global COA chart across classes, search, and inactive status', () => {
    expect(filterChartOfAccounts(GLOBAL_FULL_CHART, { filter: 'asset' }).map((a) => a.code)).toEqual(['1000', '1010', '1010.USD']);
    expect(filterChartOfAccounts(GLOBAL_FULL_CHART, { filter: 'liability' }).map((a) => a.code)).toEqual(['2000']);
    expect(filterChartOfAccounts(GLOBAL_FULL_CHART, { filter: 'equity' }).map((a) => a.code)).toEqual(['3000', '8900']);
    expect(filterChartOfAccounts(GLOBAL_FULL_CHART, { filter: 'revenue' }).map((a) => a.code)).toEqual(['4000', '7000']);
    expect(filterChartOfAccounts(GLOBAL_FULL_CHART, { filter: 'expense' }).map((a) => a.code)).toEqual(['5000', '6200', '7100', '8000']);
    expect(filterChartOfAccounts(GLOBAL_FULL_CHART, { filter: 'custom', includeInactive: true }).map((a) => a.code)).toEqual(['1010.USD', '1010.OLD']);
  });

  it('builds formula-safe UTF-8 BOM RFC 4180 CSV with sanitized filenames', () => {
    const rows: ChartAccount[] = [
      tt133('112', 'Tiền gửi, "VND"'),
      own('1121.VCB', '112', '112', true, '=HYPERLINK("http://evil.example","Click")'),
      own('1121.PLUS', '112', '112', false, '+1+2'),
      own('1121.MINUS', '112', '112', true, '-2+3'),
      own('1121.AT', '112', '112', true, '@SUM(1,2)'),
      own('1121.TAB', '112', '112', true, '\t=1+1'),
      own('1121.CR', '112', '112', true, '\r=1+1'),
      own('1121.MASK', '112', '112', true, '  \u200B=CMD()'),
    ];
    const csv = buildChartOfAccountsCsv(rows);
    expect(csv.startsWith(CHART_OF_ACCOUNTS_CSV_UTF8_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const body = csv.slice(1);
    const lines = body.split('\r\n');
    expect(lines[0]).toBe('code,name,parentCode,rootCode,type,status');
    expect(lines[1]).toBe('112,"Tiền gửi, ""VND""",,112,standard,active');
    expect(lines[2]).toBe('1121.VCB,"\'=HYPERLINK(""http://evil.example"",""Click"")",112,112,custom,active');
    expect(lines[3]).toBe("1121.PLUS,'+1+2,112,112,custom,inactive");
    expect(lines[4]).toBe("1121.MINUS,'-2+3,112,112,custom,active");
    expect(lines[5]).toBe('1121.AT,"\'@SUM(1,2)",112,112,custom,active');
    expect(escapeChartCsvCell('\t=1+1')).toBe('"\'\t=1+1"');
    expect(escapeChartCsvCell('\r=1+1')).toBe('"\'\r=1+1"');
    expect(escapeChartCsvCell('  \u200B=CMD()')).toBe("'  \u200B=CMD()");

    expect(chartOfAccountsCsvFilename('all')).toBe('chart-of-accounts.csv');
    expect(chartOfAccountsCsvFilename('expense', 'Công ty/../TNHH')).toBe('cong-ty-tnhh-chart-of-accounts-expense.csv');
    expect(chartOfAccountsCsvFilename('custom', '../con')).toBe('con-chart-of-accounts-custom.csv');
  });
});
