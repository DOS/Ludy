// SPDX-License-Identifier: AGPL-3.0-only
// Pure multi-currency FX exposure summary, deterministic +/-2% and +/-5% rate sensitivity preview,
// fiscal-year-end default date resolution, and formula-safe UTF-8 BOM RFC 4180 CRLF CSV export (#12741).
// All monetary and rate arithmetic runs exclusively through decimal.js and CURRENCY_MINOR_UNITS.
import {
  ACCOUNTING_STANDARD_META,
  CURRENCY_MINOR_UNITS,
  isInternationalRegime,
  type AccountingRegime,
  type FxRevaluation,
  type FxRevaluationOutcome,
  type FxRevaluationRow,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { defaultFxDate } from './fx-revaluation.ts';
import { sanitizeDownloadFilename } from './save-file.ts';

export const FX_CSV_UTF8_BOM = '\uFEFF';
export const FX_CSV_REVOKE_DELAY_MS = 1000;

export const FX_SENSITIVITY_SHOCKS_PCT = [-5, -2, 2, 5] as const;
export type FxSensitivityShockPct = (typeof FX_SENSITIVITY_SHOCKS_PCT)[number];

export const FX_POSITION_DIRECTIONS = ['long', 'short', 'balanced'] as const;
export type FxPositionDirection = (typeof FX_POSITION_DIRECTIONS)[number];

const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
// Strip standard whitespace plus invisible Unicode format/control/filler characters
// before testing for spreadsheet formula triggers (=, +, -, @, \t, \r, \n).
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;

export interface FxShockMap {
  minus5: string;
  minus2: string;
  plus2: string;
  plus5: string;
}

export interface FxCurrencyShockDetail {
  shockPct: FxSensitivityShockPct;
  shockedRate: string | null;
  impact: string;
  projectedNet: string | null;
}

export interface FxCurrencyExposure {
  currency: string;
  rowCount: number;
  arForeign: string;
  apForeign: string;
  otherAssetForeign: string;
  otherLiabilityForeign: string;
  totalAssetForeign: string;
  totalLiabilityForeign: string;
  netForeignPosition: string;
  direction: FxPositionDirection;
  assetBookValue: string;
  liabilityBookValue: string;
  netBookCarryingValue: string;
  grossBookCarryingValue: string;
  appliedRate: string | null;
  rateReady: boolean;
  currentUnrealizedNet: string | null;
  shocks: FxShockMap | null;
  shockDetails: readonly FxCurrencyShockDetail[] | null;
}

export interface FxPortfolioExposureSummary {
  bookCurrency: string;
  bookMinorUnits: number;
  activeRowCount: number;
  excludedRowCount: number;
  currencies: readonly FxCurrencyExposure[];
  ratedCurrencyCount: number;
  missingRateCurrencies: readonly string[];
  portfolioAssetBookValue: string;
  portfolioLiabilityBookValue: string;
  portfolioNetBookCarryingValue: string;
  portfolioGrossBookCarryingValue: string;
  portfolioCurrentUnrealizedNet: string;
  portfolioShocks: FxShockMap | null;
}

export interface FxRevaluationCsvLabels {
  sections: {
    exposureSummary: string;
    lineDetails: string;
  };
  summaryHeaders: {
    asOf: string;
    bookCurrency: string;
    currency: string;
    openAr: string;
    openAp: string;
    otherAssets: string;
    otherLiabilities: string;
    netPosition: string;
    direction: string;
    carryingValue: string;
    closingRate: string;
    unrealizedNet: string;
    shockMinus5: string;
    shockMinus2: string;
    shockPlus2: string;
    shockPlus5: string;
  };
  detailHeaders: {
    asOf: string;
    bank: string;
    regime: string;
    source: string;
    side: string;
    account: string;
    item: string;
    currency: string;
    foreignBalance: string;
    bookValue: string;
    closingRate: string;
    revaluedValue: string;
    difference: string;
    outcome: string;
    excluded: string;
  };
  portfolioTotalLabel: string;
  needsRateLabel: string;
  worksheetBadge?: string | undefined;
  provisionalNotice?: string | undefined;
  truncatedNotice?: string | undefined;
  partialSensitivityNote?: ((currencies: readonly string[]) => string) | undefined;
  directionLabel: (direction: FxPositionDirection) => string;
  regimeLabel: (regime: AccountingRegime) => string;
  sourceLabel: (source: FxRevaluationRow['source']) => string;
  sideLabel: (side: FxRevaluationRow['side']) => string;
  outcomeLabel: (row: FxRevaluationRow) => string;
  booleanLabel: (flag: boolean) => string;
}

/**
 * Returns ISO 4217 minor units for a currency code using CURRENCY_MINOR_UNITS (defaults to 0 for empty/VND, 2 for unlisted).
 */
export function currencyMinorUnits(currency?: string | null): number {
  const code = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  if (!code) return 0;
  return Object.hasOwn(CURRENCY_MINOR_UNITS, code) ? CURRENCY_MINOR_UNITS[code]! : 2;
}

/**
 * Validates an integer fiscal-year-end month in 1..12, or returns null.
 */
export function sanitizeFiscalYearEndMonth(month: number | null | undefined): number | null {
  if (typeof month !== 'number' || !Number.isInteger(month) || month < 1 || month > 12) {
    return null;
  }
  return month;
}

/**
 * Resolves the effective fiscal-year-end month for the FX Revaluation card.
 * Fails closed to 12 (calendar year) whenever the active org slug does not match the route slug.
 */
export function resolveFiscalYearEndMonth(options: {
  orgMatchesSlug: boolean;
  explicit?: number | null | undefined;
  booksEffectiveMonth?: number | null | undefined;
  taxProfileMonth?: number | null | undefined;
  regime?: AccountingRegime | null | undefined;
}): number {
  if (!options.orgMatchesSlug) return 12;
  const fromExplicit = sanitizeFiscalYearEndMonth(options.explicit);
  if (fromExplicit !== null) return fromExplicit;
  const fromBooks = sanitizeFiscalYearEndMonth(options.booksEffectiveMonth);
  if (fromBooks !== null) return fromBooks;
  const fromTaxProfile = sanitizeFiscalYearEndMonth(options.taxProfileMonth);
  if (fromTaxProfile !== null) return fromTaxProfile;
  if (options.regime && isInternationalRegime(options.regime)) {
    return ACCOUNTING_STANDARD_META[options.regime].defaultFiscalYearEndMonth;
  }
  return 12;
}

/**
 * Computes the default FX reporting date for the resolved fiscal year-end month,
 * handling month-end days (30/31) and February leap years cleanly.
 */
export function resolveFxDefaultDate(today: Date, fiscalYearEndMonth?: number | null): string {
  const safeMonth = sanitizeFiscalYearEndMonth(fiscalYearEndMonth) ?? 12;
  return defaultFxDate(today, safeMonth);
}

function parseFiniteDecimal(raw: string | null | undefined): DecimalValue | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || !SAFE_SIGNED_DECIMAL_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    return dec.isFinite() ? dec : null;
  } catch {
    return null;
  }
}

function parsePositiveDecimal(raw: string | null | undefined): DecimalValue | null {
  const dec = parseFiniteDecimal(raw);
  return dec && dec.greaterThan(0) ? dec : null;
}

function canonicalDecimal(dec: DecimalValue): string {
  if (dec.isZero()) return '0';
  const fixed = dec.toFixed();
  return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
}

function shockKeyFor(pct: FxSensitivityShockPct): keyof FxShockMap {
  if (pct === -5) return 'minus5';
  if (pct === -2) return 'minus2';
  if (pct === 2) return 'plus2';
  return 'plus5';
}

interface CurrencyAccumulator {
  currency: string;
  rowCount: number;
  arForeign: DecimalValue;
  apForeign: DecimalValue;
  otherAssetForeign: DecimalValue;
  otherLiabilityForeign: DecimalValue;
  assetBookValue: DecimalValue;
  liabilityBookValue: DecimalValue;
  headerRate: DecimalValue | null;
  appliedRate: DecimalValue | null;
  allRowsRated: boolean;
  distinctRates: Set<string>;
  currentUnrealizedNet: DecimalValue;
  shockRawImpacts: Record<keyof FxShockMap, DecimalValue>;
}

/**
 * Computes per-currency FX exposure (open foreign AR, open foreign AP, typed foreign monetary balances,
 * net long/short foreign position, book-currency carrying value) and deterministic +/-2% and +/-5%
 * exchange-rate sensitivity impacts in the org's book currency using decimal.js exclusively.
 */
export function computeFxExposureSummary(
  data: FxRevaluation,
  bookCurrency?: string | null,
): FxPortfolioExposureSummary {
  const normalizedBook =
    typeof bookCurrency === 'string' && bookCurrency.trim() !== '' ? bookCurrency.trim().toUpperCase() : 'VND';
  const bookScale = currencyMinorUnits(normalizedBook);

  const currencyRateMap = new Map<string, string | null>();
  for (const entry of data.currencies) {
    const code = entry.currency.trim().toUpperCase();
    if (!code) continue;
    currencyRateMap.set(code, entry.rate);
  }

  let activeRowCount = 0;
  let excludedRowCount = 0;
  const byCurrency = new Map<string, CurrencyAccumulator>();

  for (const row of data.rows) {
    if (row.excluded) {
      excludedRowCount += 1;
      continue;
    }
    activeRowCount += 1;

    const code = row.currency.trim().toUpperCase();
    if (!code) continue;

    let acc = byCurrency.get(code);
    if (!acc) {
      const headerRateRaw = currencyRateMap.get(code) ?? null;
      const headerRate = parsePositiveDecimal(headerRateRaw);
      acc = {
        currency: code,
        rowCount: 0,
        arForeign: new Decimal(0),
        apForeign: new Decimal(0),
        otherAssetForeign: new Decimal(0),
        otherLiabilityForeign: new Decimal(0),
        assetBookValue: new Decimal(0),
        liabilityBookValue: new Decimal(0),
        headerRate,
        appliedRate: null,
        allRowsRated: true,
        distinctRates: new Set<string>(),
        currentUnrealizedNet: new Decimal(0),
        shockRawImpacts: {
          minus5: new Decimal(0),
          minus2: new Decimal(0),
          plus2: new Decimal(0),
          plus5: new Decimal(0),
        },
      };
      byCurrency.set(code, acc);
    }

    acc.rowCount += 1;
    const foreign = parseFiniteDecimal(row.foreignBalance) ?? new Decimal(0);
    const book = parseFiniteDecimal(row.bookVnd) ?? new Decimal(0);
    const sign = row.side === 'asset' ? new Decimal(1) : new Decimal(-1);

    if (row.side === 'asset') {
      acc.assetBookValue = acc.assetBookValue.plus(book);
      if (row.source === 'invoice') acc.arForeign = acc.arForeign.plus(foreign);
      else acc.otherAssetForeign = acc.otherAssetForeign.plus(foreign);
    } else {
      acc.liabilityBookValue = acc.liabilityBookValue.plus(book);
      if (row.source === 'invoice') acc.apForeign = acc.apForeign.plus(foreign);
      else acc.otherLiabilityForeign = acc.otherLiabilityForeign.plus(foreign);
    }

    const rowRate = parsePositiveDecimal(row.rate) ?? acc.headerRate;
    if (!rowRate) {
      acc.allRowsRated = false;
    } else {
      const canonicalRowRate = canonicalDecimal(rowRate);
      acc.distinctRates.add(canonicalRowRate);
      if (!acc.appliedRate) {
        acc.appliedRate = rowRate;
      }
      const rowDiff = parseFiniteDecimal(row.difference);
      if (rowDiff) {
        acc.currentUnrealizedNet = acc.currentUnrealizedNet.plus(rowDiff);
      } else {
        const revalued = foreign.times(rowRate).toDecimalPlaces(bookScale, Decimal.ROUND_HALF_UP);
        const computedDiff = row.side === 'asset' ? revalued.minus(book) : book.minus(revalued);
        acc.currentUnrealizedNet = acc.currentUnrealizedNet.plus(computedDiff);
      }

      const signedRevaluedExact = sign.times(foreign).times(rowRate);
      for (const pct of FX_SENSITIVITY_SHOCKS_PCT) {
        const key = shockKeyFor(pct);
        const delta = signedRevaluedExact.times(new Decimal(pct)).dividedBy(100);
        acc.shockRawImpacts[key] = acc.shockRawImpacts[key].plus(delta);
      }
    }
  }

  let portfolioAssetBook = new Decimal(0);
  let portfolioLiabilityBook = new Decimal(0);
  let portfolioCurrentNet = new Decimal(0);
  let ratedCurrencyCount = 0;
  const missingRateCurrencies: string[] = [];
  const portfolioShockTotals: Record<keyof FxShockMap, DecimalValue> = {
    minus5: new Decimal(0),
    minus2: new Decimal(0),
    plus2: new Decimal(0),
    plus5: new Decimal(0),
  };

  const currencies: FxCurrencyExposure[] = [];

  for (const acc of byCurrency.values()) {
    const totalAssetForeign = acc.arForeign.plus(acc.otherAssetForeign);
    const totalLiabilityForeign = acc.apForeign.plus(acc.otherLiabilityForeign);
    const netForeign = totalAssetForeign.minus(totalLiabilityForeign);
    const direction: FxPositionDirection = netForeign.greaterThan(0)
      ? 'long'
      : netForeign.lessThan(0)
        ? 'short'
        : 'balanced';
    const netBook = acc.assetBookValue.minus(acc.liabilityBookValue);
    const grossBook = acc.assetBookValue.plus(acc.liabilityBookValue);

    portfolioAssetBook = portfolioAssetBook.plus(acc.assetBookValue);
    portfolioLiabilityBook = portfolioLiabilityBook.plus(acc.liabilityBookValue);

    const rateReady = acc.allRowsRated && acc.appliedRate !== null;
    const singleRate = rateReady && acc.distinctRates.size === 1 ? acc.appliedRate : null;
    let shocks: FxShockMap | null = null;
    let shockDetails: FxCurrencyShockDetail[] | null = null;
    let currentUnrealizedNet: string | null = null;

    if (rateReady && acc.appliedRate) {
      ratedCurrencyCount += 1;
      const roundedCurrentNet = acc.currentUnrealizedNet.toDecimalPlaces(bookScale, Decimal.ROUND_HALF_UP);
      currentUnrealizedNet = canonicalDecimal(roundedCurrentNet);
      portfolioCurrentNet = portfolioCurrentNet.plus(roundedCurrentNet);

      const roundedShocks: FxShockMap = {
        minus5: '0',
        minus2: '0',
        plus2: '0',
        plus5: '0',
      };
      const details: FxCurrencyShockDetail[] = [];

      for (const pct of FX_SENSITIVITY_SHOCKS_PCT) {
        const key = shockKeyFor(pct);
        const roundedImpact = acc.shockRawImpacts[key].toDecimalPlaces(bookScale, Decimal.ROUND_HALF_UP);
        roundedShocks[key] = canonicalDecimal(roundedImpact);
        portfolioShockTotals[key] = portfolioShockTotals[key].plus(roundedImpact);

        const shockedRate = singleRate
          ? canonicalDecimal(singleRate.times(new Decimal(100 + pct)).dividedBy(100))
          : null;
        const projectedNet = canonicalDecimal(roundedCurrentNet.plus(roundedImpact));
        details.push({
          shockPct: pct,
          shockedRate,
          impact: roundedShocks[key],
          projectedNet,
        });
      }

      shocks = roundedShocks;
      shockDetails = details;
    } else {
      missingRateCurrencies.push(acc.currency);
    }

    currencies.push({
      currency: acc.currency,
      rowCount: acc.rowCount,
      arForeign: canonicalDecimal(acc.arForeign),
      apForeign: canonicalDecimal(acc.apForeign),
      otherAssetForeign: canonicalDecimal(acc.otherAssetForeign),
      otherLiabilityForeign: canonicalDecimal(acc.otherLiabilityForeign),
      totalAssetForeign: canonicalDecimal(totalAssetForeign),
      totalLiabilityForeign: canonicalDecimal(totalLiabilityForeign),
      netForeignPosition: canonicalDecimal(netForeign),
      direction,
      assetBookValue: canonicalDecimal(acc.assetBookValue),
      liabilityBookValue: canonicalDecimal(acc.liabilityBookValue),
      netBookCarryingValue: canonicalDecimal(netBook),
      grossBookCarryingValue: canonicalDecimal(grossBook),
      appliedRate: singleRate ? canonicalDecimal(singleRate) : null,
      rateReady,
      currentUnrealizedNet,
      shocks,
      shockDetails,
    });
  }

  currencies.sort((a, b) => {
    const grossDiff = new Decimal(b.grossBookCarryingValue).comparedTo(new Decimal(a.grossBookCarryingValue));
    if (grossDiff !== 0) return grossDiff;
    return a.currency.localeCompare(b.currency, 'en');
  });
  missingRateCurrencies.sort((a, b) => a.localeCompare(b, 'en'));

  const portfolioNetBook = portfolioAssetBook.minus(portfolioLiabilityBook);
  const portfolioGrossBook = portfolioAssetBook.plus(portfolioLiabilityBook);

  return {
    bookCurrency: normalizedBook,
    bookMinorUnits: bookScale,
    activeRowCount,
    excludedRowCount,
    currencies,
    ratedCurrencyCount,
    missingRateCurrencies,
    portfolioAssetBookValue: canonicalDecimal(portfolioAssetBook),
    portfolioLiabilityBookValue: canonicalDecimal(portfolioLiabilityBook),
    portfolioNetBookCarryingValue: canonicalDecimal(portfolioNetBook),
    portfolioGrossBookCarryingValue: canonicalDecimal(portfolioGrossBook),
    portfolioCurrentUnrealizedNet: canonicalDecimal(portfolioCurrentNet),
    portfolioShocks:
      ratedCurrencyCount > 0
        ? {
            minus5: canonicalDecimal(portfolioShockTotals.minus5),
            minus2: canonicalDecimal(portfolioShockTotals.minus2),
            plus2: canonicalDecimal(portfolioShockTotals.plus2),
            plus5: canonicalDecimal(portfolioShockTotals.plus5),
          }
        : null,
  };
}

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r, \n) both at index 0
 * and after leading whitespace or invisible Unicode format/control/zero-width/filler characters.
 */
export function neutralizeFxCsvFormula(raw: string): string {
  if (raw.length === 0) return '';
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.trimStart()) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, ''))
  ) {
    return `'${raw}`;
  }
  return raw;
}

/**
 * Neutralizes formula payloads and quotes every text cell per RFC 4180.
 */
export function escapeFxCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeFxCsvFormula(raw ?? '');
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats a validated decimal value for CSV (zero JS float math).
 * Non-numeric or formula-like values fall back to formula-neutralized RFC 4180 escaping.
 */
export function formatFxDecimalCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const dec = parseFiniteDecimal(trimmed);
  if (!dec) {
    return escapeFxCsvCell(raw);
  }
  const canonical = canonicalDecimal(dec);
  return SAFE_SIGNED_DECIMAL_RE.test(canonical) ? canonical : escapeFxCsvCell(raw);
}

/**
 * Builds a formula-safe UTF-8 BOM (\uFEFF) RFC 4180 CRLF CSV export containing both the
 * per-currency FX Exposure & Sensitivity summary (with portfolio totals) and full line details.
 */
export function buildFxRevaluationCsv(
  data: FxRevaluation,
  options: {
    bookCurrency: string;
    labels: FxRevaluationCsvLabels;
    summary?: FxPortfolioExposureSummary | undefined;
  },
): string {
  const { labels } = options;
  const summary = options.summary ?? computeFxExposureSummary(data, options.bookCurrency);
  const bookCurrency = summary.bookCurrency;
  const lines: string[] = [];

  // Worksheet & provisional disclosures (plus incomplete-data warning when truncated) stay inside the file even if renamed.
  if (labels.worksheetBadge || labels.provisionalNotice) {
    lines.push(
      [
        ...(labels.worksheetBadge ? [escapeFxCsvCell(labels.worksheetBadge)] : []),
        ...(labels.provisionalNotice ? [escapeFxCsvCell(labels.provisionalNotice)] : []),
      ].join(','),
    );
  }
  if (data.truncated && labels.truncatedNotice) {
    lines.push(escapeFxCsvCell(labels.truncatedNotice));
  }
  if (lines.length > 0) {
    lines.push('');
  }

  // Section 1: Exposure summary & +/-2%, +/-5% rate sensitivity
  lines.push(escapeFxCsvCell(labels.sections.exposureSummary));
  lines.push(
    [
      labels.summaryHeaders.asOf,
      labels.summaryHeaders.bookCurrency,
      labels.summaryHeaders.currency,
      labels.summaryHeaders.openAr,
      labels.summaryHeaders.openAp,
      labels.summaryHeaders.otherAssets,
      labels.summaryHeaders.otherLiabilities,
      labels.summaryHeaders.netPosition,
      labels.summaryHeaders.direction,
      labels.summaryHeaders.carryingValue,
      labels.summaryHeaders.closingRate,
      labels.summaryHeaders.unrealizedNet,
      labels.summaryHeaders.shockMinus5,
      labels.summaryHeaders.shockMinus2,
      labels.summaryHeaders.shockPlus2,
      labels.summaryHeaders.shockPlus5,
    ]
      .map(escapeFxCsvCell)
      .join(','),
  );

  for (const cur of summary.currencies) {
    lines.push(
      [
        escapeFxCsvCell(data.asOf),
        escapeFxCsvCell(bookCurrency),
        escapeFxCsvCell(cur.currency),
        formatFxDecimalCell(cur.arForeign),
        formatFxDecimalCell(cur.apForeign),
        formatFxDecimalCell(cur.otherAssetForeign),
        formatFxDecimalCell(cur.otherLiabilityForeign),
        formatFxDecimalCell(cur.netForeignPosition),
        escapeFxCsvCell(labels.directionLabel(cur.direction)),
        formatFxDecimalCell(cur.netBookCarryingValue),
        cur.appliedRate !== null ? formatFxDecimalCell(cur.appliedRate) : escapeFxCsvCell(labels.needsRateLabel),
        cur.currentUnrealizedNet !== null
          ? formatFxDecimalCell(cur.currentUnrealizedNet)
          : escapeFxCsvCell(labels.needsRateLabel),
        cur.shocks ? formatFxDecimalCell(cur.shocks.minus5) : escapeFxCsvCell(labels.needsRateLabel),
        cur.shocks ? formatFxDecimalCell(cur.shocks.minus2) : escapeFxCsvCell(labels.needsRateLabel),
        cur.shocks ? formatFxDecimalCell(cur.shocks.plus2) : escapeFxCsvCell(labels.needsRateLabel),
        cur.shocks ? formatFxDecimalCell(cur.shocks.plus5) : escapeFxCsvCell(labels.needsRateLabel),
      ].join(','),
    );
  }

  if (summary.currencies.length > 0) {
    lines.push(
      [
        escapeFxCsvCell(data.asOf),
        escapeFxCsvCell(bookCurrency),
        escapeFxCsvCell(labels.portfolioTotalLabel),
        '',
        '',
        '',
        '',
        '',
        '',
        formatFxDecimalCell(summary.portfolioNetBookCarryingValue),
        '',
        summary.ratedCurrencyCount > 0
          ? formatFxDecimalCell(summary.portfolioCurrentUnrealizedNet)
          : escapeFxCsvCell(labels.needsRateLabel),
        summary.portfolioShocks
          ? formatFxDecimalCell(summary.portfolioShocks.minus5)
          : escapeFxCsvCell(labels.needsRateLabel),
        summary.portfolioShocks
          ? formatFxDecimalCell(summary.portfolioShocks.minus2)
          : escapeFxCsvCell(labels.needsRateLabel),
        summary.portfolioShocks
          ? formatFxDecimalCell(summary.portfolioShocks.plus2)
          : escapeFxCsvCell(labels.needsRateLabel),
        summary.portfolioShocks
          ? formatFxDecimalCell(summary.portfolioShocks.plus5)
          : escapeFxCsvCell(labels.needsRateLabel),
      ].join(','),
    );
    if (summary.missingRateCurrencies.length > 0 && labels.partialSensitivityNote) {
      lines.push(escapeFxCsvCell(labels.partialSensitivityNote(summary.missingRateCurrencies)));
    }
  }

  // Blank separator between sections
  lines.push('');

  // Section 2: Revaluation line details (including excluded rows for full audit trail)
  lines.push(escapeFxCsvCell(labels.sections.lineDetails));
  lines.push(
    [
      labels.detailHeaders.asOf,
      labels.detailHeaders.bank,
      labels.detailHeaders.regime,
      labels.detailHeaders.source,
      labels.detailHeaders.side,
      labels.detailHeaders.account,
      labels.detailHeaders.item,
      labels.detailHeaders.currency,
      labels.detailHeaders.foreignBalance,
      labels.detailHeaders.bookValue,
      labels.detailHeaders.closingRate,
      labels.detailHeaders.revaluedValue,
      labels.detailHeaders.difference,
      labels.detailHeaders.outcome,
      labels.detailHeaders.excluded,
    ]
      .map(escapeFxCsvCell)
      .join(','),
  );

  const regimeText = labels.regimeLabel(data.regime);
  const bankText = data.bankName ?? '';

  for (const row of data.rows) {
    lines.push(
      [
        escapeFxCsvCell(data.asOf),
        escapeFxCsvCell(bankText),
        escapeFxCsvCell(regimeText),
        escapeFxCsvCell(labels.sourceLabel(row.source)),
        escapeFxCsvCell(labels.sideLabel(row.side)),
        escapeFxCsvCell(row.account),
        escapeFxCsvCell(row.label),
        escapeFxCsvCell(row.currency),
        formatFxDecimalCell(row.foreignBalance),
        formatFxDecimalCell(row.bookVnd),
        row.rate !== null ? formatFxDecimalCell(row.rate) : '',
        row.revaluedVnd !== null ? formatFxDecimalCell(row.revaluedVnd) : '',
        row.difference !== null ? formatFxDecimalCell(row.difference) : '',
        escapeFxCsvCell(labels.outcomeLabel(row)),
        escapeFxCsvCell(labels.booleanLabel(row.excluded)),
      ].join(','),
    );
  }

  return `${FX_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

function sanitizeFilenameSegment(raw: string | null | undefined, maxLength = 48): string {
  const withoutInvisible = (raw ?? '').replace(INVISIBLE_FILENAME_CHARS_RE, '');
  return withoutInvisible
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
}

export function sanitizeFxRevaluationCsvFilename(
  rawFilename: string,
  fallbackBase = 'fx-revaluation',
): string {
  const withoutExt = rawFilename.replace(/\.csv$/i, '');
  const base = sanitizeFilenameSegment(withoutExt, 120) || fallbackBase;
  return sanitizeDownloadFilename(`${base}.csv`);
}

export function fxRevaluationCsvFilename(options: {
  orgSlug?: string | undefined;
  asOf?: string | undefined;
  partial?: boolean | undefined;
}): string {
  const slugSegment = options.orgSlug ? sanitizeFilenameSegment(options.orgSlug) : '';
  const asOfSegment = options.asOf && SAFE_DATE_RE.test(options.asOf) ? options.asOf : '';
  const partialSegment = options.partial ? 'partial' : '';
  const parts = [slugSegment, 'fx-revaluation', asOfSegment, partialSegment].filter((part) => part.length > 0);
  return sanitizeFxRevaluationCsvFilename(`${parts.join('-')}.csv`, 'fx-revaluation');
}

function revokeObjectUrlSafely(url: string): void {
  if (typeof URL !== 'undefined' && URL !== null && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Best-effort cleanup.
    }
  }
}

/**
 * Triggers a browser CSV download with a sanitized filename and deferred URL.revokeObjectURL
 * cleanup so browsers finish reading the Blob before revocation.
 */
export function downloadFxRevaluationCsv(filename: string, csvContent: string): boolean {
  if (
    typeof document === 'undefined' ||
    document === null ||
    typeof document.createElement !== 'function' ||
    !document.body ||
    typeof document.body.appendChild !== 'function' ||
    typeof URL === 'undefined' ||
    URL === null ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return false;
  }

  const safeFilename = sanitizeFxRevaluationCsvFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let anchor: HTMLAnchorElement | null = null;
  let clicked = false;
  let revokeScheduled = false;

  try {
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = safeFilename;
    anchor.rel = 'noopener noreferrer';
    if (anchor.style && typeof anchor.style === 'object') {
      anchor.style.display = 'none';
    }
    document.body.appendChild(anchor);
    anchor.click();
    clicked = true;
    return true;
  } finally {
    try {
      if (anchor && typeof anchor.remove === 'function') {
        anchor.remove();
      } else if (anchor?.parentNode && typeof anchor.parentNode.removeChild === 'function') {
        anchor.parentNode.removeChild(anchor);
      }
    } catch {
      // Best-effort DOM cleanup so click errors are not masked.
    }
    if (clicked) {
      try {
        if (typeof setTimeout === 'function') {
          setTimeout(() => {
            revokeObjectUrlSafely(url);
          }, FX_CSV_REVOKE_DELAY_MS);
          revokeScheduled = true;
        }
      } catch {
        // Fall through to immediate revoke below.
      }
    }
    if (!revokeScheduled) {
      revokeObjectUrlSafely(url);
    }
  }
}

export type { FxRevaluationOutcome };
