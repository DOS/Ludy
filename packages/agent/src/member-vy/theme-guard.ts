// SPDX-License-Identifier: AGPL-3.0-only
// The output side of the checks that the member-mode Vy features which write free text about meetings share (#9072): customer voice (#9050), the project status (#9051) and any other feature that has the model write a
// sentence about numbered facts. What the model writes is only a proposal; code decides what shows. Two things in a sentence are code's to say and never the model's:
//   - how many customers, meetings, projects, people or tasks something concerns (`writesCount`): the number is counted by code from the citations and shown beside the sentence, so a sentence may not write one;
//   - whom something concerns (`themeNamesGrounded`): a name, a place or a product may be written only when a cited fact writes it, in the same letters, accents and capital included.
// Nothing here reads a database, calls a model or keeps state; every function is pure and linear in the length of its text (a bounded look-ahead after each number, a single pass over the words).

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Exact counts
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

// A number as people write it: digits (a run is taken whole, with an optional percent sign: one alternative, so the scan never backtracks over a long run), or a number word with its accents AS WRITTEN. The accents are kept on purpose: "từ khách hàng" (from the customer), "sau cuộc họp" (after the meeting) and
// "bà khách hàng" (the lady customer) are not "tư", "sáu" and "ba" with a mark missing. A few number words are also typed without any mark ("mot", "bon", "chin"); the ones whose bare form is an ordinary word of its own
// (tu, nam, sau, tam, ba with a different tone) are not read that way.
const NUMBER_WORDS = [
  'một',
  'hai',
  'ba',
  'bốn',
  'tư',
  'năm',
  'sáu',
  'bảy',
  'bẩy',
  'tám',
  'chín',
  'mười',
  // The tens and units of a number written in words: hai mươi (20), hai mốt (21), hai lăm (25).
  'mươi',
  'mốt',
  'lăm',
  'nhăm',
  'tá',
  'chục',
  'trăm',
  'nghìn',
  'ngàn',
  'triệu',
  'tỷ',
  'phần\\s+trăm',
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
  'phan\\s+tram',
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
const NUMBER = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:\d+(?:[.,]\d+)*(?:\s*%)?|(?:${NUMBER_WORDS.join('|')})(?![\p{L}\p{N}]))`, 'gu');
// "một" followed by "số" is the vague "some" ("một số khách"), not a count; "một trong số khách" (one of the customers) is.
const SOME = /^\s+so\s/u;
const MOT = /^(?:một|mot)$/u;
// How far after a number the noun is looked for: a gap, a fraction word, a measure word, "(trong) số (các)" and the noun are all shorter than this.
const TAIL_CHARS = 80;
// Case and marks folded, đ as d: the form a noun is read in, so that a missing mark does not hide it ("khach", "cuoc hop").
const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().replace(/đ/gu, 'd');

const tailPatterns = new Map<string, RegExp>();
function tailPatternOf(nounSource: string): RegExp {
  let pattern = tailPatterns.get(nounSource);
  if (pattern === undefined) {
    // Between the number and the noun: punctuation and spaces (not a full stop, so "tháng 12. Khách chê giá" is no count of customers), a fraction ("ba phần tư số khách"), one measure word, "(trong) số (các)".
    pattern = new RegExp(String.raw`^[\s,:\-/()]*(?:phan\s+[a-z]+\s+)?(?:(?:vi|cai|con|chu|ca)\s+)?(?:(?:trong\s+)?so\s+(?:cac\s+)?)?(?:${nounSource})(?![a-z0-9])`, 'u');
    tailPatterns.set(nounSource, pattern);
  }
  return pattern;
}

/**
 * Whether a sentence writes an exact count of the things named by `nounSource`: a number (a digit, a percentage or a number word) in front of such a noun, with at most punctuation, a fraction and one measure word
 * between ("2 khách", "2khách", "hai khach", "ba vị khách", "15% khách", "2, khách", "ba phần tư số cuộc họp", "hai trong số các quyết định"). The NUMBER keeps its accents and the NOUN is read with them folded, so a
 * missing mark on the noun does not hide a count and a different tone on the number word does not make one. A vague quantifier ("nhiều khách", "một số khách") is no count and stays. `nounSource` is the source of a
 * regular expression for the nouns of the feature, written without accents and in lower case ("khach(?:\\s+hang)?|cuoc\\s+hop"). Pure; one look-ahead of at most TAIL_CHARS characters after each number.
 */
export function writesCount(text: string, nounSource: string): boolean {
  const read = text.normalize('NFKC').toLocaleLowerCase('vi');
  const noun = tailPatternOf(nounSource);
  for (const match of read.matchAll(NUMBER)) {
    const at = match.index ?? 0;
    const after = read.slice(at + match[0].length, at + match[0].length + TAIL_CHARS);
    if (MOT.test(match[0]) && SOME.test(fold(after))) continue;
    if (noun.test(fold(after))) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

// Where a lower-case letter is followed by an upper-case one inside a word ("chịHùng"): a name glued to the word before it.
const GLUED = /(?<=\p{Ll})(?=\p{Lu})/u;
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
    .flatMap((word) => word.split(GLUED))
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
