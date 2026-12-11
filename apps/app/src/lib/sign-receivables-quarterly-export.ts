// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 8 Package AB / Slice 45 (#8003, Refs #3318, #3319):
// Quarterly contract & VietQR receivables accountant export:
//   - Multi-sheet .xlsx workbook via apps/app/src/lib/xlsx.ts (zero new dependencies)
//   - Formula-injection neutralization (^[=+\-@\t\r] on raw & trimStart)
//   - Print/PDF-ready A4 HTML summary with full HTML escaping and tabular-nums
import type {
  SignInstallmentPortfolioContractSummary,
  SignInstallmentPortfolioItem,
  SignInstallmentPortfolioQuarter,
  SignInstallmentPortfolioSummary,
  SignInstallmentRowBucket,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { writeWorkbook, type WorksheetSpec } from './xlsx.ts';

const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r]/;

interface QuarterlyReceivablesExportLabels {
  reportTitle: string;
  periodLabel: string;
  sheetSummaryHeaderMetric: string;
  sheetSummaryHeaderValue: string;
  metricPeriod: string;
  metricOrgName: string;
  metricReportDate: string;
  metricDistinctContracts: string;
  metricSignedContracts: string;
  metricTotalValueVnd: string;
  metricCollectedVnd: string;
  metricPendingVnd: string;
  metricOverdueVnd: string;
  metricWaivedVnd: string;
  colContract: string;
  colCounterparty: string;
  colInstallment: string;
  colAmountVnd: string;
  colDueDate: string;
  colStatus: string;
  colPaymentCode: string;
  colPaidAt: string;
  colReminderCount: string;
  printSectionSummary: string;
  printSectionDetails: string;
  printEmptyDetails: string;
  printSignPreparedBy: string;
  printSignChiefAccountant: string;
  printSignDirector: string;
  bucketLabels: Readonly<Record<SignInstallmentRowBucket, string>>;
}

export interface QuarterlyReceivablesExportInput {
  locale: 'vi' | 'en';
  orgName: string;
  todayYmd: string;
  quarter?: SignInstallmentPortfolioQuarter | undefined;
  year?: number | undefined;
  summary: SignInstallmentPortfolioSummary;
  contractSummary?: SignInstallmentPortfolioContractSummary | undefined;
  items: readonly Pick<
    SignInstallmentPortfolioItem,
    | 'envelopeId'
    | 'envelopeTitle'
    | 'envelopeStatus'
    | 'signerName'
    | 'seq'
    | 'label'
    | 'amount'
    | 'dueDate'
    | 'bucket'
    | 'paymentCode'
    | 'paidAt'
    | 'reminderCount'
  >[];
  labels: QuarterlyReceivablesExportLabels;
}

export function neutralizeSpreadsheetCell(raw: string): string {
  const needsNeutralize =
    FORMULA_INJECTION_PREFIX.test(raw) || FORMULA_INJECTION_PREFIX.test(raw.trimStart());
  return needsNeutralize ? `'${raw}` : raw;
}

export function escapeQuarterlyHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function exactVndDecimal(raw: string): string {
  try {
    return new Decimal(raw).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
  } catch {
    return '0';
  }
}

function addVndDecimals(a: string, b: string): string {
  return new Decimal(exactVndDecimal(a))
    .plus(new Decimal(exactVndDecimal(b)))
    .toFixed(0);
}

function formatVndGrouped(raw: string, locale: 'vi' | 'en'): string {
  const fixed = exactVndDecimal(raw);
  const sep = locale === 'en' ? ',' : '.';
  return `${fixed.replace(/\B(?=(\d{3})+(?!\d))/g, sep)} VND`;
}

function resolveContractSummary(
  input: QuarterlyReceivablesExportInput,
): SignInstallmentPortfolioContractSummary {
  if (input.contractSummary) return input.contractSummary;
  const distinct = new Set<string>();
  const signed = new Set<string>();
  for (const item of input.items) {
    distinct.add(item.envelopeId);
    if (item.envelopeStatus === 'completed') {
      signed.add(item.envelopeId);
    }
  }
  const totalContractValueVnd = new Decimal(exactVndDecimal(input.summary.overdueTotal))
    .plus(new Decimal(exactVndDecimal(input.summary.dueSoonTotal)))
    .plus(new Decimal(exactVndDecimal(input.summary.pendingTotal)))
    .plus(new Decimal(exactVndDecimal(input.summary.paidTotal)))
    .toFixed(0);
  return {
    distinctContracts: distinct.size,
    signedContracts: signed.size,
    totalContractValueVnd,
  };
}

export function buildQuarterlyReceivablesWorkbook(
  input: QuarterlyReceivablesExportInput,
): Uint8Array {
  const contractSummary = resolveContractSummary(input);
  const pendingCombinedVnd = addVndDecimals(
    input.summary.pendingTotal,
    input.summary.dueSoonTotal,
  );
  const collectedVnd = exactVndDecimal(input.summary.paidTotal);
  const overdueVnd = exactVndDecimal(input.summary.overdueTotal);
  const waivedVnd = exactVndDecimal(input.summary.waivedTotal);
  const totalValueVnd = exactVndDecimal(contractSummary.totalContractValueVnd);

  const summarySheet: WorksheetSpec = {
    name: 'Tong hop quy',
    widths: [36, 32],
    headerRows: 1,
    textColumns: [0],
    rows: [
      [
        neutralizeSpreadsheetCell(input.labels.sheetSummaryHeaderMetric),
        neutralizeSpreadsheetCell(input.labels.sheetSummaryHeaderValue),
      ],
      [
        neutralizeSpreadsheetCell(input.labels.metricPeriod),
        neutralizeSpreadsheetCell(input.labels.periodLabel),
      ],
      [
        neutralizeSpreadsheetCell(input.labels.metricOrgName),
        neutralizeSpreadsheetCell(input.orgName),
      ],
      [
        neutralizeSpreadsheetCell(input.labels.metricReportDate),
        neutralizeSpreadsheetCell(input.todayYmd),
      ],
      [
        neutralizeSpreadsheetCell(input.labels.metricSignedContracts),
        String(contractSummary.signedContracts),
      ],
      [
        neutralizeSpreadsheetCell(input.labels.metricDistinctContracts),
        String(contractSummary.distinctContracts),
      ],
      [neutralizeSpreadsheetCell(input.labels.metricTotalValueVnd), totalValueVnd],
      [neutralizeSpreadsheetCell(input.labels.metricCollectedVnd), collectedVnd],
      [neutralizeSpreadsheetCell(input.labels.metricPendingVnd), pendingCombinedVnd],
      [neutralizeSpreadsheetCell(input.labels.metricOverdueVnd), overdueVnd],
      [neutralizeSpreadsheetCell(input.labels.metricWaivedVnd), waivedVnd],
    ],
  };

  const detailHeader = [
    input.labels.colContract,
    input.labels.colCounterparty,
    input.labels.colInstallment,
    input.labels.colAmountVnd,
    input.labels.colDueDate,
    input.labels.colStatus,
    input.labels.colPaymentCode,
    input.labels.colPaidAt,
    input.labels.colReminderCount,
  ].map(neutralizeSpreadsheetCell);

  const detailRows: string[][] = [detailHeader];
  for (const item of input.items) {
    const installmentText = `#${String(item.seq)} - ${item.label}`;
    const paidDate = item.paidAt ? item.paidAt.slice(0, 10) : '';
    const statusLabel = input.labels.bucketLabels[item.bucket] ?? item.bucket;
    detailRows.push([
      neutralizeSpreadsheetCell(item.envelopeTitle),
      neutralizeSpreadsheetCell(item.signerName ?? ''),
      neutralizeSpreadsheetCell(installmentText),
      exactVndDecimal(item.amount),
      neutralizeSpreadsheetCell(item.dueDate ?? ''),
      neutralizeSpreadsheetCell(statusLabel),
      neutralizeSpreadsheetCell(item.paymentCode),
      neutralizeSpreadsheetCell(paidDate),
      String(item.reminderCount),
    ]);
  }

  const detailSheet: WorksheetSpec = {
    name: 'Chi tiet dot thanh toan',
    widths: [32, 24, 24, 18, 14, 16, 16, 14, 12],
    headerRows: 1,
    textColumns: [0, 1, 2, 4, 5, 6, 7],
    amountColumns: [3],
    rows: detailRows,
  };

  return writeWorkbook([summarySheet, detailSheet]);
}

export function quarterlyReceivablesWorkbookFilename(
  quarter?: SignInstallmentPortfolioQuarter,
  year?: number,
  todayYmd?: string,
): string {
  if (quarter && year) {
    return `ludy-sign-receivables-${quarter}-${String(year)}.xlsx`;
  }
  const safeDate =
    todayYmd && /^\d{4}-\d{2}-\d{2}$/.test(todayYmd) ? todayYmd : 'export';
  return `ludy-sign-receivables-${safeDate}.xlsx`;
}

export function downloadQuarterlyReceivablesWorkbook(
  filename: string,
  bytes: Uint8Array,
): void {
  const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export function buildQuarterlyReceivablesPrintHtml(
  input: QuarterlyReceivablesExportInput,
): string {
  const contractSummary = resolveContractSummary(input);
  const pendingCombinedVnd = addVndDecimals(
    input.summary.pendingTotal,
    input.summary.dueSoonTotal,
  );
  const lang = input.locale === 'en' ? 'en' : 'vi';

  const summaryCards = [
    {
      label: input.labels.metricSignedContracts,
      value: String(contractSummary.signedContracts),
    },
    {
      label: input.labels.metricDistinctContracts,
      value: String(contractSummary.distinctContracts),
    },
    {
      label: input.labels.metricTotalValueVnd,
      value: formatVndGrouped(contractSummary.totalContractValueVnd, input.locale),
    },
    {
      label: input.labels.metricCollectedVnd,
      value: formatVndGrouped(input.summary.paidTotal, input.locale),
    },
    {
      label: input.labels.metricPendingVnd,
      value: formatVndGrouped(pendingCombinedVnd, input.locale),
    },
    {
      label: input.labels.metricOverdueVnd,
      value: formatVndGrouped(input.summary.overdueTotal, input.locale),
    },
  ];

  const rowsHtml =
    input.items.length === 0
      ? `<tr><td colspan="8" class="empty">${escapeQuarterlyHtml(input.labels.printEmptyDetails)}</td></tr>`
      : input.items
          .map((item) => {
            const paidDate = item.paidAt ? item.paidAt.slice(0, 10) : '-';
            const statusText = input.labels.bucketLabels[item.bucket] ?? item.bucket;
            return `<tr>
  <td>${escapeQuarterlyHtml(item.envelopeTitle)}</td>
  <td>${escapeQuarterlyHtml(item.signerName ?? '-')}</td>
  <td>${escapeQuarterlyHtml(`#${String(item.seq)} - ${item.label}`)}</td>
  <td class="num">${escapeQuarterlyHtml(formatVndGrouped(item.amount, input.locale))}</td>
  <td class="num">${escapeQuarterlyHtml(item.dueDate ?? '-')}</td>
  <td>${escapeQuarterlyHtml(statusText)}</td>
  <td class="mono">${escapeQuarterlyHtml(item.paymentCode)}</td>
  <td class="num">${escapeQuarterlyHtml(paidDate)}</td>
</tr>`;
          })
          .join('\n');

  const kpiHtml = summaryCards
    .map(
      (card) => `<div class="kpi">
  <div class="kpi-label">${escapeQuarterlyHtml(card.label)}</div>
  <div class="kpi-value num">${escapeQuarterlyHtml(card.value)}</div>
</div>`,
    )
    .join('\n');

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<title>${escapeQuarterlyHtml(input.labels.reportTitle)} - ${escapeQuarterlyHtml(input.labels.periodLabel)}</title>
<style>
@page { size: A4 landscape; margin: 14mm; }
* { box-sizing: border-box; }
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: CanvasText; background: Canvas; margin: 0; padding: 20px; font-size: 12px; line-height: 1.45; }
.header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid currentColor; padding-bottom: 12px; margin-bottom: 16px; }
.org { font-size: 13px; font-weight: 600; opacity: 0.8; }
h1 { margin: 4px 0 0; font-size: 18px; font-weight: 700; }
.meta { text-align: right; font-size: 12px; opacity: 0.78; }
h2 { font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.03em; margin: 16px 0 8px; }
.kpis { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-bottom: 16px; }
.kpi { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius: 6px; padding: 10px 12px; }
.kpi-label { font-size: 11px; opacity: 0.72; }
.kpi-value { font-size: 15px; font-weight: 700; margin-top: 4px; }
.num { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
.kpi .num { text-align: left; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; white-space: nowrap; }
table { width: 100%; border-collapse: collapse; margin-top: 8px; }
th, td { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); padding: 6px 8px; text-align: left; vertical-align: top; }
th { background: color-mix(in srgb, currentColor 6%, transparent); font-weight: 600; font-size: 11px; }
td.empty { text-align: center; opacity: 0.65; padding: 16px; }
.signatures { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; margin-top: 32px; text-align: center; page-break-inside: avoid; }
.sig-title { font-weight: 600; font-size: 12px; margin-bottom: 56px; }
@media print { body { padding: 0; } }
</style>
</head>
<body>
<div class="header">
  <div>
    <div class="org">${escapeQuarterlyHtml(input.orgName)}</div>
    <h1>${escapeQuarterlyHtml(input.labels.reportTitle)}</h1>
  </div>
  <div class="meta">
    <div>${escapeQuarterlyHtml(input.labels.metricPeriod)}: <strong>${escapeQuarterlyHtml(input.labels.periodLabel)}</strong></div>
    <div>${escapeQuarterlyHtml(input.labels.metricReportDate)}: <span class="num">${escapeQuarterlyHtml(input.todayYmd)}</span></div>
  </div>
</div>

<h2>${escapeQuarterlyHtml(input.labels.printSectionSummary)}</h2>
<div class="kpis">
${kpiHtml}
</div>

<h2>${escapeQuarterlyHtml(input.labels.printSectionDetails)}</h2>
<table>
<thead>
<tr>
  <th>${escapeQuarterlyHtml(input.labels.colContract)}</th>
  <th>${escapeQuarterlyHtml(input.labels.colCounterparty)}</th>
  <th>${escapeQuarterlyHtml(input.labels.colInstallment)}</th>
  <th class="num">${escapeQuarterlyHtml(input.labels.colAmountVnd)}</th>
  <th class="num">${escapeQuarterlyHtml(input.labels.colDueDate)}</th>
  <th>${escapeQuarterlyHtml(input.labels.colStatus)}</th>
  <th>${escapeQuarterlyHtml(input.labels.colPaymentCode)}</th>
  <th class="num">${escapeQuarterlyHtml(input.labels.colPaidAt)}</th>
</tr>
</thead>
<tbody>
${rowsHtml}
</tbody>
</table>

<div class="signatures">
  <div><div class="sig-title">${escapeQuarterlyHtml(input.labels.printSignPreparedBy)}</div></div>
  <div><div class="sig-title">${escapeQuarterlyHtml(input.labels.printSignChiefAccountant)}</div></div>
  <div><div class="sig-title">${escapeQuarterlyHtml(input.labels.printSignDirector)}</div></div>
</div>
</body>
</html>`;
}

export function openQuarterlyReceivablesPrintWindow(
  html: string,
  fallbackFilename = 'ludy-sign-receivables-summary.html',
): boolean {
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const win = window.open(url, '_blank', 'noopener,noreferrer');
  if (win) {
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 60_000);
    return true;
  }
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fallbackFilename;
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 10_000);
  return true;
}
