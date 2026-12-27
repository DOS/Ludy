// SPDX-License-Identifier: AGPL-3.0-only
// Pure formula-safe UTF-8 BOM CSV builders and Accountant Handover Readiness metrics
// for the 7-account TB Roll-Forward and Carry-Forward Open Items panels (Wave 20-5, issue #12692).
import {
  INVISIBLE_PATTERN,
  type CarryForwardItemContract,
  type CarryForwardListOut,
  type TaxAuditDossierPreviewOut,
  type TbSupportingBalanceChangeContract,
  type TbSupportingFolderStatusContract,
  type TbSupportingRollForwardOut,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';

export const TB_SUPPORTING_CSV_UTF8_BOM = '\uFEFF';

const LEADING_INVISIBLE_RE = new RegExp(`^(?:${INVISIBLE_PATTERN})+`, 'u');
const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_MONTH_RE = /^\d{4}-\d{2}$/;
const SIGNED_NUMBER_RE = /^[+-]?\d+(?:\.\d+)?$/;

function stripLeadingFormulaMasks(text: string): string {
  let cur = text;
  while (cur.length > 0) {
    const before = cur;
    let idx = 0;
    while (idx < cur.length) {
      const cp = cur.codePointAt(idx) ?? 0;
      if (cp <= 0x1f || cp === 0x7f || /\s/.test(cur[idx]!)) {
        idx += cp > 0xffff ? 2 : 1;
      } else {
        break;
      }
    }
    cur = cur.slice(idx).replace(LEADING_INVISIBLE_RE, '');
    if (cur === before) break;
  }
  return cur;
}

/**
 * Neutralizes CSV formula injection (leading =, +, -, @, \t, \r, including after leading
 * ASCII control chars, whitespace, or invisible Unicode chars).
 * Preserves ISO dates, ISO YYYY-MM periods, and (when opted in) plain signed decimal numbers.
 */
export function neutralizeHandoverCsvCell(
  raw: string | number | boolean | null | undefined,
  options: { readonly allowSignedNumber?: boolean } = {},
): string {
  if (raw === null || raw === undefined) return '';
  const text = String(raw);
  if (text.length === 0) return '';
  if (ISO_DATE_RE.test(text) || ISO_MONTH_RE.test(text)) {
    return text;
  }
  if (options.allowSignedNumber && SIGNED_NUMBER_RE.test(text)) {
    return text;
  }
  const trimmedStart = text.trimStart();
  const unmasked = stripLeadingFormulaMasks(text);
  if (
    FORMULA_PREFIX_RE.test(text) ||
    FORMULA_PREFIX_RE.test(trimmedStart) ||
    FORMULA_PREFIX_RE.test(unmasked)
  ) {
    return `'${text}`;
  }
  return text;
}

/**
 * Always RFC 4180 quotes every CSV cell so locale-specific spreadsheet delimiters
 * (e.g. semicolon or tab) cannot split embedded payloads into a new formula cell.
 */
export function escapeHandoverCsvCell(
  raw: string | number | boolean | null | undefined,
  options: { readonly allowSignedNumber?: boolean } = {},
): string {
  const safe = neutralizeHandoverCsvCell(raw, options);
  return `"${safe.replaceAll('"', '""')}"`;
}

function sanitizeFilenameSlug(raw: string): string {
  const cleaned = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'org';
}

function sanitizeFilenamePeriod(raw: string): string {
  const cleaned = raw.replace(/[^0-9A-Za-z-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 16);
  return cleaned || 'period';
}

function safeDecimalString(raw: string | null | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    return money(trimmed).toFixed();
  } catch {
    return trimmed;
  }
}

export interface TbRollForwardCsvLabels {
  readonly headers: {
    readonly period: string;
    readonly priorPeriod: string;
    readonly accountCode: string;
    readonly accountName: string;
    readonly normalSide: string;
    readonly currency: string;
    readonly priorClosing: string;
    readonly currentClosing: string;
    readonly deltaNet: string;
    readonly balanceChange: string;
    readonly folderStatus: string;
    readonly originPeriod: string;
    readonly carriedFromPeriod: string;
    readonly currentDocs: string;
    readonly carriedDocs: string;
    readonly totalDocs: string;
    readonly guidance: string;
  };
  readonly changeLabels: Readonly<Record<TbSupportingBalanceChangeContract, string>>;
  readonly folderStatusLabels: Readonly<Record<TbSupportingFolderStatusContract, string>>;
}

/**
 * Builds a deterministic, formula-safe UTF-8 BOM CSV for the 7-account TB Roll-Forward table
 * using exact decimal.js strings and explicit bookCurrency.
 */
export function buildTbRollForwardCsv(
  rollForward: TbSupportingRollForwardOut,
  options: {
    readonly locale: 'en' | 'vi';
    readonly isGlobal: boolean;
    readonly bookCurrency: string;
    readonly labels: TbRollForwardCsvLabels;
  },
): string {
  const { locale, isGlobal, bookCurrency, labels } = options;
  const h = labels.headers;
  const headerCells = [
    h.period,
    h.priorPeriod,
    h.accountCode,
    h.accountName,
    h.normalSide,
    h.currency,
    h.priorClosing,
    h.currentClosing,
    h.deltaNet,
    h.balanceChange,
    h.folderStatus,
    h.originPeriod,
    h.carriedFromPeriod,
    h.currentDocs,
    h.carriedDocs,
    h.totalDocs,
    h.guidance,
  ];

  const lines: string[] = [headerCells.map((cell) => escapeHandoverCsvCell(cell)).join(',')];

  for (const row of rollForward.accounts) {
    const code = isGlobal ? (row.displayAccountCode ?? row.accountCode) : row.accountCode;
    const accountName = locale === 'en' ? row.accountNameEn : row.accountNameVi;
    const guidance = locale === 'en' ? row.guidanceEn : row.guidanceVi;

    const cells: string[] = [
      escapeHandoverCsvCell(rollForward.month),
      escapeHandoverCsvCell(rollForward.priorMonth),
      escapeHandoverCsvCell(code),
      escapeHandoverCsvCell(accountName),
      escapeHandoverCsvCell(row.normalSide),
      escapeHandoverCsvCell(bookCurrency),
      escapeHandoverCsvCell(safeDecimalString(row.priorClosingNet), { allowSignedNumber: true }),
      escapeHandoverCsvCell(safeDecimalString(row.currentClosingNet), { allowSignedNumber: true }),
      escapeHandoverCsvCell(safeDecimalString(row.deltaNet), { allowSignedNumber: true }),
      escapeHandoverCsvCell(labels.changeLabels[row.balanceChange] ?? row.balanceChange),
      escapeHandoverCsvCell(labels.folderStatusLabels[row.folderStatus] ?? row.folderStatus),
      escapeHandoverCsvCell(row.originPeriodYm ?? ''),
      escapeHandoverCsvCell(row.carriedFromPeriodYm ?? ''),
      escapeHandoverCsvCell(String(row.currentPeriodEvidenceCount), { allowSignedNumber: true }),
      escapeHandoverCsvCell(String(row.carriedEvidenceCount), { allowSignedNumber: true }),
      escapeHandoverCsvCell(String(row.totalEvidenceCount), { allowSignedNumber: true }),
      escapeHandoverCsvCell(guidance),
    ];
    lines.push(cells.join(','));
  }

  return `${TB_SUPPORTING_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function tbRollForwardCsvFilename(slug: string, month: string): string {
  return `${sanitizeFilenameSlug(slug)}-tb-rollforward-${sanitizeFilenamePeriod(month)}.csv`;
}

export interface CarryForwardCsvLabels {
  readonly headers: {
    readonly toMonth: string;
    readonly fromMonth: string;
    readonly itemKind: string;
    readonly status: string;
    readonly summary: string;
    readonly amount: string;
    readonly currency: string;
    readonly sourceRef: string;
    readonly resolvedAt: string;
  };
  readonly kindLabels: Readonly<Record<CarryForwardItemContract['itemKind'], string>>;
  readonly statusLabels: Readonly<Record<CarryForwardItemContract['status'], string>>;
}

function readCarryForwardAmountMeta(meta: Record<string, unknown>): string {
  const rawAmount = meta.amount;
  if (typeof rawAmount === 'string' && rawAmount.trim().length > 0) {
    return safeDecimalString(rawAmount);
  }
  const rawTotal = meta.total;
  if (typeof rawTotal === 'string' && rawTotal.trim().length > 0) {
    return safeDecimalString(rawTotal);
  }
  return '';
}

/**
 * Builds a deterministic, formula-safe UTF-8 BOM CSV for Carry-Forward Open Items
 * with exact decimal.js amounts in the organization's book currency.
 */
export function buildCarryForwardCsv(
  data: CarryForwardListOut,
  options: {
    readonly bookCurrency: string;
    readonly labels: CarryForwardCsvLabels;
  },
): string {
  const { bookCurrency, labels } = options;
  const h = labels.headers;
  const headerCells = [
    h.toMonth,
    h.fromMonth,
    h.itemKind,
    h.status,
    h.summary,
    h.amount,
    h.currency,
    h.sourceRef,
    h.resolvedAt,
  ];

  const lines: string[] = [headerCells.map((cell) => escapeHandoverCsvCell(cell)).join(',')];

  for (const item of data.items) {
    const amount = readCarryForwardAmountMeta(item.metadata);
    const cells: string[] = [
      escapeHandoverCsvCell(data.toMonth),
      escapeHandoverCsvCell(item.fromMonth),
      escapeHandoverCsvCell(labels.kindLabels[item.itemKind] ?? item.itemKind),
      escapeHandoverCsvCell(labels.statusLabels[item.status] ?? item.status),
      escapeHandoverCsvCell(item.summaryCode),
      escapeHandoverCsvCell(amount, { allowSignedNumber: true }),
      escapeHandoverCsvCell(bookCurrency),
      escapeHandoverCsvCell(item.sourceRef),
      escapeHandoverCsvCell(item.resolvedAt ?? ''),
    ];
    lines.push(cells.join(','));
  }

  return `${TB_SUPPORTING_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function carryForwardCsvFilename(slug: string, toMonth: string): string {
  return `${sanitizeFilenameSlug(slug)}-carry-forward-${sanitizeFilenamePeriod(toMonth)}.csv`;
}

/** Triggers a safe client-side UTF-8 CSV download with deferred object URL cleanup. */
export function downloadCsvFile(filename: string, csvContent: string): void {
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click?.();
    if (typeof anchor.remove === 'function') {
      anchor.remove();
    } else {
      anchor.parentNode?.removeChild(anchor);
    }
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
}

export interface HandoverReadinessMetrics {
  readonly totalPeriods: number;
  readonly lockedPeriods: number;
  readonly allPeriodsLocked: boolean;
  readonly tbTrackedCount: number;
  readonly tbReadyCount: number;
  readonly tbAttentionCount: number;
  readonly bankCheckedCount: number;
  readonly bankMismatchedCount: number;
  readonly missingWarningCount: number;
  readonly missingInfoCount: number;
  readonly overallState: 'ready' | 'attention';
}

function isAttentionFolderStatus(status: TbSupportingFolderStatusContract): boolean {
  return (
    status === 'needs_evidence' ||
    status === 'needs_new_evidence' ||
    status === 'partial_settlement_check'
  );
}

/**
 * Pure deterministic summary for the Accountant Handover Readiness badge strip
 * displayed before exporting the 5-folder Supporting Pack ZIP.
 */
export function computeHandoverReadinessMetrics(
  preview: Pick<
    TaxAuditDossierPreviewOut,
    'scope' | 'period' | 'periods' | 'periodStatuses' | 'tbAccountStatuses' | 'missingSourceFindings'
  >,
  rollForward?: Pick<TbSupportingRollForwardOut, 'month' | 'summary'> | undefined,
): HandoverReadinessMetrics {
  const totalPeriods =
    preview.periodStatuses.length > 0 ? preview.periodStatuses.length : preview.periods.length;
  const lockedPeriods = preview.periodStatuses.filter((p) => p.locked).length;
  const allPeriodsLocked = totalPeriods > 0 && lockedPeriods === totalPeriods;

  const useRollForwardSummary =
    rollForward !== undefined && preview.scope === 'month' && rollForward.month === preview.period;
  const tbTrackedCount = useRollForwardSummary
    ? rollForward.summary.trackedAccountCount
    : preview.tbAccountStatuses.length;
  const tbAttentionCount = useRollForwardSummary
    ? rollForward.summary.attentionRequiredCount
    : preview.tbAccountStatuses.filter((row) => isAttentionFolderStatus(row.folderStatus)).length;
  const tbReadyCount = Math.max(0, tbTrackedCount - tbAttentionCount);

  const bankCheckedCount = preview.periodStatuses.reduce(
    (sum, p) => sum + p.bankAccountCheckCount,
    0,
  );
  const bankMismatchedCount = preview.periodStatuses.reduce(
    (sum, p) => sum + p.bankMismatchedCount,
    0,
  );

  const missingWarningCount = preview.missingSourceFindings.filter(
    (f) => f.severity === 'warning',
  ).length;
  const missingInfoCount = preview.missingSourceFindings.length - missingWarningCount;

  const overallState =
    allPeriodsLocked &&
    tbAttentionCount === 0 &&
    bankMismatchedCount === 0 &&
    missingWarningCount === 0
      ? 'ready'
      : 'attention';

  return {
    totalPeriods,
    lockedPeriods,
    allPeriodsLocked,
    tbTrackedCount,
    tbReadyCount,
    tbAttentionCount,
    bankCheckedCount,
    bankMismatchedCount,
    missingWarningCount,
    missingInfoCount,
    overallState,
  };
}
