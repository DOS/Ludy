// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 13 Package AV / Slice 62 (#8144): Formula-safe UTF-8 CSV export
// for completion rate and turnaround analytics by staff and by template.
// Follows sign-receivables-csv.ts conventions: UTF-8 BOM (\uFEFF), formula-injection
// neutralization (^[=+\-@\t\r] on raw & trimStart), and RFC 4180 quoting.
import type {
  SignAnalyticsStaffRow,
  SignAnalyticsTemplateRow,
  SignAnalyticsWindowDays,
} from '@ludy/kernel-contract';

export const CSV_UTF8_BOM = '\uFEFF';

const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r]/;

export interface SignAnalyticsCsvHeaders {
  name: string;
  sentCount: string;
  completedCount: string;
  inProgressCount: string;
  declinedCount: string;
  expiredCount: string;
  completionRatePct: string;
  avgTurnaroundHours: string;
  medianTurnaroundHours: string;
}

export function sanitizeAnalyticsCsvCell(raw: string): string {
  const needsNeutralize =
    FORMULA_INJECTION_PREFIX.test(raw) || FORMULA_INJECTION_PREFIX.test(raw.trimStart());
  const safe = needsNeutralize ? `'${raw}` : raw;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function buildHeaderLine(headers: SignAnalyticsCsvHeaders): string {
  return [
    headers.name,
    headers.sentCount,
    headers.completedCount,
    headers.inProgressCount,
    headers.declinedCount,
    headers.expiredCount,
    headers.completionRatePct,
    headers.avgTurnaroundHours,
    headers.medianTurnaroundHours,
  ]
    .map(sanitizeAnalyticsCsvCell)
    .join(',');
}

export function buildSignStaffAnalyticsCsv(
  rows: readonly SignAnalyticsStaffRow[],
  headers: SignAnalyticsCsvHeaders,
): string {
  const lines: string[] = [buildHeaderLine(headers)];
  for (const row of rows) {
    const cells = [
      row.displayName,
      String(row.sentCount),
      String(row.completedCount),
      String(row.inProgressCount),
      String(row.declinedCount),
      String(row.expiredCount),
      row.completionRatePct ?? '',
      row.avgTurnaroundHours ?? '',
      row.medianTurnaroundHours ?? '',
    ];
    lines.push(cells.map(sanitizeAnalyticsCsvCell).join(','));
  }
  return `${CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function buildSignTemplateAnalyticsCsv(
  rows: readonly SignAnalyticsTemplateRow[],
  headers: SignAnalyticsCsvHeaders,
  standaloneLabel: string,
  unknownTemplateLabel: string,
): string {
  const lines: string[] = [buildHeaderLine(headers)];
  for (const row of rows) {
    const label =
      row.kind === 'standalone'
        ? standaloneLabel
        : row.templateTitle?.trim() || unknownTemplateLabel;
    const cells = [
      label,
      String(row.sentCount),
      String(row.completedCount),
      String(row.inProgressCount),
      String(row.declinedCount),
      String(row.expiredCount),
      row.completionRatePct ?? '',
      row.avgTurnaroundHours ?? '',
      row.medianTurnaroundHours ?? '',
    ];
    lines.push(cells.map(sanitizeAnalyticsCsvCell).join(','));
  }
  return `${CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function signAnalyticsCsvFilename(
  kind: 'staff' | 'template',
  windowDays: SignAnalyticsWindowDays,
  todayYmd?: string,
): string {
  const safeDate =
    todayYmd && /^\d{4}-\d{2}-\d{2}$/.test(todayYmd) ? todayYmd : 'export';
  return `ludy-sign-analytics-${kind}-${windowDays}d-${safeDate}.csv`;
}

export function downloadSignAnalyticsCsv(filename: string, csvContent: string): void {
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  try {
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 1000);
  } catch (err) {
    anchor.remove();
    URL.revokeObjectURL(url);
    throw err;
  }
}
