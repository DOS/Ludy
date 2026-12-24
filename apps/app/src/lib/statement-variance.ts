// SPDX-License-Identifier: AGPL-3.0-only
// Pure formatting, fallback BigInt variance math, and deterministic fingerprinting helpers for
// Wave 7C-1B (#10959): comparative B01/B02/B03 statements, GL drilldown, and Ly commentary.
// Uses zero JS floating-point arithmetic for monetary deltas or percentage strings.
import type {
  AccountingRegime,
  StatementLineVariance,
  StatementsVariance,
  VarianceDirection,
} from '@ludy/kernel-contract';
import { FORMAT_LOCALE, type Locale } from '../i18n/locale.ts';
import { fromUnits, isZeroAmount, toUnits } from './decimal.ts';
import { formatMoney } from './format.ts';

const DECIMAL_PATTERN = /^-?\d+(\.\d+)?$/;
const LINE_CODE_PATTERN = /^[0-9a-zA-Z_]+$/;
const DEFAULT_GLOBAL_MIN_AMOUNT = '50';
const STATEMENT_VARIANCE_MIN_AMOUNT_BY_CURRENCY: Readonly<Record<string, string>> = {
  VND: '1000000',
  JPY: '6000',
  KRW: '50000',
  USD: '50',
  EUR: '50',
  GBP: '40',
  SGD: '60',
  AUD: '75',
  CAD: '65',
  NZD: '75',
  HKD: '400',
  AED: '180',
  CNY: '350',
  THB: '1500',
  INR: '4000',
  KWD: '15',
  BHD: '20',
  CLF: '1',
};

/** Deterministic currency-aware financial statement materiality floor matching the backend variance engine. */
export function statementVarianceMinAmount(bookCurrency?: string): string {
  const code = (bookCurrency ?? 'VND').trim().toUpperCase();
  if (code === '' || code === 'VND') return '1000000';
  return Object.hasOwn(STATEMENT_VARIANCE_MIN_AMOUNT_BY_CURRENCY, code)
    ? STATEMENT_VARIANCE_MIN_AMOUNT_BY_CURRENCY[code]!
    : DEFAULT_GLOBAL_MIN_AMOUNT;
}
const pctFormats = new Map<Locale, Intl.NumberFormat>();

function pctFormat(locale: Locale): Intl.NumberFormat {
  let formatter = pctFormats.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(FORMAT_LOCALE[locale], {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    pctFormats.set(locale, formatter);
  }
  return formatter;
}

/** Whether a statement row carries a valid drillable line code (excludes section headers without codes). */
export function isDrillableStatementLineCode(code: string): boolean {
  return LINE_CODE_PATTERN.test(code.trim());
}

/**
 * Formats a signed decimal VND delta string via formatMoney (exact decimal string, zero JS float math).
 * Positive non-zero deltas receive a leading "+" sign; zero stays unsigned; negative keeps its "-".
 */
export function formatDeltaMoney(deltaVnd: string, locale: Locale, currency = 'VND'): string {
  const trimmed = deltaVnd.trim();
  if (!trimmed || !DECIMAL_PATTERN.test(trimmed)) return trimmed;
  if (isZeroAmount(trimmed)) return formatMoney('0', locale, currency);
  const formatted = formatMoney(trimmed, locale, currency);
  return trimmed.startsWith('-') ? formatted : `+${formatted}`;
}

/**
 * Formats a signed decimal percentage string (e.g. "25.00", "-12.50", "0.00") using locale separators,
 * or returns null when prior is 0 (deltaPct === null). Zero JS floating-point conversion.
 */
export function formatDeltaPct(deltaPct: string | null, locale: Locale): string | null {
  if (deltaPct === null) return null;
  const trimmed = deltaPct.trim();
  if (!trimmed || !DECIMAL_PATTERN.test(trimmed)) return null;
  if (isZeroAmount(trimmed)) return `${pctFormat(locale).format('0.00' as `${number}`)}%`;
  const formatted = pctFormat(locale).format(trimmed as `${number}`);
  return trimmed.startsWith('-') ? `${formatted}%` : `+${formatted}%`;
}

/**
 * Exact BigInt fallback variance calculation when a statement payload omits server-computed variance.
 * Rounds percentage HALF_UP to 2 decimal places (basis points) with zero JS float math.
 */
export function computeFallbackLineVariance(
  currentAmount: string,
  priorAmount: string,
  bookCurrency?: string,
): StatementLineVariance {
  const current = toUnits(currentAmount);
  const prior = toUnits(priorAmount);
  const delta = current - prior;
  const absDelta = delta < 0n ? -delta : delta;
  const absPrior = prior < 0n ? -prior : prior;

  let deltaPct: string | null = null;
  if (absPrior > 0n) {
    // Basis points (percentage * 100) rounded HALF_UP: ((|delta| * 10000) * 2 + |prior|) / (2 * |prior|)
    const scaled = (absDelta * 10_000n * 2n + absPrior) / (2n * absPrior);
    const whole = scaled / 100n;
    const frac = (scaled % 100n).toString().padStart(2, '0');
    if (scaled === 0n) {
      deltaPct = '0.00';
    } else {
      deltaPct = `${delta < 0n ? '-' : ''}${whole}.${frac}`;
    }
  }

  const direction: VarianceDirection = delta > 0n ? 'up' : delta < 0n ? 'down' : 'flat';
  // Mirrors server currency-aware OPC/SME materiality threshold: >= currency floor (1,000,000 VND) and >= 10% (or prior === 0).
  const minAmountUnits = toUnits(statementVarianceMinAmount(bookCurrency));
  const crossesAmount = absDelta >= minAmountUnits;
  const crossesPct = absPrior === 0n ? absDelta > 0n : absDelta * 100n >= 10n * absPrior;

  return {
    prior: fromUnits(prior),
    deltaVnd: fromUnits(delta),
    deltaPct,
    direction,
    material: crossesAmount && crossesPct,
  };
}

/** Semantic @ludy/ui Badge variant for a statement variance direction. */
export function varianceBadgeVariant(direction: VarianceDirection): 'success' | 'destructive' | 'secondary' {
  if (direction === 'up') return 'success';
  if (direction === 'down') return 'destructive';
  return 'secondary';
}

/** Semantic @ludy/ui text color token for Delta VND cells. */
export function varianceAmountToneClass(direction: VarianceDirection): string {
  if (direction === 'up') return 'text-success';
  if (direction === 'down') return 'text-destructive';
  return 'text-muted-foreground';
}

export interface StatementVarianceFingerprintInput {
  legalEntityId?: string | undefined;
  period: string;
  regime: AccountingRegime;
  currency?: string | undefined;
  b01Balanced: boolean;
  b02Basis: 'previous' | 'lastYear' | null;
  compareB02Period: string | null;
  compareB01AsOf: string | null;
  locale: Locale;
  variance?: StatementsVariance | undefined;
}

/**
 * Deterministic scope + facts fingerprint for opt-in Ly variance commentary.
 * Any change in legalEntityId, period, regime, currency, server B02 comparison basis, locale,
 * or top-mover numbers produces a new fingerprint, preventing stale AI commentary across scopes.
 */
export function statementVarianceFingerprint(input: StatementVarianceFingerprintInput): string {
  const movers = (input.variance?.topMovers.combined ?? []).map((m) => [
    m.statement,
    m.code,
    m.direction,
    m.deltaVnd,
    m.deltaPct ?? 'null',
  ]);
  return JSON.stringify({
    entity: input.legalEntityId ?? 'default',
    period: input.period,
    regime: input.regime,
    currency: (input.currency ?? 'VND').trim().toUpperCase(),
    b01Balanced: input.b01Balanced,
    b02Basis: input.b02Basis,
    compareB02Period: input.compareB02Period,
    compareB01AsOf: input.compareB01AsOf,
    locale: input.locale,
    movers,
  });
}
