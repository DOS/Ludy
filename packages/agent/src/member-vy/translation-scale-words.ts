// SPDX-License-Identifier: AGPL-3.0-only
// The money and scale words of a translation against the words of its source (meetings translate, #7206). The guard of injection-guards.ts (`hasUngroundedMoneyOrScaleWords`) flags written money and scale
// phrases ("hai mươi nghìn đồng", "phần trăm") and every caller asks "does the text have one that its source does not". For a translation that question is wrong in one direction: the source of an English text
// says "percent" or "5 million dong" and a faithful Vietnamese translation says "phần trăm" or "5 triệu đồng", which the guard flags and the source (in the other language) does not hold, so every English to
// Vietnamese percentage was refused. This maps each word to a concept in both languages (percent, hundred, thousand, million, billion, currency) and grounds a phrase of the answer in the source when the
// source holds every concept of the phrase, in either language. The guard itself and its other callers are not touched.
//   - A phrase that follows a number in words ("một triệu đồng", "two hundred dollars") is never grounded here: the amount check reads figures, not number words, so "5 triệu" turned into "một triệu"
//     would pass. Those stay refused unless the source has such a phrase itself, as before.
//   - A currency word counts only after a digit or a scale word ("5 đồng", "triệu đồng", "million dollars"), so "đồng nghiệp" (colleague) grounds nothing.
//   - A source that already holds a flagged phrase of its own is left as it was (the old rule: no check).
// Linear: a few anchored patterns over the two short texts.
import { hasUngroundedMoneyOrScaleWords, ungroundedMoneyOrScaleMatches } from '../injection-guards.ts';
import { safeNormalize } from '../mark-run-cap.ts';

const PERCENT = /(?<![\p{L}])(?:phần\s+trăm|phan\s+tram|percent(?:age)?|per\s+cent)(?![\p{L}])|%/iu;
const PERCENT_EVERY = new RegExp(PERCENT.source, 'giu');
const HUNDRED = /(?<![\p{L}])(?:trăm|tram|hundred)(?![\p{L}])/iu;
const THOUSAND = /(?<![\p{L}])(?:nghìn|nghin|ngàn|ngan|thousand)(?![\p{L}])/iu;
const MILLION = /(?<![\p{L}])(?:triệu|trieu|million)(?![\p{L}])/iu;
const BILLION = /(?<![\p{L}])(?:tỷ|ty|billion)(?![\p{L}])/iu;
const CURRENCY = /(?:\p{Nd}|(?<![\p{L}])(?:triệu|trieu|nghìn|nghin|ngàn|ngan|tỷ|ty|trăm|tram|million|thousand|billion|hundred))\s*(?:đồng|dong|đô|vnđ|vnd|dollars?|usd|euros?|eur)(?![\p{L}])/iu;
// A number in words (either language) right before a phrase ("một triệu đồng" is matched from "triệu"), or the first words of a phrase ("two hundred dollars").
const NUMBER_WORDS = 'không|một|hai|ba|bốn|tư|năm|lăm|sáu|bảy|tám|chín|mười|mươi|khong|mot|bon|nam|lam|sau|bay|tam|chin|muoi|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety';
const NUMBER_WORD_BEFORE = new RegExp(`(?:^|[^\\p{L}])(?:${NUMBER_WORDS})\\s+$`, 'iu');
const NUMBER_WORD_FIRST = new RegExp(`^(?:${NUMBER_WORDS})(?![\\p{L}])`, 'iu');

function placesOf(text: string, phrase: string): number[] {
  const out: number[] = [];
  for (let at = text.indexOf(phrase); at >= 0; at = text.indexOf(phrase, at + 1)) out.push(at);
  return out;
}

/** The scale and money concepts a text writes: percent, hundred, thousand, million, billion, currency (a currency word only after a digit or a scale word). */
export function scaleConceptsIn(rawText: string): Set<string> {
  const out = new Set<string>();
  let text = safeNormalize(rawText, 'NFKC').toLowerCase();
  if (PERCENT.test(text)) {
    out.add('percent');
    // "phần trăm" must not also read as a hundred.
    text = text.replace(PERCENT_EVERY, ' ');
  }
  if (HUNDRED.test(text)) out.add('hundred');
  if (THOUSAND.test(text)) out.add('thousand');
  if (MILLION.test(text)) out.add('million');
  if (BILLION.test(text)) out.add('billion');
  if (CURRENCY.test(text)) out.add('currency');
  return out;
}

/**
 * Whether the answer of a translation holds a money or scale phrase that its source does not ground: the old rule (the answer has one, the source has none) with the source's words read in either
 * language, so "percent" grounds "phần trăm" and "5 million dong" grounds "5 triệu đồng". A phrase that follows or starts with a number in words, or that has no concept, is never grounded.
 */
export function moneyWordsUngrounded(source: string, answer: string): boolean {
  const matches = ungroundedMoneyOrScaleMatches(answer);
  if (matches.length === 0) return false;
  if (hasUngroundedMoneyOrScaleWords(source)) return false;
  const held = scaleConceptsIn(source);
  const written = safeNormalize(answer, 'NFC').toLowerCase();
  return matches.some((phrase) => {
    // Every place the phrase stands in the answer: one after a number in words is enough ("5 triệu đồng và một triệu đồng"). A phrase that cannot be found, because of invisible characters, is not grounded.
    const places = placesOf(written, phrase);
    if (places.length === 0 || NUMBER_WORD_FIRST.test(phrase) || places.some((at) => NUMBER_WORD_BEFORE.test(written.slice(0, at)))) return true;
    const concepts = scaleConceptsIn(phrase);
    return concepts.size === 0 || [...concepts].some((concept) => !held.has(concept));
  });
}
