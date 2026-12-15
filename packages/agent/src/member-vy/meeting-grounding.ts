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

// A grouped amount written with its currency ("15.000.000 đ") is a figure: the text with each one blanked, a number that follows a phone prefix kept.
function maskGroupedAmounts(text: string): string {
  return text.replace(CURRENCY_GROUPED_AMOUNT_RE, (match, offset: number, full: string) => {
    const prev = full.slice(Math.max(0, offset - 12), offset);
    return PHONE_PREFIX_RE.test(prev) ? match : ' ';
  });
}

/**
 * Whether a sentence carries a link, an address or a phone number (a grouped amount written with its currency is a figure, not a phone number). A bare-domain link ("goo.gl/abc", "abc.app"), a word with a slash
 * and a markdown link are a link too (#8910), unless the cited text, when one is given, holds the very same word.
 */
export function hasShownContact(text: string, citedText = ''): boolean {
  const lower = text.toLowerCase();
  if (lower.includes('http://') || lower.includes('https://') || lower.includes('www.')) return true;
  const masked = maskGroupedAmounts(text);
  if (hasObfuscatedContactOrLink(masked)) return true;
  if (inventsLink(text, citedText)) return true;
  return contactsIn(masked).size > 0;
}

const ARABIC_INDIC_DIGIT_OFFSET = 0x0660 - 0x0030;
const EXTENDED_ARABIC_DIGIT_OFFSET = 0x06f0 - 0x0030;

/** A text in NFKC with the Arabic-Indic and the Persian digits written as ASCII digits and the dashes and the minus sign as a hyphen (NFKC already turns the full-width ones into ASCII). */
export function asciiDigitsAndMinus(text: string): string {
  const nfkc = text.normalize('NFKC').replace(/[\u2212\u2010-\u2015]/g, '-');
  let out = '';
  for (const ch of nfkc) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x0660 && cp <= 0x0669) out += String.fromCodePoint(cp - ARABIC_INDIC_DIGIT_OFFSET);
    else if (cp >= 0x06f0 && cp <= 0x06f9) out += String.fromCodePoint(cp - EXTENDED_ARABIC_DIGIT_OFFSET);
    else out += ch;
  }
  return out;
}

/**
 * The phone numbers (nine digits or more, as `contactsIn` finds them) that some of the texts write, as digit strings, read in ASCII digits and with a grouped amount and its currency ("150.000.000 đ") left out first.
 * A feature collects them once from everything its prompt carries (#9150). Linear in the texts.
 */
export function phonesWritten(texts: readonly string[]): ReadonlySet<string> {
  const phones = new Set<string>();
  for (const text of texts) {
    for (const contact of contactsIn(maskGroupedAmounts(asciiDigitsAndMinus(text)))) if (contact.startsWith('tel:')) phones.add(contact.slice(4));
  }
  return phones;
}

/**
 * Whether a line carries a run of three digits or more that belongs to one of `phones`, the numbers the source the feature reads writes (#9150). A line may not carry a piece of such a number, cited or not and whatever
 * words stand between the pieces: the model can split "0901 234 567" over two lines ("liên hệ 0901 234", "xác nhận 567"), and no check of one line, or of two lines read joined, sees a number whose pieces have words
 * between them; and the piece may come from a line the answer does not cite. The line is read in ASCII digits with a grouped amount and its currency left out first. A run of two digits or less is a figure
 * ("20 bộ"), not a piece. Linear in the line, times the few numbers a source writes.
 */
export function repeatsContactDigits(text: string, phones: ReadonlySet<string>): boolean {
  if (phones.size === 0) return false;
  for (const group of maskGroupedAmounts(asciiDigitsAndMinus(text)).match(/[0-9]{3,}/g) ?? []) {
    for (const phone of phones) if (phone.includes(group)) return true;
  }
  return false;
}

/**
 * Which of the answer lines a feature has kept, in the order the reader sees them, must go because a phone number or an address is cut over two or three of them (#9150): each line passed the contact check alone, and
 * the model can split a number over two lines ("liên hệ 0901 234" and "xác nhận 567"). `holds` is the feature's own contact check for a text. A run of two lines, then of three when no pair inside it counts, is read
 * joined with a space and with nothing; both lines of a run that holds go, and the lines that are left are read again (the two sides of a removed line are neighbours), until a round removes nothing, which takes at most
 * one round more than there are lines. A line that holds a contact alone (a bare domain the cited line itself writes is let through by the feature's check) is never part of a run: every join with it would hold. Pure.
 */
export function linesHeldByJoin(texts: readonly string[], holds: (text: string) => boolean): boolean[] {
  const held = texts.map(() => false);
  const alone = texts.map((text) => holds(text));
  for (let round = 0; round <= texts.length; round += 1) {
    const live = texts.flatMap((_, index) => (held[index] === true ? [] : [index]));
    const together = (from: number, to: number): boolean => {
      const members = live.slice(from, to + 1);
      if (members.some((index) => alone[index] === true)) return false;
      const parts = members.map((index) => texts[index] as string);
      // Read with a space; read with nothing only where every junction can cut a contact detail (a line that ends in a digit or an at sign): a sentence that ends in a full stop, glued to the next, reads as a domain.
      const glued = parts.slice(0, -1).every((part) => /[\d@]$/u.test(part.normalize('NFKC').trimEnd()));
      return holds(parts.join(' ')) || (glued && holds(parts.join('')));
    };
    const found = new Set<number>();
    for (let i = 0; i + 1 < live.length; i += 1) if (together(i, i + 1)) for (const k of [i, i + 1]) found.add(live[k] as number);
    for (let i = 0; i + 2 < live.length; i += 1) {
      // A triple counts only when no line inside it is already part of a pair.
      if ([i, i + 1, i + 2].some((k) => found.has(live[k] as number))) continue;
      if (together(i, i + 2)) for (const k of [i, i + 1, i + 2]) found.add(live[k] as number);
    }
    if (found.size === 0) break;
    for (const index of found) held[index] = true;
  }
  return held;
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
