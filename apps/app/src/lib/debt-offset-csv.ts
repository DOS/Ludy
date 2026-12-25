// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic decimal.js netting KPI summary, bounded partial-offset amount validation
// honoring CURRENCY_MINOR_UNITS, regime COA resolution (VN 131/331 vs Global 1100/2000),
// and formula-safe RFC 4180 CRLF UTF-8 BOM audit CSV export for mutual AR/AP debt offset.
import {
  CURRENCY_MINOR_UNITS,
  isInternationalRegime,
  vietnamToday,
  type AccountingRegime,
  type DebtOffsetCandidate,
  type DebtOffsetCandidates,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import type { Locale } from '../i18n/locale.ts';
import { readDecimal, showDecimal } from './decimal-input.ts';
import { sanitizeDownloadFilename } from './save-file.ts';

export const DEBT_OFFSET_CSV_UTF8_BOM = '\uFEFF';
export const DEBT_OFFSET_CSV_REVOKE_DELAY_MS = 1000;

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
// Strip standard whitespace plus invisible Unicode format/control/filler characters
// before testing for spreadsheet formula triggers (=, +, -, @, \t, \r, \n).
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/u;
const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const WHOLE_DIGITS_RE = /^\d+$/;
const GROUPED_WHOLE_RE = /^(?:\d{1,3}(?:\.\d{3})+|\d{1,3}(?:,\d{3})+|\d{1,3}(?: \d{3})+)$/;
const DECIMAL_PLAIN_RE = /^\d+(?:\.\d+)?$/;
const DECIMAL_COMMA_GROUPED_RE = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;
const DECIMAL_SPACE_GROUPED_RE = /^\d{1,3}(?: \d{3})+(?:\.\d+)?$/;
const DECIMAL_DOT_GROUPED_COMMA_RE = /^\d{1,3}(?:\.\d{3})+(?:,\d+)?$/;
const DECIMAL_COMMA_SIMPLE_RE = /^\d+,\d+$/;
const AMBIGUOUS_COMMA_THREE_RE = /^\d{1,3},\d{3}$/;
const AMBIGUOUS_DOT_THREE_RE = /^\d{1,3}\.\d{3}$/;
const MAX_INTEGER_DIGITS = 15;

export interface DebtOffsetAccountPair {
  readonly receivable: string;
  readonly payable: string;
}

export interface DebtOffsetKpiSummary {
  readonly candidateCount: number;
  readonly totalOpenReceivable: string;
  readonly totalOpenPayable: string;
  readonly totalMaxOffsetable: string;
  readonly cashConserved: string;
  readonly remainingReceivable: string;
  readonly remainingPayable: string;
}

export type PartialOffsetValidationResult =
  | {
      readonly ok: true;
      readonly canonical: string;
      readonly isFullOffset: boolean;
      readonly remainingReceivable: string;
      readonly remainingPayable: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'empty'
        | 'invalid_format'
        | 'must_be_positive'
        | 'exceeds_max'
        | 'too_many_decimals';
      readonly maxDecimals?: number | undefined;
    };

export interface DebtOffsetCsvLabels {
  readonly headers: {
    readonly asOf: string;
    readonly partyId: string;
    readonly partyName: string;
    readonly receivableAccount: string;
    readonly openReceivable: string;
    readonly payableAccount: string;
    readonly openPayable: string;
    readonly maxOffsetable: string;
    readonly remainingReceivable: string;
    readonly remainingPayable: string;
    readonly currency: string;
    readonly notes: string;
  };
  readonly truncatedRowLabel: string;
  readonly truncatedNote: string;
}

/**
 * Resolves canonical mutual-offset receivable/payable account codes matching
 * modules/finance/src/debt-offset.ts (`debtOffsetAccountsForRegime`):
 * - Vietnam (TT133 / TT99): 131 / 331
 * - Global (US GAAP / UK GAAP / IFRS for SMEs): 1100 / 2000
 */
export function resolveDebtOffsetAccounts(options: {
  readonly regime?: AccountingRegime | null | undefined;
  readonly isGlobalPack?: boolean | undefined;
}): DebtOffsetAccountPair {
  if (options.regime !== undefined && options.regime !== null) {
    return isInternationalRegime(options.regime)
      ? { receivable: '1100', payable: '2000' }
      : { receivable: '131', payable: '331' };
  }
  if (options.isGlobalPack) {
    return { receivable: '1100', payable: '2000' };
  }
  return { receivable: '131', payable: '331' };
}

/**
 * Returns ISO 4217 minor-unit scale from CURRENCY_MINOR_UNITS
 * (0 for VND/JPY/KRW, 2 for USD/EUR/GBP/SGD, 3 for KWD/BHD, 4 for CLF).
 */
export function debtOffsetMinorUnits(currency: string | null | undefined): number {
  const code = (currency ?? '').trim().toUpperCase();
  if (!code) return 0;
  return Object.hasOwn(CURRENCY_MINOR_UNITS, code) ? CURRENCY_MINOR_UNITS[code]! : 2;
}

function canonicalDecimal(value: DecimalValue): string {
  if (!value.isFinite() || value.isZero()) return '0';
  const fixed = value.toFixed();
  const trimmed = fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
  return trimmed === '-0' || trimmed === '' ? '0' : trimmed;
}

function parseNonNegativeDecimal(raw: string | null | undefined): DecimalValue {
  if (typeof raw !== 'string') return new Decimal(0);
  const trimmed = raw.trim();
  if (!SAFE_SIGNED_DECIMAL_RE.test(trimmed)) return new Decimal(0);
  try {
    const dec = new Decimal(trimmed);
    return dec.isFinite() && dec.greaterThan(0) ? dec : new Decimal(0);
  } catch {
    return new Decimal(0);
  }
}

/**
 * Deterministically aggregates mutual AR/AP debt offset KPI totals using decimal.js
 * (zero JS floating-point math): open AR, open AP, maximum offsetable, cash conserved,
 * and post-netting remaining AR/AP.
 */
export function summarizeDebtOffsetCandidates(
  candidates: readonly DebtOffsetCandidate[],
): DebtOffsetKpiSummary {
  let openAr: DecimalValue = new Decimal(0);
  let openAp: DecimalValue = new Decimal(0);
  let maxOffsetable: DecimalValue = new Decimal(0);

  for (const candidate of candidates) {
    const ar = parseNonNegativeDecimal(candidate.open131);
    const ap = parseNonNegativeDecimal(candidate.open331);
    const offset = parseNonNegativeDecimal(candidate.offsetable);
    openAr = openAr.plus(ar);
    openAp = openAp.plus(ap);
    maxOffsetable = maxOffsetable.plus(offset);
  }

  const remainingAr = openAr.minus(maxOffsetable);
  const remainingAp = openAp.minus(maxOffsetable);

  return {
    candidateCount: candidates.length,
    totalOpenReceivable: canonicalDecimal(openAr),
    totalOpenPayable: canonicalDecimal(openAp),
    totalMaxOffsetable: canonicalDecimal(maxOffsetable),
    cashConserved: canonicalDecimal(maxOffsetable),
    remainingReceivable: canonicalDecimal(remainingAr.greaterThan(0) ? remainingAr : new Decimal(0)),
    remainingPayable: canonicalDecimal(remainingAp.greaterThan(0) ? remainingAp : new Decimal(0)),
  };
}

/**
 * Formats the initial full-offset default amount for a candidate into the input box,
 * respecting CURRENCY_MINOR_UNITS and active locale without ever rounding up above maxOffsetable.
 */
export function formatInitialOffsetAmount(
  maxOffsetable: string,
  currency: string,
  locale: Locale,
): string {
  const minor = debtOffsetMinorUnits(currency);
  const parsed = parseNonNegativeDecimal(maxOffsetable);
  if (parsed.lessThanOrEqualTo(0)) return '';
  const floored = parsed.toDecimalPlaces(minor, Decimal.ROUND_DOWN);
  const canonical = canonicalDecimal(floored);
  if (canonical === '0') return '';
  return minor > 0 ? showDecimal(canonical, locale) : canonical;
}

/**
 * Reformats a typed partial-offset amount when the UI locale switches mid-edit so
 * decimal and thousands separators never flip meaning.
 */
export function reformatOffsetAmountOnLocaleChange(
  rawText: string,
  fromLocale: Locale,
  toLocale: Locale,
  currency: string,
): { readonly text: string; readonly locale: Locale } {
  if (fromLocale === toLocale || rawText.trim() === '') {
    return { text: rawText, locale: toLocale };
  }
  const parsed = parseTypedDecimalString(rawText, currency, fromLocale);
  if (!parsed.ok) {
    return { text: rawText, locale: fromLocale };
  }
  const minor = debtOffsetMinorUnits(currency);
  const reformatted = minor > 0 ? showDecimal(parsed.plain, toLocale) : parsed.plain;
  return { text: reformatted, locale: toLocale };
}

function parseTypedDecimalString(
  rawText: string,
  currency: string,
  locale?: Locale,
):
  | { readonly ok: true; readonly plain: string; readonly fractionLength: number }
  | { readonly ok: false; readonly reason: 'empty' | 'invalid_format' | 'too_many_decimals'; readonly maxDecimals?: number } {
  const minor = debtOffsetMinorUnits(currency);
  const trimmed = rawText.trim().replace(/\s+/g, ' ');
  if (trimmed === '') {
    return { ok: false, reason: 'empty' };
  }
  if (trimmed.startsWith('-') || trimmed.startsWith('+')) {
    return { ok: false, reason: 'invalid_format' };
  }

  if (minor === 0) {
    // Reject any decimal fraction explicitly for 0-minor-unit currencies (VND, JPY, KRW).
    if (WHOLE_DIGITS_RE.test(trimmed)) {
      const normalized = trimmed.replace(/^0+(?=\d)/, '');
      return { ok: true, plain: normalized, fractionLength: 0 };
    }
    if (GROUPED_WHOLE_RE.test(trimmed)) {
      // Single dot or comma with 3 digits like "100.000" or "100,000" is standard thousands grouping for VND/JPY.
      const normalized = trimmed.replace(/[ .,]/g, '').replace(/^0+(?=\d)/, '');
      return { ok: true, plain: normalized, fractionLength: 0 };
    }
    // Check if user typed a decimal fraction (e.g., "100.5", "100,50", "1.000,5", "1,000.5")
    if (
      DECIMAL_PLAIN_RE.test(trimmed) ||
      DECIMAL_COMMA_SIMPLE_RE.test(trimmed) ||
      DECIMAL_COMMA_GROUPED_RE.test(trimmed) ||
      DECIMAL_DOT_GROUPED_COMMA_RE.test(trimmed)
    ) {
      return { ok: false, reason: 'too_many_decimals', maxDecimals: 0 };
    }
    return { ok: false, reason: 'invalid_format' };
  }

  let plain: string | null = null;
  if (locale !== undefined) {
    const read = readDecimal(trimmed, locale);
    if (read.kind === 'ok') {
      plain = read.value;
    } else if (locale === 'vi' && /^\d{1,3}(?: \d{3})+(?:,\d+)?$/.test(trimmed)) {
      plain = trimmed.replace(/ /g, '').replace(',', '.');
    } else if (locale === 'en' && DECIMAL_SPACE_GROUPED_RE.test(trimmed)) {
      plain = trimmed.replace(/ /g, '');
    } else if (locale === 'vi' && DECIMAL_PLAIN_RE.test(trimmed) && !AMBIGUOUS_DOT_THREE_RE.test(trimmed)) {
      // Allow unambiguous dot-decimal canonical entry (e.g. "125.50") even in Vietnamese UI for USD/EUR/GBP.
      plain = trimmed;
    }
  } else if (DECIMAL_PLAIN_RE.test(trimmed)) {
    plain = trimmed;
  } else if (DECIMAL_COMMA_GROUPED_RE.test(trimmed)) {
    if (minor >= 3 && AMBIGUOUS_COMMA_THREE_RE.test(trimmed)) {
      return { ok: false, reason: 'invalid_format' };
    }
    plain = trimmed.replace(/,/g, '');
  } else if (DECIMAL_SPACE_GROUPED_RE.test(trimmed)) {
    plain = trimmed.replace(/ /g, '');
  }

  if (plain === null) {
    return { ok: false, reason: 'invalid_format' };
  }

  const [rawWhole = '', rawFraction] = plain.split('.');
  const cleanWhole = rawWhole.replace(/^0+(?=\d)/, '');
  if (cleanWhole.length > MAX_INTEGER_DIGITS) {
    return { ok: false, reason: 'invalid_format' };
  }
  if (rawFraction === undefined) {
    return { ok: true, plain: cleanWhole, fractionLength: 0 };
  }
  const significantFraction = rawFraction.replace(/0+$/, '');
  if (rawFraction.length > minor && significantFraction.length > minor) {
    return { ok: false, reason: 'too_many_decimals', maxDecimals: minor };
  }
  // Also reject explicit trailing excess digits beyond minor units (e.g. "10.000" for 2dp USD)
  // so client validation matches backend assertBookAmount strictly with zero silent rounding.
  if (rawFraction.length > minor) {
    return { ok: false, reason: 'too_many_decimals', maxDecimals: minor };
  }
  const canonical = significantFraction ? `${cleanWhole}.${significantFraction}` : cleanWhole;
  return { ok: true, plain: canonical, fractionLength: significantFraction.length };
}

/**
 * Validates a user-entered partial-offset amount against:
 * 1. CURRENCY_MINOR_UNITS precision (zero silent rounding)
 * 2. Strict bounds: (0, candidate.offsetable]
 * Returns canonical decimal string + post-offset remaining AR/AP preview via decimal.js.
 */
export function validatePartialOffsetAmount(options: {
  readonly rawInput: string;
  readonly candidate: Pick<DebtOffsetCandidate, 'open131' | 'open331' | 'offsetable'>;
  readonly currency: string;
  readonly locale?: Locale | undefined;
}): PartialOffsetValidationResult {
  const parsed = parseTypedDecimalString(options.rawInput, options.currency, options.locale);
  if (!parsed.ok) {
    return parsed.reason === 'too_many_decimals'
      ? { ok: false, reason: 'too_many_decimals', maxDecimals: parsed.maxDecimals }
      : { ok: false, reason: parsed.reason };
  }

  let amount: DecimalValue;
  try {
    amount = new Decimal(parsed.plain);
    if (!amount.isFinite()) return { ok: false, reason: 'invalid_format' };
  } catch {
    return { ok: false, reason: 'invalid_format' };
  }

  if (amount.lessThanOrEqualTo(0)) {
    return { ok: false, reason: 'must_be_positive' };
  }

  const maxOffsetable = parseNonNegativeDecimal(options.candidate.offsetable);
  if (amount.greaterThan(maxOffsetable)) {
    return { ok: false, reason: 'exceeds_max' };
  }

  const openAr = parseNonNegativeDecimal(options.candidate.open131);
  const openAp = parseNonNegativeDecimal(options.candidate.open331);
  const remainingAr = openAr.minus(amount);
  const remainingAp = openAp.minus(amount);

  return {
    ok: true,
    canonical: canonicalDecimal(amount),
    isFullOffset: amount.equals(maxOffsetable),
    remainingReceivable: canonicalDecimal(remainingAr.greaterThan(0) ? remainingAr : new Decimal(0)),
    remainingPayable: canonicalDecimal(remainingAp.greaterThan(0) ? remainingAp : new Decimal(0)),
  };
}

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r, \n) both at index 0
 * and after leading whitespace or invisible Unicode format/control/filler characters.
 */
export function neutralizeDebtOffsetCsvFormula(raw: string): string {
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, ''))
  ) {
    return `'${raw}`;
  }
  return raw;
}

/**
 * Neutralizes formula payloads and quotes every text cell per RFC 4180 so delimiters,
 * embedded quotes, or newlines cannot split columns or execute formulas.
 */
export function escapeDebtOffsetCsvCell(raw: string): string {
  const safe = neutralizeDebtOffsetCsvFormula(raw);
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats an amount as a canonical decimal.js string (zero JS float math).
 * Non-numeric or formula-like inputs fall back to formula-neutralized RFC 4180 escaping.
 */
export function formatDebtOffsetDecimalCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (!SAFE_SIGNED_DECIMAL_RE.test(trimmed)) {
    return escapeDebtOffsetCsvCell(raw);
  }
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite()) return escapeDebtOffsetCsvCell(raw);
    const canonical = canonicalDecimal(dec);
    return SAFE_SIGNED_DECIMAL_RE.test(canonical) ? canonical : escapeDebtOffsetCsvCell(raw);
  } catch {
    return escapeDebtOffsetCsvCell(raw);
  }
}

/**
 * Builds a formula-safe UTF-8 BOM RFC 4180 CRLF audit CSV for mutual AR/AP debt offset candidates,
 * including regime COA codes (131/331 or 1100/2000), exact decimal.js balances and post-netting
 * remaining exposures, book currency, and an explicit truncation disclosure row when truncated.
 */
export function buildDebtOffsetCandidatesCsv(options: {
  readonly data: Pick<DebtOffsetCandidates, 'asOf' | 'candidates' | 'truncated'>;
  readonly accounts: DebtOffsetAccountPair;
  readonly currency: string;
  readonly labels: DebtOffsetCsvLabels;
}): string {
  const currency = options.currency.trim().toUpperCase() || 'VND';
  const { headers } = options.labels;
  const headerCells = [
    headers.asOf,
    headers.partyId,
    headers.partyName,
    headers.receivableAccount,
    headers.openReceivable,
    headers.payableAccount,
    headers.openPayable,
    headers.maxOffsetable,
    headers.remainingReceivable,
    headers.remainingPayable,
    headers.currency,
    headers.notes,
  ];

  const lines: string[] = [headerCells.map(escapeDebtOffsetCsvCell).join(',')];

  for (const candidate of options.data.candidates) {
    const openAr = parseNonNegativeDecimal(candidate.open131);
    const openAp = parseNonNegativeDecimal(candidate.open331);
    const maxOffset = parseNonNegativeDecimal(candidate.offsetable);
    const remainingAr = openAr.minus(maxOffset);
    const remainingAp = openAp.minus(maxOffset);

    lines.push(
      [
        escapeDebtOffsetCsvCell(options.data.asOf),
        escapeDebtOffsetCsvCell(candidate.partyId),
        escapeDebtOffsetCsvCell(candidate.partyName),
        escapeDebtOffsetCsvCell(options.accounts.receivable),
        formatDebtOffsetDecimalCell(candidate.open131),
        escapeDebtOffsetCsvCell(options.accounts.payable),
        formatDebtOffsetDecimalCell(candidate.open331),
        formatDebtOffsetDecimalCell(candidate.offsetable),
        formatDebtOffsetDecimalCell(canonicalDecimal(remainingAr.greaterThan(0) ? remainingAr : new Decimal(0))),
        formatDebtOffsetDecimalCell(canonicalDecimal(remainingAp.greaterThan(0) ? remainingAp : new Decimal(0))),
        escapeDebtOffsetCsvCell(currency),
        escapeDebtOffsetCsvCell(''),
      ].join(','),
    );
  }

  if (options.data.truncated) {
    lines.push(
      [
        escapeDebtOffsetCsvCell(options.data.asOf),
        escapeDebtOffsetCsvCell(''),
        escapeDebtOffsetCsvCell(options.labels.truncatedRowLabel),
        escapeDebtOffsetCsvCell(options.accounts.receivable),
        '',
        escapeDebtOffsetCsvCell(options.accounts.payable),
        '',
        '',
        '',
        '',
        escapeDebtOffsetCsvCell(currency),
        escapeDebtOffsetCsvCell(options.labels.truncatedNote),
      ].join(','),
    );
  }

  return `${DEBT_OFFSET_CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function sanitizeDebtOffsetFilenameSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength = 48,
): string {
  const cleaned = (raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function sanitizeDebtOffsetCsvFilename(
  rawFilename: string,
  fallbackBase = 'debt-offset-candidates',
): string {
  const cleaned = sanitizeDownloadFilename(rawFilename);
  const withoutExt = cleaned.replace(/\.csv$/i, '');
  const base = sanitizeDebtOffsetFilenameSegment(withoutExt, fallbackBase, 120);
  return `${base}.csv`;
}

export function debtOffsetCsvFilename(options: {
  readonly orgSlug?: string | undefined;
  readonly asOf?: string | undefined;
  readonly currency?: string | undefined;
}): string {
  const slugSegment = options.orgSlug
    ? sanitizeDebtOffsetFilenameSegment(options.orgSlug, '')
    : '';
  const currencySegment = options.currency
    ? sanitizeDebtOffsetFilenameSegment(options.currency, '')
    : '';
  const safeDate =
    options.asOf && ISO_DATE_RE.test(options.asOf) ? options.asOf : vietnamToday();
  const parts = [slugSegment, 'debt-offset-candidates', currencySegment, safeDate].filter(
    (part) => part.length > 0,
  );
  return sanitizeDebtOffsetCsvFilename(`${parts.join('-')}.csv`);
}

/**
 * Triggers a browser CSV download with a sanitized filename and deferred object URL revocation
 * so browsers finish reading the Blob before cleanup.
 */
export function downloadDebtOffsetCsv(filename: string, csvContent: string): void {
  const safeFilename = sanitizeDebtOffsetCsvFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let anchor: HTMLAnchorElement | null = null;
  let clicked = false;
  try {
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = safeFilename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    clicked = true;
  } finally {
    anchor?.parentNode?.removeChild(anchor);
    if (clicked) {
      setTimeout(() => {
        URL.revokeObjectURL(url);
      }, DEBT_OFFSET_CSV_REVOKE_DELAY_MS);
    } else {
      URL.revokeObjectURL(url);
    }
  }
}
