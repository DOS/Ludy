// SPDX-License-Identifier: AGPL-3.0-only
// Stage 40 S40-3 (#11629, docs/plan/payroll.md section 42):
// Organization base-currency formatting and precision helpers for all Web HR routes and panels.
// Uses exact decimal strings with Intl.NumberFormat and decimal.js (zero JS float arithmetic),
// respecting ISO 4217 CURRENCY_MINOR_UNITS precision across VND, USD, EUR, GBP, SGD, JPY, KRW, KWD, BHD, CLF.
import { useState } from 'react';
import { CURRENCY_MINOR_UNITS } from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { FORMAT_LOCALE, type Locale } from '../i18n/locale.ts';
import { normalizeOrgCurrency, useLocaleSetting, useOrgCurrency } from '../i18n/provider.tsx';

const DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const MAX_LEDGER_DECIMALS = 4;

const hrCurrencyFormats = new Map<string, Intl.NumberFormat>();
const hrPlainFormats = new Map<string, Intl.NumberFormat>();

export function normalizeHrCurrency(currency?: string | null): string {
  return normalizeOrgCurrency(currency);
}

/** Vietnam's contract addendum PDF prints monthly pay in Vietnamese dong only. */
export function isVnAddendumCurrency(currency?: string | null): boolean {
  return normalizeHrCurrency(currency) === 'VND';
}

export function hrCurrencyMinorUnits(currency?: string | null): number {
  const code = normalizeHrCurrency(currency);
  return CURRENCY_MINOR_UNITS[code] ?? 2;
}

function getHrCurrencyFormat(locale: Locale, currency: string): Intl.NumberFormat {
  const key = `${locale}|${currency}`;
  let formatter = hrCurrencyFormats.get(key);
  if (!formatter) {
    const knownMinorUnits = CURRENCY_MINOR_UNITS[currency];
    const minFractionDigits =
      knownMinorUnits !== undefined
        ? knownMinorUnits
        : (new Intl.NumberFormat(FORMAT_LOCALE[locale], { style: 'currency', currency }).resolvedOptions()
            .maximumFractionDigits ?? 2);
    formatter = new Intl.NumberFormat(FORMAT_LOCALE[locale], {
      style: 'currency',
      currency,
      minimumFractionDigits: minFractionDigits,
      maximumFractionDigits: Math.max(minFractionDigits, MAX_LEDGER_DECIMALS),
    });
    hrCurrencyFormats.set(key, formatter);
  }
  return formatter;
}

function getHrPlainFormat(locale: Locale, minFractionDigits: number): Intl.NumberFormat {
  const key = `${locale}|${minFractionDigits}`;
  let formatter = hrPlainFormats.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(FORMAT_LOCALE[locale], {
      minimumFractionDigits: minFractionDigits,
      maximumFractionDigits: Math.max(minFractionDigits, MAX_LEDGER_DECIMALS),
    });
    hrPlainFormats.set(key, formatter);
  }
  return formatter;
}

export interface FormatHrMoneyOptions {
  currency?: string | null | undefined;
  locale?: Locale | undefined;
}

/**
 * Formats a decimal money string using the organization or run currency and active UI locale.
 * Preserves exact decimal precision without JS float arithmetic and honors CURRENCY_MINOR_UNITS.
 */
export function formatHrMoney(
  value: string | null | undefined,
  options?: FormatHrMoneyOptions,
): string {
  if (value === null || value === undefined || value === '') return '';
  const trimmed = value.trim();
  if (!DECIMAL_RE.test(trimmed)) return value;
  const locale: Locale = options?.locale ?? 'en';
  const currency = normalizeHrCurrency(options?.currency);
  try {
    return getHrCurrencyFormat(locale, currency).format(trimmed as `${number}`);
  } catch {
    const minor = CURRENCY_MINOR_UNITS[currency] ?? 2;
    return `${getHrPlainFormat(locale, minor).format(trimmed as `${number}`)} ${currency}`;
  }
}

/**
 * Formats a signed decimal money delta using decimal.js sign detection (zero JS float math).
 * Zero renders without a leading sign; positive values carry '+'; negative values carry '-'.
 */
export function formatHrSignedMoney(
  value: string | null | undefined,
  options?: FormatHrMoneyOptions,
): string {
  if (value === null || value === undefined || value === '') return '';
  const trimmed = value.trim();
  if (!DECIMAL_RE.test(trimmed)) return value;
  const dec = money(trimmed);
  if (dec.isZero()) {
    return formatHrMoney('0', options);
  }
  const absFormatted = formatHrMoney(dec.abs().toFixed(), options);
  return dec.isNegative() ? `-${absFormatted}` : `+${absFormatted}`;
}

/**
 * Formats a canonical dot-decimal money string for display inside an editable input in the active locale.
 * When `currency` is provided, strips all-zero trailing decimals beyond the currency's ISO minor units
 * (e.g. Postgres `numeric(20,2)` `'18500000.00'` for VND -> `'18500000'`), without dropping non-zero digits.
 */
export function formatHrCanonicalForLocale(
  value: string | null | undefined,
  locale: Locale = 'en',
  currency?: string | null,
): string {
  if (!value) return '';
  let canonical = value.trim();
  if (currency && /^\d+(?:\.\d+)?$/.test(canonical)) {
    const minorUnits = hrCurrencyMinorUnits(currency);
    const dotIdx = canonical.indexOf('.');
    if (dotIdx !== -1) {
      const intPart = canonical.slice(0, dotIdx);
      const fracPart = canonical.slice(dotIdx + 1);
      if (minorUnits === 0 && /^0+$/.test(fracPart)) {
        canonical = intPart;
      } else if (fracPart.length > minorUnits && /^0+$/.test(fracPart.slice(minorUnits))) {
        canonical = minorUnits === 0 ? intPart : `${intPart}.${fracPart.slice(0, minorUnits)}`;
      }
    }
  }
  return locale === 'vi' ? canonical.replace('.', ',') : canonical;
}

/**
 * Strips everything except digits and grouping/decimal separators while the user types a money amount.
 */
export function sanitizeHrMoneyInput(raw: string): string {
  return raw.replace(/[^\d.,]/g, '');
}

/**
 * Strips everything except a leading minus sign, digits, and grouping/decimal separators while typing a signed amount.
 */
export function sanitizeHrSignedMoneyInput(raw: string): string {
  const trimmed = raw.trimStart();
  const sign = trimmed.startsWith('-') ? '-' : '';
  return `${sign}${trimmed.replace(/[^\d.,]/g, '')}`;
}

/**
 * Normalizes a locale-formatted non-negative money input string (e.g. "5,000" JPY or "1,500.50" USD in en,
 * "1.500" or "1.500,50" in vi) into a canonical dot-decimal string respecting CURRENCY_MINOR_UNITS.
 * Pass `maxDecimals` when a backend endpoint caps precision below the currency's ISO minor units (e.g. 2 dp for KWD).
 * Returns '' for invalid, ambiguous, or over-precision inputs so grouped thousands are never misread as decimals.
 */
export function normalizeHrCurrencyInput(
  raw: string,
  currency?: string | null,
  locale: Locale = 'en',
  maxDecimals?: number,
): string {
  const compact = raw.trim().replace(/\s+/g, '');
  if (!compact || !/^[\d.,]+$/.test(compact)) return '';

  const isoMinorUnits = hrCurrencyMinorUnits(currency);
  const minorUnits =
    maxDecimals !== undefined ? Math.max(0, Math.min(isoMinorUnits, maxDecimals)) : isoMinorUnits;
  const groupSep = locale === 'vi' ? '.' : ',';
  const decSep = locale === 'vi' ? ',' : '.';
  const hasGroup = compact.includes(groupSep);
  const hasDec = compact.includes(decSep);

  let integerRaw = compact;
  let fracRaw: string | undefined;

  if (hasDec) {
    const decParts = compact.split(decSep);
    if (decParts.length !== 2) return '';
    integerRaw = decParts[0] ?? '';
    fracRaw = decParts[1] ?? '';
    if (!integerRaw || !/^\d+$/.test(fracRaw)) return '';
    if (fracRaw.length > minorUnits) return '';
    if (fracRaw.includes(groupSep)) return '';
  }

  if (hasGroup) {
    const groups = integerRaw.split(groupSep);
    const first = groups[0] ?? '';
    if (groups.length < 2 || first.length === 0 || first.length > 3 || !/^\d+$/.test(first)) {
      return '';
    }
    for (let i = 1; i < groups.length; i += 1) {
      const grp = groups[i] ?? '';
      if (grp.length !== 3 || !/^\d{3}$/.test(grp)) return '';
    }
    integerRaw = groups.join('');
  } else if (!/^\d+$/.test(integerRaw)) {
    return '';
  }

  if (integerRaw.length === 0 || integerRaw.length > 14) return '';
  if (fracRaw !== undefined) {
    return `${integerRaw}.${fracRaw}`;
  }
  return integerRaw;
}

/**
 * Normalizes a locale-formatted non-negative unit rate (hourly or piece rate) allowing up to `maxDecimals`
 * fractional digits (default 4, matching backend `zHrWage`), independent of the currency's ISO minor units
 * (e.g. VND hourly rate 28,846.15 or piece rate 125.5).
 */
export function normalizeHrRateInput(
  raw: string,
  locale: Locale = 'en',
  maxDecimals = 4,
): string {
  const compact = raw.trim().replace(/\s+/g, '');
  if (!compact || !/^[\d.,]+$/.test(compact)) return '';

  const groupSep = locale === 'vi' ? '.' : ',';
  const decSep = locale === 'vi' ? ',' : '.';
  const hasGroup = compact.includes(groupSep);
  const hasDec = compact.includes(decSep);

  let integerRaw = compact;
  let fracRaw: string | undefined;

  if (hasDec) {
    const decParts = compact.split(decSep);
    if (decParts.length !== 2) return '';
    integerRaw = decParts[0] ?? '';
    fracRaw = decParts[1] ?? '';
    if (!integerRaw || !/^\d+$/.test(fracRaw)) return '';
    if (fracRaw.length > maxDecimals) return '';
    if (fracRaw.includes(groupSep)) return '';
  }

  if (hasGroup) {
    const groups = integerRaw.split(groupSep);
    const first = groups[0] ?? '';
    if (groups.length < 2 || first.length === 0 || first.length > 3 || !/^\d+$/.test(first)) {
      return '';
    }
    for (let i = 1; i < groups.length; i += 1) {
      const grp = groups[i] ?? '';
      if (grp.length !== 3 || !/^\d{3}$/.test(grp)) return '';
    }
    integerRaw = groups.join('');
  } else if (!/^\d+$/.test(integerRaw)) {
    return '';
  }

  if (integerRaw.length === 0 || integerRaw.length > 14) return '';
  if (fracRaw !== undefined) {
    return `${integerRaw}.${fracRaw}`;
  }
  return integerRaw;
}

/**
 * Normalizes a locale-formatted signed money input string (e.g. "-1,500.50" in en, "-1.500,50" in vi)
 * into a canonical signed dot-decimal string respecting CURRENCY_MINOR_UNITS.
 * Returns '' for invalid, ambiguous, or over-precision inputs.
 */
export function normalizeHrSignedCurrencyInput(
  raw: string,
  currency?: string | null,
  locale: Locale = 'en',
  maxDecimals?: number,
): string {
  const compact = raw.trim().replace(/\s+/g, '');
  if (!compact) return '';
  const negative = compact.startsWith('-');
  const unsigned = negative ? compact.slice(1) : compact;
  const parsed = normalizeHrCurrencyInput(unsigned, currency, locale, maxDecimals);
  if (!parsed) return '';
  if (!negative || /^0+(?:\.0+)?$/.test(parsed)) return parsed;
  return `-${parsed}`;
}

/**
 * Holds a form amount whose initial default depends on the active org currency (e.g. VND-scale defaults).
 * When org.get resolves asynchronously after mount (default 'VND' -> 'USD'/'JPY'/etc.), resets untouched
 * defaults synchronously during render without clobbering user edits.
 */
export function useHrCurrencyDefault(
  resolveDefault: (currency: string) => string,
  currencyOverride?: string | null,
): [
  string,
  (next: string | ((prev: string) => string)) => void,
  (next?: string) => void,
] {
  const activeCurrency = useHrCurrency(currencyOverride);
  const [value, setValue] = useState(() => resolveDefault(activeCurrency));
  const [trackedCurrency, setTrackedCurrency] = useState(activeCurrency);
  const [dirty, setDirty] = useState(false);

  if (trackedCurrency !== activeCurrency) {
    setTrackedCurrency(activeCurrency);
    if (!dirty) {
      setValue(resolveDefault(activeCurrency));
    }
  }

  const setUserValue = (next: string | ((prev: string) => string)) => {
    setDirty(true);
    setValue(next);
  };

  const resetValue = (next?: string) => {
    setDirty(false);
    setValue(next ?? resolveDefault(activeCurrency));
  };

  return [value, setUserValue, resetValue];
}

/**
 * Validates that a canonical non-negative decimal money string does not exceed the currency's minor unit precision.
 */
export function isValidHrCurrencyAmount(raw: string, currency?: string | null): boolean {
  const trimmed = raw.trim();
  if (!/^\d{1,14}(?:\.\d{1,4})?$/.test(trimmed)) return false;
  const minorUnits = hrCurrencyMinorUnits(currency);
  const dotIdx = trimmed.indexOf('.');
  if (dotIdx === -1) return true;
  if (minorUnits === 0) return false;
  const frac = trimmed.slice(dotIdx + 1);
  return frac.length <= minorUnits;
}

/**
 * Returns default quick-pick gross salary presets scaled to the currency's unit size (for hire simulator UX).
 */
export function hrGrossSalaryPresets(currency?: string | null): readonly string[] {
  const code = normalizeHrCurrency(currency);
  if (code === 'VND') return ['10000000', '15000000', '25000000', '40000000'];
  if (code === 'JPY') return ['300000', '450000', '600000', '900000'];
  if (code === 'KRW') return ['3000000', '4500000', '6000000', '9000000'];
  if (code === 'INR') return ['50000', '80000', '120000', '200000'];
  if (code === 'THB') return ['30000', '50000', '80000', '120000'];
  if (code === 'KWD' || code === 'BHD') return ['1000', '1500', '2500', '4000'];
  return ['3000', '5000', '8000', '12000'];
}

export function useHrCurrency(overrideCurrency?: string | null): string {
  const orgCurrency = useOrgCurrency();
  return overrideCurrency ? normalizeHrCurrency(overrideCurrency) : orgCurrency;
}

export function useHrMoney(overrideCurrency?: string | null) {
  const { locale } = useLocaleSetting();
  const currency = useHrCurrency(overrideCurrency);
  const minorUnits = hrCurrencyMinorUnits(currency);
  return {
    currency,
    minorUnits,
    locale,
    format: (value: string | null | undefined, currencyOverride?: string | null) =>
      formatHrMoney(value, { currency: currencyOverride ?? currency, locale }),
    formatSigned: (value: string | null | undefined, currencyOverride?: string | null) =>
      formatHrSignedMoney(value, { currency: currencyOverride ?? currency, locale }),
  };
}

/**
 * Triggers a browser file download from a base64 payload (e.g., audited English payslip PDF).
 */
export function downloadBase64File(filename: string, contentType: string, base64: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: contentType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Triggers a browser file download from a UTF-8 text payload (e.g., generic CSV bank payout export).
 */
export function downloadTextFile(filename: string, contentType: string, content: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const blob = new Blob([content], { type: contentType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
