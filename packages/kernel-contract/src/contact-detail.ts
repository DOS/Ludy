// SPDX-License-Identifier: AGPL-3.0-only
// The rule for a way to reach someone in a text (#7589, #7667, #8881, #8882, #8914), as a pure function: it lives here so the Meetings module (an item's title flags, an owner or due text sent outside, and pre-meeting prep scrubbing) and the kernel's public
// page can use one rule without the page importing the module.
// What code finds wrong with an item's text: a link, an email address or a phone number in a title (a task is read by every member, and a title the model
// wrote from a transcript must not carry a way to reach someone off the page). Fixed words, never the text.
// Linear scans, no backtracking regex: a title is at most ITEM_TITLE_MAX (300) characters in the contract and in the table, and the scans are linear anyway.
import { plainLine } from './plain-line.ts';

export const hasLink = (lower: string): boolean => lower.includes('http://') || lower.includes('https://') || lower.includes('www.');
// An email: a non-empty part before an '@' and, between two '@' or after the last, a part with a '.' that has a character on each side of it.
function hasEmail(token: string): boolean {
  const parts = token.split('@');
  for (let i = 1; i < parts.length; i += 1) {
    const before = parts[i - 1] as string;
    const after = parts[i] as string;
    const dot = after.indexOf('.', 1);
    if (before.length > 0 && dot > 0 && dot < after.length - 1) return true;
  }
  return false;
}
// A date written with dashes or dots (2026-12-08, 08-12-2026, 08.12.2026) is a run of digits and separators too, but it is no way to reach anyone (#7667): a month of 1 to 12 and a day of 1 to 31, the year of four digits first
// or last. A longer run that only holds a date among other digits is not one.
// A pair of years joined by a dash (2026-2027, 2026 - 2027) is no way to reach anyone either (#8958), unless a phone context (+, tel, a country or area code) stands in front of it: Gọi 028: 2012-2034 is a landline.
const YEAR_RANGE = /^(?:19|20)\d{2} ?- ?(?:19|20)\d{2}$/;
function isDateRun(run: string): boolean {
  const ymd = /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})$/.exec(run);
  const dmy = /^(\d{1,2})[-./](\d{1,2})[-./](\d{4})$/.exec(run);
  const month = Number(ymd ? ymd[2] : dmy ? dmy[2] : 0);
  const day = Number(ymd ? ymd[3] : dmy ? dmy[1] : 0);
  return (ymd !== null || dmy !== null) && month >= 1 && month <= 12 && day >= 1 && day <= 31;
}
// An amount of money is a long run of digits too, but it is no way to reach anyone (#8894). The rule (PO decisions after the four security reviews of #8898), applied to a run of digits and its separators, D being the
// number of its digits:
// - never an amount: a run with a phone context in front of it. The look-back skips every character that is no letter, no digit and no currency mark ($, €; spaces, no-break and zero-width characters and punctuation of
//   any kind, so + ( [ { < : ; , / and their full-width forms after normalising), and the run is a phone when it lands on a '+', on a word that names a phone (tel, sđt, sdt, hotline, gọi, any case; đt, phone and thoại after a colon), or on a standalone digit run of 2 to 4 digits that is 84 or
//   starts with 0 (a country or area code: 84, 028, 024), or that is a bracketed 2 or 3 digit code in front of a landline-shaped run of 7 or 8 digits not ending in 000 ((28) 38.221.234); and a run that starts with 0 or
//   is not shaped like an amount (plain digits, or one to three digits and then groups of exactly three split by dots or single spaces);
// - a run written with both dots and spaces is never an amount (a real amount has one kind of separator, and cutting such a run into small pieces would let a phone number through);
// - a run of more than 12 digits is never an amount, even when it ends in zeros;
// - D from 9 to 12: an amount only when it ends in 000000 and is written with dots or has a currency mark right after it (đ, ₫, vnd, vnđ, đồng, dong, usd, eur, $, €): so 100.000.000, 1.500.000.000 and 250 000 000 VND
//   stay amounts, and 901.234.567, 901234567đ, 84 901 234 567 đ and 1.234.567.890.123 stay phone numbers (a phone-length round number such as 901.000.000đ stays an amount, accepted);
// - D of 7 or 8 (a local landline has this shape too): written with dots, an amount with a currency mark or ending in 000 (1.500.000, 12.345.678đ); written with spaces, an amount only with a currency mark and ending
//   in 000 (1 500 000 đ), so 38.221.234 and 38 221 234 đ stay phone numbers;
// - D under 7: an amount when it is written with dots as thousands separators or has a currency mark right after it.
const CURRENCY_AFTER = /^ {0,2}(?:đ|₫|vnd|vnđ|đồng|dong|usd|eur|\$|€)(?![\p{L}\p{N}])/iu;
// The currency words of a chat amount, used only for a window behind the weak gọi that starts with neither 0 nor 84 (Gọi 1,500,000,000 đồng, Gọi 15,000,000 k): k is everyday chat for không, so it never exempts a phone shape.
const CURRENCY_WORD_AFTER = /^ {0,2}(?:đ|₫|vnd|vnđ|đồng|dong|usd|eur|k|triệu|tỷ|\$|€)(?![\p{L}\p{N}])/iu;
const AMOUNT_SHAPE = /^(?:[1-9]\d*|[1-9]\d{0,2}(?:[. ]\d{3})+)$/;
const WORD_CHAR = /^[\p{L}$€]$/u;
// Words that name a phone number. Strong ones (tel, sđt, sdt, hotline) make a run behind them a phone number whatever it looks like. gọi (call) is weak: a run behind it is a phone number unless it is an amount (Gọi 1.500.000đ)
// or a date, and not after kêu (kêu gọi 500.000.000 đồng). đt (also short for đầu tư, đào tạo), phone and thoại (đối thoại) are strong only with a colon after them (ĐT: 38.221.234đ, not ĐT 150.000.000đ).
const PHONE_WORDS: ReadonlySet<string> = new Set(['tel', 'sđt', 'sdt', 'hotline']);
const PHONE_WORDS_WITH_COLON: ReadonlySet<string> = new Set(['đt', 'phone', 'thoại']);
const isDigitChar = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';
const isOpeningBracket = (c: string | undefined): boolean => c === '(' || c === '[' || c === '{' || c === '<';
const isLetter = (c: string | undefined): boolean => c !== undefined && /^\p{L}$/u.test(c);
// The word before the one that ends at index end (inclusive), in lower case, or '' (kêu before gọi).
function wordBefore(text: string, end: number): string {
  let i = end;
  while (i >= 0 && !isLetter(text[i]) && /\s/u.test(text[i] as string)) i -= 1;
  let j = i;
  while (j >= 0 && i - j < 8 && isLetter(text[j])) j -= 1;
  return text.slice(j + 1, i + 1).toLowerCase();
}
// The phone context in front of a run (a + sign, the word tel, a country or area code), however much punctuation and white space lies between them and the run: 2 for a strong one, 1 for the weak gọi, 0 for none. One pass
// back from the run, stopping at the first letter, digit or currency mark, so the whole scan of a text is linear.
function phoneContextBefore(text: string, start: number, digits: string, depth = 0): number {
  let i = start - 1;
  let colon = false;
  while (i >= 0) {
    const c = text[i] as string;
    if (c === '+') return 2;
    if (isDigitChar(c) || WORD_CHAR.test(c)) break;
    if (c === ':') colon = true;
    i -= 1;
  }
  if (i < 0) return 0;
  const last = text[i] as string;
  if (isDigitChar(last)) {
    let j = i;
    while (j >= 0 && isDigitChar(text[j])) j -= 1;
    const code = text.slice(j + 1, i + 1);
    const before = text[j];
    // Standalone: not the tail of a longer number (1.500.000, 1,500) and not stuck to a word.
    const standalone = j < 0 || !(WORD_CHAR.test(before as string) || ((before === '.' || before === ',') && isDigitChar(text[j - 1])));
    if (!standalone || code.length < 2 || code.length > 4) return 0;
    if (code === '84' || code.startsWith('0')) return 2;
    if (code.length <= 3 && isOpeningBracket(before) && digits.length >= 7 && digits.length <= 8 && !digits.endsWith('000')) return 2;
    // Another code in front of this one (+84 28: ...): look back past it, at most twice.
    return depth < 2 ? phoneContextBefore(text, j + 1, digits, depth + 1) : 0;
  }
  // A word that names a phone number (see PHONE_WORDS) in any case, as a word of its own (hotel is no phone sign).
  let j = i;
  while (j >= 0 && i - j < 8 && isLetter(text[j])) j -= 1;
  if (j >= 0 && isLetter(text[j])) return 0;
  const word = text.slice(j + 1, i + 1).toLowerCase();
  if (PHONE_WORDS.has(word) || (colon && PHONE_WORDS_WITH_COLON.has(word))) return 2;
  return word === 'gọi' && wordBefore(text, j) !== 'kêu' ? 1 : 0;
}
// (#9067) A dotted run of 9 to 12 digits that starts with neither 0 nor 84 nor 1900/1800 (a phone, a country code, a service number) and has a currency word right after it is an amount whatever it ends in (987.654.321 đ).
// Not behind any phone word, not even the weak gọi (Gọi 987.654.321 đ stays a phone number); k is no currency here, and 901234567đ (no thousands separators) is still a phone number.
const isPlainAmountStart = (digits: string): boolean => !digits.startsWith('0') && !digits.startsWith('84') && !digits.startsWith('1900') && !digits.startsWith('1800');
// (#9067) None of the loosenings below applies to a text that holds a phone sign anywhere (hasPhoneSign) or a label of a personal number anywhere (hasPersonalLabel). The only things that loosen the rule besides an amount are a label word right before the number (never the other way round: no label word ever makes a text more suspicious), so a phone number
// the model hides behind a label word is the price of these three, each decided by the PO:
// - a tax code (MST, MSDN, mã số thuế, mã số doanh nghiệp) in front of 10 digits, or 10 digits, a dash and 3 digits: a company's tax code is public business information. A person's CCCD, BHXH and bank account numbers are NOT
//   cleared on purpose: they are personal data (Decree 13/2023) and stay hidden from outsiders;
// - a barcode (mã vạch, barcode, EAN) in front of 13 digits that start with neither 0 nor 84;
// - a code: digits glued to a prefix of 1 to 8 capital ASCII letters, or joined to it by one dash (GHN1234567890, SN20261205001, DH-2026-001245, HD-0001234567), unless the prefix names a phone (tel, sđt, zalo, hotline and the like).
//   Lower case and Vietnamese letters never make a code (Liên hệ0912345678 is a phone number).
const TAX_LABELS = ['mst', 'msdn', 'mã số thuế', 'mã số doanh nghiệp'];
const BARCODE_LABELS = ['mã vạch', 'barcode', 'ean'];
// Words that name a phone, as a whole word right before a run or as the whole, the start or the end of a code prefix (GOI0912345678, LIENHE0912345678, ZALOME0912345678). Two-letter ones only as a whole word.
const PHONE_WORDS_LONG: readonly string[] = [
  'tel', 'sdt', 'sđt', 'zalo', 'hotline', 'phone', 'fax', 'viber', 'call', 'mobile', 'whatsapp', 'telegram', 'goi', 'gọi', 'lienhe', 'sms', 'hệ', 'thoại', 'thoai', 'động', 'didong', 'dienthoai',
  'cell', 'contact', 'skype', 'wechat', 'line', 'kakao', 'alo', 'mob', 'mobi', 'num', 'fone', 'telephone', 'telefon',
];
const PHONE_WORDS_SHORT: ReadonlySet<string> = new Set(['dt', 'đt', 'lh', 'hl', 'zl', 'he', 'fb', 'wa', 'za', 'dd', 'ph']);
const isPhoneWord = (word: string): boolean => PHONE_WORDS_SHORT.has(word) || PHONE_WORDS_LONG.includes(word);
// A code prefix names a phone when it is a phone word, holds dt anywhere (HDDT), starts or ends with a short one (LHA, XZL, FBX) or holds any longer one anywhere (AZALOB, RECALLX, TEL, SMS, GOI).
const prefixNamesPhone = (lower: string): boolean =>
  isPhoneWord(lower) ||
  ['dt', 'đt'].some((word) => lower.includes(word)) ||
  [...PHONE_WORDS_SHORT].some((word) => lower.startsWith(word) || lower.endsWith(word)) ||
  PHONE_WORDS_LONG.some((word) => lower.includes(word));
// True when the word right before index start, read as letters behind every character that is no letter and no digit (spaces, colons, brackets, slashes, quotes, arrows), is a phone word: Zalo (912.345.678 đ), Liên hệ A1 0912345678,
// sđt: DH0912345678, Điện thoại A0912345678.
function phoneWordBefore(text: string, start: number, accept: (word: string) => boolean = isPhoneWord): boolean {
  const floor = Math.max(0, start - 24);
  let i = start - 1;
  // Behind the punctuation, up to three short numbers (1 to 4 digits: Zalo 1 A0912345678, Zalo #12: DH0912345678) are skipped too.
  for (let skipped = 0; skipped <= 3; skipped += 1) {
    while (i >= floor && !isLetter(text[i]) && !isDigitChar(text[i])) i -= 1;
    if (i < floor || !isDigitChar(text[i])) break;
    let j = i;
    while (j >= floor && isDigitChar(text[j])) j -= 1;
    if (i - j > 4 || (j >= floor && isLetter(text[j]))) return false;
    i = j;
  }
  let j = i;
  while (j >= 0 && i - j < 10 && isLetter(text[j])) j -= 1;
  return i >= floor && i > j && accept(text.slice(j + 1, i + 1).toLowerCase());
}
// True when the text right before index start ends with one of the labels, as a word of its own, with at most `:?` and one or two spaces between them.
function labelBefore(text: string, start: number, labels: readonly string[]): boolean {
  let i = start - 1;
  // After the label: at most one colon and one or two spaces (MST: 0312345678, MST 0312345678), nothing else.
  let spaces = 0;
  while (i >= 0 && text[i] === ' ' && spaces < 2) {
    i -= 1;
    spaces += 1;
  }
  if (text[i] === ':') i -= 1;
  const head = text.slice(Math.max(0, i - 24), i + 1).toLowerCase();
  return labels.some((label) => head.endsWith(label) && !isLetterOrDigit(head[head.length - label.length - 1]));
}
const isLetterOrDigit = (c: string | undefined): boolean => c !== undefined && /^[\p{L}\p{N}]$/u.test(c);
// (#9067, PO decision after the independent review) The loosenings apply to a text only when it holds no phone sign anywhere and no label of a personal number. A phone sign is a +, a standalone country or area code (84, 028, 0912),
// a phone word (every word of PHONE_WORDS_* except the ones that are everyday words, and liên hệ, di động), in any case and also when glued to digits (Zalo1). Computed once per text, linear.
const SIGN_EXCLUDED: ReadonlySet<string> = new Set(['hệ', 'he', 'động']);
const PERSONAL_WORDS: ReadonlySet<string> = new Set(['cccd', 'cmnd', 'bhxh', 'stk', 'tk', 'taikhoan']);
// (#9070) Look-alike letters of the Greek and Cyrillic scripts are read as the Latin letter they resemble (Zаlo with a Cyrillic а), and a digit of another script as its ASCII digit (٨٤), before the words and codes are looked for.
const CONFUSABLE_PAIRS: readonly (readonly [string, string])[] = [
  ['а', 'a'], ['е', 'e'], ['о', 'o'], ['р', 'p'], ['с', 'c'], ['х', 'x'], ['у', 'y'], ['к', 'k'], ['м', 'm'], ['т', 't'], ['н', 'h'], ['в', 'b'], ['і', 'i'], ['ј', 'j'], ['ѕ', 's'], ['ԁ', 'd'], ['ӏ', 'l'],
  ['А', 'a'], ['Е', 'e'], ['О', 'o'], ['Р', 'p'], ['С', 'c'], ['Х', 'x'], ['У', 'y'], ['К', 'k'], ['М', 'm'], ['Т', 't'], ['Н', 'h'], ['В', 'b'], ['І', 'i'], ['Ј', 'j'], ['Ѕ', 's'],
  ['α', 'a'], ['ο', 'o'], ['ρ', 'p'], ['ν', 'v'], ['ι', 'i'], ['τ', 't'], ['κ', 'k'], ['ε', 'e'], ['υ', 'u'], ['χ', 'x'], ['ζ', 'z'],
  ['Α', 'a'], ['Β', 'b'], ['Ε', 'e'], ['Ζ', 'z'], ['Η', 'h'], ['Ι', 'i'], ['Κ', 'k'], ['Μ', 'm'], ['Ν', 'n'], ['Ο', 'o'], ['Ρ', 'p'], ['Τ', 't'], ['Υ', 'y'], ['Χ', 'x'],
  ['ɑ', 'a'], ['ᴢ', 'z'], ['Ƶ', 'z'], ['ƶ', 'z'], ['օ', 'o'], ['Ð', 'đ'], ['ð', 'đ'], ['ɐ', 'a'], ['ʐ', 'z'], ['Ꮓ', 'z'],
];
const CONFUSABLES: ReadonlyMap<string, string> = new Map(CONFUSABLE_PAIRS);
// Folded before the text is lower-cased, so a capital look-alike (Greek Nu, Cyrillic Es) is read as the Latin letter it resembles.
// Marks that make a Vietnamese letter (the tones, the circumflex, the breve, the horn) stay; every other combining mark inside a word (a caron in Žalo, a low line in Zal̲o) is dropped before the words are looked for.
const NON_VIETNAMESE_MARK = /[\u0300-\u036f](?<![\u0300\u0301\u0302\u0303\u0306\u0309\u031b\u0323])/gu;
// The words are looked for in two lower-case forms and the sign holds when either has one: the one with the look-alikes folded (a mark is a break between tokens), which is what the rule has always judged, and the one with
// the marks that are no Vietnamese marks taken off too (a mark inside a word does not hide it). Neither can make the other lose a sign (#9099, PO review).
const confusableLower = (text: string): string =>
  text.replace(/[\u00d0\u00f0\u0250-\u0251\u0290\u01b5\u01b6\u0370-\u03ff\u0400-\u052f\u0531-\u0587\u13a0-\u13ff\u1d22]/gu, (c) => CONFUSABLES.get(c) ?? c).toLowerCase();
const foldLower = (text: string): string => confusableLower(text).normalize('NFD').replace(NON_VIETNAMESE_MARK, '').normalize('NFC');
const DIGIT_VALUES = new Map<string, string>();
function asciiDigits(text: string): string {
  return text.replace(/[\u0080-\u{10ffff}]/gu, (c) => {
    if (!/^\p{Nd}$/u.test(c)) return c;
    let value = DIGIT_VALUES.get(c);
    if (value === undefined) {
      const cp = c.codePointAt(0) as number;
      let first = cp;
      while (/^\p{Nd}$/u.test(String.fromCodePoint(first - 1))) first -= 1;
      value = String((cp - first) % 10);
      DIGIT_VALUES.set(c, value);
    }
    return value;
  });
}
function nonAsciiDigitsToSpace(text: string): string {
  return text.replace(/[\u0080-\u{10ffff}]/gu, (c) => (/^\p{Nd}$/u.test(c) ? ' ' : c));
}
// (#9108) Numerals that are no decimal digits but are written as digits to hide a number: parenthesised, full-stop, circled and dingbat digits (⑴ ⒈ ⓪ ❶ ➀ ➊) are read as their digit, and CJK numerals (〇 零 一 ... 九) only in a run of 7 or more of them
// (so an ordinary Chinese sentence keeps its characters). Done before NFKC, which would turn ⑴ into (1); this is the 'fold' view only: the 'keep' and 'space' views still read ⑴ as (1) as before, so reading them as digits can only add holds.
const SYMBOL_DIGIT_RANGES: readonly (readonly [number, number, number])[] = [
  [0x2474, 0x247c, 1], [0x2488, 0x2490, 1], [0x2776, 0x277e, 1], [0x2780, 0x2788, 1], [0x278a, 0x2792, 1], [0x24ea, 0x24ea, 0], [0x24ff, 0x24ff, 0],
  // (#9140) Double circled digits (⓵-⓾, ten is 10), circled ideographs (㊀-㊈, ㊉ is 10) and the circled sans-serif zeros.
  [0x24f5, 0x24fd, 1], [0x24fe, 0x24fe, 10], [0x3280, 0x3288, 1], [0x3289, 0x3289, 10], [0x1f10b, 0x1f10b, 0], [0x1f10c, 0x1f10c, 0],
];
const CJK_NUMERALS = '\u3007\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d';
// A character that is a digit or a numeral of the kinds read here (circled, parenthesised, full-stop, dingbat).
const CJK_RUN_BASE = /[\u3007\u96f6\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d](?:[ .-]?[\u3007\u96f6\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d]){6,}/gu;
const CJK_RUN_EXTENDED = /[0-9\u3007\u96f6\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d](?:[ .-]?[0-9\u3007\u96f6\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d]){6,}/gu;
const NUMERALISH = /[\p{Nd}\u2460-\u2473\u2474-\u247c\u2488-\u2490\u24ea\u24ff\u2776-\u277e\u2780-\u2788\u278a-\u2792]/u;
const SYMBOL_NUMERAL = /[\u2460-\u2473\u2474-\u247c\u2488-\u2490\u24ea\u24ff\u2776-\u277e\u2780-\u2788\u278a-\u2792]/u;
// extended false is the reading of #9115 (what dev judges): without the numerals of #9140 (⓵-⓾, ㊀-㊈, the circled sans-serif zeros, CJK numerals mixed with ASCII digits). holdsContactDetail and the scrub judge it as well as the
// extended one, so the new numerals can only add holds.
const NUMERAL_SYMBOLS_BASE = /[\u2474-\u247c\u2488-\u2490\u24ea\u24ff\u2776-\u277e\u2780-\u2788\u278a-\u2792]/gu;
const NUMERAL_SYMBOLS_EXTENDED = /[\u2474-\u247c\u2488-\u2490\u24ea\u24ff\u2776-\u277e\u2780-\u2788\u278a-\u2792\u24f5-\u24fe\u3280-\u3289\u{1f10b}\u{1f10c}]/gu;
type ForeignKind = 'fold' | 'keep' | 'space' | 'ascii' | 'prev';
function foldNumerals(text: string, extended = true): string {
  return text
    .replace(extended ? NUMERAL_SYMBOLS_EXTENDED : NUMERAL_SYMBOLS_BASE, (c, at: number, whole: string) => {
      const cp = c.codePointAt(0) as number;
      // A lone ⑴ or ⒈ is a list marker, printed (1) and 1.: it is read as a digit only when it stands glued to a digit or another numeral, or one separator away from another numeral (⑴⑵⑶, ⑴ ⑵ ⑶), not next to an amount or a year (⑴ 1.500.000đ, ⑴ 2025).
      if ((cp <= 0x247c || (cp >= 0x2488 && cp <= 0x2490)) && cp !== 0x24ea) {
        const before = whole[at - 1] ?? '';
        const after = whole[at + 1] ?? '';
        const farBefore = whole[at - 2] ?? '';
        const farAfter = whole[at + 2] ?? '';
        const near = NUMERALISH.test(before) || NUMERALISH.test(after) || (/[ .-]/.test(before) && SYMBOL_NUMERAL.test(farBefore)) || (/[ .-]/.test(after) && SYMBOL_NUMERAL.test(farAfter));
        if (!near) return c;
      }
      for (const [from, to, first] of SYMBOL_DIGIT_RANGES) if (cp >= from && cp <= to) return String(first + cp - from);
      return c;
    })
    .replace(extended ? CJK_RUN_EXTENDED : CJK_RUN_BASE, (run) =>
      // (#9140) With digits in it, a run of 7 or more that holds a CJK numeral: 〇九一2345678, 09一2345678.
      run.replace(/[\u3007\u96f6\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d]/gu, (c) => (c === '\u96f6' ? '0' : String(CJK_NUMERALS.indexOf(c)))),
    );
}
// True when a word spelled apart in the text (one space, dot, dash, underscore, slash, middle dot, hyphenation point or ", " between single letters: Z A L O, Z-A-L-O, s.đ.t, S.T.K) is one `test` accepts. The whole run of single
// letters is matched, whatever its length, and every window of 2 to 12 of its letters is judged, so stray letters in front of or behind the word (x/Z A L O, a/b/c/d/e/f/C A L L) cannot hide it and a 9 letter word (messenger) fits.
// One match per run, windows of at most 11 steps per letter: linear.
function spelledWord(lower: string, test: (word: string) => boolean): boolean {
  for (const match of lower.matchAll(/(?<!\p{L})(?:\p{L}(?:[ .\-_/\u00b7\u2022\u2027~*|\\]|, ?))+\p{L}(?!\p{L})/gu)) {
    const letters = match[0].replace(/[ .\-_/\u00b7\u2022\u2027~*|\\,]/g, '');
    for (let from = 0; from < letters.length - 1; from += 1) for (let to = from + 2; to <= letters.length && to - from <= 12; to += 1) if (test(letters.slice(from, to))) return true;
  }
  return false;
}
// Phone words that make a token a phone word when it merely starts with them (Zaloem, SĐTanh, Facebookanh); the 3 letter and everyday ones are left out.
const GLUED_PREFIXES: readonly string[] = ['zalo', 'sdt', 'sđt', 'hotline', 'phone', 'viber', 'whatsapp', 'telegram', 'skype', 'wechat', 'kakao', 'mobile', 'telephone', 'telefon', 'lienhe', 'dienthoai', 'facebook', 'messenger'];
// The long sign words that stay one word when a tone or a horn is put on a letter (Zàlo, Zalơ): GLUED_PREFIXES without the ones that are Vietnamese words with the marks off.
const TONED_SIGN_WORDS: readonly string[] = ['zalo', 'hotline', 'phone', 'viber', 'whatsapp', 'telegram', 'skype', 'wechat', 'kakao', 'mobile', 'telephone', 'telefon', 'facebook', 'messenger'];
const SIGN_EXTRA: ReadonlySet<string> = new Set(['nhắn', 'facebook', 'messenger', 'tg', 'ib', 'inbox']);
function lowerHasSign(lower: string): boolean {
  const tokens = lower.match(/\p{L}+/gu) ?? [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as string;
    if ((isPhoneWord(token) && !SIGN_EXCLUDED.has(token)) || SIGN_EXTRA.has(token) || GLUED_PREFIXES.some((word) => token.startsWith(word))) return true;
    const next = tokens[i + 1];
    if ((token === 'liên' || token === 'lien') && (next === 'hệ' || next === 'he' || next === 'lạc' || next === 'lac')) return true;
    if (token === 'di' && (next === 'động' || next === 'dong')) return true;
    if ((token === 'số' || token === 'so') && (next === 'máy' || next === 'may')) return true;
    if (token === 'nhan' && next === 'tin') return true;
  }
  // A phone word with a look-alike character swapped in (zal0, ZaIo: a digit for a letter, a capital I for an l), judged on the whole alphanumeric token.
  for (const token of lower.match(/[\p{L}\p{N}]{3,12}/gu) ?? []) {
    if (!/[0-9i]/.test(token)) continue;
    const digitsAsLetters = token.replace(/0/g, 'o').replace(/1/g, 'l').replace(/3/g, 'e').replace(/4/g, 'a').replace(/5/g, 's');
    for (const variant of [digitsAsLetters, token.replace(/i/g, 'l'), digitsAsLetters.replace(/i/g, 'l')]) {
      if ((isPhoneWord(variant) && !SIGN_EXCLUDED.has(variant)) || SIGN_EXTRA.has(variant)) return true;
      // (#9108) The same swap inside a longer token (xZaIo, ZaIoanh, 4ZaIo): a long phone word that the swap made, not one the token already holds (iPhone keeps its phone).
      for (const word of GLUED_PREFIXES) {
        const at = variant.indexOf(word);
        if (at >= 0 && token.slice(at, at + word.length) !== word) return true;
      }
    }
  }
  // (#9108) A tone or a horn on a long sign word (Zàlo, Zalô, Zalơ, Hotlìne). Only the words that no Vietnamese word turns into once its marks are off (gói and gỏi are not goi here), and only as the start of a token.
  for (const token of tokens) {
    const bare = token.normalize('NFD').replace(/\p{M}/gu, '').replace(/\u0111/gu, 'd');
    if (bare !== token && TONED_SIGN_WORDS.some((word) => bare.startsWith(word))) return true;
  }
  // A phone word spelled with its letters apart.
  if (spelledWord(lower, (word) => (isPhoneWord(word) && !SIGN_EXCLUDED.has(word)) || SIGN_EXTRA.has(word))) return true;
  return false;
}
function hasPhoneSign(text: string): boolean {
  if (text.includes('+')) return true;
  const dev = confusableLower(text);
  if (lowerHasSign(dev)) return true;
  const folded = foldLower(text);
  if (folded !== dev && lowerHasSign(folded)) return true;
  // A standalone 2 to 4 digit run that is 84 or starts with 0 (a country or area code), in the text as written and with the digits of other scripts read as ASCII; a day or a month in a date (05/12) is no code.
  const ascii = asciiDigits(text);
  const digits = asciiDigits(foldNumerals(text));
  const prev = asciiDigits(foldNumerals(text, false));
  return hasStandaloneCode(text) || (ascii !== text && hasStandaloneCode(ascii)) || (digits !== ascii && hasStandaloneCode(digits)) || (prev !== ascii && prev !== digits && hasStandaloneCode(prev));
}
function hasStandaloneCode(text: string): boolean {
  const joiner = (c: string | undefined): boolean => c === '.' || c === ',' || c === '-' || c === '/';
  for (const match of text.matchAll(/\d+/g)) {
    const run = match[0];
    if (run.length < 2 || run.length > 4 || !(run === '84' || run.startsWith('0'))) continue;
    const before = text[(match.index as number) - 1];
    const after = text[(match.index as number) + run.length];
    if (isLetterOrDigit(before) || isLetterOrDigit(after)) continue;
    if ((joiner(before) && isDigitChar(text[(match.index as number) - 2])) || (joiner(after) && isDigitChar(text[(match.index as number) + run.length + 1]))) continue;
    return true;
  }
  return false;
}
// A label of a personal number (CCCD, CMND, BHXH, STK, TK, S.T.K, taikhoan, số tài khoản, tài khoản, số tk, căn cước, bảo hiểm xã hội, with or without accents) anywhere in the text: those numbers are personal data (Decree 13/2023) and are never loosened.
function lowerHasPersonalLabel(lower: string): boolean {
  const tokens = lower.match(/\p{L}+/gu) ?? [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as string;
    if (PERSONAL_WORDS.has(token)) return true;
    const next = tokens[i + 1];
    if ((token === 'tài' && next === 'khoản') || (token === 'tai' && next === 'khoan')) return true;
    if ((token === 'căn' && next === 'cước') || (token === 'can' && next === 'cuoc')) return true;
    if ((token === 'bảo' && next === 'hiểm' && tokens[i + 2] === 'xã' && tokens[i + 3] === 'hội') || (token === 'bao' && next === 'hiem' && tokens[i + 2] === 'xa' && tokens[i + 3] === 'hoi')) return true;
  }
  return spelledWord(lower, (word) => PERSONAL_WORDS.has(word));
}
function hasPersonalLabel(text: string): boolean {
  const dev = confusableLower(text);
  if (lowerHasPersonalLabel(dev)) return true;
  const folded = foldLower(text);
  return folded !== dev && lowerHasPersonalLabel(folded);
}
const ean13Valid = (digits: string): boolean => {
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(digits[i]) * (i % 2 === 0 ? 1 : 3);
  return (10 - (sum % 10)) % 10 === Number(digits[12]);
};
function isKnownIdentifier(text: string, start: number, last: number, loosened: () => boolean): boolean {
  const run = text.slice(start, last + 1);
  if (!loosened()) return false;
  // A tax code that starts with 8 is a personal one (personal data) and stays flagged.
  if (/^[0-79]\d{9}(?:-\d{3})?$/.test(run) && labelBefore(text, start, TAX_LABELS)) return true;
  if (/^[1-9]\d{12}$/.test(run) && !run.startsWith('84') && ean13Valid(run) && labelBefore(text, start, BARCODE_LABELS)) return true;
  // A code: the whole run is digits, joined at most by single dashes (no space, no dot: a code carries no second number), and 1 to 8 capital ASCII letters stand right before it or before one dash that stands right before it,
  // and neither the letters nor the word before them name a phone.
  if (!/^\d+(?:-\d+)*$/.test(run)) return false;
  // At most 13 digits in all: a longer run is no code (the phone shape of its groups is judged below).
  if (run.replace(/-/g, '').length > 13) return false;
  // At most 3 dash groups (DH-2026-001245-7); no group and no window of 2 or 3 of them reads as a phone number (DH-0912-345-678, DH-2026-0912-345678).
  const groups = run.split('-');
  if (groups.length > 3) return false;
  // One predicate for the first group, each later group and each window of 2 or 3 groups, with no upper limit (a mobile padded with extra digits is still one): 0[1-9] with 9 or more digits, 84 with 11 or more,
  // 00[1-9] with 10 or more (A00912345678), a mobile written without its 0 (3, 5, 7, 8 or 9 first, 9 or more digits: DH912345678) and a service number (1900 or 1800 first, 8 or more digits: A1900123456). HD-0001234567, DH-2026-001245, GHN1234567890 and BG-202612-0034 are none of them.
  const phoneShaped = (digits: string): boolean => (/^0[1-9]/.test(digits) && digits.length >= 9) || (digits.startsWith('84') && digits.length >= 11) || (/^00[1-9]/.test(digits) && digits.length >= 10) || (/^1[89]00/.test(digits) && digits.length >= 8) || (/^[35789]/.test(digits) && digits.length >= 9);
  for (let k = 0; k < groups.length; k += 1) if (phoneShaped(groups[k] as string)) return false;
  for (let k = 0; k < groups.length - 1; k += 1) {
    let joined = groups[k] as string;
    for (let e = k + 1; e < groups.length && joined.length <= 12; e += 1) {
      joined += groups[e] as string;
      if (phoneShaped(joined)) return false;
    }
  }
  let i = start - 1;
  if (text[i] === '-') i -= 1;
  let j = i;
  while (j >= 0 && i - j < 9 && /^[A-Za-z]$/.test(text[j] as string)) j -= 1;
  const prefix = text.slice(j + 1, i + 1);
  if (prefix.length === 0 || prefix.length > 8 || !/^[A-Z]+$/.test(prefix) || isLetter(text[j])) return false;
  if (prefixNamesPhone(prefix.toLowerCase())) return false;
  return phoneContextBefore(text, j + 1, run.replace(/\D/g, '')) === 0 && !phoneWordBefore(text, j + 1);
}
function isAmountRun(text: string, start: number, last: number, loosened: () => boolean): boolean {
  const run = text.slice(start, last + 1);
  const digits = run.replace(/\D/g, '');
  const context = phoneContextBefore(text, start, digits);
  if (context === 2) return false;
  if (run.includes('.') && run.includes(' ')) return false;
  if (!AMOUNT_SHAPE.test(run)) return false;
  const dotted = run.includes('.');
  const currency = CURRENCY_AFTER.test(text.slice(last + 1, last + 10));
  if (digits.length > 12) return false;
  if (digits.length >= 9) return (digits.endsWith('000000') && (dotted || currency)) || (dotted && currency && context === 0 && isPlainAmountStart(digits) && !phoneWordBefore(text, start) && loosened());
  if (digits.length >= 7) return dotted ? currency || digits.endsWith('000') : currency && digits.endsWith('000');
  return dotted || currency;
}
function isYearRange(text: string, start: number, last: number): boolean {
  const run = text.slice(start, last + 1);
  if (!YEAR_RANGE.test(run)) return false;
  // The second year is later than the first and at most ten years on (2026-2027, a school year; not 1900-2045, a phone number).
  const years = run.split('-').map((y) => Number(y.trim()));
  const first = years[0] as number;
  const second = years[1] as number;
  return second > first && second - first <= 10 && phoneContextBefore(text, start, run.replace(/\D/g, '')) === 0;
}
// A phone-like run: digits with spaces, dots and dashes between them, nine characters or more from the first digit to the last and at least seven digits, and neither a date nor an amount.
function hasPhone(text: string): boolean {
  let loosenedCache: boolean | undefined;
  const loosened = (): boolean => (loosenedCache ??= !hasPhoneSign(text) && !hasPersonalLabel(text));
  let start = -1;
  let last = -1;
  let digits = 0;
  for (let i = 0; i <= text.length; i += 1) {
    const c = i < text.length ? (text[i] as string) : '';
    const digit = c >= '0' && c <= '9';
    if (digit) {
      if (start < 0) start = i;
      last = i;
      digits += 1;
    } else if (!(c === ' ' || c === '\t' || c === '\n' || c === '.' || c === '-')) {
      if (start >= 0 && last - start + 1 >= 9 && digits >= 7 && !isDateRun(text.slice(start, last + 1)) && !isYearRange(text, start, last) && !isAmountRun(text, start, last, loosened) && !isKnownIdentifier(text, start, last, loosened)) return true;
      start = -1;
      last = -1;
      digits = 0;
    }
  }
  return false;
}
// The text the way the renderers print it (#8894): NFKC (full-width digits and the full-width at sign become plain ones, a no-break space a space), format characters dropped (zero-width spaces and joiners, the soft hyphen),
// every other white space a plain space, the dashes of typography (en and em dash, the minus sign) a plain dash, and the brackets of an area or country code written before a number, (090) 1234567, [028] 38221234 or
// (+84) 901234567, taken off so the code joins the digits. Only a code that starts with 0 or is 84 counts, so a bracketed year or a count such as (2026) or (1000) stays as it is.
const BRACKETED_CODE = /[([](\+?84|0\d{1,3})[)\]][ ]?/gu;
// (#8958) Characters that print as nothing are dropped too: every default-ignorable code point (the combining grapheme joiner, variation selectors, the Hangul fillers, the tag characters) next to the format characters,
// the private-use, unassigned and surrogate code points, and a combining mark right after a digit; control characters, the line and paragraph separators and the braille blank count as a space, and the dots that are no ASCII dot (the ideographic full stop U+3002 and its half-width form, the one dot leader U+2024, the small full stop
// U+FE52) become a plain dot.
// A phone number split by something other than a space, dot or dash is read the way it prints: in a chain of digit groups joined by a comma, slash, underscore, middle dot, bullet, semicolon, bar, quote, star, tilde, hash,
// backslash or bracket (a space before or after it, or the sign doubled, does not matter), the groups from the first one that starts with 0 or 84, or that stands behind a phone context (+84 28/38221234), to the end
// are joined with dots when they hold 9 to 12 digits and no full date (0901,234,567 and 090)1234567 read as 0901.234.567 and 090.1234567). Anything else keeps its separators, so 1,500,000đ, 12/2026, 15/12 - 20/12,
// 2026/2027, 1520/2026/BC, 101,102,103 and (1000) 200000 are not touched, and the rule then judges the dotted form.
// (#9140) Any character that is no letter, digit, mark, white space, dot or dash can stand between the groups (0912:345:678, 0912!345!678, 0912=345=678, 0912∕345∕678, 0912 ? 345 ? 678), not only a list of them. The sign is
// put in the class itself (a negated class), so that no character is missed; the exceptions below (dates, thousands, amounts, codes) are decided on the groups, not on the sign. The list the rule used before is kept as the
// narrow reading: holdsContactDetail judges it too when the text holds a sign the list did not have, so a window the wide chain takes differently can never hide what the narrow one found.
const SEPARATOR_CHARS_WIDE = '^\\p{L}\\p{N}\\p{M}\\s.\\-';
const SEPARATOR_CHARS_NARROW = ",/_\\u00b7\\u30fb\\u3001\\uff64\\u2022\\u2027\\u2219\\u22c5\\u201a;|'\\u2019*~#\\\\()\\[\\]{}<>\\u2768\\u2769\\u27e8\\u27e9\\u300c\\u300d\\u3010\\u3011\\u300a\\u300b\\u00ab\\u00bb\\u201c\\u201d\"";
interface SeparatorKind {
  readonly chain: RegExp;
  readonly has: RegExp;
  readonly runAll: RegExp;
}
const separatorKind = (chars: string): SeparatorKind => {
  const run = ` ?[${chars}]+ ?`;
  return { chain: new RegExp(`\\d+(?:(?:${run}|[ .-])\\d+)*`, 'gu'), has: new RegExp(`[${chars}]`, 'u'), runAll: new RegExp(run, 'gu') };
};
const WIDE_SEPARATORS = separatorKind(SEPARATOR_CHARS_WIDE);
const NARROW_SEPARATORS = separatorKind(SEPARATOR_CHARS_NARROW);
// A sign that the wide reading takes and the narrow list did not have.
const HAS_EXTRA_SEPARATOR = new RegExp(`(?![${SEPARATOR_CHARS_NARROW}])[${SEPARATOR_CHARS_WIDE}]`, 'u');
// Whether the chains of a text are also read with the narrow list. Read on the text after NFKC (a vulgar fraction becomes digits joined by U+2044) and with the code in brackets that the normaliser turns into +84 ((84)28/3822),
// because both put a sign into the text that the raw text did not have, and the wide chain then joins across it.
const BRACKETED_CODE_ANY = new RegExp(BRACKETED_CODE.source, 'u');
const needsNarrowReading = (text: string): boolean => {
  const nfkc = text.normalize('NFKC');
  return HAS_EXTRA_SEPARATOR.test(nfkc) || BRACKETED_CODE_ANY.test(nfkc);
};
// The groups of a chain that belong to a date, as 0 (none), 1 (part of a pair) or 2 (part of a whole date). A whole date is day, month and year or year, month and day, each pair joined by one of / . -. A pair is day and month
// (08/12) or month and year (12/2026), and counts as dates only when it ends the chain or a list separator follows it (, or ;, with at most one space): 09/12/345678 and 03/12 345 678 are phone numbers written like a date. A window
// of groups that holds nothing but date groups is dates (08/12, 09/12; 12/2026, 01/2027), not a phone number; one group beside them that is no date (09/12/2034/56) keeps it a phone number.
function dateGroups(groups: RegExpMatchArray[], chain: string): number[] {
  const flags: number[] = groups.map(() => 0);
  const joinerAfter = (i: number): string => chain.slice((groups[i] as RegExpMatchArray).index! + (groups[i] as RegExpMatchArray)[0].length, (groups[i + 1] as RegExpMatchArray).index);
  const isDateJoiner = (j: string): boolean => j === '/' || j === '.' || j === '-';
  const inYear = (y: string): boolean => y.length === 4 && (y.startsWith('19') || y.startsWith('20'));
  const day = (d: string): boolean => d.length <= 2 && Number(d) >= 1 && Number(d) <= 31;
  const month = (m: string): boolean => m.length <= 2 && Number(m) >= 1 && Number(m) <= 12;
  let i = 0;
  while (i < groups.length) {
    const a = (groups[i] as RegExpMatchArray)[0];
    const b = i + 1 < groups.length ? (groups[i + 1] as RegExpMatchArray)[0] : '';
    const c = i + 2 < groups.length ? (groups[i + 2] as RegExpMatchArray)[0] : '';
    const pair = b !== '' && isDateJoiner(joinerAfter(i));
    const triple = pair && c !== '' && isDateJoiner(joinerAfter(i + 1));
    const endsOrListed = i + 2 >= groups.length || /^[,;] ?$/.test(joinerAfter(i + 1));
    if (triple && ((day(a) && month(b) && inYear(c)) || (inYear(a) && month(b) && day(c)))) {
      flags[i] = flags[i + 1] = flags[i + 2] = 2;
      i += 3;
    } else if (pair && endsOrListed && ((day(a) && month(b)) || (month(a) && inYear(b)))) {
      flags[i] = flags[i + 1] = 1;
      i += 2;
    } else i += 1;
  }
  return flags;
}
// Phone numbers written in a chain of digit groups (see the comment on the normaliser): every window of 2 to 5 consecutive groups is looked at, so groups after a phone number cannot hide it. A window starts at the first
// group of the chain when a phone context stands in front of it (+84 28/38221234, Hotline 1900/6600; 8 to 12 digits), or at any group that starts with 0 (9 to 11 digits) or with 84 (9 to 12 digits). A window never starts at a
// thousands group (exactly three digits behind one to three, joined by a bare comma, dot or middle dot: 2,000,000,000) or behind a dot or dash, never holds nothing but date groups (nor starts at a whole date with no phone context in front), and has at most four groups unless a phone
// context is in front, it starts with 84, or its first group has three digits or more (028/38/22/12/34). Behind the weak gọi, a window that no phone starts like and that a currency word follows is an amount.
// The digits of a window behind a phone word that read like a phone number: a mobile without its 0, or a number with its country code and a digit glued in front.
// The phone words whose chain gets the second look: the chat apps and the abbreviation for liên hệ, not the everyday words of the wider list (hệ, line, num, call ...).
const WORD_CONTEXT_WORDS: ReadonlySet<string> = new Set(['zalo', 'viber', 'whatsapp', 'telegram', 'wechat', 'kakao', 'skype', 'lh', 'zl']);
// Words that may stand between a strong phone word and the number (Zalo em 912/345/678, Zalo của chị 912/345/678, Zalo số 912/345/678): at most two of them, and nothing else (#9140).
const FILLER_WORDS: ReadonlySet<string> = new Set([
  'em', 'anh', 'chi', 'cua', 'so', 'la', 'minh', 'toi', 'to', 'tui', 'moi', 'cu', 'oi', 'ne', 'nha', 'nhe', 'a', 'me', 'ib', 'shop', 'nhan', 'tin', 'co', 'bac', 'chu', 'cho', 'tai', 'khoan', 'moi', 'nay', 'chinh',
]);
const foldWord = (word: string): string => confusableLower(word).normalize('NFD').replace(/\p{M}/gu, '').replace(/\u0111/gu, 'd');
// True when a strong phone word stands in front of `start`: right before it, or behind up to three short numbers (Zalo 1.2. 912/..., Zalo #12: ...), up to two filler words (Zalo em ..., Zalo của chị ...) and with a digit run glued
// to the word (Zalo5-09/...); a mark or a look-alike letter inside the word does not hide it (Zálo, Za̲lo, Zаlo). Only the last 48 characters are read.
function strongWordBefore(text: string, start: number): boolean {
  const floor = Math.max(0, start - 48);
  const slice = text.slice(floor, start);
  // A token with no letter or digit (a lone combining mark) is a break, as it is for the plain reading of a word.
  const tokens = slice.split(/[^\p{L}\p{M}\p{N}]+/u).filter((token) => /[\p{L}\p{N}]/u.test(token));
  if (floor > 0 && tokens.length > 0 && /[\p{L}\p{M}\p{N}]/u.test(text[floor - 1] as string) && /^[\p{L}\p{M}\p{N}]/u.test(slice)) tokens.shift();
  let numbers = 0;
  let fillers = 0;
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    const token = tokens[i] as string;
    if (/^\d{1,4}$/u.test(token)) {
      numbers += 1;
      if (numbers > 3) return false;
      continue;
    }
    const folded = foldWord(token);
    // The word as it is (marks taken off, look-alikes read) and the part of it behind its last mark (a mark taken as a break: x̲zalo), so that no reading that holds a word is lost.
    const behindMark = foldWord(token.split(/\p{M}+/u).pop() as string);
    if (WORD_CONTEXT_WORDS.has(folded) || WORD_CONTEXT_WORDS.has(behindMark)) return true;
    const glued = /^(\p{L}[\p{L}\p{M}]*?)\d{1,4}$/u.exec(token);
    if (glued !== null && WORD_CONTEXT_WORDS.has(foldWord(glued[1] as string))) return true;
    if (FILLER_WORDS.has(folded) && fillers < 2) {
      fillers += 1;
      continue;
    }
    return false;
  }
  return false;
}
const WORD_PHONE_DIGITS = /^(?:3[2-9]\d{7}|5[689]\d{7}|7[06-9]\d{7}|8[1-9]\d{7}|9\d{8}|\d?84\d{9,10})$/;
const CLOCK_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d[.,]\d{1,3}$/;
function joinOneChain(chain: string, text: string, offset: number, word: boolean, sep: SeparatorKind): string {
  {
    if (!sep.has.test(chain)) return chain;
    const groups = [...chain.matchAll(/\d+/gu)];
    const digitsBefore: number[] = [0];
    for (const g of groups) digitsBefore.push((digitsBefore[digitsBefore.length - 1] as number) + g[0].length);
    const dates = dateGroups(groups, chain);
    const context = phoneContextBefore(text, offset, chain.replace(/\D/g, ''));
    // (#9117) The second pass (word): a strong phone word (Zalo, Viber, LH ...) in front of the chain, with no context of the stronger kind. Only the window at the first group is tried, and only when the first pass found nothing, so
    // it can add holds and never take one away. It is a phone number only when its digits read like one (a mobile without its 0, a digit glued in front of the country code) or it starts with a 0 with 5 groups, and it is no
    // amount (a dot or a dash inside, a date group, a thousands tail) : Zalo 912/345/678, Zalo 584/912/345/678, Zalo 5-09/12/34/56/78. A list of amounts or codes after such a word stays clean.
    const wordContext = word && context === 0 && (strongWordBefore(text, offset) || phoneWordBefore(text, offset, (w) => WORD_CONTEXT_WORDS.has(w)));
    if (word && !wordContext) return chain;
    // The text between a group and the one before it, and (computed once, from the end backwards, so a long chain is walked once) whether every group from i onward has three digits and is joined to the one before it by the
    // same text as group i is.
    const joinerBefore: string[] = groups.map((g, i) => (i === 0 ? '' : chain.slice(((groups[i - 1] as RegExpMatchArray).index as number) + (groups[i - 1] as RegExpMatchArray)[0].length, g.index)));
    const threeFrom: boolean[] = groups.map(() => false);
    for (let i = groups.length - 1; i >= 0; i -= 1) {
      threeFrom[i] = (groups[i] as RegExpMatchArray)[0].length === 3 && (i === groups.length - 1 || (threeFrom[i + 1] === true && joinerBefore[i + 1] === joinerBefore[i]));
    }
    for (let k = 0; k < groups.length - 1; k += 1) {
      if (word && k > 0) break;
      if ((digitsBefore[groups.length] as number) - (digitsBefore[k] as number) < 8) break;
      const group = groups[k] as RegExpMatchArray;
      const from = group.index as number;
      if (k > 0) {
        const previous = groups[k - 1] as RegExpMatchArray;
        const joiner = chain.slice((previous.index as number) + previous[0].length, from);
        // A group behind a dot or a dash is the tail of a number (1.500.000, 1.000), never the start of a phone number; a group of exactly three digits behind one to three is a thousands group.
        if (joiner === '.' || joiner === '-') continue;
        if (group[0].length === 3 && previous[0].length <= 3) {
          if (joiner === ',' || joiner === '\u00b7') continue;
          // A spaced comma (2, 000, 000, 000 or 2 , 000 , 000) is a thousands separator when every group after it is three digits joined the same way. (A window of only three-digit groups holds a multiple of three digits, so
          // it cannot hide a 10-digit mobile or an 11-digit landline, only an old 9-digit number: Tổ 3, 091, 234, 567 is a list.)
          if (/^ ?[,\u00b7] ?$/u.test(joiner) && threeFrom[k]) continue;
        }
      }
      const zero = group[0].startsWith('0');
      const country = group[0].startsWith('84');
      const behind = k === 0 && context > 0;
      const viaWord = k === 0 && wordContext && !behind && !zero && !country;
      if (!behind && !zero && !country && !viaWord) continue;
      for (let e = Math.min(k + 4, groups.length - 1); e > k; e -= 1) {
        const total = (digitsBefore[e + 1] as number) - (digitsBefore[k] as number);
        const count = e - k + 1;
        if (count === 5 && !(behind || country || viaWord || (wordContext && zero) || group[0].length >= 3)) continue;
        let skipWindow = false;
        if (viaWord || (word && zero && count === 5)) {
          const wordEnd = (groups[e] as RegExpMatchArray).index! + (groups[e] as RegExpMatchArray)[0].length;
          const wordWindow = chain.slice(from, wordEnd);
          const wordDigits = wordWindow.replace(/\D/g, '');
          // No amount (a dot or a dash inside or right behind it, a thousands tail, more than four groups unless it starts with 0) and no date.
          if (/[.-]/.test(wordWindow) || /^[.-]\d/.test(chain.slice(wordEnd)) || wordDigits.endsWith('000')) continue;
          for (let i = k; i <= e; i += 1) if (viaWord ? dates[i] : dates[i] === 2) skipWindow = true;
          if (viaWord && (count > 4 || !WORD_PHONE_DIGITS.test(wordDigits))) continue;
          // An amount (a currency word after it, or a list that goes on with more groups of three digits joined the same way) is no phone number.
          if (viaWord && (CURRENCY_WORD_AFTER.test(text.slice(offset + wordEnd, offset + wordEnd + 10)) || /^ {0,2}(?:nghìn|ngàn|nghin|ngan|triệu|trieu|tỷ|ty|tr|m)(?![\p{L}\p{N}])/iu.test(text.slice(offset + wordEnd, offset + wordEnd + 10)))) continue;
          if (viaWord && e + 1 < groups.length && (groups[e + 1] as RegExpMatchArray)[0].length === 3 && joinerBefore[e + 1] === joinerBefore[e]) continue;
          // A window of 5 groups that starts with a 0 is a phone number only when it starts like one and its groups are joined all the same way (not 05/06, 07/08, 09 or 05/12/26, 15/12).
          if (!viaWord) {
            if (!STARTS_LIKE_PHONE.test(wordDigits)) continue;
            for (let i = k + 2; i <= e; i += 1) if (joinerBefore[i] !== joinerBefore[k + 1]) skipWindow = true;
          }
        }
        if (skipWindow) continue;
        const fits = behind ? total >= 8 && total <= 12 : zero ? total >= 9 && total <= 11 : total >= 9 && total <= 12;
        if (!fits) continue;
        let onlyDates = true;
        for (let i = k; i <= e; i += 1) if (!dates[i]) onlyDates = false;
        // Nothing but dates is no phone number; with no phone context in front, neither is a whole date followed by something (05/12/2026 09, a date and an hour).
        if (onlyDates || (!behind && dates[k] === 2)) continue;
        const endOfLast = (groups[e] as RegExpMatchArray).index! + (groups[e] as RegExpMatchArray)[0].length;
        // Behind the weak gọi, a window that no phone starts like (not 0, not 84, not a 4+4 landline, not 1900 or 1800) and that a currency word follows is an amount.
        const phoneShaped = zero || country || group[0] === '1900' || group[0] === '1800' || (count === 2 && group[0].length === 4 && (groups[e] as RegExpMatchArray)[0].length === 4);
        if (behind && context === 1 && !phoneShaped && CURRENCY_WORD_AFTER.test(text.slice(offset + endOfLast, offset + endOfLast + 10))) continue;
        const window = chain.slice(from, endOfLast);
        if (!sep.has.test(window)) continue;
        // (#9140, Codex review) A clock time with a fraction of a second (09:30:00.123, 00:01:23,456 of a transcript) is no phone number. The colon was no separator before, so dev never read it as one.
        if (CLOCK_TIME.test(window)) continue;
        return chain.slice(0, from) + window.replace(sep.runAll, '.') + chain.slice(endOfLast);
      }
    }
    return chain;
  }
}
// What a mobile or landline number written with its trunk 0 or with the country code starts like: 03 to 09, the old 012 to 019, an area code 021 to 029 or 0203 to 0209 (not 00, 01x below 012 or 0200 to 0202, which no number has), or 84.
const STARTS_LIKE_PHONE = /^(?:0(?:[3-9]|1[2-9]|2[1-9]|20[3-9])|84)/;
// (#9099, PO review) Digits glued in front of a chain's first group hide it from joinOneChain, whose windows start at a group that starts with 0 or 84: 70912/345/678, Zalo: 1-0912/345/678, Zalo em 5-0912,345,678. A chain is therefore also
// looked at from behind one or two glued digits (when what is left has 4 to 5 digits in its first group and starts like a phone number) and from behind a one or two digit group joined by a dot or a dash. Pre-existing in ASCII; a digit of another script becomes one of these.
function joinPhoneChains(text: string, sep: SeparatorKind): string {
  return text.replace(sep.chain, (chain: string, offset: number) => {
    const joined = joinChainFrom(chain, text, offset, false, sep);
    return joined !== chain ? joined : joinChainFrom(chain, text, offset, true, sep);
  });
}
// One look at a chain: as it stands, behind one or two glued digits, behind one or two short groups. The word pass (a strong phone word in front, #9117) runs only when the first one found nothing.
function joinChainFrom(chain: string, text: string, offset: number, word: boolean, sep: SeparatorKind): string {
  const joined = joinOneChain(chain, text, offset, word, sep);
  if (joined !== chain) return joined;
  const first = /^\d+/.exec(chain)?.[0] ?? '';
  for (let skip = 1; skip <= 2; skip += 1) {
    if (first.length >= skip + 4 && first.length <= skip + 5 && STARTS_LIKE_PHONE.test(first.slice(skip))) {
      const rest = chain.slice(skip);
      const result = joinOneChain(rest, text, offset + skip, word, sep);
      if (result !== rest) return chain.slice(0, skip) + result;
    }
  }
  // One short group in front, then two: 1-09-12/345/678 is looked at from 09 first (as before), and from 12 when that finds nothing. A lead that ends in a dot in front of a group of exactly three digits is the thousands part of
  // an amount (50.000/100.000, 1.000/2.000/3.000), not a glued digit.
  for (const [pattern, thousands] of [[/^\d{1,2}[.-]/, true], [/^(?:\d{1,2}[.-]){2}/, false]] as const) {
    const lead = pattern.exec(chain);
    // The thousands guard is for a lead of one group (50.000/...); in 1.2.912/... the last group of the lead has one or two digits, so it is no thousands part.
    if (lead === null || !(STARTS_LIKE_PHONE.test(chain.slice(lead[0].length)) || (word && /^[35789]\d/.test(chain.slice(lead[0].length)))) || (thousands && lead[0].endsWith('.') && /^\d{3}(?!\d)/.test(chain.slice(lead[0].length)))) continue;
    const rest = chain.slice(lead[0].length);
    const result = joinOneChain(rest, text, offset + lead[0].length, word, sep);
    if (result !== rest) return lead[0] + result;
  }
  return chain;
}
// (#9117) A combining mark that no letter stands in front of (right after a digit, a space, a dot, a dash, a bracket, a control character or any separator of a chain: 0912 ́345 678, 0912-́345-678, 09 ́12 34 ́56 78) is no part of
// a Vietnamese letter (those follow a letter) and breaks the run of digits for the scans below: it is taken off before the number is looked for and before it is stripped. MARK_AFTER_DIGIT is what the rule took off before (a mark right
// after a digit): holdsContactDetail judges that view too, so the wider rule can only add holds (PO review of #9107's pattern; an amount or a list whose exception a mark used to break stays held).
const MARK_IN_NUMBER = /(?<![\p{L}\p{M}])\p{M}+/gu;
const MARK_AFTER_DIGIT = /(?<=\d)\p{M}+/gu;
// foreign: how a digit of another script (Arabic-Indic, Devanagari, Thai ...) is read: 'fold' as its ASCII digit (#9099), so a phone number written with them is found like any other; 'keep' as the character it is (what the rule judged
// before, where it breaks a run of digits); 'space' as a space; 'prev' as 'fold' without the numerals of #9140 (the reading of #9115); 'ascii' as 'fold' but with the numerals of #9108 (⑴ ❶ 一 ...) left as written, the view the rule judged before they were read. marks: 'all' takes off every mark no letter stands in front of, 'digit' only a mark right after a digit (the rule before #9117). holdsContactDetail judges every
// combination and holds when any does, so reading these digits or marks can never hide what was held before (PO review of #9107, #9119).
export function normaliseContactText(text: string, foreign: ForeignKind = 'fold', marks: 'all' | 'digit' = 'all', narrow = false): string {
  const nfkc = (foreign === 'fold' ? foldNumerals(text) : foreign === 'prev' ? foldNumerals(text, false) : text).normalize('NFKC');
  return joinPhoneChains(
    (foreign === 'fold' || foreign === 'ascii' || foreign === 'prev' ? asciiDigits(nfkc) : foreign === 'space' ? nonAsciiDigitsToSpace(nfkc) : nfkc)
      .replace(/[\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu, '')
      .replace(marks === 'all' ? MARK_IN_NUMBER : MARK_AFTER_DIGIT, '')
      .replace(/[\s\p{Cc}\p{Zl}\p{Zp}\u2800]/gu, ' ')
      .replace(/[\u2010-\u2015\u2212\u02d7\u301c\u2e3a\u2e3b]/gu, '-')
      .replace(/[\u3002\uff61\u2024\ufe52]/gu, '.')
      .replace(BRACKETED_CODE, (_whole: string, code: string) => `${code === '84' ? '+84' : code} `),
    narrow ? NARROW_SEPARATORS : WIDE_SEPARATORS,
  );
}
// A bare domain (#8958): letters, digits or hyphens, a dot, and then two or more lower-case letters, optionally followed by a path, a query or a port: evil.pro, acme.vn/bao-gia, mail.corp.example. No list of domain endings,
// so a new one is no gap; a digit (Q.1) or one letter (v.v., e.g.) is no ending, and neither is a file name that ends in a common document, image, media or code extension (bao-gia.pdf, Next.js). The ending must be
// lower case as written, or in any case one of COMMON_ENDINGS below: a capital ending is how people write TP.HCM, Mr.Nam and Ms.Lan.
const FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  'pdf', 'doc', 'docx', 'docm', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'txt', 'rtf', 'odt', 'ods', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp', 'mp3', 'mp4', 'wav', 'avi', 'mkv',
  'json', 'xml', 'yml', 'yaml', 'toml', 'html', 'htm', 'css', 'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'sql', 'log', 'tmp', 'bak',
]);
// A last label in capitals or mixed case is read as a domain only when it is one of these common endings (Evil.PRO, ABC.COM, Zalo.Me, GOO.GL: a public page or a chat still turns them into links), so TP.HCM, TP.HN, Mr.Nam and
// Ms.Lan stay allowed. hn is left out on purpose.
const COMMON_ENDINGS: ReadonlySet<string> = new Set(['com', 'net', 'org', 'vn', 'io', 'co', 'app', 'pro', 'me', 'info', 'biz', 'xyz', 'ly', 'gl', 'gle', 'site', 'online', 'link', 'shop', 'store', 'dev', 'ai', 'uk']);
const DOMAIN_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
// A piece of a token that could be a host: letters, digits, dots and hyphens. The token is cut at every other character and at a run of dots (an ellipsis becomes three dots under NFKC) after NFKC (Web:evil.pro, Web(evil.pro), 【evil.pro】, evil.pro,nhé, evil.pro/abc, @evil.pro), so
// whatever is glued to a domain by punctuation does not hide it, and every piece is judged.
const NOT_HOST_CHARS = /[^A-Za-z0-9.-]+|\.{2,}/;
function isHostPiece(piece: string): boolean {
  let start = 0;
  let end = piece.length;
  while (start < end && (piece[start] === '.' || piece[start] === '-')) start += 1;
  while (end > start && (piece[end - 1] === '.' || piece[end - 1] === '-')) end -= 1;
  const labels = piece.slice(start, end).split('.');
  if (labels.length < 2) return false;
  const ending = labels[labels.length - 1] as string;
  if (FILE_EXTENSIONS.has(ending.toLowerCase())) return false;
  if (!/^[a-z]{2,24}$/.test(ending) && !(/^[A-Za-z]{2,24}$/.test(ending) && COMMON_ENDINGS.has(ending.toLowerCase()))) return false;
  for (let i = 0; i < labels.length - 1; i += 1) {
    if (!DOMAIN_LABEL.test(labels[i] as string)) return false;
  }
  return true;
}
function isBareDomain(token: string): boolean {
  // The token as written and its NFKC form are judged: NFKC turns a symbol glued to a domain into letters (shopee.vn™ becomes shopee.vnTM). A combining mark that NFKC could not fold into its letter (U+0338 after l, U+0301
  // after a digit, U+20E3 after c) sits inside a host name a linkifier reads (IDNA maps it to an xn-- domain), so the NFKC form is judged without its marks as well (#9056); Vietnamese letters are precomposed by then
  // and carry no marks.
  const folded = token.normalize('NFKC');
  const judge = (text: string): boolean => text.split(NOT_HOST_CHARS).some((piece) => isHostPiece(piece));
  if (judge(token) || judge(folded)) return true;
  const stripped = folded.replace(/\p{M}/gu, '');
  if (stripped !== folded && judge(stripped)) return true;
  // (#9066) A label that ends in an accented letter (café.com, eviĺ.com) is cut at that letter above and never judged: read the labels with every mark taken off, but only when the ending is written in plain letters as it stands
  // (xong.họp and anh.bình stay clean: their ending carries a mark).
  const decomposed = folded.normalize('NFD').replace(/\p{M}/gu, '');
  if (decomposed === stripped) return false;
  // The plain lower-case letter runs that follow a dot in the token as written, collected once: looking the ending up in the whole token for every piece is quadratic.
  const written = new Set<string>();
  for (const match of folded.matchAll(/\.([a-z]+)/g)) written.add(match[1] as string);
  return decomposed.split(NOT_HOST_CHARS).some((piece) => {
    if (!isHostPiece(piece)) return false;
    // The ending: what follows the last dot once the dots and dashes at the end are trimmed (a loop: a regex on a long dash run is quadratic).
    let end = piece.length;
    while (end > 0 && (piece[end - 1] === '.' || piece[end - 1] === '-')) end -= 1;
    const ending = piece.slice(piece.lastIndexOf('.', end - 1) + 1, end);
    return written.has(ending);
  });
}
function scan(text: string): boolean {
  const lower = text.toLowerCase();
  return hasLink(lower) || hasPhone(text) || lower.split(/\s+/).some((token) => hasEmail(token)) || text.split(/\s+/).some((token) => isBareDomain(token));
}
// True when the text holds a link, an email address or a phone-like run of digits (a date or an amount is not one). The raw text and the normalised one are both looked at, so a number the renderers would print readably is
// found even when it is hidden in the raw text by a separator, a full-width digit or a bracket.
export function holdsContactDetail(text: string): boolean {
  if (scan(text)) return true;
  const normal = normaliseContactText(text);
  if (normal !== text && scan(normal)) return true;
  // The views with a digit of another script left as it is and read as a space, and with a mark taken off only after a digit as before #9117: whatever the rule held before it read these digits and marks is still held (they only add, #9099).
  const seen = new Set<string>([text, normal]);
  // (#9140) With a sign between the groups that the list of separators did not have, the chains are also read with that list, as before.
  const narrows = needsNarrowReading(text) ? [false, true] : [false];
  const views = viewsOf(text);
  for (const narrow of narrows) {
    if (narrow) {
      const view = normaliseContactText(text, 'fold', 'all', true);
      if (!seen.has(view)) {
        seen.add(view);
        if (scan(view)) return true;
      }
    }
    for (const [foreign, marks] of views) {
      const view = normaliseContactText(text, foreign, marks, narrow);
      if (seen.has(view)) continue;
      seen.add(view);
      if (scan(view)) return true;
    }
  }
  // The text an MCP client is sent is plainLine of it (private-use, unassigned and surrogate code points, the Hangul fillers, the braille blank and the like dropped, control characters a space), which joins digit groups the
  // views above may leave apart: it is judged as well, in its own form and in every view.
  const plain = plainLine(text, text.length);
  if (plain === text) return false;
  if (!seen.has(plain) && scan(plain)) return true;
  const plainViews = [['fold', 'all'] as const, ...viewsOf(plain)];
  for (const narrow of needsNarrowReading(plain) ? [false, true] : [false]) {
    for (const [foreign, marks] of plainViews) {
      const view = normaliseContactText(plain, foreign, marks, narrow);
      if (seen.has(view)) continue;
      seen.add(view);
      if (scan(view)) return true;
    }
  }
  return false;
}
// The views with the numerals of #9108 left as written (what the rule judged before they were read), in both mark readings.
// The 'fold' reading without the numerals of #9140: judged where the text holds one of them, so they can only add holds.
const PREV_VIEWS: ReadonlyArray<readonly [ForeignKind, 'all' | 'digit']> = [['prev', 'all'], ['prev', 'digit']];
const ASCII_VIEWS: ReadonlyArray<readonly [ForeignKind, 'all' | 'digit']> = [['ascii', 'all'], ['ascii', 'digit']];
// The views of a text besides the main one ('fold' digits, every mark that no letter stands in front of taken off). A view that cannot differ from the main one is not made: the marks read only after a digit differ from the others
// only in a text with a mark; the digits of other scripts left as they are or read as a space differ only in a text with such a digit or a numeral of #9108; the views with the numerals left as written only in a text with a numeral.
// Read on the text after NFKC, which is what the normaliser starts from, so that nothing it would see is missed. For a plain sentence this is no view at all.
function viewsOf(text: string): ReadonlyArray<readonly [ForeignKind, 'all' | 'digit']> {
  const nfkc = text.normalize('NFKC');
  const marked = /\p{M}/u.test(nfkc);
  const numerals = foldNumerals(text) !== text;
  const newNumerals = numerals && foldNumerals(text) !== foldNumerals(text, false);
  const foreignDigits = numerals || /(?!\d)\p{Nd}/u.test(nfkc);
  const views: Array<readonly [ForeignKind, 'all' | 'digit']> = [];
  if (numerals) for (const view of ASCII_VIEWS) if (view[1] === 'all' || marked) views.push(view);
  if (newNumerals) for (const view of PREV_VIEWS) if (view[1] === 'all' || marked) views.push(view);
  for (const view of VIEWS) if ((view[0] === 'fold' || foreignDigits) && (view[1] === 'all' || marked)) views.push(view);
  return views;
}
const VIEWS: ReadonlyArray<readonly [ForeignKind, 'all' | 'digit']> = [['fold', 'digit'], ['keep', 'all'], ['keep', 'digit'], ['space', 'all'], ['space', 'digit']];

const COMMON_DOMAIN_TLDS: ReadonlySet<string> = new Set([
  'com', 'net', 'org', 'io', 'co', 'vn', 'app', 'dev', 'ai', 'me', 'so', 'gg', 'ly', 'to', 'tv',
  'us', 'uk', 'jp', 'sg', 'au', 'ca', 'de', 'fr', 'kr', 'cn', 'in', 'edu', 'gov', 'biz', 'info',
  'xyz', 'site', 'online', 'store', 'cloud', 'tech', 'shop', 'pro', 'link', 'page', 'live', 'work',
  'team', 'chat',
]);

const WRAPPER_CHARS: ReadonlySet<string> = new Set([
  '(', ')', '[', ']', '{', '}', '<', '>', '.', ',', ';', ':', '!', '?', '"', "'", '«', '»', '“', '”', '‘', '’',
]);

function trimWrappers(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && WRAPPER_CHARS.has(token[start] as string)) start += 1;
  while (end > start && WRAPPER_CHARS.has(token[end - 1] as string)) end -= 1;
  return token.slice(start, end);
}

function hasSchemeOrWww(lower: string): boolean {
  return (
    hasLink(lower) ||
    lower.includes('ftp://') ||
    lower.includes('mailto:') ||
    lower.includes('tel:') ||
    lower.includes('sms:')
  );
}

function isDomainLabel(label: string): boolean {
  if (label.length === 0 || label.length > 63) return false;
  if (label[0] === '-' || label[label.length - 1] === '-') return false;
  for (let i = 0; i < label.length; i += 1) {
    const c = label[i] as string;
    const ok = (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c === '-';
    if (!ok) return false;
  }
  return true;
}

function isAsciiLetters(value: string): boolean {
  if (value.length < 2 || value.length > 24) return false;
  for (let i = 0; i < value.length; i += 1) {
    const c = value[i] as string;
    if (!(c >= 'a' && c <= 'z')) return false;
  }
  return true;
}

function isDomainToken(lowerCore: string): boolean {
  let cut = lowerCore.length;
  for (let i = 0; i < lowerCore.length; i += 1) {
    const c = lowerCore[i] as string;
    if (c === '/' || c === '?' || c === '#') {
      cut = i;
      break;
    }
  }
  const hasPath = cut < lowerCore.length - 1;
  let host = lowerCore.slice(0, cut);
  const colonIdx = host.lastIndexOf(':');
  if (colonIdx > 0) {
    const port = host.slice(colonIdx + 1);
    let allDigits = port.length > 0 && port.length <= 5;
    for (let i = 0; allDigits && i < port.length; i += 1) {
      const c = port[i] as string;
      if (!(c >= '0' && c <= '9')) allDigits = false;
    }
    if (allDigits) host = host.slice(0, colonIdx);
  }
  if (!host.includes('.')) return false;
  const labels = host.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!isDomainLabel(label)) return false;
  }
  const tld = labels[labels.length - 1] as string;
  if (!isAsciiLetters(tld)) return false;
  return hasPath || labels.length >= 3 || COMMON_DOMAIN_TLDS.has(tld);
}

const BARE_SCHEME_WORDS: ReadonlySet<string> = new Set(['tel', 'sms', 'mailto']);
// A token that is only a scheme word with punctuation around it (Tel:, tel:, Tel： with a full-width colon, (Tel:), tel://, *Tel:*): its letters, read after NFKC in lower case, are the word and nothing else.
const isBareScheme = (token: string): boolean => /^[^\p{L}\p{N}]*[\p{L}]+[^\p{L}\p{N}]*$/u.test(token.normalize('NFKC')) && BARE_SCHEME_WORDS.has(token.normalize('NFKC').toLowerCase().replace(/[^\p{L}]/gu, ''));
function isContactToken(token: string): boolean {
  const nfkcLower = token.normalize('NFKC').toLowerCase();
  if (hasSchemeOrWww(nfkcLower) || hasEmail(nfkcLower)) return true;
  const core = trimWrappers(nfkcLower);
  if (core === '') return false;
  if (hasEmail(core) || isDomainToken(core)) return true;
  const colonIdx = core.indexOf(':');
  if (colonIdx > 0 && colonIdx < core.length - 1) {
    const afterColon = trimWrappers(core.slice(colonIdx + 1));
    if (afterColon !== '' && (hasSchemeOrWww(afterColon) || hasEmail(afterColon) || isDomainToken(afterColon))) return true;
  }
  return false;
}

function isScrubDigitChar(ch: string): boolean {
  return (ch >= '0' && ch <= '9') || (ch >= '\uff10' && ch <= '\uff19');
}

function isPhoneSep(ch: string): boolean {
  return ch === ' ' || ch === '.' || ch === '-' || ch === '(' || ch === ')' || ch === '+' || ch === '\uff0b' || ch === '\uff08' || ch === '\uff09' || ch === '\uff0d' || ch === '\uff0e';
}

function stripPhoneRuns(text: string): string {
  const parts: string[] = [];
  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text[i] as string;
    const canStart =
      isScrubDigitChar(ch) ||
      ((ch === '+' || ch === '\uff0b' || ch === '(' || ch === '\uff08') &&
        ((i + 1 < len && (isScrubDigitChar(text[i + 1] as string) || text[i + 1] === '+' || text[i + 1] === '\uff0b' || text[i + 1] === '(' || text[i + 1] === '\uff08' || text[i + 1] === ' ')) ||
          (i + 2 < len && isScrubDigitChar(text[i + 2] as string))));
    if (!canStart) {
      parts.push(ch);
      i += 1;
      continue;
    }
    let j = i;
    let digits = 0;
    let lastDigitPos = -1;
    while (j < len) {
      const c = text[j] as string;
      if (isScrubDigitChar(c)) {
        digits += 1;
        lastDigitPos = j;
        j += 1;
      } else if (isPhoneSep(c)) {
        j += 1;
      } else {
        break;
      }
    }
    if (lastDigitPos < 0) {
      // No digit in [i, j): the scan from any later start inside it stops at the same j and finds none either, so the whole run is kept as it is and the loop goes on at j (strictly linear, #8962).
      parts.push(text.slice(i, j));
      i = j;
      continue;
    }
    let end = lastDigitPos + 1;
    if ((ch === '(' || ch === '\uff08') && end < len && (text[end] === ')' || text[end] === '\uff09')) {
      end += 1;
    }
    const candidate = text.slice(i, end);
    const normalized = candidate.normalize('NFKC').trim();
    if (digits >= 7 && !isDateRun(normalized)) {
      parts.push(' ');
    } else {
      parts.push(candidate);
    }
    i = end;
  }
  return parts.join('');
}

// How many ASCII digits a token holds (the scrub reads digits of other scripts as ASCII first), counted in one scan.
function digitCount(token: string): number {
  let count = 0;
  for (let i = 0; i < token.length; i += 1) if (isScrubDigitChar(token.charAt(i))) count += 1;
  return count;
}
// For each token, the digits of the run that starts at it: the tokens from there up to the first one with a letter in it (an empty token is skipped), counted up to PHONE_RUN_DIGITS_MIN (a number cut into groups by
// spaces, slashes and brackets is one run). One backward pass, each token looked at once: linear however many tokens a removed token has after it (a removed token may have no letter either: "-@-.-").
function digitRuns(tokens: readonly string[], cap = PHONE_RUN_DIGITS_MIN): number[] {
  const runs: number[] = Array.from({ length: tokens.length + 1 }, () => 0);
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    const token = tokens[i] as string;
    if (token === '') runs[i] = runs[i + 1] as number;
    else if (/\p{L}/u.test(token)) runs[i] = 0;
    else runs[i] = Math.min(cap, digitCount(token) + (runs[i + 1] as number));
  }
  return runs;
}
// For each token, the digits of the run that ends at it and the index of the token the run starts at (-1 when there is none): one forward pass, linear, the mirror of `digitRuns`.
function digitRunsBefore(tokens: readonly string[], cap = PHONE_RUN_DIGITS_MIN): { digits: number[]; start: number[] } {
  const digits: number[] = [];
  const start: number[] = [];
  let carry = 0;
  let from = -1;
  tokens.forEach((token, i) => {
    if (token !== '') {
      if (/\p{L}/u.test(token)) {
        carry = 0;
        from = -1;
      } else {
        const own = digitCount(token);
        if (carry === 0 && own > 0) from = i;
        carry = Math.min(cap, carry + own);
        if (carry === 0) from = -1;
      }
    }
    digits.push(carry);
    start.push(from);
  });
  return { digits, start };
}
// How the number next to a removed link is read, from the narrow reading of #9153 (kept as it was, a view of its own) to the wide one of #9156. A word may stand between a removed link and the number it announces
// ("zalo.me em 912/345/678", "zalo.me: số 912/345/678"): up to `gapWords` of them, letters only, up to `gapLetters` long. Letters stuck to a number are read away in the judged text: in front of it ("x912/345/678", up to
// `before` letters), and in the wide reading after it ("912/345/678x") and inside it ("912/345x678", "912abc345abc678"; up to three letters, a slash where they were between two digits: the phone runs do not strip it, so the
// groups stay one number that is judged). Only a token with 7 or more digits of its own is read that way: codes such as "ab12cd34ef56" or "500k" next to a link are no phone number.
interface Reading {
  gapWord: RegExp;
  gapWords: number;
  // The digits a run needs for the sign to be put on it: 7 in the narrow reading (a landline or service number), 9 in the wide one (a mobile number without its 0), so the longer reach does not hold codes and amounts.
  minDigits: number;
  readGlued: (token: string) => string;
}
const GLUED_INSIDE = /(?<=\p{N})\p{L}{1,3}(?=\p{N})/gu;
const GLUED_OUTSIDE = /^\p{L}{1,6}(?=\p{N})|(?<=\p{N})\p{L}{1,3}(?=[^\p{L}]|$)/gu;
const READINGS: Record<'narrow' | 'wide', Reading> = {
  narrow: { gapWord: /^[(["'\u201c]?\p{L}{1,6}[)\]"'\u201d:;,.]*$/u, gapWords: 2, minDigits: 7, readGlued: (token) => token.replace(/^\p{L}{1,3}(?=\p{N})/u, '') },
  wide: { gapWord: /^[(["'\u201c]?\p{L}{1,12}[)\]"'\u201d:;,.]*$/u, gapWords: 4, minDigits: 9, readGlued: (token) => (digitCount(token) >= PHONE_RUN_DIGITS_MIN ? token.replace(GLUED_INSIDE, '/').replace(GLUED_OUTSIDE, '') : token.replace(/^\p{L}{1,3}(?=\p{N})/u, '')) },
};
// A token that is a date or a time of day on its own ("18/12", "18/12/2026", "9:30", "09:30:00"): a run made only of them next to a link is a meeting reminder, no phone number.
const CALENDAR_TOKEN = /^(?:\d{1,2}[/.-]\d{1,2}|\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)$/u;
// The token without the signs at its ends, by a scan of its first and last characters: linear however many of them there are (a regular expression with `+$` is tried again from each position, so a long run of signs
// that is not at the end of the token took quadratic time).
function trimEdges(token: string, lead: string, trail: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && lead.includes(token.charAt(start))) start += 1;
  while (end > start && trail.includes(token.charAt(end - 1))) end -= 1;
  return token.slice(start, end);
}
// Brackets in front of it and a comma, a colon, a full stop or a closing bracket behind it do not change what it is ("9:30,", "(18/12/2026").
const isCalendarToken = (token: string): boolean => {
  const core = trimEdges(token, '([{', ')]},;:.');
  return CALENDAR_TOKEN.test(core) || isDateRun(core);
};
// A date or a time of day as the window reads it (stricter than `isCalendarToken` above, which the older readings keep as it was): a token that is a date or a time of day on its own ("18/12", "18/12/2026", "9:30", "09:30:00"): a run made only of them next to a link is a meeting reminder, no phone number. The day and the month, the hour and the minute
// must be possible ones: "01-68" or "0/88" is a piece of a number.
const CALENDAR_DAY_MONTH = /^(\d{1,2})[/.-](\d{1,2})$/u;
const CALENDAR_TIME = /^(\d{1,2}):(\d{2})(?::\d{2})?(?:[.,]\d{1,3})?$/u;
// Brackets in front of it and a comma, a colon, a full stop or a closing bracket behind it do not change what it is ("9:30,", "(18/12/2026").
const isCalendarDate = (token: string): boolean => {
  const core = trimEdges(token, '([{', ')]},;:.');
  const dayMonth = CALENDAR_DAY_MONTH.exec(core);
  if (dayMonth !== null) return Number(dayMonth[1]) >= 1 && Number(dayMonth[1]) <= 31 && Number(dayMonth[2]) >= 1 && Number(dayMonth[2]) <= 12;
  const time = CALENDAR_TIME.exec(core);
  if (time !== null) return Number(time[1]) <= 23 && Number(time[2]) <= 59;
  return isDateRun(core);
};
// The window next to a removed link (#9162): the digits of the tokens around it are read as one sequence whatever letters and short words stand among them, so a number cannot be written past a per-token limit ("zalo.me a b c d e
// 912/345/678", "zalo.me 912abcd345abcd678", "zalo.me 912x34 5x678"). TOKENS_IN_WINDOW tokens are read on each side of the link (it stops at the next removed token); a word of 4 letters or more ends a number that has begun;
// a date, a time of day, an amount cut by thousands, an address of four numbers, a version or a figure with its unit does not begin or end a number.
const TOKENS_IN_WINDOW = 10;
// A number of 7 digits is no contact in the rule (`Tel: 123/4567` is not held), so the window starts at 8. There is no upper limit: digits put after a number do not make it something else.
const WINDOW_DIGITS_MIN = 8;
const AMOUNT_TOKEN = /^\d{1,3}(?:[.,]\d{3})+$/u;
// A figure with its unit or an hour written in Vietnamese: "500k", "1.5tr", "14h30". No slash: a number cut by slashes is never read as an amount.
const UNIT_TOKEN = /^\d+(?:[.,]\d+)*(?:k|tr|tỷ|ty|đ|d|m|kg|g|cm|mm|km|h\d{0,2}|%|₫)$/iu;
const IP_TOKEN = /^\d{1,3}(?:\.\d{1,3}){3}$/u;
type WindowKind = 'filler' | 'short' | 'long' | 'neutral' | 'date' | 'stripped' | 'digits';
function windowKind(token: string): WindowKind {
  if (token === '' || !/[\p{L}\p{N}]/u.test(token)) return 'filler';
  const core = trimEdges(token, '(["\'\u201c', ')]"\'\u201d:;,.');
  // A word of up to 3 letters (the signs inside it, "a.b" or "x/", do not count) is a short one.
  if (!/[0-9\uff10-\uff19]/u.test(core)) return core.replace(/[^\p{L}]/gu, '').length <= 3 ? 'short' : 'long';
  if (isCalendarDate(token)) return 'date';
  if ((AMOUNT_TOKEN.test(core) && digitCount(core) <= 8) || IP_TOKEN.test(core) || UNIT_TOKEN.test(core) || /^v\d/iu.test(core)) return 'neutral';
  // A token that the phone runs strip whole (a code such as "DH2026001245" or "ABC-2026-001245": its digits are in one run) leaves nothing to read.
  if (digitCount(core) >= PHONE_RUN_DIGITS_MIN && !/[0-9\uff10-\uff19]/u.test(stripPhoneRuns(core))) return 'neutral';
  return 'digits';
}
const DIGIT_GROUP = /[0-9\uff10-\uff19]+/gu;
const WORDY_DIGITS_MAX = 12;
const WORDY_PHONE_SHAPE = /^(?:0\d{9,10}|[35789]\d{8}|84\d{9,10})$/u;
// A number that starts with its 0 is a phone number whatever words stand next to it (#9192); the 9 digits of a mobile number without its 0 can be a size or a count ("800 x 600 x 180 mm"), and so can 84 and 9 or 10 digits
// ("84 kg 3304 kg 56 kg 1982 kg"): a unit inside the window excuses both, as it did, and a unit past the window excuses the 9 digits only.
const WORDY_PHONE_PREFIXED = /^0\d{9,10}$/u;
const WORDY_PHONE_NINE = /^[35789]\d{8}$/u;
// A + in front of a number ("+84 912 ...", "(+84) 912 ...", "+ 84 912 ..."): never the sign of a size or a count.
const PLUS_IN_FRONT = /^[(["'\u201c]*[+\uff0b]/u;
const PLUS_ALONE = /^[+\uff0b]$/u;
const WORDY_CONNECTORS: ReadonlySet<string> = new Set(['và', 'va', 'với', 'voi', 'hay', 'đến', 'den', 'tới', 'toi', 'and', 'or', 'to']);
// Words that count or measure what the figure before them is ("2083 cái", "15 kg", "1200 x 600 mm"): a list of figures joined by one of them is a list of quantities.
const WORDY_UNITS: ReadonlySet<string> = new Set(['cái', 'cai', 'chiếc', 'chiec', 'hộp', 'hop', 'gói', 'goi', 'bộ', 'bo', 'con', 'ly', 'đôi', 'doi', 'ml', 'l', 'k', 'tr', 'tỷ', 'ty', 'đ', 'd', 'm', 'kg', 'g', 'cm', 'mm', 'km', 'h', 'hz', 'gb', 'mb', 'tb', 'thùng', 'thung', 'xe', 'ca', 'lô', 'lo', 'sp', 'mét', 'met']);
// The letters of a short word, in lower case (the signs inside it left out).
const shortWordKey = (token: string): string => trimEdges(token, '(["\'\u201c', ')]"\'\u201d:;,.').replace(/[^\p{L}]/gu, '').toLowerCase();
// A group of just 84 followed right away by another group of digits ("84 886 x 3610 x 31 kg"): the country code of a number, where a quantity list has a word after its 84 ("84 kg 3304 kg ...") (#9305).
function bareCountryCode(tokens: readonly string[], kinds: readonly (WindowKind | undefined)[], first: number): boolean {
  if (trimEdges(tokens[first] as string, '(["\'\u201c', ')]"\'\u201d:;,.') !== '84') return false;
  for (let next = first + 1; next < tokens.length && next <= first + 3; next += 1) {
    const token = tokens[next] as string;
    if (token === '') continue;
    const kind = kinds[next] ?? windowKind(token);
    if (kind === 'digits') return true;
    if (kind !== 'filler') return false;
  }
  return false;
}
// A + in front of the first group of a number, attached ("+84") or alone ("+ 84"): not when it follows a figure or a unit, where it is an addition ("8 kg + 518 x 822 x 340 mm").
function plusPrefix(tokens: readonly string[], first: number): boolean {
  let at = first;
  if (!PLUS_IN_FRONT.test(tokens[at] as string)) {
    at -= 1;
    while (at >= 0 && tokens[at] === '') at -= 1;
    if (at < 0 || !PLUS_ALONE.test(tokens[at] as string)) return false;
  }
  let before = at - 1;
  while (before >= 0 && tokens[before] === '') before -= 1;
  if (before < 0) return true;
  const word = tokens[before] as string;
  return !/[0-9\uff10-\uff19]/u.test(word) && !WORDY_UNITS.has(shortWordKey(word));
}
// The 0 and the two digits after it of a Vietnamese mobile number that is assigned today: 032 to 039, 052, 055, 056, 058, 059, 070, 076 to 079, 081 to 089 and 090 to 099. A list of times whose groups after the first one join to such a start
// is no schedule to leave alone (#9346): the minutes and hours of "9 giờ 08, 15 giờ 55, 16 giờ 51" read, joined, as a 0 and 9 digits.
const ASSIGNED_MOBILE = /^0(?:3[2-9]|5[25689]|7[06-9]|8[1-9]|9\d)/u;
// (#9319) The start of a run of groups, read from its digits in order (the groups the window cut come first): a 0 and the size of a phone number, as `WORDY_PHONE_PREFIXED` for 10 and 11 digits and its first 10 for a longer run. The start
// must be known (`complete`). One short group of junk in front of the number ("zalo.me 1 x 0815 x 555 x 651") does not hide its 0: the run is also read without its first group when that has 3 digits or fewer and 2 groups or more are left.
function wordyStart(chain: readonly string[], complete: boolean): boolean {
  if (!complete || chain.length === 0) return false;
  // No number starts with 00: the minutes of a time ('14 giờ 00, 15 giờ 30') are no 0 that starts a number, read from the start of a run or after one junk group.
  const phoneStart = (digits: string): boolean => /^0[1-9]/u.test(digits) && (digits.length >= WORDY_DIGITS_MAX ? /^0\d{9}/u : WORDY_PHONE_PREFIXED).test(digits);
  const whole = chain.join('');
  if (phoneStart(whole)) return true;
  const lead = (chain[0] as string).length;
  const rest = whole.slice(lead);
  return chain.length >= 3 && lead <= 3 && !(scheduleShaped(chain) && !ASSIGNED_MOBILE.test(rest)) && phoneStart(rest);
}
// (#9319) A list of times read as groups: an hour, then pairs of minutes and hours, ending on minutes ("14 giờ 05, 15 giờ 30, 16 giờ 00" is 14 | 05 15 30 16 00). Its first group is no junk in front of a number: dropping it would leave
// the minutes and hours to read as the digits of a 0 number. Only this exact shape (an hour of 1 or 2 digits, then 2-digit minutes up to 59 and hours up to 23, in turn) is taken out, and not when the rest starts like an assigned mobile number (#9346); it only removes a hold the junk rule adds.
function scheduleShaped(chain: readonly string[]): boolean {
  const lead = chain[0] as string;
  if (lead.length > 2 || Number(lead) > 23 || chain.length < 4 || chain.length % 2 !== 0) return false;
  for (let i = 1; i < chain.length; i += 1) {
    const group = chain[i] as string;
    if (group.length !== 2 || Number(group) > (i % 2 === 1 ? 59 : 23)) return false;
  }
  return true;
}
// (#9346, item 10) Times of day written in a row next to a link ("zalo.me 7:09, 2:37, 2:35", "9h08, 15h55, 16h51 zalo.me", "9 giờ 08 phút, 15 giờ 55 phút, 16 giờ 51 phút") carry the digits of a number as well as a number written
// in groups does: the window does not read them (a time of day is no group of a number, a unit or a long word ends a run). Their digits are joined here, in order, and the run is held when they form an assigned mobile number: with its 0
// (9 or 10 digits after it), without it (9 digits), or with 84 in front, from the first time or without it (one time of junk in front, as in #9319); a run of time stamps only is read from any time to any later one. Only a run that has a time stamp
// ("7:09", "9h08") or a word of time ("giờ", "phút") in it is read; it only adds holds, and a range that dev holds already is left to dev.
const TIME_STAMP = /^(\d{1,2})(?::|[hg])(\d{2})$/iu;
const SMALL_NUMBER = /^\d{1,2}$/u;
// (#11307, limit 14 of #9346) A list of quantities written with a g or an h after each figure ("zalo.me 81 g 59 g 30 g 94 g 5 g bột", grams) joins to an assigned mobile number as a list of times does, and is held with it: a false hold, and it fails
// closed. It is accepted on purpose: no rule on the figures (a bare figure above 59 is no hour) separates it from a number written in groups ("zalo.me 9 g 08 g 15 g 55 g 76") without letting that number through next to a link.
const TIME_MARK_WORDS: ReadonlySet<string> = new Set(['giờ', 'gio', 'h', 'g', 'phút', 'phut', 'p', 'ph']);
const TIME_OTHER_WORDS: ReadonlySet<string> = new Set(['lúc', 'luc', 'và', 'va', 'đến', 'den', 'tới', 'toi', 'sáng', 'sang', 'chiều', 'chieu', 'tối', 'trưa', 'trua', 'đêm', 'dem', 'to', 'and', 'or', 'hoặc', 'hoac', 'rồi', 'roi', 'then', 'am', 'pm']);
function assignedMobileShape(digits: string): boolean {
  // The size of a number, not the start of a longer run: a list of times written with two digits each ("08:30 - 09:30 - 14:00 - 15:00") starts with a 0 and an assigned prefix all the time.
  if (/^0\d{9,10}$/u.test(digits)) return ASSIGNED_MOBILE.test(digits);
  if (/^[35789]\d{8}$/u.test(digits)) return ASSIGNED_MOBILE.test(`0${digits}`);
  if (/^84\d{9,10}$/u.test(digits)) return ASSIGNED_MOBILE.test(`0${digits.slice(2)}`);
  return false;
}
function timeListNumber(tokens: readonly string[], removed: readonly boolean[], at: number, step: 1 | -1): { first: number; last: number } | null {
  const parts: string[] = [];
  const spans: number[] = [];
  let glued = true;
  let marked = false;
  let hops = 0;
  for (let i = at + step; i >= 0 && i < tokens.length && hops < 4 * TOKENS_IN_WINDOW && parts.length < 3 * TOKENS_IN_WINDOW; i += step) {
    hops += 1;
    if (removed[i]) break;
    const token = tokens[i] as string;
    if (token === '') continue;
    const core = trimEdges(token, '(["\'“', ')]"\'”:;,.');
    if (core === '' || !/[\p{L}\p{N}]/u.test(core)) continue;
    // Times glued by a comma or a dash ("2:37,2:35", "-2:37") are read one after the other, in the order of the walk.
    const pieces = core.split(/[,;\u2013\u2014-]+/u).filter((piece) => piece !== '');
    if (step === -1) pieces.reverse();
    let stop = false;
    for (const piece of pieces) {
      // A token of many times glued by commas ('10h00,10h00,...') is read as far as the cap only: the pieces are bounded like the tokens.
      if (parts.length >= 3 * TOKENS_IN_WINDOW) {
        stop = true;
        break;
      }
      const stamp = TIME_STAMP.exec(piece);
      if (stamp !== null) {
        if (Number(stamp[1]) > 23 || Number(stamp[2]) > 59) stop = true;
        else {
          parts.push(`${stamp[1]}${stamp[2]}`);
          spans.push(i);
          marked = true;
        }
      } else if (SMALL_NUMBER.test(piece)) {
        parts.push(piece);
        spans.push(i);
        glued = false;
      } else if (/[0-9\uff10-\uff19]/u.test(piece)) {
        stop = true;
      } else {
        const word = piece.toLowerCase();
        if (TIME_MARK_WORDS.has(word)) marked = marked || parts.length > 0;
        else if (!TIME_OTHER_WORDS.has(word) && parts.length > 0) stop = true;
      }
      if (stop) break;
    }
    if (stop) break;
  }
  if (!marked || parts.length < 3) return null;
  if (step === -1) {
    parts.reverse();
    spans.reverse();
  }
  // A run made only of time stamps ("7:09", "9h08") is read from any time to any later one: a time in front or behind does not hide the number. A run with words of time ("giờ", "phút") is read whole, or without its first part (one
  // junk hour in front, as in #9319): a pad of words costs ordinary schedules too much (#9346, item 12). The end of the number is the end of the slice, as in the wordy reading of dev.
  // Slices are checked as they are made: a number has 12 digits at most, so a slice is not extended past that.
  const starts = glued ? parts.length : Math.min(2, parts.length);
  for (let from = 0; from < starts; from += 1) {
    let digits = 0;
    for (let to = from + 1; to <= parts.length; to += 1) {
      digits += (parts[to - 1] as string).length;
      if (digits > WORDY_DIGITS_MAX) break;
      if ((!glued && to !== parts.length) || to - from < 3 || digits < 9) continue;
      if (assignedMobileShape(parts.slice(from, to).join(''))) return { first: spans[from] as number, last: spans[to - 1] as number };
    }
  }
  return null;
}
const PURE_PHONE_TOKEN = /^[0-9\uff10-\uff19+()\-.\uff0b\uff08\uff09\uff0d\uff0e]+$/u;
// The tokens that make up the number next to the token at `at`, on one side (step 1: after it, -1: before it): their indexes and how many digits they hold. Small figures that are no number of their own ("4.204", "01-68",
// "9:30", "3/4") and stand among the tokens of digits are a group of the number: a number is not cut short by a group that happens to look like a date, an amount or a figure with a unit. At the ends they are left out.
// A date with its year, an address or a version is never one, and a number that has no token of digits of its own is not read at all.
function windowNumber(
  tokens: readonly string[],
  kinds: (WindowKind | undefined)[],
  removed: readonly boolean[],
  at: number,
  step: 1 | -1,
  wordy = false,
): { first: number; last: number; digits: number; groups: number; letters: boolean; unit: boolean; unitBeyond: boolean; cutDigits: string; cutRun: string[]; cutFirst: number; cutComplete: boolean } | null {
  const items: { index: number; kind: WindowKind; digits: number; groups: number }[] = [];
  let ownTokens = 0;
  let letters = false;
  let read = 0;
  let scanned = 0;
  // The wordy reading (#9186): a short word may stand between the tokens of digits when it is the same word in every gap ("912 em 345 em 678") or a single letter ("0912 x 345 y 678"); the keys are the words of each gap.
  const gapKeys: string[] = [];
  let gapWords: string[] = [];
  // The short word right in front of the first token of digits (the unit of sizes that are written before a link: "1200 x 600 x 1800 mm, xem https://...").
  let leadWord = '';
  // The short word right behind the last group when the window ends first (#9192: "800 x 600 x 180 mm" with five words in front).
  let beyond = '';
  let i = at + step;
  for (; i >= 0 && i < tokens.length && read < TOKENS_IN_WINDOW && scanned < 4 * TOKENS_IN_WINDOW; i += step) {
    if (removed[i]) break;
    const token = tokens[i] as string;
    if (token === '') continue;
    scanned += 1;
    let kind = kinds[i];
    if (kind === undefined) {
      kind = windowKind(token);
      kinds[i] = kind;
    }
    // A sign on its own ("/", "-", "|") stands between the groups of a number without being one of the tokens that are read.
    if (kind !== 'filler') read += 1;
    // A word of any length between the tokens of digits ends the number ("đơn 12345 và 6789", "lô 2024 số 1234"); in front of the first one it is skipped. The wordy reading lets a short one through.
    if (kind === 'long' || kind === 'short') {
      if (wordy && kind === 'short' && ownTokens > 0) {
        gapWords.push(shortWordKey(token));
        if (gapWords.length > 2) break;
        continue;
      }
      if (ownTokens > 0) break;
      items.length = 0;
      leadWord = kind === 'short' ? shortWordKey(token) : '';
      continue;
    }
    if (gapWords.length > 0 && (kind === 'digits' || kind === 'neutral' || kind === 'date')) {
      gapKeys.push(gapWords.join(' '));
      gapWords = [];
    }
    if ((kind === 'neutral' || kind === 'date') && digitCount(token) > 4) continue;
    if (kind !== 'digits' && kind !== 'neutral' && kind !== 'date') continue;
    items.push({ index: i, kind, digits: digitCount(token), groups: (token.match(DIGIT_GROUP) ?? []).length });
    if (kind === 'digits') {
      ownTokens += 1;
      if (/\p{L}/u.test(token)) letters = true;
    }
  }
  if (ownTokens === 0) return null;
  let unit = false;
  let unitBeyond = false;
  // The number stands before the link and the window ended on its cap with more digits past the start of the number ("sdt 0 x 912 x 345 x 678 kg nhe anh chi oi zalo.me": the 0 is just out of the window): the digits of that token,
  // which the caller puts in front of the ones in view to see whether the whole is a phone number, so that a unit does not excuse it (#9269). A number after the link starts at the link: more digits at its end only make it longer.
  let cutDigits = '';
  // (#9319) The groups past the window's end, nearest first, as far as the same words join them (a bounded walk, like the look-ahead): before the link the start of a run that the window cuts is read from them, after it they add
  // to the size of the number. `cutComplete` says the start is known: after the link always, before it when the walk ended on something that ends a number (a word, a link, the start of the text) and not on its hop limit.
  const cutRun: string[] = [];
  let cutFirst = -1;
  let cutComplete = false;
  if (wordy) {
    // Only a number with words among its groups is read here (the others are the window's), of three tokens of digits at least, and the words are the same in every gap or single letters.
    if (ownTokens < 3 || gapKeys.length === 0) return null;
    const key = gapKeys[0] as string;
    // A list of figures joined by a conjunction ("12 và 34 và 56") is no number.
    if (gapKeys.some((other) => other.split(' ').some((word) => WORDY_CONNECTORS.has(word)))) return null;
    if (!gapKeys.every((other) => other === key) && !gapKeys.every((other) => other.length === 1)) return null;
    // The window ended right behind the last group: the next word is the unit of the figures ("tủ gỗ cao 800 x 600 x 180 mm" with five words in front of the sizes, #9192).
    if (gapWords.length === 0 && i >= 0 && i < tokens.length && (read >= TOKENS_IN_WINDOW || scanned >= 4 * TOKENS_IN_WINDOW)) {
      let next = i;
      let hops = 0;
      while (next >= 0 && next < tokens.length && !removed[next] && hops < 4 * TOKENS_IN_WINDOW && (tokens[next] === '' || windowKind(tokens[next] as string) === 'filler')) {
        next += step;
        hops += 1;
      }
      if (hops < 4 * TOKENS_IN_WINDOW && next >= 0 && next < tokens.length && !removed[next]) {
        const nextKind = windowKind(tokens[next] as string);
        if (nextKind === 'short') beyond = shortWordKey(tokens[next] as string);
      }
    }
    // A unit ends the number, so a unit word at the cap or past it is no sign that the digits go on ("593 x 390 x 182 mm 36").
    if (i >= 0 && i < tokens.length && (read >= TOKENS_IN_WINDOW || scanned >= 4 * TOKENS_IN_WINDOW) && !(gapWords.length > 0 && WORDY_UNITS.has(gapWords[0] as string))) {
      let words = gapWords.length;
      let next = i;
      let hops = 0;
      while (next >= 0 && next < tokens.length && !removed[next] && hops < 4 * TOKENS_IN_WINDOW) {
        const nextToken = tokens[next] as string;
        if (nextToken !== '') {
          const nextKind = kinds[next] ?? windowKind(nextToken);
          if (nextKind === 'digits') {
            cutRun.push((nextToken.match(DIGIT_GROUP) ?? []).join(''));
            cutFirst = next;
            words = 0;
          } else if (nextKind === 'short') {
            const word = shortWordKey(nextToken);
            words += 1;
            // Before the first group a word or two are skipped; between the further groups only the words of the gaps in view join them (the same word, or single letters).
            if (words > 2 || WORDY_UNITS.has(word) || (cutRun.length > 0 && word !== key && !(key.length === 1 && word.length === 1))) break;
          } else if (nextKind !== 'filler') break;
        }
        next += step;
        hops += 1;
      }
      // `cutDigits` is the one group of #9269 and stays a number before the link; after the link the groups past the window only make the number longer (their digits count for its size, #9319).
      if (step === -1) cutDigits = cutRun[0] ?? '';
      cutComplete = step === 1 || (cutRun.length > 0 && hops < 4 * TOKENS_IN_WINDOW);
    }
    // A list of quantities with their unit ("15 kg 20 kg 30 kg"), or sizes with a unit behind them or in front of them ("1200 x 600 x 1800 mm") is no number: the caller drops it when its digits are the 9 of a mobile number without its 0
    // (or 84 and 9 or 10 digits, for a unit inside the window); a unit past the window counts for the 9 digits only.
    unit = gapKeys.some((other) => other.split(' ').some((word) => WORDY_UNITS.has(word))) || (gapWords.length > 0 && WORDY_UNITS.has(gapWords[0] as string)) || WORDY_UNITS.has(leadWord);
    // Past the window only the sign of a size counts: the figures are joined by an x ("800 x 600 x 180 mm"); other letters and words stay held as on dev (the independent review of #9266).
    unitBeyond = WORDY_UNITS.has(beyond) && gapKeys.every((other) => other === 'x');
  }
  // At the ends of the number such a figure is what it looks like ("A1 L2026 12/12", "ab12cd34ef56 500k"); among the tokens of digits it is a group of the number.
  while (items.length > 0 && (items[0] as { kind: WindowKind }).kind !== 'digits') items.shift();
  while (items.length > 0 && (items[items.length - 1] as { kind: WindowKind }).kind !== 'digits') items.pop();
  let digits = 0;
  let groups = 0;
  for (const item of items) {
    digits += item.digits;
    groups += item.groups;
  }
  const near = (items[0] as { index: number }).index;
  const far = (items[items.length - 1] as { index: number }).index;
  const found = { digits, groups, letters, unit, unitBeyond, cutDigits, cutRun, cutFirst, cutComplete };
  return step === 1 ? { first: near, last: far, ...found } : { first: far, last: near, ...found };
}

// The digits a run needs to be a phone number for the scrub: the same 7 as `stripPhoneRuns` (a number of 7 or 8 digits is a landline or a service number, a mobile number without its 0 has 9).
const PHONE_RUN_DIGITS_MIN = 7;
// The phone sign put where a removed token stood, in the text that is judged: `Tel:`, the strongest one of the rule (it holds a service number such as `Tel: 1800/1234` as well as a mobile).
const REMOVED_TOKEN_MARK = 'Tel:';

/**
 * Strips emails, phone numbers (including +84 and formatted/bracketed 7+ digit runs while preserving dates),
 * URLs/domains, and invisible/bidi/control/tag characters in linear time, then truncates cleanly by code points (#8914).
 * Fails closed to '' if `holdsContactDetail` still detects any contact pattern.
 */
export function scrubContactDetails(raw: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) return '';
  const plain = plainLine(raw, raw.length);
  if (plain === '') return '';
  // keepScheme: a bare "Tel:" or "sms:" with no number on it stays in the text that is judged (not in what is returned), so a number it announced that is still there after the phone runs are stripped is held (#9117).
  // markRemoved: where a link, an address or a scheme word is taken out right in front of the digits of a phone number (a run of 7 or more, in one token or cut into groups), a phone sign (`Tel:`) stands in the text that is judged
  // (not in what is returned), so the number that the removed token announced is held and not returned ("https://zalo.me 912/345/678", "zalo.me 912 345/678", #9140): the groups of such a number are joined by a character the
  // phone runs do not strip.
  const strip = (clean: string, keepScheme = false, marks = true, markRemoved = false, placed: 'narrow' | 'wide' | 'window' | 'wordy' | null = null): string => {
    const tokens = (marks ? clean.replace(MARK_IN_NUMBER, '') : clean).split(' ');
    const keptTokens: string[] = [];
    if (placed === null) {
      // The strip as it was before this change (dev's own): the sign stands where the removed token stood, in front of a run that starts right behind it. It is kept as its own view, so nothing it judged is lost.
      const runs = markRemoved ? digitRuns(tokens) : [];
      tokens.forEach((token, at) => {
        if (token === '') return;
        if ((keepScheme && isBareScheme(token)) || !isContactToken(token)) keptTokens.push(token);
        else if (markRemoved && (runs[at + 1] as number) >= PHONE_RUN_DIGITS_MIN) keptTokens.push(REMOVED_TOKEN_MARK);
      });
      return stripPhoneRuns(keptTokens.join(' ')).replace(/\s+/g, ' ').trim();
    }
    if (placed === 'window' || placed === 'wordy') {
      // (#9162) The window next to each removed link: its digits are read as one sequence whatever letters and short words stand among them, and the judged text gets the phone sign in front of that number.
      const removedAt = tokens.map((token) => token !== '' && !(keepScheme && isBareScheme(token)) && isContactToken(token));
      const kinds: (WindowKind | undefined)[] = Array.from({ length: tokens.length });
      // Tokens made of digits and the signs of a phone number only, in a run of 7 digits or more ("1903 4567 8901"): the phone runs strip them whole, so they are no part of what the window reads.
      for (let i = 0; i < tokens.length; ) {
        let end = i;
        let count = 0;
        while (end < tokens.length && (tokens[end] === '' || PURE_PHONE_TOKEN.test(tokens[end] as string))) {
          count += digitCount(tokens[end] as string);
          end += 1;
        }
        if (end === i) i += 1;
        else {
          if (count >= PHONE_RUN_DIGITS_MIN) for (let k = i; k < end; k += 1) kinds[k] = 'stripped';
          i = end;
        }
      }
      const numbers: { first: number; last: number }[] = [];
      tokens.forEach((token, at) => {
        if (!removedAt[at]) return;
        for (const step of [1, -1] as const) {
          const found = windowNumber(tokens, kinds, removedAt, at, step, placed === 'wordy');
          // One group of digits is stripped by the phone runs on its own: only a number cut into groups needs the window.
          // A number with letters among its digits needs 9, a mobile number without its 0: codes of two or three small figures next to a link are no phone number.
          if (found === null || found.groups < 2 || (found.digits < (found.letters && placed !== 'wordy' ? WINDOW_DIGITS_MIN + 1 : WINDOW_DIGITS_MIN) && found.cutRun.length === 0)) continue;
          // And the shape of one: a 0 and 9 or 10 digits, a mobile number without its 0 (3, 5, 7, 8 or 9 and 8 more) or 84 and 9 or 10 digits: "1200 x 600 x 1800" (12006001800) is a size, no phone number.
          if (placed === 'wordy') {
            let joined = '';
            for (let i = found.first; i <= found.last; i += 1) if (!removedAt[i]) joined += ((tokens[i] as string).match(DIGIT_GROUP) ?? []).join('');
            // The wordy reading reads the size of a phone number (9 to 12 digits): a list of quantities joined by the same unit ("2083 cái 13 cái 99 cái") is longer or shorter. A longer run is read for its start only,
            // when the start is known (a number after the link, or one before it whose start the window did not cut: no digits go on past it) and marks a phone number: its 0, or 84 and 9 digits behind a + ("0815 x 555 x 651 x 216 x 505 x 832 x 7", #9305):
            // a list of figures that goes on after a phone number does not hide it.
            const long = found.digits > WORDY_DIGITS_MAX || (found.digits === WORDY_DIGITS_MAX && !WORDY_PHONE_SHAPE.test(joined));
            const plus = plusPrefix(tokens, found.first);
            const marked = plus || (/^84\d{9,10}$/u.test(joined) && bareCountryCode(tokens, kinds, found.first));
            const skipped = long ? !((step === 1 || found.cutDigits === '') && (/^0\d{9}/u.test(joined) || (/^84\d{9}/u.test(joined) && plus))) : !WORDY_PHONE_SHAPE.test(joined);
            // What dev skipped is read once more for its real start (#9319): the groups past the window's cut (a long run before the link), and one junk group in front of the 0. It only adds holds.
            let started = false;
            if (skipped) {
              const inView: string[] = [];
              for (let i = found.first; i <= found.last; i += 1) {
                const part = removedAt[i] ? '' : ((tokens[i] as string).match(DIGIT_GROUP) ?? []).join('');
                if (part !== '') inView.push(part);
              }
              const cut = step === -1 && found.cutRun.length > 0;
              const chain = cut ? [...found.cutRun].reverse().concat(inView) : step === 1 ? inView.concat(found.cutRun) : inView;
              started = wordyStart(chain, !cut || found.cutComplete);
              if (!started && cut && found.cutComplete && plusPrefix(tokens, found.cutFirst)) started = /^84\d{9}/u.test(chain.join(''));
              if (!started) continue;
              // The groups past the window's end are part of the number that is held: their digits are in the judged text, after the phone sign, so the rule sees all of them.
              if (found.cutRun.length > 0) {
                if (step === -1) found.first = found.cutFirst;
                else found.last = found.cutFirst;
              }
            }
            // A unit next to the figures excuses the 9 digits of a mobile number without its 0 (or 84 and 9 or 10 digits) only: a number with its 0 is a phone number next to "kg" as well (#9192).
            // A number that starts with its 0, with a + or with a bare 84 group is a phone number next to any word; so is one whose start is out of the window when that start makes it one (#9269).
            const prefixed = started || long || WORDY_PHONE_PREFIXED.test(joined) || (found.cutDigits !== '' && WORDY_PHONE_SHAPE.test(found.cutDigits + joined)) || marked;
            if (found.unit && !prefixed) continue;
            if (found.unitBeyond && WORDY_PHONE_NINE.test(joined) && !prefixed) continue;
          }
          // Tokens of digits with only spaces and signs between them ("1903 4567 8901") are one run that the phone runs strip whole: nothing to read.
          let plainRun = true;
          for (let i = found.first; i <= found.last && plainRun; i += 1) plainRun = kinds[i] === 'digits' || kinds[i] === 'filler' || tokens[i] === '';
          if (plainRun && !/[0-9\uff10-\uff19]/u.test(stripPhoneRuns(tokens.slice(found.first, found.last + 1).join(' ')))) continue;
          numbers.push(found);
        }
      });
      // (#9346) Times of day in a row that join to an assigned mobile number, next to each removed link: only where dev read no number there already.
      if (placed === 'wordy') {
        // The tokens a number of dev covers, as running counts: whether a range meets one of them is read in constant time (#11307), not by a scan of every number for every candidate.
        const covered = new Int32Array(tokens.length + 1);
        for (const number of numbers) {
          const from = Math.max(0, number.first);
          const to = Math.min(tokens.length, number.last + 1);
          covered[from] = (covered[from] as number) + 1;
          covered[to] = (covered[to] as number) - 1;
        }
        const before = new Int32Array(tokens.length + 1);
        let running = 0;
        for (let i = 0; i < tokens.length; i += 1) {
          running += covered[i] as number;
          before[i + 1] = (before[i] as number) + (running > 0 ? 1 : 0);
        }
        const meetsDev = (first: number, last: number): boolean => (before[Math.min(tokens.length, last + 1)] as number) - (before[Math.max(0, first)] as number) > 0;
        tokens.forEach((token, at) => {
          if (!removedAt[at]) return;
          for (const step of [1, -1] as const) {
            const times = timeListNumber(tokens, removedAt, at, step);
            if (times !== null && !meetsDev(times.first, times.last)) numbers.push(times);
          }
        });
      }
      const starts = new Map<number, number>();
      let reach = -1;
      for (const number of numbers.sort((a, b) => a.first - b.first)) {
        if (number.first <= reach) continue;
        starts.set(number.first, number.last);
        reach = number.last;
      }
      let skipTo = -1;
      tokens.forEach((token, at) => {
        if (at <= skipTo || token === '' || removedAt[at]) return;
        const last = starts.get(at);
        if (last === undefined) {
          keptTokens.push(token);
          return;
        }
        // The digits of the tokens, whatever stood between them, in groups of three joined by slashes: the phone runs do not strip a slash, and the rule holds such a chain after a phone sign.
        let digits = '';
        for (let i = at; i <= last; i += 1) if (!removedAt[i]) digits += ((tokens[i] as string).match(DIGIT_GROUP) ?? []).join('');
        // A bar after it keeps a figure that follows from joining the phone run that is stripped ("912/345/678 1.500.000").
        keptTokens.push(REMOVED_TOKEN_MARK, (digits.match(/.{1,3}/gu) ?? []).join('/'), '|');
        skipTo = last;
      });
      return stripPhoneRuns(keptTokens.join(' ')).replace(/\s+/g, ' ').trim();
    }
    // (#9140) The number may follow the removed token right away, after a short word or two, or with letters stuck to it, or stand in front of it ("912/345/678 zalo.me"): the judged text gets the phone sign where the number
    // begins, and the letters stuck to any token of that run are read away. A run made only of dates and times of day is left alone where dev held nothing (a reminder "Họp 18/12/2026 9:30 zalo.me" is no phone number).
    const reading = READINGS[placed];
    const bare = tokens.map((token) => reading.readGlued(token));
    const ahead = digitRuns(bare, reading.minDigits);
    const behind = digitRunsBefore(bare, reading.minDigits);
    // The first token at or after each index that has a letter in it (the end of the run that starts there), and the count of tokens with digits that are no date or time of day, up to each index.
    const letterAt: number[] = Array.from({ length: tokens.length + 1 }, () => tokens.length);
    for (let i = tokens.length - 1; i >= 0; i -= 1) letterAt[i] = /\p{L}/u.test(bare[i] as string) ? i : (letterAt[i + 1] as number);
    const other: number[] = [0];
    bare.forEach((token) => other.push((other[other.length - 1] as number) + (digitCount(token) > 0 && !isCalendarToken(token) ? 1 : 0)));
    const calendarOnly = (from: number, to: number): boolean => (other[to + 1] as number) - (other[from] as number) === 0;
    const signAt = new Set<number>();
    const cutDiff: number[] = Array.from({ length: tokens.length + 1 }, () => 0);
    const mark = (from: number, to: number): void => {
      signAt.add(from);
      cutDiff[from] = (cutDiff[from] as number) + 1;
      cutDiff[to + 1] = (cutDiff[to + 1] as number) - 1;
    };
    const removed = tokens.map((token) => token !== '' && !(keepScheme && isBareScheme(token)) && isContactToken(token));
    // A token with no letter and no digit ("-", "|", "(") stands between a link and a short word without counting as one.
    const isFiller = (token: string): boolean => token === '' || !/[\p{L}\p{N}]/u.test(token);
    tokens.forEach((token, at) => {
      if (!removed[at]) return;
      let next = at + 1;
      let gap = 0;
      while (next < tokens.length && gap < reading.gapWords && !removed[next] && (isFiller(tokens[next] as string) || reading.gapWord.test(tokens[next] as string))) {
        if (!isFiller(tokens[next] as string)) gap += 1;
        next += 1;
      }
      if ((ahead[next] as number) >= reading.minDigits) {
        const last = (letterAt[next] as number) - 1;
        if (!calendarOnly(next, last)) mark(next, last);
      }
      let back = at - 1;
      gap = 0;
      while (back >= 0 && gap < reading.gapWords && !removed[back] && (isFiller(tokens[back] as string) || reading.gapWord.test(tokens[back] as string))) {
        if (!isFiller(tokens[back] as string)) gap += 1;
        back -= 1;
      }
      if (back >= 0 && (behind.digits[back] as number) >= reading.minDigits) {
        const from = behind.start[back] as number;
        if (!calendarOnly(from, back)) mark(from, back);
      }
    });
    let cutting = 0;
    tokens.forEach((token, at) => {
      cutting += cutDiff[at] as number;
      if (token === '') return;
      if (signAt.has(at)) keptTokens.push(REMOVED_TOKEN_MARK);
      if (removed[at]) return;
      keptTokens.push(cutting > 0 ? reading.readGlued(token) : token);
    });
    return stripPhoneRuns(keptTokens.join(' ')).replace(/\s+/g, ' ').trim();
  };
  // A text is judged once, as it is and in its NFKC form (the same text comes up in several of the steps below).
  const judged = new Map<string, boolean>();
  const holds = (text: string): boolean => {
    let result = judged.get(text);
    if (result === undefined) {
      const nfkc = text.normalize('NFKC');
      result = holdsContactDetail(text) || (nfkc !== text && holdsContactDetail(nfkc));
      judged.set(text, result);
    }
    return result;
  };
  // (#9099) Digits of other scripts are read as ASCII digits first, so a number written with them is stripped like any other. The text is also stripped and judged the way it was before they were read (the digit left as the
  // character it is), and the scrub fails closed when that view still holds a contact detail: it can only return '' more often than before, never keep what was dropped.
  // (#9108) Parenthesised, circled and dingbat digits and CJK numerals are read as digits as well, before plainLine's NFKC.
  const foldedRaw = foldNumerals(raw);
  const folded = asciiDigits(foldedRaw === raw ? plain : plainLine(foldedRaw, foldedRaw.length));
  // The texts dev stripped and judged (the text as it is, and with only the digits of other scripts read as ASCII, the numerals of #9108 left as written): each gets every check the folded text gets below, so reading the
  // numerals as digits never takes a fail-closed check away (PO security review of #9115).
  const prevRaw = foldNumerals(raw, false);
  const foldedPrev = asciiDigits(prevRaw === raw ? plain : plainLine(prevRaw, prevRaw.length));
  const devViews = [...new Set([plain, asciiDigits(plain), foldedPrev])].filter((view) => view !== folded);
  for (const view of devViews) {
    const own = strip(view);
    if (own === '' || holds(own)) return '';
    for (const variant of [strip(view, true), strip(view, false, true, true), strip(view, false, true, true, 'narrow'), strip(view, false, true, true, 'wide'), strip(view, false, true, true, 'window'), strip(view, false, true, true, 'wordy')]) if (variant !== own && holds(variant)) return '';
  }
  // (#9117) The text stripped the way it was before the marks were taken off (a mark kept where it stands), as written and with the digits read as ASCII: a mark that made the old strip join a chain and fail closed is
  // not simply dropped now. Fails closed when either still holds. Without a mark in the text it is the same strip as below.
  if (/\p{M}/u.test(plain)) {
    for (const view of new Set([plain, folded, asciiDigits(plain)])) {
      const old = strip(view, false, false);
      if (old === '' || holds(old)) return '';
    }
  }
  const collapsed = strip(folded);
  if (collapsed === '') return '';
  if (holds(collapsed)) return '';
  const withScheme = strip(folded, true);
  if (withScheme !== collapsed && holds(withScheme)) return '';
  // (#9140) The text stripped with a phone word where a link, an address or a scheme word was taken out in front of a mobile-sized number: fails closed when that holds. It only adds holds.
  const withMark = strip(folded, false, true, true);
  if (withMark !== collapsed && holds(withMark)) return '';
  // (#9140) And with the sign where the number begins when it stands in front of the removed token, or a short word or letters stand between them: a view of its own next to the one above, so it can only add holds.
  for (const reading of ['narrow', 'wide', 'window', 'wordy'] as const) {
    const withPlaced = strip(folded, false, true, true, reading);
    if (withPlaced !== collapsed && withPlaced !== withMark && holds(withPlaced)) return '';
  }
  return [...collapsed].slice(0, maxCodePoints).join('').trim();
}
