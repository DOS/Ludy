// SPDX-License-Identifier: AGPL-3.0-only
// The amounts of a translation against the amounts of its original (#7153, the meetings translate audit). The digit-run check of meeting-translation.ts only compares digits, so "2 triệu" becoming "2 billion",
// "1,5 tỷ" becoming "15 billion" or "500.000 đồng" becoming "500,000 USD" passed: the digits match and the meaning is a different sum. This reads each amount as a value (a decimal, with its scale words applied),
// and a currency, in the original and in the translation, and says whether the translation holds an amount the original does not. Pure and deterministic, no model, no clock; the caller refuses the segment
// the same way as an invented number (INVENTED_NUMBER), so no error code is new.
//   - An amount is a number followed by a scale word (nghìn, ngàn, triệu, tỷ, trăm, k, tr, thousand, million, billion, hundred, 千, 万, 亿 and their Korean forms) or a currency (đồng, VND, USD, EUR, $, €, ₫ and the CJK
//     words for dong and dollar), or a number after a currency sign. Scale words multiply ("nghìn tỷ", "trăm nghìn"); "3 tỷ 500 triệu" is one amount, 3.5 billion, and is also read part by part.
//   - Separators: spaces between groups of three digits are thousands separators ("2 000 000"); one dot or comma followed by exactly three digits (and at most three before it) is a thousands separator, any other single one is a decimal point, several are thousands separators when every group
//     after the first has three digits, and with both kinds the last one is the decimal point. "1,5 tỷ" and "1.5 billion" are 1.5 billion; "1.500.000" and "1,500,000" are one and a half million.
//   - A currency the translation names that the original does not is refused, except that VND may be added when the original names no currency (a bare sum in a Vietnamese meeting is dong). When the original writes no
//     currency next to a number, names exactly one in all and has exactly one number ("giá là 2 triệu, thanh toán bằng đô la"), that one is the currency of the amount: a translation that gives it passes, any other
//     (dong included) is refused (#7172). With another number beside it the pairing is unknown and nothing changes.
//   - A plain number of the translation that equals the unscaled digits of a scaled amount of the original ("2 triệu" written as "2") and is not a number of the original is a lost scale.
// What it does not read: numbers written in words ("two million", "hai triệu"), "rưỡi" and other fractions of a scale word, and currencies other than dong, dollar, euro, yen, yuan and won. "¥" is written for both the yen and the yuan: it stands for either, and each of them passes where the other is named with it.
// Linear in the length of the text: one pass for the numbers, a bounded look at what follows each.
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { safeNormalize } from '../mark-run-cap.ts';

type Currency = 'VND' | 'USD' | 'EUR' | 'JPY' | 'CNY' | 'KRW' | 'YEN';

interface Token {
  readonly text: string;
  readonly kind: 'scale' | 'currency';
  readonly scale?: DecimalValue;
  readonly currency?: Currency;
  // A latin word must not run on into more letters ("tr" in "tram"); a CJK token needs no boundary.
  readonly word: boolean;
  // Only right after the number, with no space ("500đ"): one letter that is also a word start.
  readonly attached: boolean;
  // Only as a capital letter ("2M", "1.5B"): the lower case letter is a metre or a byte more often than a million or a billion.
  readonly upper: boolean;
}

const D = (n: number | string) => new Decimal(n);
const scale = (text: string, value: DecimalValue, word = true, attached = false, upper = false): Token => ({ text, kind: 'scale', scale: value, word, attached, upper });
const currency = (text: string, code: Currency, word = true, attached = false): Token => ({ text, kind: 'currency', currency: code, word, attached, upper: false });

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
  scale('k', D(1000)),
  scale('tr', D(1_000_000)),
  scale('bn', D(1_000_000_000)),
  // "2M" and "1.5B" glued to the number and in capitals only (#7172): "5m" is a length and "5MB" a size.
  scale('m', D(1_000_000), true, true, true),
  scale('b', D(1_000_000_000), true, true, true),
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
  currency('us dollars', 'USD'),
  currency('us dollar', 'USD'),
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
  // Yen, yuan and won (#7172). "¥" is written for both the yen and the yuan: it is its own code ('YEN'), which a translation may spell out as either of them (see sameCurrency).
  currency('nhân dân tệ', 'CNY'),
  currency('yuan', 'CNY'),
  currency('cny', 'CNY'),
  currency('rmb', 'CNY'),
  currency('人民币', 'CNY', false),
  currency('元', 'CNY', false),
  currency('yên', 'JPY'),
  currency('yen', 'JPY'),
  currency('jpy', 'JPY'),
  currency('日元', 'JPY', false),
  currency('円', 'JPY', false),
  currency('¥', 'YEN', false),
  currency('krw', 'KRW'),
  currency('원', 'KRW', false),
  currency('ウォン', 'KRW', false),
  currency('韩元', 'KRW', false),
  currency('₩', 'KRW', false),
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
  ['¥', 'YEN'],
  ['₩', 'KRW'],
  ['jpy', 'JPY'],
  ['krw', 'KRW'],
  ['cny', 'CNY'],
  ['rmb', 'CNY'],
];

// Words that look like a scale or a currency after a number and are another word with the next one: "3 đô thị" (cities), "2 đồng sáng lập" (co-founders), "3 tỷ phú" (billionaires), "5 triệu chứng" (symptoms).
const NOT_BEFORE: Readonly<Record<string, readonly string[]>> = {
  đồng: ['ý', 'sáng', 'hồ', 'nghiệp', 'chí', 'đội', 'bào', 'loạt', 'thời', 'đều', 'bộ', 'minh', 'tình', 'hành', 'phục', 'thuận', 'cảm', 'ca'],
  đô: ['thị', 'đốc'],
  tỷ: ['phú', 'lệ', 'giá', 'trọng', 'suất'],
  tỉ: ['phú', 'lệ', 'giá', 'trọng', 'suất'],
  triệu: ['chứng', 'hồi', 'tập'],
};
// The letters of the word after one space at `at` (lower case), or ''.
function nextWord(lower: string, at: number): string {
  let from = at;
  if (lower[from] === ' ') from += 1;
  let end = from;
  while (end < lower.length && end - from < 12 && LETTER.test(lower[end] as string)) end += 1;
  return lower.slice(from, end);
}
// A gap between two numbers is read only when it is short.
const MAX_GAP = 12;
const RANGE_WORDS = new Set(['-', '–', '—', '~', 'đến', 'tới', 'to', 'and', 'và']);
const JOIN_WORDS = new Set(['', ',', 'và', 'and']);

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
  // The number was a plain one that took the scale of the number after it ("2-3 triệu", "từ 2 đến 3 triệu").
  readonly ranged: boolean;
  // The number of digits when it was written as plain digits ("5", "250"), else 0.
  readonly digits: number;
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

// Whether a currency of the translation is one the original names: the same code, or the "¥" sign on one side and the yen or the yuan on the other.
function sameCurrency(named: ReadonlySet<Currency>, code: Currency): boolean {
  if (named.has(code)) return true;
  if (code === 'YEN') return named.has('JPY') || named.has('CNY');
  if (code === 'JPY' || code === 'CNY') return named.has('YEN');
  return false;
}

// What follows the number at `from`: scale words (any number of them, multiplied) and then one currency, each after at most one space.
function suffix(text: string, from: number, lower: string, numberStart: number): { end: number; mult: DecimalValue | null; currency: Currency | null } {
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
      if (token.upper && !text.startsWith(token.text.toUpperCase(), start)) continue;
      // "B2B", "H1B", "Q2B": a capital M or B after a number that sits right behind a letter is part of a code, not a million or a billion.
      if (token.upper && numberStart > 0 && LETTER.test(text[numberStart - 1] as string)) continue;
      if (token.word) {
        const next = text[start + token.text.length];
        if (next !== undefined && LETTER.test(next)) continue;
        const banned = NOT_BEFORE[token.text];
        if (banned !== undefined && banned.includes(nextWord(lower, start + token.text.length))) continue;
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

// The currencies a text names anywhere, next to a number or not (#7172: "giá là 2 triệu, thanh toán bằng đô la"). Used only when the original names exactly one currency in all (see amountsDisagree).
// Words that are a currency only next to a number: on their own they are another word ("thủ đô", "đô thị", "yên tâm", "单元素", "원칙"), so they never count as a currency named away from its number.
const AMBIGUOUS_ALONE: ReadonlySet<string> = new Set(['đô', 'yên', '元', '원', '円']);
function currenciesNamed(text: string): Set<Currency> {
  const lower = text.toLowerCase();
  const found = new Set<Currency>();
  for (const token of TOKENS) {
    if (token.kind !== 'currency' || token.attached || AMBIGUOUS_ALONE.has(token.text)) continue;
    let at = lower.indexOf(token.text);
    while (at >= 0) {
      const before = lower[at - 1];
      const next = lower[at + token.text.length];
      const free = !token.word || ((before === undefined || !LETTER.test(before)) && (next === undefined || !LETTER.test(next)));
      if (free) found.add(token.currency as Currency);
      at = lower.indexOf(token.text, at + 1);
    }
  }
  return found;
}

function partsIn(text: string): Part[] {
  const lowered = text.toLowerCase();
  // Lower casing can change the length of a text (a dotted capital I): then the original is read, whose tokens are the lower case ones as they stand.
  const lower = lowered.length === text.length ? lowered : text;
  const out: Part[] = [];
  // A number with spaces as its thousands separator ("2 000 000", also with a no-break or narrow space) is one number, as is one with dots or commas.
  const numbers = /\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?:[.,]\d{1,2})?(?!\d)|\d+(?:[.,]\d+)*/g;
  for (let m = numbers.exec(text); m !== null; m = numbers.exec(text)) {
    const cleaned = m[0].replace(/[ \u00a0\u202f]/g, '');
    const raw = parseAmountNumber(cleaned);
    if (raw === null) continue;
    const start = m.index;
    const after = suffix(text, start + m[0].length, lower, start);
    const code = after.currency ?? prefixCurrency(lower, start);
    out.push({
      raw,
      value: after.mult === null ? raw : raw.times(after.mult),
      scaled: after.mult !== null || code !== null,
      currency: code,
      mult: after.mult,
      start,
      end: after.end,
      ranged: false,
      digits: /^\d+$/.test(cleaned) ? cleaned.length : 0,
    });
  }
  // "2-3 triệu", "từ 2 đến 3 triệu", "between 2 and 3 million": the first number of a range shares the scale of the last one (read from the end, so "2 - 3 - 4 triệu" works).
  for (let i = out.length - 2; i >= 0; i -= 1) {
    const a = out[i] as Part;
    const b = out[i + 1] as Part;
    if (a.mult !== null || a.currency !== null || b.mult === null || b.start - a.end > MAX_GAP) continue;
    if (!RANGE_WORDS.has(text.slice(a.end, b.start).trim().toLowerCase())) continue;
    out[i] = { ...a, value: a.raw.times(b.mult), mult: b.mult, scaled: true, ranged: true };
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
      part.start - last.end <= MAX_GAP &&
      JOIN_WORDS.has(text.slice(last.end, part.start).trim().toLowerCase());
    if (!joins) flush();
    current.push(part);
  }
  flush();
  return groups;
}

// "2 triệu 5" and "2tr5" (2.5 million), "1 triệu 250" (1.25 million): a scaled number of a thousand or more followed at once by a plain whole number of up to three digits, which is the next decimals of it.
function trailingValue(text: string, parts: readonly Part[], i: number): DecimalValue | null {
  const a = parts[i];
  const b = parts[i + 1];
  if (a === undefined || b === undefined) return null;
  if (a.mult === null || a.currency !== null || a.mult.lessThan(1000) || b.mult !== null || b.currency !== null || b.digits < 1 || b.digits > 3) return null;
  if (b.start - a.end > 1 || text.slice(a.end, b.start).trim() !== '') return null;
  return a.raw.plus(b.raw.dividedBy(D(10).pow(b.digits))).times(a.mult);
}

// Whether the translation holds an amount the original does not: a value that is not one of its values, a currency it does not name, or a number that is the unscaled digits of one of its scaled amounts.
export function amountsDisagree(rawSource: string, rawTranslation: string): boolean {
  // Compatibility composed forms, so a decomposed "triệu" reads like a composed one, a full-width digit like an ASCII one, and the positions below are those of the same strings.
  const source = safeNormalize(rawSource, 'NFKC');
  const translation = safeNormalize(rawTranslation, 'NFKC');
  const from = partsIn(source);
  const to = partsIn(translation);
  if (to.length === 0) return false;
  const known = new Set<string>();
  const unscaled = new Set<string>();
  for (const part of from) {
    known.add(part.value.toString());
    // A plain number that took the scale of a range is also read as written.
    if (part.ranged) known.add(part.raw.toString());
    if (part.scaled && part.mult !== null) unscaled.add(part.raw.toString());
  }
  for (let i = 0; i < from.length; i += 1) {
    const trailing = trailingValue(source, from, i);
    if (trailing !== null) known.add(trailing.toString());
  }
  for (const group of groupsOf(source, from)) known.add(group.value.toString());
  const named = new Set<Currency>();
  for (const part of from) if (part.currency !== null) named.add(part.currency);
  // A currency named away from its number (#7172) is paired with the amount only when the original names exactly one currency in all AND has exactly one number with no currency of its own: then there is no doubt
  // which amount it belongs to, a translation that gives the amount that currency is faithful, and any other currency (dong included) is refused. With two or more currencies named, or another number beside the
  // amount ("tỷ giá đô la hôm nay 25.000; phí 2 triệu": the dollar may be the unit of either), the pairing is unknown and the amounts keep today's reading: only the currencies written next to a number.
  const everywhere = currenciesNamed(source);
  for (const code of named) everywhere.add(code);
  const bare = from.filter((part) => part.currency === null).length;
  if (everywhere.size === 1 && bare === 1) for (const code of everywhere) named.add(code);
  // The parts of the translation that write a sum of the original with trailing decimals ("2 triệu 5" for 2.5 million).
  const covered = new Set<Part>();
  for (let i = 0; i < to.length; i += 1) {
    const trailing = trailingValue(translation, to, i);
    if (trailing !== null && known.has(trailing.toString())) {
      covered.add(to[i] as Part);
      covered.add(to[i + 1] as Part);
    }
  }
  const holdsAmount = to.some((part) => part.scaled);
  for (const group of groupsOf(translation, to)) {
    const only = group.parts[0] as Part;
    if (group.parts.length === 1 && !only.scaled) {
      // A plain number: its digits are checked by the digit-run check; only a lost scale is read here, and only when the translation writes no amount at all (otherwise the number is another quantity, "3 months at 3 million").
      if (!holdsAmount && !covered.has(only) && !known.has(only.value.toString()) && unscaled.has(only.value.toString())) return true;
      continue;
    }
    const ok = known.has(group.value.toString()) || group.parts.every((p) => covered.has(p) || known.has(p.value.toString()));
    if (!ok) return true;
  }
  for (const part of to) {
    if (part.currency === null || sameCurrency(named, part.currency)) continue;
    if (part.currency === 'VND' && named.size === 0) continue;
    return true;
  }
  return false;
}

/**
 * The same eyes for a line written from a source (#7178): one source against many lines. Built once per source, it says of a line whether it writes an amount that has the digits of an amount of the
 * source (a scaled number or one with a currency) but another scale or currency, or any amount the source does not hold, when the source holds such an amount at all ("2 triệu đồng" kept as "2 tỷ đồng",
 * "2 triệu đô", "2 nghìn đồng"). Silent when the source writes no amount it can read (spoken "hai triệu", slang "2 củ", a lower case "2m" are not read), and when no amount of the line shares its digits with one of the source:
 * a figure the source does not hold at all is the digit rules' to find, so a line is dropped only for the swap a reader cannot see.
 */
export function swappedAmountGuard(rawSource: string): (line: string) => boolean {
  const from = partsIn(safeNormalize(rawSource, 'NFKC'));
  const written = new Set<string>();
  for (const part of from) if (part.scaled || part.currency !== null) written.add(part.raw.toString());
  if (written.size === 0) return () => false;
  return (line) => partsIn(safeNormalize(line, 'NFKC')).some((part) => (part.scaled || part.currency !== null) && written.has(part.raw.toString())) && amountsDisagree(rawSource, line);
}
