// SPDX-License-Identifier: AGPL-3.0-only
// A quantity or a unit price typed the way the reader writes numbers (#8169): "1.500.000" or "1,5" in Vietnamese, "1,500,000" or "1.5" in English.
// The form keeps what was typed; this reads it into the plain decimal string the server's own check takes ("1500000", "1.5"), as text and never a
// JS number (AGENTS.md, money). It never guesses: the group mark counts only when every group after it has exactly three digits, so "1.5" or
// "1.50" typed in Vietnamese is unclear (it could be 1,5 or 15), as is a mix such as "1,500.5". The server stays the single validator: it checks
// what is sent, and an unclear text is not sent as typed.
import type { Locale } from '../i18n/locale.ts';

const MARKS: Record<Locale, { group: string; decimal: string }> = { vi: { group: '.', decimal: ',' }, en: { group: ',', decimal: '.' } };

export type DecimalRead = { kind: 'empty' } | { kind: 'ok'; value: string } | { kind: 'unclear' };

const escape = (mark: string) => `\\${mark}`;

export function readDecimal(text: string, locale: Locale, options: { signed?: boolean } = {}): DecimalRead {
  const typed = text.trim();
  if (typed === '') return { kind: 'empty' };
  const { group, decimal } = MARKS[locale];
  const g = escape(group);
  const d = escape(decimal);
  const shape = new RegExp(`^(-?)(\\d+|\\d{1,3}(?:${g}\\d{3})+)(?:${d}(\\d+))?$`).exec(typed);
  if (!shape || (shape[1] === '-' && !options.signed)) return { kind: 'unclear' };
  const whole = (shape[2] ?? '').replaceAll(group, '').replace(/^0+(?=\d)/, '');
  const fraction = shape[3] === undefined ? '' : `.${shape[3]}`;
  const negative = shape[1] === '-' && /[1-9]/.test(whole + fraction);
  return { kind: 'ok', value: `${negative ? '-' : ''}${whole}${fraction}` };
}

// What the app understood, written the reader's way: "1500000" as "1.500.000" in Vietnamese, "1.5" as "1,5".
export function showDecimal(value: string, locale: Locale): string {
  const { group, decimal } = MARKS[locale];
  const [whole = '', fraction] = value.split('.');
  const sign = whole.startsWith('-') ? '-' : '';
  const digits = sign ? whole.slice(1) : whole;
  return `${sign}${digits.replace(/\B(?=(\d{3})+(?!\d))/g, group)}${fraction === undefined ? '' : `${decimal}${fraction}`}`;
}

// The text to send: the plain decimal when it reads, empty when nothing is typed, and empty too when it is unclear, so the server refuses it as it
// refuses a blank rather than the app picking a meaning.
export function decimalToSend(text: string, locale: Locale, options: { signed?: boolean } = {}): string {
  const read = readDecimal(text, locale, options);
  return read.kind === 'ok' ? read.value : '';
}
