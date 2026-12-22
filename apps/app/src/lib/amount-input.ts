// How an amount field reads when the bookkeeper is not typing in it (DESIGN.md §4.2, #1391): "32.832.000" in Vietnamese,
// "32,832,000" in English. The grouping works on the digits as text, never a JS number (AGENTS.md, money), and text that
// is not a whole amount shows as typed, so the form's own check still refuses it.
import type { Locale } from '../i18n/locale.ts';
import { minorUnitsOf, normalizeAmount } from './vouchers.ts';

const SEPARATOR: Record<Locale, string> = { vi: '.', en: ',' };

export function groupAmount(text: string, locale: Locale, currency = 'VND'): string {
  const minor = minorUnitsOf(currency);
  const normalized = normalizeAmount(text, currency);
  if (minor === 0) {
    if (!/^\d+$/.test(normalized)) return text;
    return normalized.replace(/\B(?=(\d{3})+(?!\d))/g, SEPARATOR[locale]);
  }
  if (!/^\d+(?:\.\d+)?$/.test(normalized)) return text;
  const [whole = '', fraction] = normalized.split('.');
  if (fraction !== undefined && fraction.length > minor) return text;
  const groupedWhole = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return fraction !== undefined ? `${groupedWhole}.${fraction}` : groupedWhole;
}
