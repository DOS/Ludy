// SPDX-License-Identifier: AGPL-3.0-only
// Questions asked in a meeting (#8845, next to talk time #4765 and speaking style #4919): whether one transcript line is a question, by a fixed rule in code (no model, no AI budget, no free-form
// guess). A line is a question when it ends in `?` or the full-width `？` (followed at most by `!`, closing quotes or closing brackets), or, for a line with no closing punctuation at all (the usual shape of a
// Vietnamese transcript), when its last words are one of the question particles below, a trailing polite "ạ" set aside. The words are compared as the speaking-style card compares its fillers: after Unicode composition (NFC) and lower case, whole words only, with the
// diacritics kept ("à" is a particle; "a", "ạ" and "bà" are not). Text that was redacted is left out first (the marks `[đã ẩn: ...]` are not words anyone said), so a line that is only a mark
// says nothing and a mark in the middle of a line changes nothing.
//
// What the rule cannot tell is meaning: "Tôi không biết gì" ends in a particle and is counted, and a question with no mark and no particle ("Anh gửi báo giá hôm nay nhé.") is not. The figure is a
// count of lines by how they end, not a judgment about anyone.

// The closed list of particles, Vietnamese, fixed in code (a new one is a change here and a line in the test). A phrase matches its words in a row at the end of the line.
export const QUESTION_PARTICLES: readonly string[] = ['không', 'chưa', 'à', 'hả', 'sao', 'bao nhiêu', 'mấy', 'đâu', 'gì'];

// A word is a run of letters, marks (the diacritics of a decomposed letter) and digits, with an apostrophe between them: the word rule of the speaking-style card.
const WORD = /[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu;
// The marks the redaction writes in place of personal data (REDACTION_MARK_BY_KIND in meetings.ts): `[đã ẩn: <kind>]`. The kind is bounded (the longest is "số điện thoại"), so a line packed with unclosed openers
// (an imported file is not checked for marks) costs a short scan per opener, not one to the end of the line.
const REDACTION_MARK = /\[đã ẩn:[^\]\n]{0,40}\]/gu;
const ENDS_IN_WORD_CHARACTER = /[\p{L}\p{M}\p{N}]$/u;
// A question mark, then only what a speaker or the transcript writes after one: `!` or `！`, closing quotes (`"` `”` `’` `'`) and closing brackets (`)` `]` `）`), as in `Thật sao?!` or `Anh bảo "đi đâu?"` (#8849).
const ENDS_IN_QUESTION_MARK = /[?？][!！"”’')\]）]*$/u;
// The polite word that closes a Vietnamese sentence ("Anh đi đâu ạ"): dropped before the particle check, never a particle itself (#8849).
const POLITE_CLOSER = 'ạ';

function wordsOf(text: string): string[] {
  return text.normalize('NFC').toLowerCase().match(WORD) ?? [];
}

const PARTICLE_WORDS: ReadonlyArray<readonly string[]> = QUESTION_PARTICLES.map((p) => wordsOf(p));

/** Whether a transcript line is a question by the rule above. A line with no word left (empty, only marks, only a `?`) is not. */
export function isQuestion(text: string): boolean {
  const body = text.normalize('NFC').replace(REDACTION_MARK, ' ').trim();
  const words = wordsOf(body);
  if (words.length === 0) return false;
  if (ENDS_IN_QUESTION_MARK.test(body)) return true;
  // Any other closing punctuation (a full stop, an exclamation mark, an ellipsis, a comma) makes it a statement the speaker ended: only a line that stops on a word can end in a particle.
  if (!ENDS_IN_WORD_CHARACTER.test(body)) return false;
  // One trailing polite "ạ" is not part of the question ("Anh đi đâu ạ" is asked, "Dạ vâng ạ" is not), and "ạ" alone says nothing.
  const spoken = words.at(-1) === POLITE_CLOSER ? words.slice(0, -1) : words;
  return PARTICLE_WORDS.some((particle) => particle.length <= spoken.length && particle.every((word, i) => spoken[spoken.length - particle.length + i] === word));
}
