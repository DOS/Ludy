// SPDX-License-Identifier: AGPL-3.0-only
// A commitment is something the cited speaker said THEY will do (#7384). The model is asked for that in the prompt only, so these checks read the line the commitment rests on: a refusal ("Em sẽ không gửi báo giá"),
// a question ("Anh gửi báo giá chưa?"), a condition ("Nếu khách đồng ý thì em gửi") or someone else's task ("Nam gửi báo giá nhé", said by Lan) must not come back as "Lan will send the quote". A heuristic for
// Vietnamese and English, run by code: it speaks only when it can tell. The units of the cited line that say what the commitment says (they share a content word with it) are the support; a commitment is dropped
// only when EVERY unit of support reads as a refusal, a question, a condition the text does not state, or another speaker's task, so "chưa gửi cho khách A, mai em gửi" keeps "Gửi báo giá cho khách A".
// Limits: a shared word is a loose match (one repeated verb counts), a first person word is not looked for in a sentence that names nobody else, and a spoken question with no question mark is not seen.
import { negationFlipped } from '../translation-negation.ts';

const normalize = (text: string): string => text.normalize('NFC').toLowerCase();
const NO_LETTER_BEFORE = '(?<![\\p{L}\\p{N}_])';
const NO_LETTER_AFTER = '(?![\\p{L}\\p{N}_])';

// Words that every sentence has or that negate: they never make a unit "about" the commitment.
const SMALL = new Set([
  'và', 'với', 'của', 'cho', 'thì', 'là', 'về', 'các', 'những', 'một', 'mà', 'nhưng', 'này', 'đó', 'ấy', 'khi', 'nên', 'cũng', 'đã', 'sẽ', 'đang', 'rồi', 'bên', 'nhé', 'nha', 'ạ', 'ơi',
  'không', 'chưa', 'chẳng', 'đừng', 'chớ', 'nếu', 'trước', 'sau', 'the', 'and', 'for', 'with', 'will', 'that', 'this', 'not', 'but', 'have', 'has', 'you', 'are', 'was', 'its', 'our', 'can', 'please',
]);
const contentWords = (text: string): Set<string> => new Set((normalize(text).match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((word) => !SMALL.has(word)));
const shares = (said: ReadonlySet<string>, unit: string): boolean => {
  for (const word of contentWords(unit)) if (said.has(word)) return true;
  return false;
};

// A sentence ends at . ! ? or a line break; a clause also ends at a comma, ";" or ":" and where "nhưng", "but" or "còn" opens another one. Both are cut by plain patterns with no nested repeat.
const sentencesOf = (text: string): string[] =>
  text
    .split(/(?<=[.!?。])\s+|\n+/u)
    .map((part) => part.trim())
    .filter((part) => part !== '');
const clausesOf = (text: string): string[] =>
  sentencesOf(text)
    .flatMap((sentence) => sentence.split(new RegExp(`[,;:]\\s|${NO_LETTER_BEFORE}(?:nhưng|but|còn)${NO_LETTER_AFTER}`, 'iu')))
    .map((part) => part.trim())
    .filter((part) => /[\p{L}\p{N}]/u.test(part));

const CONDITION = new RegExp(`${NO_LETTER_BEFORE}(?:nếu|giả\\s+sử|nhỡ|hễ|miễn\\s+là|if|unless|in\\s+case|provided\\s+that|as\\s+long\\s+as)${NO_LETTER_AFTER}`, 'iu');
// Words by which a speaker names themselves: a sentence that holds one is the speaker's own, whoever else it names.
const FIRST_PERSON = new RegExp(`${NO_LETTER_BEFORE}(?:em|tôi|mình|tớ|tui|tao|chúng\\s+(?:tôi|ta|mình)|bên\\s+em|i|i'll|i'm|i've|i'd|we|we'll|we're|me|my|our|let\\s+me|myself)${NO_LETTER_AFTER}`, 'iu');
const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The names by which another speaker is called in a sentence: the whole label, and its last word when that is a name-like word of two letters or more ("Giám đốc Trần" is also "Trần").
function namesOf(label: string): string[] {
  const whole = label.replace(/\s+/g, ' ').trim();
  const last = whole.split(' ').pop() ?? '';
  const names = [whole];
  if (last !== whole && /^\p{L}{2,}$/u.test(last) && !SMALL.has(last.toLowerCase())) names.push(last);
  return names.filter((name) => name.length >= 2);
}

/**
 * Whether a commitment is not what its cited speaker said they will do. `cited` is what that speaker said at the cited second, `text` the proposed commitment, `own` the speaker's label and `others` the
 * labels of the other speakers of the transcript. True removes the line; false when it cannot tell.
 */
export function commitmentNotTheirs(cited: string, text: string, own: string, others: readonly string[]): boolean {
  const said = contentWords(text);
  if (said.size === 0) return false;
  const clauses = clausesOf(cited).filter((clause) => shares(said, clause));
  // A refusal said, or the reverse (the text refuses what was promised): every clause that says it reads against the text.
  if (clauses.length > 0 && clauses.every((clause) => negationFlipped(clause, text))) return true;
  const sentences = sentencesOf(cited).filter((sentence) => shares(said, sentence));
  if (sentences.length === 0) return false;
  // A question: every sentence that says it ends with a question mark.
  if (sentences.every((sentence) => sentence.endsWith('?'))) return true;
  // A condition the text does not state.
  if (!CONDITION.test(text) && sentences.every((sentence) => CONDITION.test(sentence))) return true;
  // Another speaker's task: every sentence names another speaker (not as the one spoken to) and holds no word by which the speaker names themselves.
  const mine = new Set(namesOf(own).map((name) => name.toLowerCase()));
  const theirs = others.flatMap(namesOf).filter((name) => !mine.has(name.toLowerCase()));
  if (theirs.length === 0) return false;
  const namesOther = (sentence: string): boolean =>
    theirs.some((name) => new RegExp(`${NO_LETTER_BEFORE}${escapeRe(name)}${NO_LETTER_AFTER}(?!\\s*(?:,|ơi))`, 'iu').test(sentence));
  return sentences.every((sentence) => namesOther(sentence) && !FIRST_PERSON.test(normalize(sentence)));
}
