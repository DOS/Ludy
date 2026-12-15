// SPDX-License-Identifier: AGPL-3.0-only
// The checks the member's Vy features that write sentences about one cited text share (L32 minutes from notes, L33 catch-up; #5791, #5793, #5794; the L7 brief and the answers across meetings
// keep their own checkSentence, whose quotation rule is the model for quotesGrounded here): one place for
// what a sentence may say beyond the digits (which each feature already compares): a phone number or address that is not a figure, a quoted phrase, a number written in words
// and a weekday or relative date. Each check compares a sentence with the one text it cites, so a feature cannot invent a quote, a duration or a deadline the text does not hold.
// Pure and linear: no model, no I/O.
import { dayWordsGrounded } from '../day-words.ts';
import { hasObfuscatedContactOrLink, numberWordsIn } from '../injection-guards.ts';
import { quotedPhrases, squashSpaces } from './meeting-ask.ts';
import { inventsLink } from './link-guard.ts';
import { contactsIn } from './meeting-translation.ts';

// Unambiguous grouped currency numbers (e.g., 15.000.000 đ, 15.000.000.000 đ, 150.000.000 ₫) are excluded from phone checks,
// while dot-grouped phone numbers (090.123.456.789, 84.901.234.567) and spaced phone-prefixed numbers (+84 901.234.567 đ, 090 123.456.789 đ, (84) 901.234.567 đ) remain flagged.
const CURRENCY_GROUPED_AMOUNT_RE =
  /(?:^|(?<=[\s(]))(?!84\.)[1-9]\d{0,2}(?:\.\d{3}){2,}(?=[ \t]{0,4}(?:đồng|vnđ|vnd|usd|eur|đ|₫)(?![\p{L}\p{N}]))/giu;
const PHONE_PREFIX_RE = /(?:^|[^\p{L}\p{N}])(?:\+?84|\(\+?84\)|0\d{0,3}|\(0\d{0,3}\))[ \t.-]{1,6}$/u;

/**
 * Whether a sentence carries a link, an address or a phone number (a grouped amount written with its currency is a figure, not a phone number). A bare-domain link ("goo.gl/abc", "abc.app"), a word with a slash
 * and a markdown link are a link too (#8910), unless the cited text, when one is given, holds the very same word.
 */
export function hasShownContact(text: string, citedText = ''): boolean {
  const lower = text.toLowerCase();
  if (lower.includes('http://') || lower.includes('https://') || lower.includes('www.')) return true;
  const masked = text.replace(CURRENCY_GROUPED_AMOUNT_RE, (match, offset: number, full: string) => {
    const prev = full.slice(Math.max(0, offset - 12), offset);
    return PHONE_PREFIX_RE.test(prev) ? match : ' ';
  });
  if (hasObfuscatedContactOrLink(masked)) return true;
  if (inventsLink(text, citedText)) return true;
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

export { dayWordsGrounded, dayWordsIn } from '../day-words.ts';

/** The three claims a digit comparison misses, against the one text a sentence cites: a quotation, a number in words and a weekday or relative date. */
export function claimsGrounded(text: string, citedText: string): boolean {
  return quotesGrounded(text, [citedText]) && numberWordsGrounded(text, citedText) && dayWordsGrounded(text, citedText);
}
