// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 23 Package B / Slice 84 (#8634): Pure helpers for collected signer form and pricing responses:
// - Formula-safe UTF-8 BOM CSV builder neutralizing =, +, -, @, tab, CR, and LF prefixes (RFC 4180)
// - Exact Decimal aggregation for VND pricing_table and formula totals (zero JS float math)
// - Deterministic data-hygiene pass (works 100% with AI off):
//   1. Vietnamese tax ID (MST) 10-digit and 13-digit mod-11 checksum validation on MST/tax-labelled fields
//   2. Decimal total outlier detection (>= 5x or <= 1/5x median, plus non-positive totals)
//   3. Blank expected (required) vs blank optional (unhidden) answer counts
import type {
  SignEnvelopeFieldResponsesResult,
  SignFieldResponseCell,
  SignFieldResponseColumn,
  SignFieldResponseRow,
} from '@ludy/kernel-contract';
import { Decimal, parseTaxCode } from '@ludy/l10n-vn';
import { SIGN_NUMBERING_DEFAULT_PATTERN, parseContractNumber } from './sign-contract-numbering.ts';

export const SIGN_FIELD_RESPONSES_CSV_BOM = '\uFEFF';

const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r\n]/;

// Unambiguous Vietnamese and English tax-code field labels/keys (avoids "thong tin" false positives).
const TAX_ID_COLUMN_RE =
  /(?:^|\b)(?:mst|ma\s+so\s+thue|tax\s+code|tax\s+id|taxcode|tax\s+number|enterprise\s+tax)(?:\b|$)/i;

type DecimalInstance = InstanceType<typeof Decimal>;

function trimExactDecimal(dec: DecimalInstance): string {
  const fixed = dec.toFixed();
  if (!fixed.includes('.')) return fixed;
  return fixed.replace(/\.?0+$/, '');
}

export function foldFieldLabelForMatch(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[đĐ]/g, 'd')
    .replace(/[_./-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function isTaxIdResponseColumn(
  col: Pick<SignFieldResponseColumn, 'fieldKey' | 'label'>,
): boolean {
  const foldedKey = foldFieldLabelForMatch(col.fieldKey);
  const foldedLabel = foldFieldLabelForMatch(col.label);
  return TAX_ID_COLUMN_RE.test(foldedKey) || TAX_ID_COLUMN_RE.test(foldedLabel);
}

export type TaxIdValidationResult =
  | {
      readonly valid: true;
      readonly kind: 'enterprise' | 'branch' | 'individual';
      readonly normalized: string;
    }
  | {
      readonly valid: false;
      readonly reason: 'checksum' | 'format';
      readonly normalized: string;
    };

/**
 * Deterministically validates a Vietnamese tax ID (MST) value:
 * - 10 digits: enterprise MST with mod-11 check digit
 * - 13 digits (10 + optional '-' + 3): dependent branch MST (branch suffix != 000 + mod-11 check digit)
 * - 12 digits: individual personal tax code (CCCD per Circular 86/2024)
 */
export function validateVietnameseTaxIdValue(raw: string): TaxIdValidationResult {
  const trimmed = (raw ?? '').trim();
  const compact = trimmed.replace(/[\s.]/g, '');
  const parsed = parseTaxCode(compact);
  if (!parsed) {
    return { valid: false, reason: 'format', normalized: trimmed };
  }
  if (parsed.kind === 'branch' && parsed.normalized.endsWith('-000')) {
    return { valid: false, reason: 'format', normalized: parsed.normalized };
  }
  if (parsed.checksumValid === false) {
    return { valid: false, reason: 'checksum', normalized: parsed.normalized };
  }
  return {
    valid: true,
    kind: parsed.kind,
    normalized: parsed.normalized,
  };
}

/**
 * Neutralizes spreadsheet formula injection (=, +, -, @, tab, CR, LF on raw or leading-trimmed text)
 * and quotes cells per RFC 4180.
 */
export function sanitizeFieldResponseCsvCell(raw: string): string {
  const value = raw ?? '';
  const needsNeutralize =
    FORMULA_INJECTION_PREFIX.test(value) || FORMULA_INJECTION_PREFIX.test(value.trimStart());
  const safe = needsNeutralize ? `'${value}` : value;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

export function resolveRowContractNumber(
  row: Pick<SignFieldResponseRow, 'title' | 'contractNumber'>,
  customPattern?: string,
): string {
  if (row.contractNumber && (!customPattern || customPattern === SIGN_NUMBERING_DEFAULT_PATTERN)) {
    return row.contractNumber;
  }
  if (customPattern) {
    const customParsed = parseContractNumber(row.title, customPattern);
    if (customParsed) return customParsed.raw;
  }
  if (row.contractNumber) return row.contractNumber;
  return parseContractNumber(row.title)?.raw ?? '';
}

export function formatCompletedTimestampVn(iso: string | null | undefined): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(dt);
  const pick = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? '';
  const y = pick('year');
  const m = pick('month');
  const d = pick('day');
  const hh = pick('hour');
  const mm = pick('minute');
  return y && m && d ? `${y}-${m}-${d} ${hh}:${mm}` : '';
}

export function formatResponseCellForTable(
  cell: SignFieldResponseCell | undefined,
  column: Pick<SignFieldResponseColumn, 'fieldType' | 'currency'>,
  options: {
    readonly yesLabel: string;
    readonly noLabel: string;
    readonly formatMoney?: ((amount: string, currency?: string) => string) | undefined;
  },
): string {
  if (!cell || cell.conditionallyHidden || !cell.filled) return '';
  switch (cell.fieldType) {
    case 'checkbox':
      if (cell.checkedValue === true) return options.yesLabel;
      if (cell.checkedValue === false) return options.noLabel;
      return '';
    case 'pricing_table': {
      const dec = cell.decimalValue ?? cell.displayValue;
      if (!dec) return '';
      const formatted = options.formatMoney
        ? options.formatMoney(dec, column.currency ?? 'VND')
        : dec;
      return cell.packageName ? `${cell.packageName}: ${formatted}` : formatted;
    }
    case 'formula': {
      const dec = cell.decimalValue ?? cell.displayValue;
      if (!dec) return '';
      if (column.currency && options.formatMoney) {
        return options.formatMoney(dec, column.currency);
      }
      return dec;
    }
    case 'number':
      return cell.decimalValue ?? cell.displayValue;
    case 'text':
    case 'dropdown':
    case 'radio':
    case 'date':
      return cell.displayValue;
  }
}

export function formatResponseCellForCsv(
  cell: SignFieldResponseCell | undefined,
  options: {
    readonly yesLabel: string;
    readonly noLabel: string;
  },
): string {
  if (!cell || cell.conditionallyHidden || !cell.filled) return '';
  switch (cell.fieldType) {
    case 'checkbox':
      if (cell.checkedValue === true) return options.yesLabel;
      if (cell.checkedValue === false) return options.noLabel;
      return '';
    case 'pricing_table':
    case 'formula':
    case 'number':
      return cell.decimalValue ?? cell.displayValue;
    case 'text':
    case 'dropdown':
    case 'radio':
    case 'date':
      return cell.displayValue;
  }
}

export interface SignFieldResponsesCsvHeaders {
  readonly contractNumber: string;
  readonly title: string;
  readonly completedAt: string;
  readonly signerName: string;
  readonly signerEmail: string;
  readonly signerRole: string;
  readonly totalValue: string;
  readonly currency: string;
}

export interface BuildFieldResponsesCsvOptions {
  readonly headers: SignFieldResponsesCsvHeaders;
  readonly yesLabel: string;
  readonly noLabel: string;
  readonly customNumberPattern?: string | undefined;
}

export function buildFieldResponsesCsv(
  result: Pick<SignEnvelopeFieldResponsesResult, 'columns' | 'rows'>,
  options: BuildFieldResponsesCsvOptions,
): string {
  const { headers, yesLabel, noLabel, customNumberPattern } = options;
  const dynamicHeaders = result.columns.map((col) =>
    col.currency && !col.label.toUpperCase().includes(col.currency.toUpperCase())
      ? `${col.label} (${col.currency})`
      : col.label,
  );
  const headerCells = [
    headers.contractNumber,
    headers.title,
    headers.completedAt,
    headers.signerName,
    headers.signerEmail,
    headers.signerRole,
    headers.totalValue,
    headers.currency,
    ...dynamicHeaders,
  ];
  const lines: string[] = [headerCells.map(sanitizeFieldResponseCsvCell).join(',')];

  for (const row of result.rows) {
    const fixedCells = [
      resolveRowContractNumber(row, customNumberPattern),
      row.title,
      formatCompletedTimestampVn(row.completedAt),
      row.signerName ?? '',
      row.signerEmail ?? '',
      row.signerRole ?? '',
      row.totalDecimal ?? '',
      row.totalCurrency ?? '',
    ];
    const fieldCells = result.columns.map((col) =>
      formatResponseCellForCsv(row.cells[col.columnKey], { yesLabel, noLabel }),
    );
    lines.push([...fixedCells, ...fieldCells].map(sanitizeFieldResponseCsvCell).join(','));
  }

  return `${SIGN_FIELD_RESPONSES_CSV_BOM}${lines.join('\r\n')}`;
}

export function fieldResponsesCsvFilename(todayYmd?: string, scopeHint?: string | null): string {
  const safeDate = todayYmd && /^\d{4}-\d{2}-\d{2}$/.test(todayYmd) ? todayYmd : 'export';
  const safeScope = scopeHint
    ? foldFieldLabelForMatch(scopeHint)
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 28)
    : '';
  return safeScope
    ? `ludy-sign-field-responses-${safeScope}-${safeDate}.csv`
    : `ludy-sign-field-responses-${safeDate}.csv`;
}

export function sumResponseTotalsVnd(
  rows: readonly Pick<SignFieldResponseRow, 'totalDecimal' | 'totalCurrency'>[],
): { readonly totalVnd: string | null; readonly vndRowCount: number } {
  let sum = new Decimal(0);
  let count = 0;
  for (const row of rows) {
    if (!row.totalDecimal) continue;
    const currency = (row.totalCurrency ?? 'VND').toUpperCase();
    if (currency !== 'VND') continue;
    try {
      const dec = new Decimal(row.totalDecimal);
      if (!dec.isFinite()) continue;
      sum = sum.plus(dec);
      count += 1;
    } catch {
      // Ignore malformed decimal strings defensively.
    }
  }
  return {
    totalVnd: count > 0 ? trimExactDecimal(sum) : null,
    vndRowCount: count,
  };
}

export function isConfidentialFieldResponses(
  data: Pick<SignEnvelopeFieldResponsesResult, 'hasConfidentialRows' | 'rows'> | null | undefined,
): boolean {
  if (!data) return false;
  if (data.hasConfidentialRows) return true;
  return data.rows.some(
    (r) => r.sourceKind === 'hr_contract' || r.sourceKind === 'meeting_minutes',
  );
}

export type FieldResponseHygieneKind =
  | 'malformed_mst'
  | 'decimal_outlier'
  | 'blank_expected'
  | 'blank_optional';

export interface FieldResponseHygieneFinding {
  readonly id: string;
  readonly kind: FieldResponseHygieneKind;
  readonly severity: 'warn' | 'info';
  readonly envelopeId: string;
  readonly envelopeTitle: string;
  readonly columnKey: string;
  readonly columnLabel: string;
  readonly rawValue: string;
  readonly reason?: 'checksum' | 'format' | 'non_positive' | 'high_outlier' | 'low_outlier' | undefined;
  readonly medianDecimal?: string | undefined;
  readonly currency?: string | null | undefined;
}

export interface FieldResponseHygieneReport {
  readonly findings: readonly FieldResponseHygieneFinding[];
  readonly malformedMstCount: number;
  readonly outlierCount: number;
  readonly blankExpectedCount: number;
  readonly blankOptionalCount: number;
}

const OUTLIER_FACTOR = new Decimal(5);

function computeMedianDecimal(sorted: readonly DecimalInstance[]): DecimalInstance | null {
  const n = sorted.length;
  if (n === 0) return null;
  const mid = Math.floor(n / 2);
  if (n % 2 === 1) {
    return sorted[mid] ?? null;
  }
  const left = sorted[mid - 1];
  const right = sorted[mid];
  if (!left || !right) return null;
  return left.plus(right).div(2);
}

/**
 * Deterministic data-hygiene pass across collected completed field responses (100% AI-off):
 * 1. Flags malformed Vietnamese tax IDs (10 or 13 digits failing mod-11 checksum or invalid format) on MST/tax columns.
 * 2. Flags Decimal total outliers (non-positive monetary totals on pricing_table or currency formulas,
 *    or >= 5x / <= 1/5x median across >= 3 positive values; currency-less formulas may legitimately be 0).
 * 3. Counts blank expected (required) vs blank optional (unhidden) answers.
 */
export function runFieldResponsesHygieneCheck(
  data: Pick<SignEnvelopeFieldResponsesResult, 'columns' | 'rows'>,
): FieldResponseHygieneReport {
  const findings: FieldResponseHygieneFinding[] = [];
  let malformedMstCount = 0;
  let outlierCount = 0;
  let blankExpectedCount = 0;
  let blankOptionalCount = 0;

  const taxColumns = new Set(
    data.columns.filter((col) => isTaxIdResponseColumn(col)).map((col) => col.columnKey),
  );

  // 1. Tax ID validation + blank expected vs optional checks
  for (const row of data.rows) {
    for (const col of data.columns) {
      const cell = row.cells[col.columnKey];
      if (!cell || cell.conditionallyHidden) continue;

      if (!cell.filled) {
        if (cell.required) {
          blankExpectedCount += 1;
          findings.push({
            id: `blank-exp:${row.envelopeId}:${col.columnKey}`,
            kind: 'blank_expected',
            severity: 'warn',
            envelopeId: row.envelopeId,
            envelopeTitle: row.title,
            columnKey: col.columnKey,
            columnLabel: col.label,
            rawValue: '',
          });
        } else {
          blankOptionalCount += 1;
          findings.push({
            id: `blank-opt:${row.envelopeId}:${col.columnKey}`,
            kind: 'blank_optional',
            severity: 'info',
            envelopeId: row.envelopeId,
            envelopeTitle: row.title,
            columnKey: col.columnKey,
            columnLabel: col.label,
            rawValue: '',
          });
        }
        continue;
      }

      if (taxColumns.has(col.columnKey) && cell.displayValue.trim().length > 0) {
        const taxCheck = validateVietnameseTaxIdValue(cell.displayValue);
        if (!taxCheck.valid) {
          malformedMstCount += 1;
          findings.push({
            id: `mst:${row.envelopeId}:${col.columnKey}`,
            kind: 'malformed_mst',
            severity: 'warn',
            envelopeId: row.envelopeId,
            envelopeTitle: row.title,
            columnKey: col.columnKey,
            columnLabel: col.label,
            rawValue: cell.displayValue.trim(),
            reason: taxCheck.reason,
          });
        }
      }
    }
  }

  // 2. Decimal total outlier check on pricing_table and formula columns
  for (const col of data.columns) {
    if (col.fieldType !== 'pricing_table' && col.fieldType !== 'formula') continue;
    const positiveEntries: Array<{
      row: SignFieldResponseRow;
      rawDecimal: string;
      dec: DecimalInstance;
    }> = [];

    for (const row of data.rows) {
      const cell = row.cells[col.columnKey];
      if (!cell || cell.conditionallyHidden || !cell.filled || !cell.decimalValue) continue;
      try {
        const dec = new Decimal(cell.decimalValue);
        if (!dec.isFinite()) continue;
        if (dec.lte(0) && (col.fieldType === 'pricing_table' || col.currency !== null)) {
          outlierCount += 1;
          findings.push({
            id: `outlier-nonpos:${row.envelopeId}:${col.columnKey}`,
            kind: 'decimal_outlier',
            severity: 'warn',
            envelopeId: row.envelopeId,
            envelopeTitle: row.title,
            columnKey: col.columnKey,
            columnLabel: col.label,
            rawValue: cell.decimalValue,
            reason: 'non_positive',
            currency: col.currency ?? (col.fieldType === 'pricing_table' ? 'VND' : null),
          });
          continue;
        }
        if (dec.gt(0)) {
          positiveEntries.push({ row, rawDecimal: cell.decimalValue, dec });
        }
      } catch {
        // Ignore unparseable values.
      }
    }

    if (positiveEntries.length >= 3) {
      const sorted = [...positiveEntries].sort((a, b) => a.dec.cmp(b.dec));
      const median = computeMedianDecimal(sorted.map((s) => s.dec));
      if (median && median.gt(0)) {
        const upperBound = median.times(OUTLIER_FACTOR);
        const lowerBound = median.div(OUTLIER_FACTOR);
        const medianStr = trimExactDecimal(median);
        for (const entry of positiveEntries) {
          const isHigh = entry.dec.gte(upperBound);
          const isLow = !isHigh && entry.dec.lte(lowerBound);
          if (isHigh || isLow) {
            outlierCount += 1;
            findings.push({
              id: `outlier:${entry.row.envelopeId}:${col.columnKey}`,
              kind: 'decimal_outlier',
              severity: 'warn',
              envelopeId: entry.row.envelopeId,
              envelopeTitle: entry.row.title,
              columnKey: col.columnKey,
              columnLabel: col.label,
              rawValue: entry.rawDecimal,
              reason: isHigh ? 'high_outlier' : 'low_outlier',
              medianDecimal: medianStr,
              currency: col.currency ?? (col.fieldType === 'pricing_table' ? 'VND' : null),
            });
          }
        }
      }
    }
  }

  return {
    findings,
    malformedMstCount,
    outlierCount,
    blankExpectedCount,
    blankOptionalCount,
  };
}
