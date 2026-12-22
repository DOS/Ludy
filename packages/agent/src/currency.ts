// SPDX-License-Identifier: AGPL-3.0-only
// Shared ISO 4217 currency normalization, minor-unit formatting, and output-grounding helpers
// for Ly finance commentary and action helpers (#11184).
// Preserves 100% existing VND behavior when currency is 'VND' or omitted.
import { Decimal } from '@ludy/l10n-vn';

const ISO_CURRENCY_RE = /^[A-Z]{3}$/;

const ZERO_DECIMAL_CURRENCIES = new Set([
  'VND',
  'JPY',
  'KRW',
  'CLP',
  'IDR',
  'PYG',
  'RWF',
  'UGX',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
]);

const THREE_DECIMAL_CURRENCIES = new Set(['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND']);
const FOUR_DECIMAL_CURRENCIES = new Set(['CLF']);

const SYMBOL_BY_CURRENCY: Readonly<Record<string, string>> = Object.freeze({
  USD: '$',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
  VND: '₫',
});

const TRACKED_CURRENCY_CODES = ['VND', 'USD', 'EUR', 'GBP', 'JPY'] as const;

/** Matches grouped decimals first (1,250.50 or 1.250,50), then grouped integers, then plain numbers. */
export const AGENT_NUMBER_TOKEN_SOURCE =
  '(?:\\d{1,3}(?:,\\d{3})+\\.\\d+|\\d{1,3}(?:\\.\\d{3})+,\\d+|\\d{1,3}(?:[.,]\\d{3})+|\\d+(?:[.,]\\d+)?)';

export function normalizeAgentCurrency(currency: string | null | undefined): string {
  const trimmed = currency?.trim().toUpperCase();
  return trimmed && ISO_CURRENCY_RE.test(trimmed) ? trimmed : 'VND';
}

export function agentCurrencyMinorUnits(currency: string): number {
  const code = normalizeAgentCurrency(currency);
  if (ZERO_DECIMAL_CURRENCIES.has(code)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(code)) return 3;
  if (FOUR_DECIMAL_CURRENCIES.has(code)) return 4;
  return 2;
}

export interface NormalizeAgentDecimalOptions {
  readonly currency?: string | null | undefined;
  readonly language?: 'vi' | 'en' | undefined;
}

/**
 * Normalizes a canonical unsigned/signed decimal string from verified facts
 * (e.g. "1.234", "-12.345", "1250.50", "0.000") without ever stripping "."
 * as a thousands separator.
 */
export function normalizeCanonicalAgentDecimal(raw: string): string {
  const trimmed = raw.trim().replace(/^[+-]/, '');
  if (!trimmed) return '0';
  if (trimmed.includes('.')) {
    const [intPart = '0', fracPart = ''] = trimmed.split('.');
    const cleanInt = intPart.replace(/^0+(?=\d)/, '') || '0';
    const cleanFrac = fracPart.replace(/0+$/, '');
    return cleanFrac.length > 0 ? `${cleanInt}.${cleanFrac}` : cleanInt;
  }
  return trimmed.replace(/^0+(?=\d)/, '') || '0';
}

/**
 * Normalizes a locale-formatted numeric token (plain, grouped integer, EN grouped decimal "1,250.50",
 * or VI grouped decimal "1.250,50") into a canonical unsigned decimal string ("1250.5" or "1250").
 *
 * When a 3+ minor-unit currency (e.g. KWD, BHD, OMR, JOD, TND) is active, a single separator
 * followed by 3 digits matching the active locale's decimal separator ("1.234" in EN/canonical,
 * "1,234" in VI) is preserved as a decimal rather than inflated 1000x as a grouped integer.
 */
export function normalizeAgentDecimalToken(
  raw: string,
  options?: NormalizeAgentDecimalOptions,
): string {
  const trimmed = raw.trim().replace(/^[+-]/, '');
  if (/^\d{1,3}(?:,\d{3})+\.\d+$/.test(trimmed)) {
    const [intPart = '0', fracPart = ''] = trimmed.replace(/,/g, '').split('.');
    const cleanInt = intPart.replace(/^0+(?=\d)/, '') || '0';
    const cleanFrac = fracPart.replace(/0+$/, '');
    return cleanFrac.length > 0 ? `${cleanInt}.${cleanFrac}` : cleanInt;
  }
  if (/^\d{1,3}(?:\.\d{3})+,\d+$/.test(trimmed)) {
    const [intPart = '0', fracPart = ''] = trimmed.replace(/\./g, '').split(',');
    const cleanInt = intPart.replace(/^0+(?=\d)/, '') || '0';
    const cleanFrac = fracPart.replace(/0+$/, '');
    return cleanFrac.length > 0 ? `${cleanInt}.${cleanFrac}` : cleanInt;
  }
  if (/^[1-9]\d{0,2}(?:\.\d{3}){2,}$/.test(trimmed) || /^[1-9]\d{0,2}(?:,\d{3}){2,}$/.test(trimmed)) {
    return trimmed.replace(/[.,]/g, '').replace(/^0+(?=\d)/, '') || '0';
  }
  const singleThreeDigitMatch = /^[1-9]\d{0,2}([.,])\d{3}$/.exec(trimmed);
  if (singleThreeDigitMatch) {
    const sep = singleThreeDigitMatch[1];
    const minor = options?.currency ? agentCurrencyMinorUnits(options.currency) : 0;
    const decimalSep = options?.language === 'vi' ? ',' : '.';
    if (minor < 3 || sep !== decimalSep) {
      return trimmed.replace(/[.,]/g, '').replace(/^0+(?=\d)/, '') || '0';
    }
  }
  const dot = trimmed.replace(',', '.');
  if (dot.includes('.')) {
    const [intPart = '0', fracPart = ''] = dot.split('.');
    const cleanInt = intPart.replace(/^0+(?=\d)/, '') || '0';
    const cleanFrac = fracPart.replace(/0+$/, '');
    return cleanFrac.length > 0 ? `${cleanInt}.${cleanFrac}` : cleanInt;
  }
  return dot.replace(/^0+(?=\d)/, '') || '0';
}

/**
 * Formats an unsigned decimal string for a non-VND book currency using decimal.js (never JS floats).
 * Uses comma/dot for English ("1,250.50") and dot/comma for Vietnamese ("1.250,50").
 */
export function formatNonVndAgentAmount(raw: string, currency: string, language: 'vi' | 'en'): string {
  const minor = agentCurrencyMinorUnits(currency);
  const abs = new Decimal(raw.trim() || '0').abs();
  const fixed = abs.toFixed(minor);
  const [wholeRaw = '0', frac] = fixed.split('.');
  const groupSep = language === 'vi' ? '.' : ',';
  const decSep = language === 'vi' ? ',' : '.';
  const grouped = wholeRaw.replace(/\B(?=(\d{3})+(?!\d))/g, groupSep);
  return frac !== undefined ? `${grouped}${decSep}${frac}` : grouped;
}

/**
 * Returns true if text mentions a currency symbol or ISO code other than the active book currency.
 * For 'VND', preserves exact existing behavior (rejects $, €, £, ¥, USD, EUR, GBP, JPY).
 */
export function hasDisallowedCurrency(text: string, allowedCurrency: string): boolean {
  const code = normalizeAgentCurrency(allowedCurrency);
  const allowedSymbol = SYMBOL_BY_CURRENCY[code];
  for (const [otherCode, symbol] of Object.entries(SYMBOL_BY_CURRENCY)) {
    if (otherCode === code || symbol === allowedSymbol) continue;
    if (code === 'VND' && otherCode === 'VND') continue;
    if (text.includes(symbol)) return true;
  }
  for (const otherCode of TRACKED_CURRENCY_CODES) {
    if (otherCode === code) continue;
    const re = new RegExp(`(?<![\\p{L}])${otherCode.toLowerCase()}(?![\\p{L}])`, 'iu');
    if (re.test(text)) return true;
  }
  if (code !== 'VND' && /(?<![\p{L}])(?:vnđ|vnd)(?![\p{L}])|(?<=\d\s*)(?:đồng|dong|đ)(?![\p{L}])/iu.test(text)) {
    return true;
  }
  return false;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extracts all signed/unsigned currency-tagged amounts for the active book currency
 * (e.g. "1.250.000 VND" for VND; "$1,250.50", "1,250.50 USD", "USD 1,250.50" for USD).
 */
export function extractActiveCurrencyAmounts(
  text: string,
  currency: string,
): Array<{ isNeg: boolean; raw: string }> {
  const code = normalizeAgentCurrency(currency);
  const results: Array<{ isNeg: boolean; raw: string }> = [];

  if (code === 'VND') {
    const suffixRe = new RegExp(
      `(?<![A-Za-z0-9])(?:([+−-])\\s*)?(${AGENT_NUMBER_TOKEN_SOURCE})\\s*(?:vnđ|vnd|đồng|₫|đ(?![\\p{L}]))`,
      'giu',
    );
    const prefixRe = new RegExp(
      `(?<!\\d[\\t ]*)(?<![\\p{L}\\p{N}])(?:([+−-])\\s*)?(?:vnđ|vnd|₫)\\s*(?:([+−-])\\s*)?(${AGENT_NUMBER_TOKEN_SOURCE})`,
      'giu',
    );
    for (const match of text.matchAll(suffixRe)) {
      if (match[2]) results.push({ isNeg: match[1] === '-' || match[1] === '−', raw: match[2] });
    }
    for (const match of text.matchAll(prefixRe)) {
      if (match[3]) {
        results.push({
          isNeg: match[1] === '-' || match[1] === '−' || match[2] === '-' || match[2] === '−',
          raw: match[3],
        });
      }
    }
    return results;
  }

  const codeEsc = escapeRegExp(code);
  const symbol = SYMBOL_BY_CURRENCY[code];
  const prefixUnit = symbol ? `(?:${codeEsc}|${escapeRegExp(symbol)})` : codeEsc;
  const suffixUnit = symbol ? `(?:${codeEsc}(?![\\p{L}])|${escapeRegExp(symbol)})` : `${codeEsc}(?![\\p{L}])`;

  const suffixRe = new RegExp(
    `(?<![A-Za-z0-9])(?:([+−-])\\s*)?(${AGENT_NUMBER_TOKEN_SOURCE})\\s*${suffixUnit}`,
    'giu',
  );
  const prefixRe = new RegExp(
    `(?<!\\d[\\t ]*)(?<![\\p{L}\\p{N}])(?:([+−-])\\s*)?${prefixUnit}\\s*(?:([+−-])\\s*)?(${AGENT_NUMBER_TOKEN_SOURCE})`,
    'giu',
  );
  for (const match of text.matchAll(suffixRe)) {
    if (match[2]) results.push({ isNeg: match[1] === '-' || match[1] === '−', raw: match[2] });
  }
  for (const match of text.matchAll(prefixRe)) {
    if (match[3]) {
      results.push({
        isNeg: match[1] === '-' || match[1] === '−' || match[2] === '-' || match[2] === '−',
        raw: match[3],
      });
    }
  }
  return results;
}
