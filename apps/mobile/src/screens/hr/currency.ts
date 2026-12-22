// SPDX-License-Identifier: AGPL-3.0-only
// Pure TS multi-currency formatting and localization-pack helpers for Mobile HR (Stage 40 S40-4, #11630).
// Zero workspace contract or l10n-vn package imports; zero JS floating-point arithmetic for money.

import type { Locale } from '../approvals/format.ts';

export type HrLocalizationPack = 'vn' | 'global';

export const DEFAULT_HR_CURRENCY = 'VND';
export const DEFAULT_HR_LOCALIZATION_PACK: HrLocalizationPack = 'vn';

/**
 * ISO 4217 minor-unit precision matching the kernel currency catalog:
 * - 0 decimals: VND, JPY, KRW
 * - 2 decimals: USD, EUR, GBP, SGD, AUD, CAD, HKD, CNY, THB, AED, NZD, INR
 * - 3 decimals: KWD, BHD
 * - 4 decimals: CLF
 */
export const HR_CURRENCY_MINOR_UNITS: Readonly<Record<string, number>> = {
  VND: 0,
  JPY: 0,
  KRW: 0,
  USD: 2,
  EUR: 2,
  GBP: 2,
  SGD: 2,
  AUD: 2,
  CAD: 2,
  HKD: 2,
  CNY: 2,
  THB: 2,
  AED: 2,
  NZD: 2,
  INR: 2,
  KWD: 3,
  BHD: 3,
  CLF: 4,
};

const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const DECIMAL_RE = /^(-)?(\d+)(?:\.(\d+))?$/;

function groupThousands(digits: string, separator: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, separator);
}

/**
 * Normalizes a 3-letter ISO currency code, falling back to `'VND'` for legacy Vietnam orgs.
 */
export function normalizeHrCurrency(
  currency?: string | null,
  fallback: string = DEFAULT_HR_CURRENCY,
): string {
  const candidate = currency?.trim().toUpperCase() ?? '';
  if (ISO_CURRENCY_RE.test(candidate)) {
    return candidate;
  }
  const normalizedFallback = fallback.trim().toUpperCase();
  if (ISO_CURRENCY_RE.test(normalizedFallback)) {
    return normalizedFallback;
  }
  return DEFAULT_HR_CURRENCY;
}

/**
 * Resolves the effective HR display currency: explicit item/DTO currency first,
 * then the org's `baseCurrency`, then `'VND'`.
 */
export function resolveHrCurrency(
  itemCurrency?: string | null,
  orgBaseCurrency?: string | null,
): string {
  const item = itemCurrency?.trim().toUpperCase() ?? '';
  if (ISO_CURRENCY_RE.test(item)) return item;
  const org = orgBaseCurrency?.trim().toUpperCase() ?? '';
  if (ISO_CURRENCY_RE.test(org)) return org;
  return DEFAULT_HR_CURRENCY;
}

/**
 * Resolves the effective HR localization pack (`'vn' | 'global'`), preferring explicit DTO pack,
 * then org pack, then `'vn'`.
 */
export function resolveHrLocalizationPack(
  itemPack?: string | null,
  orgPack?: string | null,
): HrLocalizationPack {
  if (itemPack === 'global') return 'global';
  if (itemPack === 'vn') return 'vn';
  if (orgPack === 'global') return 'global';
  return DEFAULT_HR_LOCALIZATION_PACK;
}

export function isGlobalHrPack(pack?: string | null): boolean {
  return pack === 'global';
}

/**
 * Returns the ISO 4217 minor-unit decimal places for a currency code (defaults to 2 for unknown 3-letter codes).
 */
export function getHrCurrencyMinorUnits(currency?: string | null): number {
  const code = normalizeHrCurrency(currency);
  return HR_CURRENCY_MINOR_UNITS[code] ?? 2;
}

/**
 * Rounds a canonical signed decimal string using exact BigInt ROUND_HALF_UP arithmetic
 * to `minorUnits` decimal places without ever converting through JS floating-point `number`.
 */
export function roundDecimalStringHalfUp(
  raw: string,
  minorUnits: number,
): { negative: boolean; intPart: string; fracPart: string; isZero: boolean } | null {
  const trimmed = raw.trim();
  const match = DECIMAL_RE.exec(trimmed);
  if (!match) return null;

  const negative = Boolean(match[1]);
  const rawInt = (match[2] ?? '0').replace(/^0+(?=\d)/, '') || '0';
  const rawFrac = match[3] ?? '';
  const scale = Math.max(0, Math.min(8, Math.trunc(minorUnits)));

  let intBig = BigInt(rawInt);
  let fracBig = 0n;
  const scalePow = 10n ** BigInt(scale);

  if (scale === 0) {
    if (rawFrac.length > 0 && rawFrac[0] !== undefined && rawFrac[0] >= '5') {
      intBig += 1n;
    }
    const isZero = intBig === 0n;
    return {
      negative: negative && !isZero,
      intPart: intBig.toString(),
      fracPart: '',
      isZero,
    };
  }

  const keptFrac = rawFrac.slice(0, scale).padEnd(scale, '0');
  const nextDigit = rawFrac[scale];
  fracBig = BigInt(keptFrac);
  if (nextDigit !== undefined && nextDigit >= '5') {
    fracBig += 1n;
    if (fracBig >= scalePow) {
      intBig += 1n;
      fracBig -= scalePow;
    }
  }

  const isZero = intBig === 0n && fracBig === 0n;
  const fracStr = fracBig.toString().padStart(scale, '0');
  return {
    negative: negative && !isZero,
    intPart: intBig.toString(),
    fracPart: fracStr,
    isZero,
  };
}

export interface FormatHrMoneyOptions {
  /** Always keep full currency minor units even for whole amounts (e.g. `50.00 USD`, `12.000 KWD`). */
  padDecimals?: boolean;
}

/**
 * Formats a decimal amount string using the org's `baseCurrency` (or item currency)
 * with exact ISO 4217 minor-unit precision and zero JS floating-point math.
 *
 * - 0-decimal currencies (`VND`, `JPY`, `KRW`) round half-up to integers (`VND` renders with `₫`).
 * - 2/3/4-decimal currencies (`USD`, `EUR`, `KWD`, `CLF`, etc.) round half-up to currency minor units,
 *   preserving whole integers cleanly (`50 USD`) unless fractional digits are non-zero (`150.50 USD`,
 *   `12.300 KWD`, `1.2500 CLF`) or `padDecimals: true` is requested.
 */
export function formatHrMoney(
  raw: string | null | undefined,
  currency?: string | null,
  locale: Locale = 'vi',
  options?: FormatHrMoneyOptions,
): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';

  const code = normalizeHrCurrency(currency);
  const minorUnits = getHrCurrencyMinorUnits(code);
  const rounded = roundDecimalStringHalfUp(trimmed, minorUnits);
  if (!rounded) return trimmed;

  const thousandsSep = locale === 'vi' ? '.' : ',';
  const decimalSep = locale === 'vi' ? ',' : '.';
  const intFormatted = groupThousands(rounded.intPart, thousandsSep);
  const sign = rounded.negative ? '-' : '';

  const hasNonZeroFrac = rounded.fracPart.length > 0 && !/^0+$/.test(rounded.fracPart);
  const showFrac = minorUnits > 0 && (options?.padDecimals === true || hasNonZeroFrac);
  const numberPart = showFrac
    ? `${sign}${intFormatted}${decimalSep}${rounded.fracPart}`
    : `${sign}${intFormatted}`;

  if (code === 'VND') {
    return `${numberPart} ₫`;
  }
  return `${numberPart} ${code}`;
}

/**
 * Formats a decimal amount string in the given currency, returning formatted zero when empty/null.
 */
export function formatHrMoneyOrZero(
  raw: string | null | undefined,
  currency?: string | null,
  locale: Locale = 'vi',
  options?: FormatHrMoneyOptions,
): string {
  const formatted = formatHrMoney(raw, currency, locale, options);
  return formatted || formatHrMoney('0', currency, locale, options);
}

/**
 * Formats a signed decimal-string delta (`+...`, `-...`, or zero) in the given currency
 * without ever converting through JS `number`.
 */
export function formatSignedHrMoneyDelta(
  raw: string | null | undefined,
  currency?: string | null,
  locale: Locale = 'vi',
  options?: FormatHrMoneyOptions,
): string {
  const code = normalizeHrCurrency(currency);
  if (raw === null || raw === undefined) {
    return formatHrMoney('0', code, locale, options);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return formatHrMoney('0', code, locale, options);
  }
  const normalizedInput = trimmed.startsWith('+') ? trimmed.slice(1) : trimmed;
  const minorUnits = getHrCurrencyMinorUnits(code);
  const rounded = roundDecimalStringHalfUp(normalizedInput, minorUnits);
  if (!rounded) {
    return formatHrMoney('0', code, locale, options);
  }
  if (rounded.isZero) {
    return formatHrMoney('0', code, locale, options);
  }
  const unsignedRaw = normalizedInput.startsWith('-') ? normalizedInput.slice(1) : normalizedInput;
  const formattedAbs = formatHrMoney(unsignedRaw, code, locale, options);
  return rounded.negative ? `-${formattedAbs}` : `+${formattedAbs}`;
}

/**
 * Subtracts a list of non-negative decimal strings from `minuend` using exact BigInt scaled math,
 * floored at `'0'` (used to compute residual non-rule voluntary deductions without JS floats).
 */
export function subtractNonNegativeDecimalStrings(
  minuend: string,
  subtrahends: readonly string[],
): string {
  const parts: Array<{ intPart: string; fracPart: string }> = [];
  let maxScale = 0;

  const parseOne = (val: string) => {
    const m = DECIMAL_RE.exec(val.trim());
    if (!m || m[1]) return { intPart: '0', fracPart: '' };
    const fracPart = m[3] ?? '';
    if (fracPart.length > maxScale) maxScale = fracPart.length;
    return { intPart: m[2] ?? '0', fracPart };
  };

  const base = parseOne(minuend);
  for (const s of subtrahends) {
    parts.push(parseOne(s));
  }

  const scalePow = 10n ** BigInt(maxScale);
  const toScaled = (p: { intPart: string; fracPart: string }) =>
    BigInt(p.intPart) * scalePow + BigInt(p.fracPart.padEnd(maxScale, '0') || '0');

  let result = toScaled(base);
  for (const p of parts) {
    result -= toScaled(p);
  }
  if (result <= 0n) return '0';
  const whole = result / scalePow;
  const frac = maxScale > 0 ? (result % scalePow).toString().padStart(maxScale, '0').replace(/0+$/, '') : '';
  return frac.length > 0 ? `${whole.toString()}.${frac}` : whole.toString();
}
