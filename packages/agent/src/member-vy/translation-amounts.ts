// SPDX-License-Identifier: AGPL-3.0-only
// The amounts of a translation against the amounts of its original (#7153, the meetings translate audit). The digit-run check of meeting-translation.ts only compares digits, so "2 triệu" becoming "2 billion",
// "1,5 tỷ" becoming "15 billion" or "500.000 đồng" becoming "500,000 USD" passed: the digits match and the meaning is a different sum. This reads each amount as a value (a decimal, with its scale words applied),
// and a currency, in the original and in the translation, and says whether the translation holds an amount the original does not. Pure and deterministic, no model, no clock; the caller refuses the segment
// the same way as an invented number (INVENTED_NUMBER), so no error code is new.
//   - An amount is a number followed by a scale word (nghìn, ngàn, triệu, tỷ, trăm, k, tr, thousand, million, billion, hundred, 千, 万, 亿 and their Korean forms) or a currency (đồng, VND, USD, EUR, $, €, ₫ and the CJK
//     words for dong and dollar), or a number after a currency sign. Scale words multiply ("nghìn tỷ", "trăm nghìn"); "3 tỷ 500 triệu" is one amount, 3.5 billion, and is also read part by part.
//   - Separators: spaces between groups of three digits are thousands separators ("2 000 000"); one dot or comma followed by exactly three digits (and at most three before it) is a thousands separator, any other single one is a decimal point, several are thousands separators when every group
//     after the first has three digits, and with both kinds the last one is the decimal point. "1,5 tỷ" and "1.5 billion" are 1.5 billion; "1.500.000" and "1,500,000" are one and a half million.
//   - A currency the translation names that the original does not is refused, except that VND may be added when the original names no currency (a bare sum in a Vietnamese meeting is dong).
//   - A plain number of the translation that equals the unscaled digits of a scaled amount of the original ("2 triệu" written as "2") and is not a number of the original is a lost scale.
// What it does not read: numbers written in words ("two million", "hai triệu"), "rưỡi" and other fractions of a scale word, and currencies other than dong, dollar and euro (yen, yuan, won are ignored, not refused).
// Linear in the length of the text: one pass for the numbers, a bounded look at what follows each.
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';

type Currency = 'VND' | 'USD' | 'EUR';

interface Token {
  readonly text: string;
  readonly kind: 'scale' | 'currency';
  readonly scale?: DecimalValue;
  readonly currency?: Currency;
  // A latin word must not run on into more letters ("tr" in "tram"); a CJK token needs no boundary.
  readonly word: boolean;
  // Only right after the number, with no space ("500k", "2tr", "10bn", "500đ").
  readonly attached: boolean;
}

const D = (n: number | string) => new Decimal(n);
const scale = (text: string, value: DecimalValue, word = true, attached = false): Token => ({ text, kind: 'scale', scale: value, word, attached });
const currency = (text: string, code: Currency, word = true, attached = false): Token => ({ text, kind: 'currency', currency: code, word, attached });

// Longest first, so "đô la" wins over "đô" and "nghìn" over "n".
const TOKENS: readonly Token[] = [
  scale('nghìn', D(1000)),
  scale('ngàn', D(1000)),
  scale('nghin', D(1000)),
  scale('thousand', D(1000)),
  scale('triệu', D(1_000_000)),
  scale('trieu', D(1_000_000)),
  scale('million', D(1_000_000)),
  scale('trillion', D(1_000_000_000_000)),
  scale('billion', D(1_000_000_000)),
  scale('hundred', D(100)),
  scale('trăm', D(100)),
  scale('tỷ', D(1_000_000_000)),
  scale('tỉ', D(1_000_000_000)),
  scale('k', D(1000), true, true),
  scale('tr', D(1_000_000), true, true),
  scale('bn', D(1_000_000_000), true, true),
  scale('千', D(1000), false),
  scale('百', D(100), false),
  scale('万', D(10_000), false),
  scale('萬', D(10_000), false),
  scale('만', D(10_000), false),
  scale('亿', D(100_000_000), false),
  scale('億', D(100_000_000), false),
  scale('억', D(100_000_000), false),
  scale('兆', D(1_000_000_000_000), false),
  currency('đồng', 'VND'),
  currency('dong', 'VND'),
  currency('vnđ', 'VND'),
  currency('vnd', 'VND'),
  currency('₫', 'VND', false),
  currency('đ', 'VND', true, true),
  currency('越南盾', 'VND', false),
  currency('ドン', 'VND', false),
  currency('đô la', 'USD'),
  currency('đô', 'USD'),
  currency('dollars', 'USD'),
  currency('dollar', 'USD'),
  currency('usd', 'USD'),
  currency('us$', 'USD', false),
  currency('$', 'USD', false),
  currency('美元', 'USD', false),
  currency('美金', 'USD', false),
  currency('ドル', 'USD', false),
  currency('달러', 'USD', false),
  currency('euros', 'EUR'),
  currency('euro', 'EUR'),
  currency('eur', 'EUR'),
  currency('€', 'EUR', false),
  currency('欧元', 'EUR', false),
].sort((a, b) => b.text.length - a.text.length);

const PREFIXES: ReadonlyArray<readonly [string, Currency]> = [
  ['us$', 'USD'],
  ['usd', 'USD'],
  ['vnd', 'VND'],
  ['vnđ', 'VND'],
  ['eur', 'EUR'],
  ['$', 'USD'],
  ['€', 'EUR'],
  ['₫', 'VND'],
];

const MAX_NUMBER_CHARS = 40;
const LETTER = /\p{L}/u;

interface Part {
  // The number as written, read with the separator rules.
  readonly raw: DecimalValue;
  // The number with its scale words applied.
  readonly value: DecimalValue;
  readonly scaled: boolean;
  readonly currency: Currency | null;
  // The scale (the product of its scale words) when it has one; used to join "3 tỷ 500 triệu".
  readonly mult: DecimalValue | null;
  readonly start: number;
  readonly end: number;
}

// A number with dots and commas as the separator rules above read it, or null when it is not one number (a version, an ip address).
export function parseAmountNumber(raw: string): DecimalValue | null {
  if (raw.length === 0 || raw.length > MAX_NUMBER_CHARS) return null;
  let whole = raw;
  let fraction = '';
  const hasDot = raw.includes('.');
  const hasComma = raw.includes(',');
  if (hasDot && hasComma) {
    const last = Math.max(raw.lastIndexOf('.'), raw.lastIndexOf(','));
    whole = raw.slice(0, last).replace(/[.,]/g, '');
    fraction = raw.slice(last + 1);
  } else if (hasDot || hasComma) {
    const parts = raw.split(hasDot ? '.' : ',');
    if (parts.length > 2) {
      if (!parts.slice(1).every((p) => p.length === 3) || (parts[0] as string).length > 3) return null;
      whole = parts.join('');
    } else {
      const [a, b] = parts as [string, string];
      if (b.length === 3 && a.length >= 1 && a.length <= 3 && a !== '0') whole = a + b;
      else {
        whole = a;
        fraction = b;
      }
    }
  }
  if (!/^\d+$/.test(whole) || (fraction !== '' && !/^\d+$/.test(fraction))) return null;
  return new Decimal(fraction === '' ? whole : `${whole}.${fraction}`);
}

// What follows the number at `from`: scale words (any number of them, multiplied) and then one currency, each after at most one space.
function suffix(text: string, from: number, lower: string): { end: number; mult: DecimalValue | null; currency: Currency | null } {
  let at = from;
  let mult: DecimalValue | null = null;
  let code: Currency | null = null;
  for (let step = 0; step < 4; step += 1) {
    const spaced = at < text.length && text[at] === ' ';
    const start = spaced ? at + 1 : at;
    let found: Token | undefined;
    for (const token of TOKENS) {
      if (!lower.startsWith(token.text, start)) continue;
      if (token.attached && spaced) continue;
      if (token.word) {
        const next = text[start + token.text.length];
        if (next !== undefined && LETTER.test(next)) continue;
      }
      found = token;
      break;
    }
    if (!found) break;
    at = start + found.text.length;
    if (found.kind === 'scale') {
      mult = (mult ?? D(1)).times(found.scale as DecimalValue);
      continue;
    }
    code = found.currency as Currency;
    break;
  }
  return { end: at, mult, currency: code };
}

function prefixCurrency(lower: string, start: number): Currency | null {
  let at = start;
  if (at > 0 && lower[at - 1] === ' ') at -= 1;
  const before = lower.slice(Math.max(0, at - 3), at);
  for (const [sign, code] of PREFIXES) {
    if (before.endsWith(sign)) {
      // "usd" and "vnd" are words: a letter before them is part of another word.
      const lead = lower[at - sign.length - 1];
      if (sign.length > 1 && /[a-z]/.test(sign) && lead !== undefined && LETTER.test(lead)) continue;
      return code;
    }
  }
  return null;
}

function partsIn(text: string): Part[] {
  const lower = text.toLowerCase();
  const out: Part[] = [];
  // A number with spaces as its thousands separator ("2 000 000", also with a no-break or narrow space) is one number, as is one with dots or commas.
  const numbers = /\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?:[.,]\d{1,2})?(?!\d)|\d+(?:[.,]\d+)*/g;
  for (let m = numbers.exec(text); m !== null; m = numbers.exec(text)) {
    const raw = parseAmountNumber(m[0].replace(/[ \u00a0\u202f]/g, ''));
    if (raw === null) continue;
    const start = m.index;
    const after = suffix(text, start + m[0].length, lower);
    const code = after.currency ?? prefixCurrency(lower, start);
    out.push({
      raw,
      value: after.mult === null ? raw : raw.times(after.mult),
      scaled: after.mult !== null || code !== null,
      currency: code,
      mult: after.mult,
      start,
      end: after.end,
    });
  }
  return out;
}

interface Group {
  readonly value: DecimalValue;
  readonly parts: readonly Part[];
}

// "3 tỷ 500 triệu": consecutive scaled parts, each with a smaller scale than the one before, joined by nothing, a comma, "và" or "and", are one sum.
function groupsOf(text: string, parts: readonly Part[]): Group[] {
  const groups: Group[] = [];
  let current: Part[] = [];
  const flush = () => {
    if (current.length > 0) groups.push({ value: current.reduce((sum, p) => sum.plus(p.value), D(0)), parts: current });
    current = [];
  };
  for (const part of parts) {
    const last = current[current.length - 1];
    const joins =
      last !== undefined &&
      last.mult !== null &&
      part.mult !== null &&
      part.mult.lessThan(last.mult) &&
      /^\s*(?:,|và|and)?\s*$/iu.test(text.slice(last.end, part.start));
    if (!joins) flush();
    current.push(part);
  }
  flush();
  return groups;
}

// Whether the translation holds an amount the original does not: a value that is not one of its values, a currency it does not name, or a number that is the unscaled digits of one of its scaled amounts.
export function amountsDisagree(rawSource: string, rawTranslation: string): boolean {
  // Composed forms, so a decomposed "triệu" reads like a composed one and the positions below are those of the same strings.
  const source = rawSource.normalize('NFC');
  const translation = rawTranslation.normalize('NFC');
  const from = partsIn(source);
  const to = partsIn(translation);
  if (to.length === 0) return false;
  const known = new Set<string>();
  const unscaled = new Set<string>();
  for (const part of from) {
    known.add(part.value.toString());
    if (part.scaled && part.mult !== null) unscaled.add(part.raw.toString());
  }
  for (const group of groupsOf(source, from)) known.add(group.value.toString());
  const named = new Set<Currency>();
  for (const part of from) if (part.currency !== null) named.add(part.currency);
  for (const group of groupsOf(translation, to)) {
    if (group.parts.length === 1 && !group.parts[0]?.scaled) {
      // A plain number: its digits are checked by the digit-run check; only a lost scale is read here.
      const plain = (group.parts[0] as Part).value.toString();
      if (!known.has(plain) && unscaled.has(plain)) return true;
      continue;
    }
    const ok = known.has(group.value.toString()) || group.parts.every((p) => known.has(p.value.toString()));
    if (!ok) return true;
  }
  for (const part of to) {
    if (part.currency === null || named.has(part.currency)) continue;
    if (part.currency === 'VND' && named.size === 0) continue;
    return true;
  }
  return false;
}
