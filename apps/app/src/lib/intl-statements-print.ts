// SPDX-License-Identifier: AGPL-3.0-only
// Client-side printable HTML / PDF export builder for International Financial Statements
// (US GAAP, UK GAAP, IFRS for SMEs; Refs #11830, #11253).
// Uses decimal.js (@ludy/l10n-vn) + CURRENCY_MINOR_UNITS for exact book-currency decimal formatting,
// escapes all HTML entities, and supports both the app's same-origin stylesheet links (required for
// blob: tabs under `style-src 'self'` CSP) and an inline <style> fallback for downloaded HTML files.
import {
  ACCOUNTING_STANDARD_META,
  CURRENCY_MINOR_UNITS,
  type InternationalAccountingRegime,
  type InternationalStatementsPayload,
  type IntlReportLineOut,
  type IntlReportSectionOut,
  type IntlUnmappedRowOut,
  type StatementsVariance,
  type StatementVarianceMap,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import type { StatementComparison } from './ledger.ts';
import { computeFallbackLineVariance } from './statement-variance.ts';

function escapeHtml(value: string | null | undefined): string {
  return (value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Filters stylesheet URLs down to unique http(s) URLs on the app's own origin.
 * Required because blob: print tabs inherit the app's `style-src 'self'` CSP (no `'unsafe-inline'`),
 * so same-origin stylesheet links style the Tailwind utility classes on each element.
 */
export function sameOriginStylesheetHrefs(hrefs: readonly string[], origin: string | null | undefined): string[] {
  if (!origin) return [];
  let base: URL;
  try {
    base = new URL(origin);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const href of hrefs) {
    try {
      const url = new URL(href, base);
      if ((url.protocol === 'https:' || url.protocol === 'http:') && url.origin === base.origin && !out.includes(url.href)) {
        out.push(url.href);
      }
    } catch {
      // Skip malformed hrefs.
    }
    if (out.length >= 8) break;
  }
  return out;
}

/** Formats a decimal string to exact ISO 4217 minor-unit precision using decimal.js (never JS floats). */
export function formatIntlPrintAmount(amount: string, currency: string): string {
  const exact = money(amount);
  const code = currency.trim().toUpperCase();
  const minDecimals = CURRENCY_MINOR_UNITS[code] ?? 2;
  const places = Math.max(minDecimals, exact.decimalPlaces());
  const fixed = exact.toFixed(places);
  const negative = fixed.startsWith('-');
  const unsigned = negative ? fixed.slice(1) : fixed;
  const [intPart = '0', fracPart] = unsigned.split('.');
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const formatted = fracPart !== undefined ? `${grouped}.${fracPart}` : grouped;
  return negative ? `-${formatted}` : formatted;
}

const TD_CELL = 'border-b border-border px-2 py-1.5 text-left align-top break-words';
const TD_MONO = 'mono border-b border-border px-2 py-1.5 font-mono text-[11px] text-muted-foreground align-top break-words';
const TD_NUM = 'num border-b border-border px-2 py-1.5 text-right tabular-nums whitespace-nowrap align-top';

interface PrintComparisonColumn {
  readonly header: string;
  readonly amounts: Readonly<Record<string, string>>;
  readonly variance?: StatementVarianceMap | null | undefined;
  readonly varianceSuffix?: string | undefined;
  readonly balanced?: boolean | undefined;
  readonly unmapped: number;
}

function formatIntlPrintDelta(deltaVnd: string, currency: string): string {
  const exact = money(deltaVnd);
  if (exact.isZero()) return formatIntlPrintAmount('0', currency);
  const formatted = formatIntlPrintAmount(deltaVnd, currency);
  return exact.isPositive() ? `+${formatted}` : formatted;
}

function formatIntlPrintPct(deltaPct: string | null): string {
  if (deltaPct === null) return 'N/A';
  const exact = money(deltaPct);
  if (exact.isZero()) return '0.00%';
  const fixed = exact.toFixed(2);
  return exact.isPositive() ? `+${fixed}%` : `${fixed}%`;
}

function renderComparisonCells(
  lineKey: string,
  currentAmount: string,
  currency: string,
  comparisons: readonly PrintComparisonColumn[],
): string {
  if (comparisons.length === 0) return '';
  return comparisons
    .map((c) => {
      const prior = c.amounts[lineKey] ?? '0';
      const v = c.variance?.[lineKey] ?? computeFallbackLineVariance(currentAmount, prior, currency);
      const toneClass =
        v.direction === 'up'
          ? 'text-success'
          : v.direction === 'down'
            ? 'text-destructive'
            : 'text-muted-foreground';
      return `<td class="${TD_NUM}">${escapeHtml(formatIntlPrintAmount(prior, currency))}</td><td class="${TD_NUM} ${toneClass}">${escapeHtml(formatIntlPrintDelta(v.deltaVnd, currency))}</td><td class="${TD_NUM} ${toneClass}">${escapeHtml(formatIntlPrintPct(v.deltaPct))}</td>`;
    })
    .join('');
}

function renderTableHead(
  colLine: string,
  colAccounts: string,
  colAmount: string,
  currency: string,
  comparisons: readonly PrintComparisonColumn[],
  locale: 'en' | 'vi',
  thBase: string,
  thAcct: string,
  thAmt: string,
): string {
  const isEn = locale === 'en';
  const hasComparisons = comparisons.length > 0;
  const acctCls = hasComparisons ? `${thBase}` : thAcct;
  const amtCls = hasComparisons ? `${thBase} num text-right tabular-nums` : thAmt;
  const cmpCols = comparisons
    .map((c) => {
      const suffix = comparisons.length > 1 && c.varianceSuffix ? ` ${c.varianceSuffix}` : '';
      const deltaAmtHead = isEn ? `Change${suffix} (${currency})` : `Chênh lệch${suffix} (${currency})`;
      const deltaPctHead = isEn ? `Change${suffix} (%)` : `Chênh lệch${suffix} (%)`;
      return `<th class="${amtCls}">${escapeHtml(c.header)}</th><th class="${amtCls}">${escapeHtml(deltaAmtHead)}</th><th class="${amtCls}">${escapeHtml(deltaPctHead)}</th>`;
    })
    .join('');
  return `<thead><tr><th class="${thBase}">${escapeHtml(colLine)}</th><th class="${acctCls}">${escapeHtml(colAccounts)}</th><th class="${amtCls}">${escapeHtml(colAmount)}</th>${cmpCols}</tr></thead>`;
}

function renderComparisonWarnings(comparisons: readonly PrintComparisonColumn[], locale: 'en' | 'vi'): string {
  const isEn = locale === 'en';
  const notes: string[] = [];
  for (const c of comparisons) {
    if (c.balanced === false) {
      notes.push(
        isEn
          ? `Warning: Balance Sheet for column ${c.header} is out of balance.`
          : `Cảnh báo: Bảng cân đối kế toán của cột ${c.header} chưa cân đối.`,
      );
    }
    if (c.unmapped > 0) {
      notes.push(
        isEn
          ? `Warning: Column ${c.header} has ${c.unmapped} unmapped account balance(s); figures may be incomplete.`
          : `Cảnh báo: Cột ${c.header} có ${c.unmapped} số dư tài khoản chưa ánh xạ; số liệu có thể chưa đầy đủ.`,
      );
    }
  }
  if (notes.length === 0) return '';
  return notes
    .map(
      (msg) =>
        `<div class="warning-box mb-2.5 rounded-md border border-warning/40 bg-warning/10 p-2.5 text-warning" role="status">${escapeHtml(msg)}</div>`,
    )
    .join('\n');
}

function renderSectionRows(
  section: IntlReportSectionOut,
  totalKey: string,
  currency: string,
  locale: 'en' | 'vi',
  comparisons: readonly PrintComparisonColumn[],
  includeTotal = true,
): string {
  const isEn = locale === 'en';
  const colSpan = 3 + comparisons.length * 3;
  const sectionLabel = isEn ? section.labelEn : section.labelVi;
  const totalLabel = isEn ? `Total ${sectionLabel}` : `Cộng ${sectionLabel}`;
  const lineRows = section.lines
    .map((line: IntlReportLineOut) => {
      const label = isEn ? line.labelEn : line.labelVi;
      const codes = line.accountCodes && line.accountCodes.length > 0 ? line.accountCodes.join(', ') : '';
      const cls = line.total ? 'subtotal font-semibold border-t border-border' : '';
      return `<tr class="${cls}"><td class="indent ${TD_CELL} pl-5">${escapeHtml(label)}</td><td class="${TD_MONO}">${escapeHtml(codes)}</td><td class="${TD_NUM}">${escapeHtml(formatIntlPrintAmount(line.amount, currency))}</td>${renderComparisonCells(line.key, line.amount, currency, comparisons)}</tr>`;
    })
    .join('\n');
  const rows = [
    `<tr class="section-head bg-muted/40 font-semibold"><td colspan="${colSpan}" class="${TD_CELL} pt-2">${escapeHtml(sectionLabel)}</td></tr>`,
    lineRows,
  ];
  if (includeTotal) {
    rows.push(
      `<tr class="subtotal font-semibold border-t border-border"><td class="${TD_CELL}">${escapeHtml(totalLabel)}</td><td class="${TD_CELL}"></td><td class="${TD_NUM}">${escapeHtml(formatIntlPrintAmount(section.total, currency))}</td>${renderComparisonCells(totalKey, section.total, currency, comparisons)}</tr>`,
    );
  }
  return rows.join('\n');
}

function renderKeyVariancesSummary(
  variance: StatementsVariance | undefined,
  currency: string,
  locale: 'en' | 'vi',
): string {
  const movers = variance?.topMovers.combined ?? [];
  if (movers.length === 0) return '';
  const isEn = locale === 'en';
  const title = isEn ? 'Key variances this period' : 'Điểm biến động chính kỳ này';
  const badgeFor = (stmt: 'b01' | 'b02' | 'b03') => (stmt === 'b01' ? 'BS' : stmt === 'b02' ? 'IS' : 'CF');
  const items = movers
    .slice(0, 5)
    .map((m) => {
      const deltaText = `${formatIntlPrintDelta(m.deltaVnd, currency)} ${currency}`;
      const pctText = m.deltaPct !== null ? ` (${formatIntlPrintPct(m.deltaPct)})` : isEn ? ' (new vs 0 prior)' : ' (mới phát sinh)';
      return `<li><strong>${badgeFor(m.statement)}</strong> ${escapeHtml(m.label)}: <span class="num tabular-nums">${escapeHtml(deltaText)}${escapeHtml(pctText)}</span></li>`;
    })
    .join('\n');
  return `<section class="mb-5 rounded-md border border-border bg-muted/20 p-3" data-print-section="key-variances"><h2 class="m-0 mb-1.5 text-sm font-semibold">${escapeHtml(title)}</h2><ul class="m-0 list-disc space-y-1 pl-5">${items}</ul></section>`;
}

function renderUnmapped(unmapped: readonly IntlUnmappedRowOut[], currency: string, locale: 'en' | 'vi'): string {
  if (unmapped.length === 0) return '';
  const heading =
    locale === 'en'
      ? 'Accounts not yet mapped to a statement line'
      : 'Các tài khoản chưa ánh xạ vào chỉ tiêu báo cáo';
  const items = unmapped
    .map((u) => {
      const desc = [u.accountName, u.partyName].filter(Boolean).join(', ');
      return `<li><span class="mono font-mono">${escapeHtml(u.accountCode)}</span>${desc ? ` ${escapeHtml(desc)}` : ''}: <span class="num tabular-nums">${escapeHtml(formatIntlPrintAmount(u.amount, currency))} ${escapeHtml(currency)}</span></li>`;
    })
    .join('\n');
  return `<div class="warning-box mb-2.5 rounded-md border border-warning/40 bg-warning/10 p-2.5 text-warning"><strong>${escapeHtml(heading)}</strong><ul class="mt-1 list-disc pl-5">${items}</ul></div>`;
}

export interface InternationalStatementsPrintInput {
  readonly international: InternationalStatementsPayload;
  readonly period: {
    readonly period?: string;
    readonly kind?: 'month' | 'quarter' | 'year';
    readonly from: string;
    readonly to: string;
  };
  readonly orgName?: string | undefined;
  readonly mixedCharts?: boolean | undefined;
  readonly comparison?: StatementComparison | undefined;
  readonly cashFlowLastYear?:
    | { readonly period: string; readonly from: string; readonly to: string; readonly amounts: Record<string, string> }
    | null
    | undefined;
  readonly variance?: StatementsVariance | undefined;
  readonly locale: 'en' | 'vi';
  readonly printHint: string;
  /** Same-origin stylesheet URLs filtered with sameOriginStylesheetHrefs for blob: tab CSP support. */
  readonly stylesheetHrefs?: readonly string[] | undefined;
}

/** Builds a standalone, print-ready HTML document for saving international financial statements as PDF. */
export function buildInternationalStatementsPrintHtml(input: InternationalStatementsPrintInput): string {
  const { international, period, locale, printHint } = input;
  const isEn = locale === 'en';
  const meta = ACCOUNTING_STANDARD_META[international.regime];
  const currency = international.currency.trim().toUpperCase();
  const entityName = input.orgName?.trim() || (isEn ? 'Organization' : 'Doanh nghiệp');
  const { balanceSheet: bs, incomeStatement: is, cashFlow: cf } = international;
  const pick = (pair: { en: string; vi: string }) => (isEn ? pair.en : pair.vi);

  const periodRange = period.period ? `${period.period} (${period.from} to ${period.to})` : `${period.from} to ${period.to}`;
  const periodRangeVi = period.period ? `${period.period} (${period.from} đến ${period.to})` : `${period.from} đến ${period.to}`;

  const copy = isEn
    ? {
        docTitle: `${meta.displayLabel} Financial Statements - ${entityName}`,
        draftNotice: `DRAFT: Financial statements prepared under ${meta.displayLabel} in ${currency}. Review with your accountant before external filing.`,
        mixedChartsNotice:
          'Warning: Part of this period or a comparison column was recorded under a different chart of accounts; figures may not be directly comparable.',
        entityLabel: 'Entity',
        standardLabel: 'Accounting Standard',
        currencyLabel: 'Book Currency',
        periodLabel: 'Reporting Period',
        asOf: `As of ${period.to}`,
        forPeriod: `For the period ${periodRange}`,
        colLine: 'Line Item',
        colAccounts: 'Accounts',
        colAmount: `Amount (${currency})`,
        balanced: 'Balanced',
        outOfBalance: (diff: string) => `Out of balance (diff ${formatIntlPrintAmount(diff, currency)} ${currency})`,
        sigDate: 'Date: ........................',
        sigRoles: ['Prepared by', 'Chief Accountant', 'Authorized Signatory'] as const,
        sigHints: ['(Signature, Full Name)', '(Signature, Full Name)', '(Signature, Full Name, Stamp)'] as const,
      }
    : {
        docTitle: `Báo cáo tài chính ${meta.displayLabel} - ${entityName}`,
        draftNotice: `BẢN NHÁP: Báo cáo tài chính lập theo chuẩn mực ${meta.displayLabel} bằng đơn vị tiền tệ ${currency}. Kiểm tra cùng kế toán trước khi nộp bên ngoài.`,
        mixedChartsNotice:
          'Cảnh báo: một phần kỳ này hoặc cột so sánh được hạch toán theo hệ thống tài khoản khác; số liệu có thể không hoàn toàn tương đương.',
        entityLabel: 'Đơn vị',
        standardLabel: 'Chuẩn mực kế toán',
        currencyLabel: 'Đồng tiền hạch toán',
        periodLabel: 'Kỳ báo cáo',
        asOf: `Tại ngày ${period.to}`,
        forPeriod: `Kỳ ${periodRangeVi}`,
        colLine: 'Chỉ tiêu',
        colAccounts: 'Tài khoản',
        colAmount: `Số tiền (${currency})`,
        balanced: 'Cân đối',
        outOfBalance: (diff: string) => `Chênh lệch (${formatIntlPrintAmount(diff, currency)} ${currency})`,
        sigDate: 'Ngày ..... tháng ..... năm .....',
        sigRoles: ['Người lập biểu', 'Kế toán trưởng', 'Người đại diện theo pháp luật'] as const,
        sigHints: ['(Ký, họ tên)', '(Ký, họ tên)', '(Ký, họ tên, đóng dấu)'] as const,
      };

  const links = (input.stylesheetHrefs ?? [])
    .filter((href) => /^https?:\/\//u.test(href))
    .slice(0, 8)
    .map((href) => `<link rel="stylesheet" href="${escapeHtml(href)}">`)
    .join('\n');

  const thBase = 'border-y border-border bg-muted px-2 py-1.5 text-left font-semibold';
  const thAcct = `${thBase} w-acct w-1/5`;
  const thAmt = `${thBase} num w-amt w-1/4 text-right tabular-nums whitespace-nowrap`;
  const grandRow = 'grand-total bg-muted/40 font-bold border-t-2 border-b-2 border-foreground';

  const bsTitle = isEn ? bs.titleEn : bs.titleVi;
  const isTitle = isEn ? is.titleEn : is.titleVi;
  const cfTitle = cf ? (isEn ? cf.titleEn : cf.titleVi) : '';
  const isYear = period.kind === 'year';

  const bsComparisons: PrintComparisonColumn[] = input.comparison?.startOfYear
    ? [
        {
          header: isEn
            ? `Start of Year (${input.comparison.startOfYear.asOf})`
            : `Số đầu năm (${input.comparison.startOfYear.asOf})`,
          amounts: input.comparison.startOfYear.amounts,
          variance: input.variance?.b01StartOfYear ?? null,
          balanced: input.comparison.startOfYear.balanced,
          unmapped: input.comparison.startOfYear.unmapped,
        },
      ]
    : [];

  const isComparisons: PrintComparisonColumn[] = [
    ...(input.comparison?.previous
      ? [
          {
            header: isEn
              ? `Prior Period (${input.comparison.previous.period})`
              : `Kỳ trước (${input.comparison.previous.period})`,
            amounts: input.comparison.previous.amounts,
            varianceSuffix: isEn ? 'PoP' : 'kỳ trước',
            variance: input.variance?.b02Previous ?? null,
            unmapped: input.comparison.previous.unmapped,
          },
        ]
      : []),
    ...(input.comparison?.lastYear
      ? [
          {
            header: isEn
              ? `${isYear ? 'Prior Year' : 'Prior Year Period'} (${input.comparison.lastYear.period})`
              : `${isYear ? 'Năm trước' : 'Cùng kỳ năm trước'} (${input.comparison.lastYear.period})`,
            amounts: input.comparison.lastYear.amounts,
            varianceSuffix: isEn ? 'YoY' : 'cùng kỳ',
            variance: input.variance?.b02LastYear ?? null,
            unmapped: input.comparison.lastYear.unmapped,
          },
        ]
      : []),
  ];

  const cfComparisons: PrintComparisonColumn[] = input.cashFlowLastYear
    ? [
        {
          header: isEn
            ? `${isYear ? 'Prior Year' : 'Prior Year Period'} (${input.cashFlowLastYear.period})`
            : `${isYear ? 'Năm trước' : 'Cùng kỳ năm trước'} (${input.cashFlowLastYear.period})`,
          amounts: input.cashFlowLastYear.amounts,
          variance: input.variance?.b03LastYear ?? null,
          unmapped: 0,
        },
      ]
    : [];

  const bsBadgeCls = bs.balanced
    ? 'badge badge-ok inline-block rounded-full border border-success/40 bg-success/10 px-2 py-0.5 text-[11px] font-semibold text-success'
    : 'badge badge-warn inline-block rounded-full border border-warning/40 bg-warning/10 px-2 py-0.5 text-[11px] font-semibold text-warning';

  const bsHtml = `
<section class="statement mb-6">
  <div class="statement-head mb-2 flex items-baseline justify-between gap-3">
    <div>
      <h2 class="m-0 text-sm font-semibold">${escapeHtml(bsTitle)}</h2>
      <p class="sub mt-0.5 text-[11px] text-muted-foreground">${escapeHtml(copy.asOf)}</p>
    </div>
    <span class="${bsBadgeCls}">${escapeHtml(bs.balanced ? copy.balanced : copy.outOfBalance(bs.diff))}</span>
  </div>
  ${renderUnmapped(bs.unmapped, currency, locale)}
  ${renderComparisonWarnings(bsComparisons, locale)}
  <table class="w-full ${bsComparisons.length > 0 ? 'table-auto' : 'table-fixed'} border-collapse">
    ${renderTableHead(copy.colLine, copy.colAccounts, copy.colAmount, currency, bsComparisons, locale, thBase, thAcct, thAmt)}
    <tbody>
      ${renderSectionRows(bs.currentAssets, 'current_assets_total', currency, locale, bsComparisons)}
      ${renderSectionRows(bs.nonCurrentAssets, 'non_current_assets_total', currency, locale, bsComparisons)}
      <tr class="${grandRow}"><td class="${TD_CELL}">${escapeHtml(pick(bs.totalLabels.totalAssets))}</td><td class="${TD_CELL}"></td><td class="${TD_NUM}">${escapeHtml(formatIntlPrintAmount(bs.totalAssets, currency))}</td>${renderComparisonCells('total_assets', bs.totalAssets, currency, bsComparisons)}</tr>
      ${renderSectionRows(bs.currentLiabilities, 'current_liabilities_total', currency, locale, bsComparisons)}
      ${renderSectionRows(bs.nonCurrentLiabilities, 'non_current_liabilities_total', currency, locale, bsComparisons)}
      <tr class="${grandRow}"><td class="${TD_CELL}">${escapeHtml(pick(bs.totalLabels.totalLiabilities))}</td><td class="${TD_CELL}"></td><td class="${TD_NUM}">${escapeHtml(formatIntlPrintAmount(bs.totalLiabilities, currency))}</td>${renderComparisonCells('total_liabilities', bs.totalLiabilities, currency, bsComparisons)}</tr>
      ${renderSectionRows(bs.equity, 'total_equity', currency, locale, bsComparisons, false)}
      <tr class="${grandRow}"><td class="${TD_CELL}">${escapeHtml(pick(bs.totalLabels.totalEquity))}</td><td class="${TD_CELL}"></td><td class="${TD_NUM}">${escapeHtml(formatIntlPrintAmount(bs.totalEquity, currency))}</td>${renderComparisonCells('total_equity', bs.totalEquity, currency, bsComparisons)}</tr>
      <tr class="${grandRow}"><td class="${TD_CELL}">${escapeHtml(pick(bs.totalLabels.totalLiabilitiesAndEquity))}</td><td class="${TD_CELL}"></td><td class="${TD_NUM}">${escapeHtml(formatIntlPrintAmount(bs.totalLiabilitiesAndEquity, currency))}</td>${renderComparisonCells('total_liabilities_and_equity', bs.totalLiabilitiesAndEquity, currency, bsComparisons)}</tr>
    </tbody>
  </table>
</section>`;

  const isRows = is.lines
    .map((line) => {
      const label = isEn ? line.labelEn : line.labelVi;
      const codes = line.accountCodes && line.accountCodes.length > 0 ? line.accountCodes.join(', ') : '';
      const cls = line.total ? grandRow : '';
      return `<tr class="${cls}"><td class="${TD_CELL}">${escapeHtml(label)}</td><td class="${TD_MONO}">${escapeHtml(codes)}</td><td class="${TD_NUM}">${escapeHtml(formatIntlPrintAmount(line.amount, currency))}</td>${renderComparisonCells(line.key, line.amount, currency, isComparisons)}</tr>`;
    })
    .join('\n');

  const isHtml = `
<section class="statement page-break mb-6 print:break-before-page">
  <div class="statement-head mb-2 flex items-baseline justify-between gap-3">
    <div>
      <h2 class="m-0 text-sm font-semibold">${escapeHtml(isTitle)}</h2>
      <p class="sub mt-0.5 text-[11px] text-muted-foreground">${escapeHtml(copy.forPeriod)}</p>
    </div>
  </div>
  ${renderUnmapped(is.unmapped, currency, locale)}
  ${renderComparisonWarnings(isComparisons, locale)}
  <table class="w-full ${isComparisons.length > 0 ? 'table-auto' : 'table-fixed'} border-collapse">
    ${renderTableHead(copy.colLine, copy.colAccounts, copy.colAmount, currency, isComparisons, locale, thBase, thAcct, thAmt)}
    <tbody>
      ${isRows}
    </tbody>
  </table>
</section>`;

  const cfBadgeCls = cf?.balanced
    ? 'badge badge-ok inline-block rounded-full border border-success/40 bg-success/10 px-2 py-0.5 text-[11px] font-semibold text-success'
    : 'badge badge-warn inline-block rounded-full border border-warning/40 bg-warning/10 px-2 py-0.5 text-[11px] font-semibold text-warning';

  const cfHtml = cf
    ? `
<section class="statement page-break mb-6 print:break-before-page">
  <div class="statement-head mb-2 flex items-baseline justify-between gap-3">
    <div>
      <h2 class="m-0 text-sm font-semibold">${escapeHtml(cfTitle)}</h2>
      <p class="sub mt-0.5 text-[11px] text-muted-foreground">${escapeHtml(copy.forPeriod)}</p>
    </div>
    <span class="${cfBadgeCls}">${escapeHtml(cf.balanced ? copy.balanced : copy.outOfBalance(cf.diff))}</span>
  </div>
  <table class="w-full ${cfComparisons.length > 0 ? 'table-auto' : 'table-fixed'} border-collapse">
    ${renderTableHead(copy.colLine, copy.colAccounts, copy.colAmount, currency, cfComparisons, locale, thBase, thAcct, thAmt)}
    <tbody>
      ${renderSectionRows(cf.operating, 'operating_total', currency, locale, cfComparisons)}
      ${renderSectionRows(cf.investing, 'investing_total', currency, locale, cfComparisons)}
      ${renderSectionRows(cf.financing, 'financing_total', currency, locale, cfComparisons)}
      ${cf.summaryLines
        .map((line) => {
          const label = isEn ? line.labelEn : line.labelVi;
          const codes = line.accountCodes && line.accountCodes.length > 0 ? line.accountCodes.join(', ') : '';
          const cls = line.total ? grandRow : '';
          return `<tr class="${cls}"><td class="${TD_CELL}">${escapeHtml(label)}</td><td class="${TD_MONO}">${escapeHtml(codes)}</td><td class="${TD_NUM}">${escapeHtml(formatIntlPrintAmount(line.amount, currency))}</td>${renderComparisonCells(line.key, line.amount, currency, cfComparisons)}</tr>`;
        })
        .join('\n')}
    </tbody>
  </table>
</section>`
    : '';

  const keyVariancesHtml = renderKeyVariancesSummary(input.variance, currency, locale);

  const mixedNoticeHtml = input.mixedCharts
    ? `<div class="warning-box mb-4 rounded-md border border-warning/40 bg-warning/10 p-2.5 text-warning" role="status">${escapeHtml(copy.mixedChartsNotice)}</div>`
    : '';

  return `<!DOCTYPE html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(copy.docTitle)}</title>
${links}
<style>
@page { size: A4; margin: 14mm; }
* { box-sizing: border-box; }
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: CanvasText; background: Canvas; margin: 0; padding: 20px; font-size: 12px; line-height: 1.45; }
.hint { border: 1px dashed color-mix(in srgb, currentColor 35%, transparent); background: color-mix(in srgb, currentColor 4%, transparent); padding: 8px 12px; margin-bottom: 14px; border-radius: 6px; font-size: 12px; }
.draft { border: 1px solid color-mix(in srgb, currentColor 40%, transparent); background: color-mix(in srgb, currentColor 6%, transparent); padding: 8px 12px; margin-bottom: 16px; border-radius: 6px; font-weight: 600; }
header { border-bottom: 2px solid currentColor; padding-bottom: 12px; margin-bottom: 20px; }
header h1 { margin: 0 0 8px; font-size: 18px; }
dl.meta { display: grid; grid-template-columns: 150px 1fr; gap: 3px 12px; margin: 0; }
dl.meta dt { opacity: 0.72; }
dl.meta dd { margin: 0; }
section.statement { margin-bottom: 24px; }
.statement-head { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; margin-bottom: 8px; }
.statement-head h2 { margin: 0; font-size: 15px; }
.sub { margin: 2px 0 0; opacity: 0.72; font-size: 11px; }
.badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; border: 1px solid color-mix(in srgb, currentColor 30%, transparent); }
.badge-ok { background: color-mix(in srgb, currentColor 6%, transparent); }
.badge-warn { background: color-mix(in srgb, currentColor 10%, transparent); }
.warning-box { border: 1px solid color-mix(in srgb, currentColor 35%, transparent); background: color-mix(in srgb, currentColor 6%, transparent); padding: 8px 10px; margin-bottom: 10px; border-radius: 6px; }
.warning-box ul { margin: 4px 0 0; padding-left: 18px; }
table { width: 100%; border-collapse: collapse; table-layout: fixed; }
table.table-auto { table-layout: auto; }
th, td { border-bottom: 1px solid color-mix(in srgb, currentColor 18%, transparent); padding: 5px 8px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
thead th { background: color-mix(in srgb, currentColor 6%, transparent); border-top: 1px solid color-mix(in srgb, currentColor 35%, transparent); border-bottom: 1px solid color-mix(in srgb, currentColor 35%, transparent); font-weight: 600; }
.w-acct { width: 18%; }
.w-amt { width: 24%; }
.indent { padding-left: 20px; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; opacity: 0.78; }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
tr.section-head td { background: color-mix(in srgb, currentColor 4%, transparent); font-weight: 600; padding-top: 8px; }
tr.subtotal td { font-weight: 600; border-top: 1px solid color-mix(in srgb, currentColor 35%, transparent); }
tr.grand-total td { font-weight: 700; border-top: 1.5px solid currentColor; border-bottom: 2px solid currentColor; background: color-mix(in srgb, currentColor 4%, transparent); }
footer.signatures { margin-top: 28px; page-break-inside: avoid; }
footer.signatures .date { text-align: right; font-style: italic; margin-bottom: 12px; }
footer.signatures .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; text-align: center; }
footer.signatures .role { font-weight: 600; }
footer.signatures .sig-hint { font-style: italic; opacity: 0.72; font-size: 11px; margin-top: 2px; }
@media print {
  body { padding: 0; }
  .hint { display: none; }
  .page-break { page-break-before: always; }
}
</style>
</head>
<body class="bg-background p-5 text-xs leading-relaxed text-foreground print:p-0">
<div class="hint mb-3.5 rounded-md border border-dashed border-border bg-muted/40 px-3 py-2 text-xs print:hidden">${escapeHtml(printHint)}</div>
<div class="draft mb-4 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 font-semibold text-warning">${escapeHtml(copy.draftNotice)}</div>
${mixedNoticeHtml}
<header class="mb-5 border-b-2 border-foreground pb-3">
  <h1 class="mb-2 text-lg font-semibold">${escapeHtml(copy.docTitle)}</h1>
  <dl class="meta grid grid-cols-[150px_1fr] gap-x-3 gap-y-1">
    <dt class="text-muted-foreground">${escapeHtml(copy.entityLabel)}</dt><dd><strong>${escapeHtml(entityName)}</strong></dd>
    <dt class="text-muted-foreground">${escapeHtml(copy.standardLabel)}</dt><dd>${escapeHtml(meta.displayLabel)}</dd>
    <dt class="text-muted-foreground">${escapeHtml(copy.periodLabel)}</dt><dd>${escapeHtml(isEn ? periodRange : periodRangeVi)}</dd>
    <dt class="text-muted-foreground">${escapeHtml(copy.currencyLabel)}</dt><dd class="mono font-mono">${escapeHtml(currency)}</dd>
  </dl>
</header>
${keyVariancesHtml}
${bsHtml}
${isHtml}
${cfHtml}
<footer class="signatures mt-7 break-inside-avoid">
  <div class="date mb-3 text-right italic">${escapeHtml(copy.sigDate)}</div>
  <div class="grid grid-cols-3 gap-4 text-center">
    <div><div class="role font-semibold">${escapeHtml(copy.sigRoles[0])}</div><div class="sig-hint mt-0.5 text-[11px] italic text-muted-foreground">${escapeHtml(copy.sigHints[0])}</div></div>
    <div><div class="role font-semibold">${escapeHtml(copy.sigRoles[1])}</div><div class="sig-hint mt-0.5 text-[11px] italic text-muted-foreground">${escapeHtml(copy.sigHints[1])}</div></div>
    <div><div class="role font-semibold">${escapeHtml(copy.sigRoles[2])}</div><div class="sig-hint mt-0.5 text-[11px] italic text-muted-foreground">${escapeHtml(copy.sigHints[2])}</div></div>
  </div>
</footer>
</body>
</html>`;
}

/** Builds a safe fallback download filename for the printable HTML document. */
export function internationalStatementsPrintFilename(
  regime: InternationalAccountingRegime,
  periodLabel: string,
  orgName?: string,
): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
  const parts = ['financial-statements', clean(regime), clean(periodLabel), ...(orgName ? [clean(orgName)] : [])].filter(Boolean);
  return `${parts.join('-')}.html`;
}

/**
 * Opens the printable document in a new tab (Blob URL, opener cleared, location.replace)
 * and falls back to downloading the HTML file when popups are blocked. Returns true when a tab opened.
 */
export function openPrintableInternationalStatements(html: string, fallbackFilename: string): boolean {
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let win: Window | null = null;
  try {
    win = window.open('', '_blank');
    if (win) {
      try {
        win.opener = null;
      } catch {
        // Ignore if opener is read-only in a restricted browser context.
      }
      win.location.replace(url);
      setTimeout(() => {
        URL.revokeObjectURL(url);
      }, 60_000);
      return true;
    }
  } catch {
    try {
      win?.close();
    } catch {
      // Ignore: tab may already be closed.
    }
  }
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fallbackFilename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 60_000);
  return false;
}
