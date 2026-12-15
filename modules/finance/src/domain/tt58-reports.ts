// SPDX-License-Identifier: AGPL-3.0-only
// DRAFT / PREVIEW: Circular 58/2026/TT-BTC micro-enterprise financial statements (issue #8906, TT58-2; parent #8461).
// Pure deterministic projections over the TT133 double-entry ledger:
// - B01-DNSN: Statement of financial position (Bao cao tinh hinh tai chinh - Doanh nghiep sieu nho)
// - B02-DNSN: Income statement (Bao cao ket qua hoat dong kinh doanh - Doanh nghiep sieu nho)
//
// Pending primary-text verification of the signed Cong bao scan (V1-V6) and golden fixtures by the pilot partner
// accountant (#61). Every response carries `draftPreview: true` and the Draft/Preview watermark until signed off.
// Micro-enterprises paying CIT as a percentage of revenue (`cit_method = 'percentage'`) are exempt from B01-DNSN
// and B02-DNSN and receive an explicit `{ exempt: true, reason: 'TT58_CIT_PERCENTAGE_EXEMPT' }` result.
import {
  TT58_CIT_PERCENTAGE_EXEMPT_REASON,
  type MicroEnterpriseCitMethod,
} from '@ludy/kernel-contract';
import { money, type Money } from '@ludy/l10n-vn';
import { canonical } from './money.ts';
import {
  buildB01,
  buildB02,
  type B01Setup,
  type ReportEntry,
  type ReportLineDef,
  type UnmappedBalance,
} from './tt133-reports.ts';

export const TT58_DRAFT_WATERMARK =
  'BẢN XEM THỬ / DRAFT PREVIEW - Chờ kế toán (#61) xác nhận nguyên văn Công báo';

const plus = (...codes: string[]) => codes.map((c) => [1, c] as const);

// DRAFT B01-DNSN (Circular 58/2026/TT-BTC) line mapping over TT133 accounts.
// Unmapped non-zero balances (e.g., 121, 217, 228, 229, 352, 353, 356, 419) are surfaced in `unmappedAccounts`
// rather than silently dropped, so the accountant sees every balance outside the micro-enterprise preset.
export const B01_LINES_TT58: readonly ReportLineDef[] = [
  { code: '110', label: 'Tiền và các khoản tương đương tiền', rules: [{ prefixes: ['111', '112'], take: 'debit' }] },
  { code: '121', label: 'Phải thu của khách hàng', rules: [{ prefixes: ['131'], take: 'debit', byParty: true }] },
  { code: '122', label: 'Trả trước cho người bán', rules: [{ prefixes: ['331'], take: 'debit', byParty: true }] },
  { code: '123', label: 'Phải thu khác', rules: [{ prefixes: ['136', '138', '141', '334', '338'], take: 'debit' }] },
  { code: '120', label: 'Các khoản phải thu', formula: plus('121', '122', '123') },
  { code: '130', label: 'Hàng tồn kho', rules: [{ prefixes: ['151', '152', '153', '154', '155', '156', '157'], take: 'debit' }] },
  { code: '141', label: 'Tài sản cố định: nguyên giá', rules: [{ prefixes: ['211', '212', '213'], take: 'debit' }] },
  { code: '142', label: 'Tài sản cố định: giá trị hao mòn lũy kế (*)', rules: [{ prefixes: ['2141', '2142', '2143'], take: 'credit', sign: -1 }] },
  { code: '140', label: 'Tài sản cố định', formula: plus('141', '142') },
  { code: '151', label: 'Thuế GTGT được khấu trừ', rules: [{ prefixes: ['133'], take: 'debit' }] },
  { code: '152', label: 'Tài sản khác', rules: [{ prefixes: ['241', '242', '333'], take: 'debit' }] },
  { code: '150', label: 'Tài sản khác', formula: plus('151', '152') },
  { code: '200', label: 'TỔNG CỘNG TÀI SẢN', formula: plus('110', '120', '130', '140', '150') },
  { code: '311', label: 'Phải trả người bán', rules: [{ prefixes: ['331'], take: 'credit', byParty: true }] },
  { code: '312', label: 'Người mua trả tiền trước', rules: [{ prefixes: ['131'], take: 'credit', byParty: true }] },
  { code: '313', label: 'Thuế và các khoản phải nộp Nhà nước', rules: [{ prefixes: ['333'], take: 'credit' }] },
  { code: '314', label: 'Phải trả người lao động', rules: [{ prefixes: ['334'], take: 'credit' }] },
  { code: '315', label: 'Vay và nợ thuê tài chính', rules: [{ prefixes: ['341'], take: 'credit' }] },
  { code: '316', label: 'Phải trả khác', rules: [{ prefixes: ['335', '336', '338', '138'], take: 'credit' }] },
  { code: '310', label: 'NỢ PHẢI TRẢ', formula: plus('311', '312', '313', '314', '315', '316') },
  { code: '411', label: 'Vốn góp của chủ sở hữu', rules: [{ prefixes: ['411'], take: 'netCredit' }] },
  // Retained earnings include unclosed revenue, income, expense (classes 5..8) and 911 before year-end close.
  { code: '412', label: 'Lợi nhuận sau thuế chưa phân phối', rules: [{ prefixes: ['421', '5', '6', '7', '8', '911'], take: 'netCredit' }] },
  { code: '413', label: 'Các quỹ và nguồn vốn khác', rules: [{ prefixes: ['413', '418'], take: 'netCredit' }] },
  { code: '410', label: 'VỐN CHỦ SỞ HỮU', formula: plus('411', '412', '413') },
  { code: '500', label: 'TỔNG CỘNG NGUỒN VỐN', formula: plus('310', '410') },
];

export const B01_TT58: B01Setup = { defs: B01_LINES_TT58, assets: '200', sources: '500' };

// DRAFT B02-DNSN (Circular 58/2026/TT-BTC) line mapping over TT133 accounts.
// Entries touching 911 (year-end closing) are excluded by buildB02 so pre-close and post-close figures match.
export const B02_LINES_TT58: readonly ReportLineDef[] = [
  { code: '01', label: 'Doanh thu bán hàng và cung cấp dịch vụ', rules: [{ prefixes: ['511'], take: 'creditTurnover' }] },
  { code: '02', label: 'Các khoản giảm trừ doanh thu', rules: [{ prefixes: ['511'], take: 'debitTurnover' }] },
  { code: '10', label: 'Doanh thu thuần về bán hàng và cung cấp dịch vụ', formula: [[1, '01'], [-1, '02']] },
  { code: '11', label: 'Giá vốn hàng bán', rules: [{ prefixes: ['632'], take: 'netDebit' }] },
  { code: '20', label: 'Lợi nhuận gộp về bán hàng và cung cấp dịch vụ', formula: [[1, '10'], [-1, '11']] },
  { code: '21', label: 'Doanh thu hoạt động tài chính', rules: [{ prefixes: ['515'], take: 'netCredit' }] },
  { code: '22', label: 'Chi phí tài chính', rules: [{ prefixes: ['635'], take: 'netDebit' }] },
  { code: '23', label: 'Trong đó: Chi phí lãi vay', rules: [{ prefixes: ['6351'], take: 'netDebit' }] },
  { code: '24', label: 'Chi phí quản lý kinh doanh', rules: [{ prefixes: ['642'], take: 'netDebit' }] },
  { code: '30', label: 'Lợi nhuận thuần từ hoạt động kinh doanh', formula: [[1, '20'], [1, '21'], [-1, '22'], [-1, '24']] },
  { code: '31', label: 'Thu nhập khác', rules: [{ prefixes: ['711'], take: 'netCredit' }] },
  { code: '32', label: 'Chi phí khác', rules: [{ prefixes: ['811'], take: 'netDebit' }] },
  { code: '40', label: 'Lợi nhuận khác', formula: [[1, '31'], [-1, '32']] },
  { code: '50', label: 'Tổng lợi nhuận kế toán trước thuế', formula: [[1, '30'], [1, '40']] },
  { code: '51', label: 'Chi phí thuế thu nhập doanh nghiệp', rules: [{ prefixes: ['821'], take: 'netDebit' }] },
  { code: '60', label: 'Lợi nhuận sau thuế thu nhập doanh nghiệp', formula: [[1, '50'], [-1, '51']] },
];

export interface Tt58DnsnLine {
  code: string;
  label: string;
  amount: Money;
  priorAmount: Money | null;
  total: boolean;
}

export interface Tt58ExemptResult {
  draftPreview: true;
  watermark: string;
  exempt: true;
  reason: typeof TT58_CIT_PERCENTAGE_EXEMPT_REASON;
}

export interface Tt58B01DnsnData {
  draftPreview: true;
  watermark: string;
  exempt: false;
  asOf: string;
  priorAsOf: string | null;
  lines: Tt58DnsnLine[];
  balanced: boolean;
  priorBalanced: boolean | null;
  totalAssets: Money;
  totalSources: Money;
  unmappedCount: number;
  unmappedAccounts: UnmappedBalance[];
  priorUnmappedCount: number;
}

export type Tt58B01DnsnResult = Tt58ExemptResult | Tt58B01DnsnData;

export interface Tt58B02DnsnData {
  draftPreview: true;
  watermark: string;
  exempt: false;
  from: string;
  to: string;
  priorFrom: string | null;
  priorTo: string | null;
  lines: Tt58DnsnLine[];
  unmappedCount: number;
  unmappedAccounts: UnmappedBalance[];
  priorUnmappedCount: number;
}

export type Tt58B02DnsnResult = Tt58ExemptResult | Tt58B02DnsnData;

export interface BuildB01DnsnOptions {
  legalEntityId: string;
  asOf: string;
  priorAsOf?: string | null | undefined;
  citMethod: MicroEnterpriseCitMethod;
  bookCurrency?: string | undefined;
}

export interface BuildB02DnsnOptions {
  legalEntityId: string;
  from: string;
  to: string;
  priorFrom?: string | null | undefined;
  priorTo?: string | null | undefined;
  citMethod: MicroEnterpriseCitMethod;
  bookCurrency?: string | undefined;
}

function exemptResult(): Tt58ExemptResult {
  return {
    draftPreview: true,
    watermark: TT58_DRAFT_WATERMARK,
    exempt: true,
    reason: TT58_CIT_PERCENTAGE_EXEMPT_REASON,
  };
}

function totalCodeSet(defs: readonly ReportLineDef[]): Set<string> {
  return new Set(defs.filter((d) => d.formula !== undefined).map((d) => d.code));
}

export function buildB01Dnsn(
  trialBalance: ReadonlyArray<ReportEntry>,
  priorTrialBalance: ReadonlyArray<ReportEntry> | null,
  options: BuildB01DnsnOptions,
): Tt58B01DnsnResult {
  if (options.citMethod === 'percentage') {
    return exemptResult();
  }
  const currency = options.bookCurrency ?? 'VND';
  const current = buildB01(trialBalance, options.legalEntityId, options.asOf, currency, B01_TT58);
  const priorAsOf = options.priorAsOf ?? null;
  const prior =
    priorTrialBalance !== null && priorAsOf !== null
      ? buildB01(priorTrialBalance, options.legalEntityId, priorAsOf, currency, B01_TT58)
      : null;

  const priorByCode = new Map((prior?.lines ?? []).map((l) => [l.code, canonical(money(l.amount))]));
  const totals = totalCodeSet(B01_LINES_TT58);
  const lines: Tt58DnsnLine[] = current.lines.map((line) => ({
    code: line.code,
    label: line.label,
    amount: canonical(money(line.amount)),
    priorAmount: prior !== null ? (priorByCode.get(line.code) ?? canonical(money(0))) : null,
    total: totals.has(line.code),
  }));

  const assetsVal = money(lines.find((l) => l.code === B01_TT58.assets)?.amount ?? '0');
  const sourcesVal = money(lines.find((l) => l.code === B01_TT58.sources)?.amount ?? '0');

  return {
    draftPreview: true,
    watermark: TT58_DRAFT_WATERMARK,
    exempt: false,
    asOf: options.asOf,
    priorAsOf: prior !== null ? priorAsOf : null,
    lines,
    balanced: assetsVal.equals(sourcesVal),
    priorBalanced: prior !== null ? prior.balanced : null,
    totalAssets: canonical(assetsVal),
    totalSources: canonical(sourcesVal),
    unmappedCount: current.unmapped.length,
    unmappedAccounts: current.unmapped,
    priorUnmappedCount: prior?.unmapped.length ?? 0,
  };
}

export function buildB02Dnsn(
  periodEntries: ReadonlyArray<ReportEntry>,
  priorEntries: ReadonlyArray<ReportEntry> | null,
  options: BuildB02DnsnOptions,
): Tt58B02DnsnResult {
  if (options.citMethod === 'percentage') {
    return exemptResult();
  }
  const currency = options.bookCurrency ?? 'VND';
  const current = buildB02(periodEntries, options.legalEntityId, options.from, options.to, currency, B02_LINES_TT58);
  const priorFrom = options.priorFrom ?? null;
  const priorTo = options.priorTo ?? null;
  const prior =
    priorEntries !== null && priorFrom !== null && priorTo !== null
      ? buildB02(priorEntries, options.legalEntityId, priorFrom, priorTo, currency, B02_LINES_TT58)
      : null;

  const priorByCode = new Map((prior?.lines ?? []).map((l) => [l.code, canonical(money(l.amount))]));
  const totals = totalCodeSet(B02_LINES_TT58);
  const lines: Tt58DnsnLine[] = current.lines.map((line) => ({
    code: line.code,
    label: line.label,
    amount: canonical(money(line.amount)),
    priorAmount: prior !== null ? (priorByCode.get(line.code) ?? canonical(money(0))) : null,
    total: totals.has(line.code),
  }));

  return {
    draftPreview: true,
    watermark: TT58_DRAFT_WATERMARK,
    exempt: false,
    from: options.from,
    to: options.to,
    priorFrom: prior !== null ? priorFrom : null,
    priorTo: prior !== null ? priorTo : null,
    lines,
    unmappedCount: current.unmapped.length,
    unmappedAccounts: current.unmapped,
    priorUnmappedCount: prior?.unmapped.length ?? 0,
  };
}
