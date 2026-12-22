// SPDX-License-Identifier: AGPL-3.0-only
// Stage 40 S40-3 (#11629, docs/plan/payroll.md section 42):
// Organization base-currency formatting and precision helpers for all Web HR routes and panels.
// Uses exact decimal strings with Intl.NumberFormat and decimal.js (zero JS float arithmetic),
// respecting ISO 4217 CURRENCY_MINOR_UNITS precision across VND, USD, EUR, GBP, SGD, JPY, KRW, KWD, BHD, CLF.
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
 * Validates that a non-negative decimal money input string does not exceed the currency's minor unit precision.
 */
export function isValidHrCurrencyAmount(raw: string, currency?: string | null): boolean {
  const trimmed = raw.trim();
  if (!/^\d{1,14}(?:\.\d{1,4})?$/.test(trimmed)) return false;
  const minorUnits = hrCurrencyMinorUnits(currency);
  const dotIdx = trimmed.indexOf('.');
  if (dotIdx === -1) return true;
  const frac = trimmed.slice(dotIdx + 1);
  if (minorUnits === 0) {
    return /^0+$/.test(frac);
  }
  return frac.length <= minorUnits || /^0+$/.test(frac.slice(minorUnits));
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
