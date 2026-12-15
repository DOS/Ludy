// SPDX-License-Identifier: AGPL-3.0-only
// A link a text writes that its source text does not hold (#8910). The shared checks find a link written with a scheme, "www." or an "@", and a fixed list of top-level domains; the chat apps and readers that
// text may be copied to (Zalo, Messenger, a browser) also turn a bare domain into a link ("goo.gl/abc", "forms.gle/x", "abc.app", a markdown "[xem](abc.app/x)"). So a word that looks like a domain, or holds a
// slash (a date aside), or a markdown link, is a link nobody gave unless the source holds the very same word, letter for letter.
// Pure and linear: anchored tests part by part, never a pattern with a repeated class that a long run of characters from a model could make slow.

// A date written with slashes ("5/3", "05/03/2026") is a date, not a path.
const SLASH_DATE = /^\d{1,2}\/\d{1,2}(?:\/\d{2,4})?$/u;

// The dots a browser reads as a dot: NFKC maps the full-width one (U+FF0E) and, mostly, the others; the ideographic full stop (U+3002, also what U+FF61 becomes), the one dot leader (U+2024) and the small full
// stop (U+FE52) are named so that none depends on that. Characters a renderer or a linkifier ignores are taken out too, so that none can sit inside a link and hide it: the default-ignorable code points (the
// combining grapheme joiner U+034F, the zero-width characters, soft hyphen, variation selectors, the Hangul fillers) and the Braille blank U+2800.
export const plainDots = (text: string): string =>
  text
    .normalize('NFKC')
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
 * Whether a word looks like a domain: a part with a letter that ends a name ("goo", "forms", "abc"), then a dot, then at least two letters ("gl", "gle", "app"), in any case ("GOO.GL", "ABC.APP"). Looked at part by
 * part, with anchored tests only. Strict on purpose: every guard is fail-closed, and a false positive only means the code-built text is shown. A dotted Vietnamese abbreviation that this finds ("TP.HCM") is let through
 * by name in ABBREVIATIONS, not by a looser rule; "Q.1" and "v.v." have a digit or a single letter after the dot and are not found at all.
 */
export function looksLikeDomain(word: string): boolean {
  const parts = word.split('.');
  for (let i = 1; i < parts.length; i += 1) {
    const before = parts[i - 1] as string;
    const after = parts[i] as string;
    if (/^\p{L}{2}/u.test(after) && /[\p{L}\p{N}-]$/u.test(before) && /\p{L}/u.test(before)) return true;
  }
  return false;
}

// The dotted abbreviations of Vietnamese cities that a text may carry (#8910), compared whole, after NFKC and plain dots, without case: "TP.HCM", "TP.ĐN", "TP.HP", "TP.CT". An explicit list and never a prefix
// rule, so "tp.evil.com" and "TP.HCM/x" are still found. "TP.HN" is not here: ".hn" is a country-code domain (Honduras) that a linkifier may turn into a link; an item that writes it holds it, and then it passes.
const ABBREVIATIONS: ReadonlySet<string> = new Set(['tp.hcm', 'tp.đn', 'tp.hp', 'tp.ct']);

/**
 * Whether a text writes a link the cited text does not hold: a word that looks like a domain, a word with a slash (a date aside), or a markdown link "](", unless the cited text holds the very same word. Both
 * texts are put in NFKC first and the dots a browser reads as a dot are made plain ("goo．gl", "goo。gl", "abc․app"), and the words of the cited text lose the marks around them as the text's words do. With no cited
 * text every such word is a link.
 */
export function inventsLink(text: string, citedText = ''): boolean {
  const line = plainDots(text);
  const cited = plainDots(citedText);
  const held = new Set(cited.split(/\s+/u).map((w) => trimMarks(w)));
  if (line.includes('](') && !cited.includes('](')) return true;
  for (const raw of line.split(/\s+/u)) {
    const word = trimMarks(raw);
    if (word === '' || held.has(word)) continue;
    if (SLASH_DATE.test(word) || ABBREVIATIONS.has(word.toLowerCase())) continue;
    if (word.includes('/') || looksLikeDomain(word)) return true;
  }
  return false;
}
