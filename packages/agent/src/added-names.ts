// SPDX-License-Identifier: AGPL-3.0-only
// A name the model added (#7138): a capitalised word in the middle of a sentence that neither the source text nor the fixed list holds. The translation (#3184) wrote this check first
// and still flags with it; the summary and the enhanced notes use it too, so one definition of "a name nobody said" serves the member's Vy features that write text from a transcript.
// It is a code check on a model's text, not a judgement: a hit is a mark or a removed line the feature decides, never a block of the whole draft.
import { safeNormalize } from './mark-run-cap.ts';

// Edge trimming by index, never by a pattern with an alternation of two unbounded runs (that one is quadratic on a long run of punctuation, and the text is a model's). Linear in the token.
const WORD_CHAR = /^[\p{L}\p{N}]$/u;
export function trimEdges(token: string, keepStart: (c: string) => boolean, keepEnd: (c: string) => boolean): string {
  const chars = [...token];
  let from = 0;
  let to = chars.length;
  while (from < to && !WORD_CHAR.test(chars[from] as string) && !keepStart(chars[from] as string)) from += 1;
  while (to > from && !WORD_CHAR.test(chars[to - 1] as string) && !keepEnd(chars[to - 1] as string)) to -= 1;
  return chars.slice(from, to).join('');
}

// Names that may be written differently in the other language (days, months, countries), so a capitalised word of this list is never a warning. Lower case, one word each (a
// name of two words is checked word by word). KNOWN_WORDS is the union and every feature but the translation accepts all of it. The translation (`gatedKnown`) lets the English words and the
// titles through always (no one is called "Monday" or "Japan") and the Vietnamese syllables only when the source speaks of the same thing, since "Hoa", "Lan", "Nam", "Trung", "Đức" and "Hai" are also people.
const EN_TIME = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const VI_TIME = ['thứ', 'hai', 'ba', 'tư', 'năm', 'sáu', 'bảy', 'chủ', 'nhật', 'tháng', 'giêng', 'chạp'];
const EN_PLACE = [
  'vietnam', 'vietnamese', 'united', 'states', 'america', 'american', 'usa', 'japan', 'japanese', 'korea', 'korean', 'china', 'chinese', 'singapore', 'thailand', 'germany', 'german', 'france', 'french',
  'england', 'britain', 'british', 'kingdom', 'india', 'indian', 'australia', 'canada', 'laos', 'cambodia', 'indonesia', 'malaysia', 'philippines', 'taiwan', 'europe', 'asia', 'hong', 'kong',
];
const VI_PLACE = ['việt', 'nam', 'mỹ', 'hoa', 'kỳ', 'nhật', 'bản', 'hàn', 'quốc', 'trung', 'thái', 'lan', 'đức', 'pháp', 'ấn', 'độ', 'úc', 'lào', 'campuchia', 'đài', 'loan', 'châu', 'âu', 'á', 'hồng'];
// What in a source lets the Vietnamese time words through besides its own words: a day or month written short ("Mon", "Nov") or in digits ("14/11").
const TIME_SHORT = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun', 'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec'];
// Words a vi/en pair capitalises at a title or before a name.
const TITLE_WORDS = ['mr', 'ms', 'mrs', 'ông', 'bà', 'anh', 'chị', 'em'];
export const KNOWN_WORDS = new Set<string>([...EN_TIME, ...VI_TIME, ...EN_PLACE, ...VI_PLACE, ...TITLE_WORDS]);

export const norm = (word: string): string => safeNormalize(word, 'NFC').toLowerCase();
export const wordsOf = (text: string): string[] => safeNormalize(text, 'NFC').split(/[^\p{L}\p{N}]+/u).filter((w) => w !== '');

// The capitalised words that sit in the middle of a sentence (not the first word of the text or of a sentence), not all-capitals (an acronym a language writes the same way
// or adds), as written.
export function midSentenceCapitals(text: string): string[] {
  const out: string[] = [];
  let atStart = true;
  for (const token of safeNormalize(text, 'NFC').split(/\s+/)) {
    if (token === '') continue;
    const bare = trimEdges(token, () => false, () => false);
    if (bare !== '' && !atStart) {
      const first = bare[0] as string;
      const upper = first !== first.toLowerCase() && first === first.toUpperCase();
      const allCaps = bare.length > 1 && bare === bare.toUpperCase() && bare !== bare.toLowerCase();
      if (upper && !allCaps && bare.length >= 2 && !/^\p{Nd}/u.test(bare)) for (const w of wordsOf(bare)) out.push(w);
    }
    // The next word starts a sentence after . ! ? : or a line end inside the token (the token's last character).
    atStart = /[.!?…:;]["')\]]?$/u.test(token) || token.includes('\n');
  }
  return out;
}

// The same finder for the text of a summary or of notes (#7138), where a line can start with a list marker or a markdown mark, sit after a closing quote, or hold a product's name. A line
// break starts a sentence; a bullet, a number or letter marker ("1.", "2)", "(a)") and a markdown mark ("**", "#") do not make the word after them mid-sentence; a sentence end may be followed by
// closing quotes, brackets and emphasis marks (. " ” » ) * _) and a word right after an opening quote starts a quoted sentence; a word with a digit in it (Q3, 2FA, H2) is a code and not a name. The translation keeps its own finder above.
// A token with no letter and no digit is a bullet or an arrow or a table bar (- • * – → ✅ ☐ | #); a task box ([ ] [x]) and the marks of a numbered or lettered item (1. 2) (a) iv) 1/) are list markers
// at the start of a line only, so "ta gặp (1) Hùng" keeps reading Hùng.
const BULLET = /^[^\p{L}\p{N}]+$/u;
const ITEM_MARK = /^(?:\[[ xX]?\]|\(?\d{1,3}[.)/]|\(?[a-z]\)|\(?[ivxIVX]{1,4}\))$/u;
const SEPARATOR = /^[–—\-/&|]+$/u;
const SENTENCE_END = /[.!?…:;][\p{Pe}\p{Pf}"'*_]*$/u;
// An opening quote that runs on past its own token ("Chốt giá..." or “Chốt giá...): a quoted word that closes in the same token (“Hùng”) is read like any word.
const OPEN_QUOTE = /^["“«‘„]/u;
const CLOSING_QUOTE_AT_END = /["”»’]\W*$/u;
// The capitalised words of a prose text in two lists: the ones in the middle of a sentence (`mid`) and the first word of each sentence, which is always capital and so says nothing
// unless it is a given name that cannot be an ordinary word (GIVEN_NAMES).
function proseWords(text: string, startsSentence = true, separatorsStartSegment = false): { mid: string[]; start: string[] } {
  const out: string[] = [];
  const starts: string[] = [];
  safeNormalize(text, 'NFC').split('\n').forEach((line, index) => {
    let atStart = index === 0 ? startsSentence : true;
    let leading = true;
    for (const token of line.split(/\s+/)) {
      if (token === '') continue;
      if (BULLET.test(token)) {
        // In a heading (a chapter, a title) a dash or a slash between two words starts a new segment ("Báo giá – Chiết khấu"); elsewhere it is no more than a mark.
        if (separatorsStartSegment && !leading && SEPARATOR.test(token)) atStart = true;
        continue;
      }
      if (leading && ITEM_MARK.test(token)) {
        atStart = true;
        continue;
      }
      leading = false;
      const bare = trimEdges(token, () => false, () => false);
      // A word right after an opening quote begins what is quoted, so it starts a sentence like the first word of a line does.
      const quotedStart = OPEN_QUOTE.test(token) && !CLOSING_QUOTE_AT_END.test(token);
      if (bare !== '') {
        const first = bare[0] as string;
        const upper = first !== first.toLowerCase() && first === first.toUpperCase();
        const allCaps = bare.length > 1 && bare === bare.toUpperCase() && bare !== bare.toLowerCase();
        if (upper && !allCaps && bare.length >= 2 && !/\p{Nd}/u.test(bare)) for (const w of wordsOf(bare)) (!atStart && !quotedStart ? out : starts).push(w);
      }
      atStart = SENTENCE_END.test(token);
    }
  });
  return { mid: out, start: starts };
}

// Given names and surnames that are not an ordinary word in Vietnamese or English, so a sentence that opens with one has added a person. The first word of a sentence is skipped by the other
// checks because it is always capital; this short list is the exception. A name that is also a word ("Mai", "Thu", "Trang", "Phong", "Minh", "Hằng", "Phạm", "Trần", "Dũng", "Mark", "Will", "Grace", "Jack") is left out on purpose:
// a miss costs nothing, a false mark on a sentence of ordinary words costs the reader's trust. The names of the places and days (Nam, Lan, Hoa, Trung, Đức) are covered in the middle of a sentence
// by `gatedKnown`, not here, since "Nam giới" and "Lan truyền" open ordinary Vietnamese sentences.
const GIVEN_NAMES = new Set<string>([
  'hùng', 'tuấn', 'nguyễn', 'huỳnh', 'đặng', 'bùi',
  'john', 'david', 'michael', 'sarah', 'james', 'emma', 'anna', 'peter', 'thomas', 'daniel', 'linda', 'lisa', 'jessica', 'jennifer', 'robert', 'william', 'richard', 'kevin', 'brian', 'jason', 'laura', 'alice', 'maria', 'nguyen',
]);

// The product and assistant names of this app: written as the app writes them in any language, so never "a name nobody said".
const PRODUCT_WORDS = new Set<string>(['ludy', 'vy']);

// A word with its tone marks and its crossbar on đ taken off, lower case: "Hằng" and "Hang" are the same word here, so a model or a speech engine that dropped the marks is not an invented name.
const fold = (word: string): string => safeNormalize(norm(word), 'NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd');
const unmarked = (word: string): boolean => fold(word) === norm(word);

export interface NameGuardOptions {
  // Read the text as prose (a summary, notes): list markers, line breaks, closing quotes, digit codes and the app's own names, as proseWords says. The translation reads exactly as before.
  prose?: boolean;
  // Also accept a word whose tone marks differ from the source's when one of the two has none: the model wrote "Hang" for the source's "Hằng", or put the marks back on a source text that
  // has none at all ("Chi Hang se gui"). Two spellings that both carry marks must match exactly, so "Hằng" is not covered by an unrelated "hàng", nor "Quản" by the "quan" of "quan hệ".
  foldMarks?: boolean;
  // With `prose`, for a heading: a lone dash, slash or ampersand between two words starts a new segment, so the word after it is read like the first word of a sentence.
  headingSeparators?: boolean;
  // With `prose`: the text is a name or a phrase of its own, so its first word is as much a name as the rest (an item's "who"); otherwise the first word of a sentence is skipped, as it is always capital.
  firstWordCounts?: boolean;
  // A Vietnamese place or time syllable of the fixed list passes only when a source speaks of a place or a date ("Hoa" is not a country the source never spoke of), and a sentence that opens with a given name
  // of GIVEN_NAMES that no source holds is an added name too (the translation, #7156). English day, month and country names and titles always pass. Off, all of KNOWN_WORDS passes and a sentence start is never read, as before.
  gatedKnown?: boolean;
}

/**
 * (#11460) The words of sources that many guards share (the recorder's notes, the speaker labels, the glossary), read once: `nameGuard(sources, options, base)` then reads only its own sources and asks the base for the rest, with
 * the same answers as `nameGuard([...sources, ...baseSources], options)`. Not for `gatedKnown`.
 */
export interface NameBase {
  readonly seen: ReadonlySet<string>;
  readonly seenFolded: ReadonlySet<string> | null;
  readonly seenUnmarked: ReadonlySet<string> | null;
}
export function nameBaseOf(sources: readonly string[], options: NameGuardOptions = {}): NameBase {
  const seen = new Set(sources.flatMap((source) => wordsOf(source)).map(norm));
  return {
    seen,
    seenFolded: options.foldMarks ? new Set([...seen].map(fold)) : null,
    seenUnmarked: options.foldMarks ? new Set(sources.filter((source) => unmarked(source)).flatMap((source) => wordsOf(source)).map(norm)) : null,
  };
}

/**
 * A check for one set of source texts, built once and run on each line of the model's text: whether the line has a capitalised mid-sentence word that no source holds and the fixed list
 * does not know. The sources are every text the answer may draw a name from (the transcript, the speaker labels, the attendees, the glossary terms, the person's own notes).
 */
export function nameGuard(sources: readonly string[], options: NameGuardOptions = {}, base?: NameBase): (text: string) => boolean {
  const known = wordKnown(sources, options, base);
  const gated = options.gatedKnown === true;
  const prose = options.prose === true;
  const startsSentence = options.firstWordCounts !== true;
  const separators = options.headingSeparators === true;
  return (text) => {
    if (!prose) return midSentenceCapitals(text).some((word) => !known(word));
    const { mid, start } = proseWords(text, startsSentence, separators);
    return mid.some((word) => !known(word)) || (gated && start.some((word) => GIVEN_NAMES.has(norm(word)) && !known(word)));
  };
}

// Whether a word is one the sources hold or the fixed list lets through, with the options' folds: what nameGuard and the Title Case check below both ask of a word.
function wordKnown(sources: readonly string[], options: NameGuardOptions, base?: NameBase): (word: string) => boolean {
  if (base !== undefined && options.gatedKnown === true) throw new Error('a name base cannot be used with gatedKnown');
  const seen = new Set(sources.flatMap((source) => wordsOf(source)).map(norm));
  const seenFolded = options.foldMarks ? new Set([...seen].map(fold)) : null;
  // The words of a source that has no tone mark anywhere (a transcript or notes typed without marks): the only words a model's marked spelling may be matched to by their letters.
  const seenUnmarked = options.foldMarks ? new Set(sources.filter((source) => unmarked(source)).flatMap((source) => wordsOf(source)).map(norm)) : null;
  // (#11460) The words of sources read once for many guards (a name base): a word is known when the sources of this guard or the base hold it.
  const inSeen = (w: string): boolean => seen.has(w) || (base?.seen.has(w) ?? false);
  const inFolded = (w: string): boolean => (seenFolded?.has(w) ?? false) || (base?.seenFolded?.has(w) ?? false);
  const inUnmarked = (w: string): boolean => (seenUnmarked?.has(w) ?? false) || (base?.seenUnmarked?.has(w) ?? false);
  const prose = options.prose === true;
  const gated = options.gatedKnown === true;
  // With `gatedKnown`: a Vietnamese time word passes when a source holds a day or month word (either language, short or whole) or a digit, a Vietnamese place syllable when a source holds a place word of either
  // language. Exact words only: "sau" is not "sáu" and "do" is not "độ" here.
  const spoken = (words: readonly string[]): boolean => words.some((w) => seen.has(w));
  const timeOpen = gated && (spoken(EN_TIME) || spoken(VI_TIME) || spoken(TIME_SHORT) || sources.some((source) => /\p{Nd}/u.test(source)));
  const placeOpen = gated && (spoken(EN_PLACE) || spoken(VI_PLACE));
  const gatedWords = new Set<string>([...(timeOpen ? VI_TIME : []), ...(placeOpen ? VI_PLACE : [])]);
  const alwaysWords = new Set<string>([...EN_TIME, ...EN_PLACE, ...TITLE_WORDS]);
  const listed = (w: string): boolean => (gated ? alwaysWords.has(w) || gatedWords.has(w) : KNOWN_WORDS.has(w));
  return (word) => {
    const w = norm(word);
    if (inSeen(w) || listed(w) || (prose && PRODUCT_WORDS.has(w))) return true;
    if (seenFolded === null || seenUnmarked === null) return false;
    return (unmarked(word) && inFolded(fold(word))) || inUnmarked(fold(word));
  };
}

// The words of a heading that may be capitalised in Title Case without being a name: the small words of Vietnamese and English headings ("Họp Về Kế Hoạch", "Sales Plan For Q3").
const HEADING_FUNCTION_WORDS = new Set<string>(['với', 'của', 'cho', 'về', 'và', 'để', 'trong', 'khi', 'từ', 'đến', 'with', 'for', 'of', 'the', 'to', 'and', 'in', 'on', 'at', 'a', 'an', 'by', 'from']);

// A heading in Title Case ("Opening Remarks", "Sales Plan For Q3", "Họp Về Kế Hoạch"): the model capitalised the words, so a capital in the middle says nothing about a name. It is Title Case when every
// word of two letters or more is capitalised (two words or more), or when a small word after the first ("Về", "For") is capitalised and at least 60% of the words are. A heading with one name in it and
// its small words in lower case ("Họp với Hùng", "Báo giá cho khách Hùng") is not Title Case: the first word is a capital in any heading and does not make it one.
export function isTitleCase(text: string): boolean {
  const words = wordsOf(text).filter((w) => [...w].length >= 2 && /\p{L}/u.test(w));
  if (words.length < 2) return false;
  const isCapital = (w: string): boolean => {
    const first = [...w][0] as string;
    return first !== first.toLowerCase() && first === first.toUpperCase();
  };
  const capitals = words.filter(isCapital).length;
  if (capitals === words.length) return true;
  return words.length >= 3 && capitals / words.length >= 0.6 && words.slice(1).some((w) => HEADING_FUNCTION_WORDS.has(w.toLowerCase()) && isCapital(w));
}

/** Whether a heading (a chapter or a title candidate) adds a name. A heading in Title Case is not read: its capitals are style, not names (a stated limit of the check). */
export const headingAddsName = (guard: (text: string) => boolean, heading: string): boolean => !isTitleCase(heading) && guard(heading);

/** The same check once: whether `text` adds a name to `sources`. */
export const addsName = (text: string, sources: readonly string[], options: NameGuardOptions = {}): boolean => nameGuard(sources, options)(text);

/**
 * A check for a heading in Title Case or ALL CAPS (#7385): headingAddsName does not read such a heading, as its capitals are style, so a name the model made up ("Báo Giá Cho Khách Hoàng Long",
 * "HỌP VỚI CÔNG TY ABC") passed. Here every capitalised word of two letters or more, the first one and the all-capitals ones included, must be a word of the sources (folded as nameGuard folds), a word of the
 * fixed list or a small word of a heading ("Với", "For"). A word with a digit ("Q3") is a figure, and the figure checks read it. A heading that is not in Title Case is left to headingAddsName.
 */
export function titleCaseUngrounded(sources: readonly string[], options: NameGuardOptions = {}): (heading: string) => boolean {
  const known = wordKnown(sources, options);
  return (heading) =>
    isTitleCase(heading) &&
    wordsOf(heading).some((w) => {
      const chars = [...w];
      const first = chars[0] as string;
      const capital = first !== first.toLowerCase() && first === first.toUpperCase();
      return capital && chars.length >= 2 && /\p{L}/u.test(w) && !/\p{Nd}/u.test(w) && !HEADING_FUNCTION_WORDS.has(w.toLowerCase()) && !known(w);
    });
}
