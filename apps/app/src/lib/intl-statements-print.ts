// SPDX-License-Identifier: AGPL-3.0-only
// Client-side printable HTML / PDF export builder for International Financial Statements
// (US GAAP, UK GAAP, IFRS for SMEs; Refs #11830, #11253).
// Uses decimal.js (@ludy/l10n-vn) + CURRENCY_MINOR_UNITS for exact book-currency decimal formatting
// and escapes all HTML entities before rendering into a print-optimized document.
import {
  ACCOUNTING_STANDARD_META,
  CURRENCY_MINOR_UNITS,
  type InternationalAccountingRegime,
  type InternationalStatementsPayload,
  type IntlReportLineOut,
  type IntlReportSectionOut,
  type IntlUnmappedRowOut,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';

function escapeHtml(value: string | null | undefined): string {
  return (value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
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

function renderSectionRows(section: IntlReportSectionOut, currency: string, locale: 'en' | 'vi'): string {
  const isEn = locale === 'en';
  const sectionLabel = isEn ? section.labelEn : section.labelVi;
  const totalLabel = isEn ? `Total ${sectionLabel}` : `Cộng ${sectionLabel}`;
  const lineRows = section.lines
    .map((line: IntlReportLineOut) => {
      const label = isEn ? line.labelEn : line.labelVi;
      const codes = line.accountCodes && line.accountCodes.length > 0 ? line.accountCodes.join(', ') : '';
      const cls = line.total ? ' class="subtotal"' : '';
      return `<tr${cls}><td class="indent">${escapeHtml(label)}</td><td class="mono">${escapeHtml(codes)}</td><td class="num">${escapeHtml(formatIntlPrintAmount(line.amount, currency))}</td></tr>`;
    })
    .join('\n');
  return [
    `<tr class="section-head"><td colspan="3">${escapeHtml(sectionLabel)}</td></tr>`,
    lineRows,
    `<tr class="subtotal"><td>${escapeHtml(totalLabel)}</td><td></td><td class="num">${escapeHtml(formatIntlPrintAmount(section.total, currency))}</td></tr>`,
  ].join('\n');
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
      return `<li><span class="mono">${escapeHtml(u.accountCode)}</span>${desc ? ` ${escapeHtml(desc)}` : ''}: <span class="num">${escapeHtml(formatIntlPrintAmount(u.amount, currency))} ${escapeHtml(currency)}</span></li>`;
    })
    .join('\n');
  return `<div class="warning-box"><strong>${escapeHtml(heading)}</strong><ul>${items}</ul></div>`;
}

export interface InternationalStatementsPrintInput {
  readonly international: InternationalStatementsPayload;
  readonly period: { readonly period?: string; readonly from: string; readonly to: string };
  readonly orgName?: string;
  readonly locale: 'en' | 'vi';
  readonly printHint: string;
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

  const bsTitle = isEn ? bs.titleEn : bs.titleVi;
  const isTitle = isEn ? is.titleEn : is.titleVi;
  const cfTitle = cf ? (isEn ? cf.titleEn : cf.titleVi) : '';

  const bsHtml = `
<section class="statement">
  <div class="statement-head">
    <div>
      <h2>${escapeHtml(bsTitle)}</h2>
      <p class="sub">${escapeHtml(copy.asOf)}</p>
    </div>
    <span class="badge ${bs.balanced ? 'badge-ok' : 'badge-warn'}">${escapeHtml(bs.balanced ? copy.balanced : copy.outOfBalance(bs.diff))}</span>
  </div>
  ${renderUnmapped(bs.unmapped, currency, locale)}
  <table>
    <thead><tr><th>${escapeHtml(copy.colLine)}</th><th class="w-acct">${escapeHtml(copy.colAccounts)}</th><th class="num w-amt">${escapeHtml(copy.colAmount)}</th></tr></thead>
    <tbody>
      ${renderSectionRows(bs.currentAssets, currency, locale)}
      ${renderSectionRows(bs.nonCurrentAssets, currency, locale)}
      <tr class="grand-total"><td>${escapeHtml(pick(bs.totalLabels.totalAssets))}</td><td></td><td class="num">${escapeHtml(formatIntlPrintAmount(bs.totalAssets, currency))}</td></tr>
      ${renderSectionRows(bs.currentLiabilities, currency, locale)}
      ${renderSectionRows(bs.nonCurrentLiabilities, currency, locale)}
      <tr class="grand-total"><td>${escapeHtml(pick(bs.totalLabels.totalLiabilities))}</td><td></td><td class="num">${escapeHtml(formatIntlPrintAmount(bs.totalLiabilities, currency))}</td></tr>
      ${renderSectionRows(bs.equity, currency, locale)}
      <tr class="grand-total"><td>${escapeHtml(pick(bs.totalLabels.totalEquity))}</td><td></td><td class="num">${escapeHtml(formatIntlPrintAmount(bs.totalEquity, currency))}</td></tr>
      <tr class="grand-total"><td>${escapeHtml(pick(bs.totalLabels.totalLiabilitiesAndEquity))}</td><td></td><td class="num">${escapeHtml(formatIntlPrintAmount(bs.totalLiabilitiesAndEquity, currency))}</td></tr>
    </tbody>
  </table>
</section>`;

  const isRows = is.lines
    .map((line) => {
      const label = isEn ? line.labelEn : line.labelVi;
      const codes = line.accountCodes && line.accountCodes.length > 0 ? line.accountCodes.join(', ') : '';
      const cls = line.total ? ' class="grand-total"' : '';
      return `<tr${cls}><td>${escapeHtml(label)}</td><td class="mono">${escapeHtml(codes)}</td><td class="num">${escapeHtml(formatIntlPrintAmount(line.amount, currency))}</td></tr>`;
    })
    .join('\n');

  const isHtml = `
<section class="statement page-break">
  <div class="statement-head">
    <div>
      <h2>${escapeHtml(isTitle)}</h2>
      <p class="sub">${escapeHtml(copy.forPeriod)}</p>
    </div>
  </div>
  ${renderUnmapped(is.unmapped, currency, locale)}
  <table>
    <thead><tr><th>${escapeHtml(copy.colLine)}</th><th class="w-acct">${escapeHtml(copy.colAccounts)}</th><th class="num w-amt">${escapeHtml(copy.colAmount)}</th></tr></thead>
    <tbody>
      ${isRows}
    </tbody>
  </table>
</section>`;

  const cfHtml = cf
    ? `
<section class="statement page-break">
  <div class="statement-head">
    <div>
      <h2>${escapeHtml(cfTitle)}</h2>
      <p class="sub">${escapeHtml(copy.forPeriod)}</p>
    </div>
    <span class="badge ${cf.balanced ? 'badge-ok' : 'badge-warn'}">${escapeHtml(cf.balanced ? copy.balanced : copy.outOfBalance(cf.diff))}</span>
  </div>
  <table>
    <thead><tr><th>${escapeHtml(copy.colLine)}</th><th class="w-acct">${escapeHtml(copy.colAccounts)}</th><th class="num w-amt">${escapeHtml(copy.colAmount)}</th></tr></thead>
    <tbody>
      ${renderSectionRows(cf.operating, currency, locale)}
      ${renderSectionRows(cf.investing, currency, locale)}
      ${renderSectionRows(cf.financing, currency, locale)}
      ${cf.summaryLines
        .map((line) => {
          const label = isEn ? line.labelEn : line.labelVi;
          const codes = line.accountCodes && line.accountCodes.length > 0 ? line.accountCodes.join(', ') : '';
          const cls = line.total ? ' class="grand-total"' : '';
          return `<tr${cls}><td>${escapeHtml(label)}</td><td class="mono">${escapeHtml(codes)}</td><td class="num">${escapeHtml(formatIntlPrintAmount(line.amount, currency))}</td></tr>`;
        })
        .join('\n')}
    </tbody>
  </table>
</section>`
    : '';

  return `<!DOCTYPE html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(copy.docTitle)}</title>
<style>
@page { size: A4; margin: 14mm; }
* { box-sizing: border-box; }
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #111827; background: #ffffff; margin: 0; padding: 20px; font-size: 12px; line-height: 1.45; }
.hint { border: 1px dashed #9ca3af; background: #f9fafb; padding: 8px 12px; margin-bottom: 14px; border-radius: 6px; font-size: 12px; }
.draft { border: 1px solid #f59e0b; background: #fffbeb; color: #92400e; padding: 8px 12px; margin-bottom: 16px; border-radius: 6px; font-weight: 600; }
header { border-bottom: 2px solid #111827; padding-bottom: 12px; margin-bottom: 20px; }
header h1 { margin: 0 0 8px; font-size: 18px; }
dl.meta { display: grid; grid-template-columns: 150px 1fr; gap: 3px 12px; margin: 0; }
dl.meta dt { color: #4b5563; }
dl.meta dd { margin: 0; }
section.statement { margin-bottom: 24px; }
.statement-head { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; margin-bottom: 8px; }
.statement-head h2 { margin: 0; font-size: 15px; }
.sub { margin: 2px 0 0; color: #4b5563; font-size: 11px; }
.badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }
.badge-ok { background: #ecfdf5; color: #065f46; border: 1px solid #a7f3d0; }
.badge-warn { background: #fffbeb; color: #92400e; border: 1px solid #fcd34d; }
.warning-box { border: 1px solid #fcd34d; background: #fffbeb; color: #92400e; padding: 8px 10px; margin-bottom: 10px; border-radius: 6px; }
.warning-box ul { margin: 4px 0 0; padding-left: 18px; }
table { width: 100%; border-collapse: collapse; table-layout: fixed; }
th, td { border-bottom: 1px solid #e5e7eb; padding: 5px 8px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
thead th { background: #f3f4f6; border-top: 1px solid #9ca3af; border-bottom: 1px solid #9ca3af; font-weight: 600; }
.w-acct { width: 18%; }
.w-amt { width: 24%; }
.indent { padding-left: 20px; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; color: #4b5563; }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
tr.section-head td { background: #f9fafb; font-weight: 600; padding-top: 8px; }
tr.subtotal td { font-weight: 600; border-top: 1px solid #9ca3af; }
tr.grand-total td { font-weight: 700; border-top: 1.5px solid #111827; border-bottom: 2px solid #111827; background: #f9fafb; }
footer.signatures { margin-top: 28px; page-break-inside: avoid; }
footer.signatures .date { text-align: right; font-style: italic; margin-bottom: 12px; }
footer.signatures .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; text-align: center; }
footer.signatures .role { font-weight: 600; }
footer.signatures .sig-hint { font-style: italic; color: #6b7280; font-size: 11px; margin-top: 2px; }
@media print {
  body { padding: 0; }
  .hint { display: none; }
  .page-break { page-break-before: always; }
}
</style>
</head>
<body>
<div class="hint">${escapeHtml(printHint)}</div>
<div class="draft">${escapeHtml(copy.draftNotice)}</div>
<header>
  <h1>${escapeHtml(copy.docTitle)}</h1>
  <dl class="meta">
    <dt>${escapeHtml(copy.entityLabel)}</dt><dd><strong>${escapeHtml(entityName)}</strong></dd>
    <dt>${escapeHtml(copy.standardLabel)}</dt><dd>${escapeHtml(meta.displayLabel)}</dd>
    <dt>${escapeHtml(copy.periodLabel)}</dt><dd>${escapeHtml(isEn ? periodRange : periodRangeVi)}</dd>
    <dt>${escapeHtml(copy.currencyLabel)}</dt><dd class="mono">${escapeHtml(currency)}</dd>
  </dl>
</header>
${bsHtml}
${isHtml}
${cfHtml}
<footer class="signatures">
  <div class="date">${escapeHtml(copy.sigDate)}</div>
  <div class="grid">
    <div><div class="role">${escapeHtml(copy.sigRoles[0])}</div><div class="sig-hint">${escapeHtml(copy.sigHints[0])}</div></div>
    <div><div class="role">${escapeHtml(copy.sigRoles[1])}</div><div class="sig-hint">${escapeHtml(copy.sigHints[1])}</div></div>
    <div><div class="role">${escapeHtml(copy.sigRoles[2])}</div><div class="sig-hint">${escapeHtml(copy.sigHints[2])}</div></div>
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
