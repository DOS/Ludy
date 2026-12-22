// SPDX-License-Identifier: AGPL-3.0-only
// A link a text writes that its source text does not hold (#8910). The shared checks find a link written with a scheme, "www." or an "@", and a fixed list of top-level domains; the chat apps and readers that
// text may be copied to (Zalo, Messenger, a browser) also turn a bare domain into a link ("goo.gl/abc", "forms.gle/x", "abc.app", a markdown "[xem](abc.app/x)"). So a word that looks like a domain, or holds a
// slash (a date aside), or a markdown link, is a link nobody gave unless the source holds the very same word, letter for letter.
// Pure and linear: anchored tests part by part, never a pattern with a repeated class that a long run of characters from a model could make slow.
import { safeNormalize } from '../mark-run-cap.ts';

// A date written with slashes ("5/3", "05/03/2026") is a date, not a path.
const SLASH_DATE = /^\d{1,2}\/\d{1,2}(?:\/\d{2,4})?$/u;

// The dots a browser reads as a dot: NFKC maps the full-width one (U+FF0E) and, mostly, the others; the ideographic full stop (U+3002, also what U+FF61 becomes), the one dot leader (U+2024) and the small full
// stop (U+FE52) are named so that none depends on that. Characters a renderer or a linkifier ignores are taken out too, so that none can sit inside a link and hide it: the default-ignorable code points (the
// combining grapheme joiner U+034F, the zero-width characters, soft hyphen, variation selectors, the Hangul fillers) and the Braille blank U+2800.
export const plainDots = (text: string): string =>
  safeNormalize(text, 'NFKC')
    .replace(/[\u3002\u2024\uFE52\uFF61]/gu, '.')
    .replace(/[\p{Default_Ignorable_Code_Point}\u2800]/gu, '');

// The punctuation a word may carry around it in a sentence, taken off by a scan (not a regular expression with a repeated class at the end).
const LEADING_MARKS = new Set(['(', '"', "'", '[']);
const TRAILING_MARKS = new Set(['.', ',', ';', ':', '!', '?', ')', '"', "'", ']']);
export function trimMarks(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && LEADING_MARKS.has(token.charAt(start))) start += 1;
  while (end > start && TRAILING_MARKS.has(token.charAt(end - 1))) end -= 1;
  return token.slice(start, end);
}

/**
 * Whether a word looks like a domain: a part with a letter that ends a name ("goo", "forms", "abc"), then a dot, then at least two letters ("gl", "gle", "app"), in any case ("GOO.GL", "ABC.APP"). A part of digits
 * only counts too ("360.cn", "115.app"), when what follows the dot, up to a slash, a colon, a question mark or a hash, is two letters or more and only ASCII letters (so "15.000.000", "1.5", "18.12" and
 * "2026.Họp" stay clean, #8965). Looked at part by part, with anchored tests only. Strict on purpose: every guard is fail-closed, and a false positive only means the code-built text is shown. A dotted
 * Vietnamese abbreviation that this finds ("TP.HCM") is let through by name in ABBREVIATIONS, not by a looser rule; "Q.1" and "v.v." have a digit or a single letter after the dot and are not found at all.
 */
export function looksLikeDomain(word: string): boolean {
  const parts = word.split('.');
  for (let i = 1; i < parts.length; i += 1) {
    const before = parts[i - 1] as string;
    const after = parts[i] as string;
    // A combining mark with no precomposed form (U+0338 after "l", U+0301 after "0", U+20E3 after "c", #9056) is no letter or digit, but a linkifier takes it as part of a host name (IDNA maps it to an "xn--" domain): it may end
    // the label before the dot, and sit right after the dot or after the first letter of the label after it (#9066). Normal Vietnamese text carries its marks precomposed after NFKC, so it has none of these.
    if (!/^\p{M}*\p{L}\p{M}*\p{L}/u.test(after) || !/[\p{L}\p{N}\p{M}-]$/u.test(before)) continue;
    if (/\p{L}/u.test(before)) return true;
    // A label of digits only ("360", "360" and a mark) before a top-level domain written in ASCII letters ("cn", "app", with a mark in it or not).
    const name = (after.split(/[/:?#]/u)[0] as string).replace(/\p{M}/gu, '');
    if (/^\d+$/u.test(before.replace(/\p{M}/gu, '')) && /^[A-Za-z]{2,}$/u.test(name)) return true;
  }
  return false;
}

// One part of a dotted IPv4 address: 0 to 255, written without a leading zero unless it is the single "0". A thousand-separated amount ("15.000.000.000", "1.250.000.000") has groups of "000", which are not one.
function isIpv4Part(part: string): boolean {
  return /^(?:0|[1-9]\d{0,2})$/u.test(part) && Number(part) <= 255;
}
const isAsciiDigit = (char: string): boolean => char >= '0' && char <= '9';

// A word without the characters that are not letters or digits at both ends ("**1.2.3.4**", "`1.2.3.4`", "(1.2.3.4)."), taken off by a scan.
const isLetterOrDigit = (char: string): boolean => /[\p{L}\p{N}]/u.test(char);
export function stripNonAlphanumeric(word: string): string {
  const chars = Array.from(word);
  let start = 0;
  let end = chars.length;
  while (start < end && !isLetterOrDigit(chars[start] as string)) start += 1;
  while (end > start && !isLetterOrDigit(chars[end - 1] as string)) end -= 1;
  return chars.slice(start, end).join('');
}

/**
 * The dotted IPv4 addresses a word holds ("1.2.3.4", "IP:1.2.3.4", "1.2.3.4?x=1", "1.2.3.4#a", "1.2.3.4:080", "1.2.3.4/admin"), with the characters that are not letters or digits taken off both ends first. An address
 * is four parts of 0 to 255 without a leading zero that start and end at a boundary that is neither a digit nor a dot (so "1.2.3.4.5" and "15.000.000.000" are not one, "v1.2.3.4" is); whatever follows it, a port
 * included, does not matter. Anchored, part by part, no pattern with a repeated class.
 */
export function ipv4sIn(word: string): string[] {
  const core = stripNonAlphanumeric(word);
  const found: string[] = [];
  for (let i = 0; i < core.length; i += 1) {
    if (!isAsciiDigit(core.charAt(i))) continue;
    const before = i > 0 ? core.charAt(i - 1) : '';
    if (before === '.' || isAsciiDigit(before)) continue;
    let pos = i;
    const parts: string[] = [];
    let ok = true;
    for (let k = 0; k < 4 && ok; k += 1) {
      let end = pos;
      while (end < core.length && end - pos < 4 && isAsciiDigit(core.charAt(end))) end += 1;
      const part = core.slice(pos, end);
      if (!isIpv4Part(part)) {
        ok = false;
        break;
      }
      parts.push(part);
      pos = end;
      if (k < 3) {
        if (core.charAt(pos) !== '.') ok = false;
        pos += 1;
      }
    }
    if (!ok) continue;
    const after = core.charAt(pos);
    if (after === '.' || isAsciiDigit(after)) continue;
    found.push(parts.join('.'));
  }
  return found;
}

/** Whether a word holds a dotted IPv4 address (see ipv4sIn). */
export const looksLikeIpv4 = (word: string): boolean => ipv4sIn(word).length > 0;

// A word with a slash is a link only when it also holds something a link holds (#8988): a dot, a colon or an @, a run of 5 or more digits, a leading slash, one of \ % = # & ~ ?, or "go" as its first segment (a
// corporate go-link). "và/hoặc", "and/or", "km/h", "OK/NG", "Có/Không", "chị/Hùng" and "kg/m2" are words, not links.
const LINK_MARKS = '.:@\\%=#&~?';
function hasDigitRun(word: string, run: number): boolean {
  let count = 0;
  for (const char of word) {
    count = /\p{Nd}/u.test(char) ? count + 1 : 0;
    if (count >= run) return true;
  }
  return false;
}
export function slashWordIsLink(word: string): boolean {
  if (!word.includes('/')) return false;
  // A slash on its own is a separator between two words ("Q&A / Hỏi đáp"), not a link (#9002); "//" and "/admin" are still one.
  if (word === '/') return false;
  if (word.startsWith('/')) return true;
  for (const char of word) if (LINK_MARKS.includes(char)) return true;
  if (hasDigitRun(word, 5)) return true;
  return (word.split('/')[0] as string).toLowerCase() === 'go';
}

// The dotted abbreviations of Vietnamese cities that a text may carry (#8910), compared whole, after NFKC and plain dots, without case: "TP.HCM", "TP.ĐN", "TP.HP", "TP.CT". An explicit list and never a prefix
// rule, so "tp.evil.com" and "TP.HCM/x" are still found. "TP.HN" is not here: ".hn" is a country-code domain (Honduras) that a linkifier may turn into a link; an item that writes it holds it, and then it passes.
const ABBREVIATIONS: ReadonlySet<string> = new Set(['tp.hcm', 'tp.đn', 'tp.hp', 'tp.ct']);

/**
 * Whether a text writes a link the cited text does not hold: a word that looks like a domain or a dotted IPv4 address, a word with a slash that also holds a dot, a colon, an @, 5 or more digits, a leading slash, one of \\ % = # & ~ ? or "go" as its first segment (a date aside), or a markdown link "](", unless the cited text holds the very same word. Both
 * texts are put in NFKC first and the dots a browser reads as a dot are made plain ("goo．gl", "goo。gl", "abc․app"), and the words of the cited text lose the marks around them as the text's words do. With no cited
 * text every such word is a link.
 */
export function inventsLink(text: string, citedText = ''): boolean {
  return linkGuardFor(citedText)(text);
}

/**
 * The same check with the cited side worked out once (#9002): the cited text is put in NFKC and plain dots, split into words, trimmed of marks and its addresses read, once, and the returned function only reads the
 * text it is given. A check that looks at many entries against one cited text (a model's answer of many titles against a transcript of 60 KB) builds the guard once, so its cost is the entries' own and not the entries
 * times the transcript. `inventsLink(text, cited)` is `linkGuardFor(cited)(text)`.
 * A slash on its own is a separator ("Q&A / Hỏi đáp"), but one that follows a word ending in a colon, or another lone slash, is the "https: / / evil" form of a link, refused whatever the cited text holds.
 */
export function linkGuardFor(citedText = ''): (text: string) => boolean {
  const cited = plainDots(citedText);
  const citedWords = cited.split(/\s+/u);
  const held = new Set(citedWords.map((w) => trimMarks(w)));
  const heldIps = new Set(citedWords.flatMap((w) => ipv4sIn(w)));
  const holdsMarkdownLink = cited.includes('](');
  return (text: string): boolean => {
    const line = plainDots(text);
    if (line.includes('](') && !holdsMarkdownLink) return true;
    let previous = '';
    for (const raw of line.split(/\s+/u)) {
      if (raw === '/' && (previous.endsWith(':') || previous === '/')) return true;
      previous = raw;
      if (ipv4sIn(raw).some((ip) => !heldIps.has(ip))) return true;
      const word = trimMarks(raw);
      if (word === '' || held.has(word)) continue;
      if (SLASH_DATE.test(word) || ABBREVIATIONS.has(word.toLowerCase())) continue;
      if (slashWordIsLink(word) || looksLikeDomain(word)) return true;
    }
    return false;
  };
}
