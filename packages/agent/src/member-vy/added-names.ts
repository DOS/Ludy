// SPDX-License-Identifier: AGPL-3.0-only
// A name the model added (#7138): a capitalised word in the middle of a sentence that neither the source text nor the fixed list holds. The translation (#3184) wrote this check first
// and still flags with it; the summary and the enhanced notes use it too, so one definition of "a name nobody said" serves the member's Vy features that write text from a transcript.
// It is a code check on a model's text, not a judgement: a hit is a mark or a removed line the feature decides, never a block of the whole draft.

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
// name of two words is checked word by word).
export const KNOWN_WORDS = new Set<string>([
  // Days.
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'thứ', 'hai', 'ba', 'tư', 'năm', 'sáu', 'bảy', 'chủ', 'nhật',
  // Months.
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december', 'tháng', 'giêng', 'chạp',
  // Countries and regions, in both languages.
  'vietnam', 'việt', 'nam', 'united', 'states', 'america', 'american', 'usa', 'mỹ', 'hoa', 'kỳ', 'japan', 'japanese', 'nhật', 'bản', 'korea', 'korean', 'hàn', 'quốc', 'china', 'chinese', 'trung', 'singapore', 'thailand', 'thái', 'lan',
  'germany', 'german', 'đức', 'france', 'french', 'pháp', 'england', 'britain', 'british', 'kingdom', 'anh', 'india', 'indian', 'ấn', 'độ', 'australia', 'úc', 'canada', 'laos', 'lào', 'cambodia', 'campuchia', 'indonesia', 'malaysia', 'philippines',
  'taiwan', 'đài', 'loan', 'europe', 'châu', 'âu', 'asia', 'á', 'hong', 'kong', 'hồng',
  // Words a vi/en pair capitalises at a title or before a name.
  'mr', 'ms', 'mrs', 'ông', 'bà', 'anh', 'chị', 'em',
]);

export const norm = (word: string): string => word.normalize('NFC').toLowerCase();
export const wordsOf = (text: string): string[] => text.normalize('NFC').split(/[^\p{L}\p{N}]+/u).filter((w) => w !== '');

// The capitalised words that sit in the middle of a sentence (not the first word of the text or of a sentence), not all-capitals (an acronym a language writes the same way
// or adds), as written.
export function midSentenceCapitals(text: string, startsSentence = true): string[] {
  const out: string[] = [];
  let atStart = startsSentence;
  for (const token of text.normalize('NFC').split(/\s+/)) {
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

// A word with its tone marks and its crossbar on đ taken off, lower case: "Hằng" and "Hang" are the same word here, so a model or a speech engine that dropped the marks is not an invented name.
const fold = (word: string): string => norm(word).normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd');

export interface NameGuardOptions {
  // Also accept a word whose marks differ from the source's spelling (Vietnamese text typed without tone marks). The translation does not (its check is exact), the summary does.
  foldMarks?: boolean;
  // The text is a name or a phrase of its own, so its first word is as much a name as the rest (an item's "who"); otherwise the first word of a sentence is skipped, as it is always capital.
  firstWordCounts?: boolean;
}

/**
 * A check for one set of source texts, built once and run on each line of the model's text: whether the line has a capitalised mid-sentence word that no source holds and the fixed list
 * does not know. The sources are every text the answer may draw a name from (the transcript, the speaker labels, the attendees, the glossary terms, the person's own notes).
 */
export function nameGuard(sources: readonly string[], options: NameGuardOptions = {}): (text: string) => boolean {
  const seen = new Set(sources.flatMap((source) => wordsOf(source)).map(norm));
  const seenFolded = options.foldMarks ? new Set([...seen].map(fold)) : null;
  const startsSentence = options.firstWordCounts !== true;
  return (text) =>
    midSentenceCapitals(text, startsSentence).some((word) => !seen.has(norm(word)) && !KNOWN_WORDS.has(norm(word)) && !(seenFolded !== null && seenFolded.has(fold(word))));
}

/** The same check once: whether `text` adds a name to `sources`. */
export const addsName = (text: string, sources: readonly string[], options: NameGuardOptions = {}): boolean => nameGuard(sources, options)(text);
