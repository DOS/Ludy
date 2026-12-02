// SPDX-License-Identifier: AGPL-3.0-only
// The checks the member's Vy features that write sentences about one cited text share (L32 minutes from notes, L33 catch-up; #5791, #5793, #5794; the L7 brief and the answers across meetings
// keep their own checkSentence, whose quotation rule is the model for quotesGrounded here): one place for
// what a sentence may say beyond the digits (which each feature already compares): a phone number or address that is not a figure, a quoted phrase, a number written in words
// and a weekday or relative date. Each check compares a sentence with the one text it cites, so a feature cannot invent a quote, a duration or a deadline the text does not hold.
// Pure and linear: no model, no I/O.
import { hasObfuscatedContactOrLink, numberWordsIn, stripStealthControls } from '../injection-guards.ts';
import { quotedPhrases, squashSpaces } from './meeting-ask.ts';
import { contactsIn } from './meeting-translation.ts';

// Unambiguous grouped currency numbers (e.g., 15.000.000 đ, 15.000.000.000 đ, 150.000.000 ₫) are excluded from phone checks,
// while dot-grouped phone numbers (090.123.456.789, 84.901.234.567) and spaced phone-prefixed numbers (+84 901.234.567 đ, 090 123.456.789 đ, (84) 901.234.567 đ) remain flagged.
const CURRENCY_GROUPED_AMOUNT_RE =
  /(?:^|(?<=[\s(]))(?!84\.)[1-9]\d{0,2}(?:\.\d{3}){2,}(?=[ \t]{0,4}(?:đồng|vnđ|vnd|usd|eur|đ|₫)(?![\p{L}\p{N}]))/giu;
const PHONE_PREFIX_RE = /(?:^|[^\p{L}\p{N}])(?:\+?84|\(\+?84\)|0\d{0,3}|\(0\d{0,3}\))[ \t.-]{1,6}$/u;

/** Whether a sentence carries a link, an address or a phone number (a grouped amount written with its currency is a figure, not a phone number). */
export function hasShownContact(text: string): boolean {
  const lower = text.toLowerCase();
  if (lower.includes('http://') || lower.includes('https://') || lower.includes('www.')) return true;
  const masked = text.replace(CURRENCY_GROUPED_AMOUNT_RE, (match, offset: number, full: string) => {
    const prev = full.slice(Math.max(0, offset - 12), offset);
    return PHONE_PREFIX_RE.test(prev) ? match : ' ';
  });
  if (hasObfuscatedContactOrLink(masked)) return true;
  return contactsIn(masked).size > 0;
}

/** Whether every phrase a sentence puts in quotation marks is, word for word (case, width and spacing aside), in one of the cited texts. */
export function quotesGrounded(text: string, cited: readonly string[]): boolean {
  const haystack = cited.map(squashSpaces);
  for (const phrase of quotedPhrases(text)) {
    const needle = squashSpaces(phrase);
    if (needle === '' || !haystack.some((line) => line.includes(needle))) return false;
  }
  return true;
}

/** Whether every number a sentence says in words ("hai ngày", "twenty") is written the same way in the cited text. Digits are compared elsewhere. */
export function numberWordsGrounded(text: string, citedText: string): boolean {
  const said = numberWordsIn(text);
  if (said.length === 0) return true;
  const held = new Set(numberWordsIn(citedText));
  return said.every((w) => held.has(w));
}

// A weekday or a relative date as a person says it. The Vietnamese ones are read with their accents where the bare letters mean two things ("thứ tư" is Wednesday, "thứ tự" is an order),
// and a day word is compared by its letters without accents, so "thứ Sáu" and "thu sau" are one day.
const DAY_WORD_RE = new RegExp(
  '(?<![\\p{L}\\p{N}])(?:' +
    [
      // "thứ" and "thu" are one word here, and so are the accented and bare forms of the day after it, in any mix; only "tư" needs its accent ("thu tu" would also read "thứ tự", an order).
      'th[ứu] (?:hai|ba|tư|n[ăa]m|s[áa]u|b[ảa]y)',
      'chủ nhật|chu nhat',
      'cuối tuần|cuoi tuan',
      'hôm nay|hom nay|hôm qua|hom qua|ngày mai|ngay mai|ngày kia|ngay kia',
      'sáng mai|sang mai|sáng nay|sang nay|chiều nay|chieu nay|chiều mai|chieu mai|tối nay|toi nay|tối mai|toi mai',
      '(?:tuần|tuan|tháng|thang|quý|quy|năm|nam) (?:sau|tới|toi|trước|truoc|này|nay|ngoái|ngoai)',
      '(?:đầu|dau) (?:tuần|tuan|tháng|thang|quý|quy|năm|nam)',
      '(?:cuối|cuoi) (?:tháng|thang|quý|quy|năm|nam)',
      '(?:giữa|giua) (?:tuần|tuan|tháng|thang)',
      'monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|yesterday|tonight',
      '(?:next|last|this) (?:week|month|quarter|year)',
      'end of (?:the )?(?:week|month|quarter|year)',
    ]
      .join('|')
      // Any run of white space (two spaces, a no-break space) between the words of a day word.
      .replace(/ /g, '\\s+') +
    ')(?![\\p{L}\\p{N}])',
  'giu',
);

const foldAccents = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/giu, 'd').toLowerCase();

/**
 * The weekdays and relative dates a text says, each as its letters without accents. The text is read as numberWordsIn reads it (stealth controls out, NFKC), so a day word written in fullwidth or
 * other compatibility letters, or with an invisible character inside, is the same day word (#5838).
 */
export function dayWordsIn(text: string): string[] {
  // Form feed, vertical tab and NEL are white space to a reader and to \s, but control characters to stripStealthControls: they become a space first, so they do not glue two words together.
  return [...stripStealthControls(text.replace(/[\f\v\u0085]/gu, ' ')).normalize('NFKC').matchAll(DAY_WORD_RE)].map((m) => foldAccents(m[0]).replace(/\s+/gu, ' '));
}

/** Whether every weekday and relative date a sentence says ("thứ năm", "tuần sau", "tomorrow") is also in the cited text. */
export function dayWordsGrounded(text: string, citedText: string): boolean {
  const said = dayWordsIn(text);
  if (said.length === 0) return true;
  const held = new Set(dayWordsIn(citedText));
  return said.every((d) => held.has(d));
}

/** The three claims a digit comparison misses, against the one text a sentence cites: a quotation, a number in words and a weekday or relative date. */
export function claimsGrounded(text: string, citedText: string): boolean {
  return quotesGrounded(text, [citedText]) && numberWordsGrounded(text, citedText) && dayWordsGrounded(text, citedText);
}
