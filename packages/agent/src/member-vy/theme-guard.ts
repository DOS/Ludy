// SPDX-License-Identifier: AGPL-3.0-only
// The output side of the checks that the member-mode Vy features which write free text about meetings share (#9072): customer voice (#9050), the project status (#9051) and any other feature that has the model write a
// sentence about numbered facts. What the model writes is only a proposal; code decides what shows. Two things in a sentence are code's to say and never the model's:
//   - how many customers, meetings, projects, people or tasks something concerns (`writesCount`): the number is counted by code from the citations and shown beside the sentence, so a sentence may not write one;
//   - whom something concerns (`themeNamesGrounded`): a name, a place or a product may be written only when a cited fact writes it, in the same letters, accents and capital included.
// Nothing here reads a database, calls a model or keeps state; every function is pure and linear in the length of its text (a bounded look-ahead after each number, a single pass over the words).
import { hasInvisibleFormat } from '../injection-guards.ts';

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Exact counts
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

// A word is read in a canonical form that does not depend on where its tone mark was typed (and on whether the horn of "ươ" was typed on both letters): the mark is taken off the letters and put at the end of the word
// ("mười", "mừơi" and "mưòi" are one word), and the marks that no Vietnamese letter carries (a combining grapheme joiner, a variation selector, a Mongolian free variation selector) are dropped, so that "ha͏i" is "hai".
// A mark that is part of a Vietnamese letter stays: "từ" (from) is not "tư" (four), "sau" (after) is not "sáu" (six), "bà" (a lady) is not "ba" (three).
const TONES = /[̣̀́̃̉]/gu;
const HORN_AFTER_U = /(ư[̣̀́̃̉]*)(o)(?!̛)/giu;
const HORN_BEFORE_O = /(u)(?!̛)([̣̀́̃̉]*)(?=ơ)/giu;
const WORD = /[\p{L}\p{M}]+/gu;
// The marks a Vietnamese letter may carry, by the letter (lower case, in NFD): a tone or a dot below on a vowel, a horn on o and u, a breve on a, a circumflex on a, e and o. Any other mark ("ḥai" with a dot below
// the h, "h̛ai" with a horn on the h, a combining grapheme joiner, a variation selector) belongs to no Vietnamese letter and is dropped, so it cannot hide a number word.
const MARK_ON: ReadonlyMap<string, string> = new Map([
  ['̀', 'aeiouy'],
  ['́', 'aeiouy'],
  ['̃', 'aeiouy'],
  ['̉', 'aeiouy'],
  ['̣', 'aeiouy'],
  ['̛', 'ou'],
  ['̆', 'a'],
  ['̂', 'aeo'],
]);
// Text in NFD with the marks that no Vietnamese letter carries taken off, and the horn of "ươ" typed on both letters ("muơi" and "mưoi" are "mươi"). Linear.
function cleanMarks(nfd: string): string {
  const kept = nfd.replace(/^\p{M}+/u, '').replace(/(\P{M})(\p{M}+)/gu, (_all, base: string, marks: string) => {
    const letter = base.toLowerCase();
    return base + Array.from(marks).filter((mark) => MARK_ON.get(mark)?.includes(letter) === true).join('');
  });
  return kept.replace(HORN_AFTER_U, '$1$2̛').replace(HORN_BEFORE_O, '$1̛$2');
}
function canonicalWord(word: string): string {
  const parts = cleanMarks(word.normalize('NFD'));
  const tone = parts.match(TONES)?.[0] ?? '';
  return `${parts.replace(TONES, '')}${tone}`;
}
const canonical = (text: string): string => text.normalize('NFKC').replace(WORD, canonicalWord);

// A number as people write it: digits (a run is taken whole, with an optional percent sign: one alternative, so the scan never backtracks over a long run), or a number word with its accents AS WRITTEN. A few number
// words are also typed without any mark ("mot", "bon", "chin"); the ones whose bare form is an ordinary word of its own (tu, nam, sau, tam) are not read that way. The tens and units ("hai mươi", "hai mốt", "hai lăm",
// "hai nhăm", "ba mươi", "băm") and the old spellings of a billion ("tỉ", "tỷ", "tỳ") are numbers too.
const NUMBER_WORDS = [
  'một',
  'hai',
  'ba',
  'bốn',
  'tư',
  'tứ',
  'năm',
  'sáu',
  'bảy',
  'bẩy',
  'tám',
  'chín',
  'mười',
  'mươi',
  'mốt',
  'lăm',
  'nhăm',
  'băm',
  'tá',
  'chục',
  'trăm',
  'nghìn',
  'ngàn',
  'triệu',
  'tỷ',
  'tỉ',
  'tỳ',
  'phần trăm',
  // The same words typed without a mark, where the bare form is no other word.
  'mot',
  'bon',
  'bay',
  'chin',
  'muoi',
  'chuc',
  'tram',
  'nghin',
  'ngan',
  'trieu',
  'phan tram',
  // English.
  'both',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'dozen',
  'hundred',
  'thousand',
];
const NUMBER_ALTERNATIVES = NUMBER_WORDS.map((word) => word.split(' ').map((piece) => canonicalWord(piece.toLocaleLowerCase('vi'))).join(String.raw`\s+`))
  .sort((a, b) => b.length - a.length)
  .join('|');
// A word that is the start of a longer word is no number: the match must start where a word starts. It may end inside a word only when a count noun follows at once ("haikhách"), which is checked after the match.
const NUMBER = new RegExp(
  String.raw`(?<![\p{L}\p{M}\p{N}])(?:\d+(?:[.,]\d+)*(?:\s*%)?|(?:${NUMBER_ALTERNATIVES}))`,
  'gu',
);
// The number words as written (NFC, tones where typed): read only for a word glued to its noun.
const WRITTEN_ALTERNATIVES = NUMBER_WORDS.map((word) => word.normalize('NFC').toLocaleLowerCase('vi').replace(/ /gu, String.raw`\s+`))
  .sort((a, b) => b.length - a.length)
  .join('|');
const WRITTEN_NUMBER = new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}])(?:${WRITTEN_ALTERNATIVES})`, 'gu');
// "một" followed by "số" is the vague "some" ("một số khách"), not a count; "một trong số khách" (one of the customers) is.
const SOME = /^\s+so\s/u;
const MOT = new RegExp(`^(?:${canonicalWord('một')}|mot)`, 'u');
const GAP_CHAR = /[\s,;:.\-/()]/u;
// A full stop ends the gap only when it ends a sentence: whitespace and then a capital letter follow it as written ("tháng 12. Khách chê giá"). Any other full stop bridges ("ba. khách hàng", "3.khách", "(3.khách)").
const SENTENCE_END = /\.\s+\p{Lu}/uy;
// What may stand after the gap: a fraction ("ba phần tư số khách"), one measure word, "(trong) số (các)", and the noun. A grammar of at most a few dozen characters, so one slice of this length is read after each number
// (the gap before it has no length limit).
const AFTER_GAP_CHARS = 120;
// Case and marks folded, đ as d: the form a noun is read in, so that a missing mark on the noun does not hide it ("khach", "cuoc hop").
const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().replace(/đ/gu, 'd');

const patterns = new Map<string, { spaced: RegExp; glued: RegExp }>();
function patternsOf(nounSource: string): { spaced: RegExp; glued: RegExp } {
  let found = patterns.get(nounSource);
  if (found === undefined) {
    found = {
      spaced: new RegExp(String.raw`^(?:phan\s+[a-z]+\s+)?(?:(?:vi|cai|con|chu|ca)\s+)?(?:(?:trong\s+)?so\s+(?:cac\s+)?)?(?:${nounSource})(?![a-z0-9])`, 'u'),
      // A number word written together with its noun ("haikhách"): the noun alone, right after the word.
      glued: new RegExp(String.raw`^(?:${nounSource})(?![a-z0-9])`, 'u'),
    };
    patterns.set(nounSource, found);
  }
  return found;
}

/**
 * Whether a sentence writes an exact count of the things named by `nounSource`: a number (a digit, a percentage or a number word) in front of such a noun, with at most punctuation, a fraction and one measure word
 * between ("2 khách", "2khách", "hai khach", "haikhách", "ba vị khách", "15% khách", "2, khách", "hai; khách", "3.khách", "ba phần tư số cuộc họp", "hai trong số các quyết định"). The NUMBER keeps its accents and its tone
 * mark is read wherever it was typed ("hai mừơi", "hai mưòi"), and the NOUN is read with the accents folded, so a missing mark on the noun does not hide a count and a different tone on the number word does not make
 * one. A vague quantifier ("nhiều khách", "một số khách") is no count and stays. A full stop is a break only at the end of a sentence (a capital letter follows it as written), so "tháng 12. Khách chê giá" is no count
 * and "ba. khách hàng" is. A sentence that holds an invisible or format character cannot be read reliably (a joiner inside "hai" hides it from every check that reads letters): it counts as a count and is dropped.
 * `nounSource` is the source of a regular expression for the nouns of the feature, written without accents and in lower case ("khach(?:\\s+hang)?|cuoc\\s+hop"). Pure; linear (the gap between a number and its noun
 * is walked once, and a bounded slice is read after it).
 */
export function writesCount(text: string, nounSource: string): boolean {
  if (hasInvisibleFormat(text)) return true;
  const cased = canonical(text);
  const lowered = cased.toLocaleLowerCase('vi');
  // A lower-casing that changes the length (the dotted capital I) would put the two out of step: every full stop then bridges, which can only find more counts.
  const read = lowered.length === cased.length ? lowered : cased.toLocaleLowerCase('vi');
  const aligned = lowered.length === cased.length;
  const { spaced, glued } = patternsOf(nounSource);
  // A number word written together with its noun ("sáukhách"): its tone mark is where it was typed, so the word is also read in NFC, with the tones as written.
  const written = cleanMarks(text.normalize('NFKC').normalize('NFD')).normalize('NFC').toLocaleLowerCase('vi');
  for (const match of written.matchAll(WRITTEN_NUMBER)) {
    const end = (match.index ?? 0) + match[0].length;
    if (end < written.length && /[\p{L}\p{M}]/u.test(written.charAt(end)) && !GAP_CHAR.test(written.charAt(end)) && glued.test(fold(written.slice(end, end + AFTER_GAP_CHARS)))) return true;
  }
  for (const match of read.matchAll(NUMBER)) {
    const end = (match.index ?? 0) + match[0].length;
    const together = end < read.length && /[\p{L}\p{M}]/u.test(read.charAt(end)) && !GAP_CHAR.test(read.charAt(end));
    if (together) {
      // A number word that goes on as a longer word is no number, unless the noun follows at once.
      if (glued.test(fold(read.slice(end, end + AFTER_GAP_CHARS)))) return true;
      continue;
    }
    let at = end;
    let broken = false;
    while (at < read.length && GAP_CHAR.test(read.charAt(at))) {
      if (aligned && read.charAt(at) === '.') {
        SENTENCE_END.lastIndex = at;
        if (SENTENCE_END.test(cased)) {
          broken = true;
          break;
        }
      }
      at += 1;
    }
    if (broken) continue;
    const after = fold(read.slice(at, at + AFTER_GAP_CHARS));
    if (MOT.test(match[0]) && SOME.test(fold(read.slice(end, end + AFTER_GAP_CHARS)))) continue;
    if (spaced.test(after)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

// Where a name starts inside a word: an upper-case letter that follows a letter with no case or a lower-case one, a digit or a modifier letter ("chịHùng", "ʼHùng", "ـHùng" with a tatweel, "中Hùng", "2Hùng"). The
// name is a word of its own, so a caseless prefix cannot hide it from the rule that a name must be written with a capital in the cited text (#9114). An upper-case letter after an upper-case one starts nothing.
export const NAME_GLUE = /(?<=[\p{Ll}\p{Lm}\p{Lo}\p{Lt}\p{N}])(?=\p{Lu})/u;
const LOOK_ALIKE = /[\u0250-\u02AF\u1D00-\u1DBF]/u;
const lowerVi = (word: string): string => word.toLocaleLowerCase('vi');
const isCapitalised = (word: string): boolean => {
  const first = word.charAt(0);
  return first !== lowerVi(first) && first === first.toLocaleUpperCase('vi');
};
const wordsOf = (value: string): string[] =>
  value
    .normalize('NFKC')
    .split(/[^\p{L}\p{N}]+/u)
    .flatMap((word) => word.split(NAME_GLUE))
    .filter((word) => word !== '');

/**
 * Whether the names a sentence writes come from the cited facts. Every capitalised word of the sentence (a name, a place, a product, an acronym) must be a word of the cited text, compared in lower case with its
 * accents ("Tuấn" is not "tuần"). A capitalised word AFTER the first must be written with a capital there too: "Thành" next to the "thành" of "hoàn thành" is a name nobody gave. The first word is capitalised by its
 * place in the sentence, so a capital says nothing about it: it is held when the cited text writes it in any case ("Báo giá ..." next to "báo giá"), unless it is one of `openers` (compared exactly, as written, accents
 * and capital included). Words are cut at every character that is not a letter or a digit ("Pro,Hoa" is two words), a name glued to the word before it ("chị/Hùng", "chịHùng") is a word of its own, and a word
 * written with a look-alike letter must be held as written. A name written entirely in lower case is not told from a word. Pure, linear.
 */
export function themeNamesGrounded(text: string, citedText: string, openers: ReadonlySet<string>): boolean {
  const cited = wordsOf(citedText);
  const written = new Set(cited.map(lowerVi));
  const capitalised = new Set(cited.filter(isCapitalised).map(lowerVi));
  for (const [index, word] of wordsOf(text).entries()) {
    if (LOOK_ALIKE.test(word) && !written.has(lowerVi(word))) return false;
    if (!isCapitalised(word)) continue;
    if (index === 0 ? written.has(lowerVi(word)) || openers.has(word) : capitalised.has(lowerVi(word))) continue;
    return false;
  }
  return true;
}
