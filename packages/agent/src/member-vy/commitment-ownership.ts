// SPDX-License-Identifier: AGPL-3.0-only
// A commitment is something the cited speaker said THEY will do (#7384). The model is asked for that in the prompt only, so these checks read the line the commitment rests on: a refusal ("Em sẽ không gửi báo giá"),
// a question ("Anh gửi báo giá chưa?"), a condition ("Nếu khách đồng ý thì em gửi") or someone else's task ("Nam gửi báo giá nhé", said by Lan) must not come back as "Lan will send the quote". A heuristic for
// Vietnamese and English, run by code, that speaks only when it can tell: it errs towards keeping a line. The parts of the cited line that say what the commitment says (they share a content word with it) are the
// support, and a commitment is dropped only when EVERY part of the support reads as a refusal, a question, a condition the text does not state, or another speaker's task. So "chưa gửi, mai em gửi" keeps "Gửi báo giá".
// A refusal is a word that refuses ("không", "won't", "never"), not "chưa" or "haven't" (not yet), and not "không quên" or "won't forget" (a promise). A question with a first person word ("Em gửi chiều nay nhé?")
// is the speaker's offer, not a question to someone. Another speaker's task is a sentence that starts with that speaker's name (not called as "Nam," or "Nam ơi") and holds no first person word.
// Limits: a shared word is a loose match; a condition said after the promise ("Em gửi báo giá, nếu khách đồng ý.") and a spoken question with no question mark are not seen.
import { negationFlipped } from '../translation-negation.ts';

const normalize = (text: string): string => text.normalize('NFC').replace(/[‘’ʼ]/g, "'").toLowerCase();
const BEFORE = '(?<![\\p{L}\\p{N}_])';
const AFTER = '(?![\\p{L}\\p{N}_])';

// Words that every sentence has, that name the speaker, or that negate: they never make a part of the line "about" the commitment.
const SMALL = new Set([
  'và', 'với', 'của', 'cho', 'thì', 'là', 'về', 'các', 'những', 'một', 'mà', 'nhưng', 'này', 'đó', 'ấy', 'khi', 'nên', 'cũng', 'đã', 'sẽ', 'đang', 'rồi', 'bên', 'nhé', 'nha', 'ạ', 'ơi', 'à', 'ừ', 'dạ', 'vâng',
  'em', 'anh', 'chị', 'tôi', 'mình', 'tớ', 'tui', 'ta', 'ông', 'bà', 'cô', 'chú', 'bác', 'bạn', 'ok',
  'không', 'chưa', 'chẳng', 'đừng', 'chớ', 'nếu', 'trước', 'sau',
  'the', 'and', 'for', 'with', 'will', 'that', 'this', 'not', 'but', 'have', 'has', 'you', 'are', 'was', 'its', 'our', 'can', 'please', 'to', 'of', 'in', 'on', 'at', 'is', 'it', 'we', 'my', 'me', 'be', 'do', 'an',
  'as', 'if', 'or', 'no', 'so', 'up', 'll', 'ill', 'okay',
]);
const contentWords = (text: string): Set<string> => new Set((normalize(text).match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter((word) => !SMALL.has(word)));
const shares = (said: ReadonlySet<string>, part: string): number => {
  let count = 0;
  for (const word of contentWords(part)) if (said.has(word)) count += 1;
  return count;
};

// A sentence ends at . ! ? or a line break. A branch of a sentence ends where "nhưng", "but" or "còn" turns to another thing; a clause ends at a comma, ";" or ":". Plain patterns, no nested repeat.
const sentencesOf = (text: string): string[] =>
  text
    .split(/(?<=[.!?。])\s+|\n+/u)
    .map((part) => part.trim())
    .filter((part) => part !== '');
const BRANCH_SPLIT = new RegExp(`${BEFORE}(?:nhưng|but|còn)${AFTER}`, 'iu');
const branchesOf = (sentence: string): string[] =>
  sentence
    .split(BRANCH_SPLIT)
    .map((part) => part.trim())
    .filter((part) => /[\p{L}\p{N}]/u.test(part));
const clausesIn = (text: string): string[] =>
  text
    .split(/[,;:]\s/u)
    .map((part) => part.trim())
    .filter((part) => /[\p{L}\p{N}]/u.test(part));

const REFUSAL = new RegExp(`${BEFORE}(?:không|đừng|chẳng|chớ|won't|wouldn't|will\\s+not|not\\s+going\\s+to|never|cannot|can't|don't|do\\s+not|refuse[sd]?)${AFTER}`, 'iu');
// A negation that is the promise itself: "không quên gửi", "won't forget to send".
const PROMISE_NEGATION = new RegExp(`${BEFORE}(?:quên|bỏ\\s+sót|forget\\p{L}*|miss\\p{L}*|fail\\p{L}*)`, 'iu');
const ANY_NEGATION = new RegExp(`${BEFORE}(?:không|chưa|chẳng|đừng|chớ|not|no|never|cannot|without|nothing)${AFTER}|n't${AFTER}`, 'iu');
const CONDITION = new RegExp(`${BEFORE}(?:nếu|giả\\s+sử|nhỡ|hễ|miễn\\s+là|if|unless|in\\s+case|provided\\s+that|as\\s+long\\s+as)${AFTER}`, 'iu');
// Words by which a speaker names themselves: a sentence that holds one is the speaker's own, whoever else it names.
const FIRST_PERSON = new RegExp(`${BEFORE}(?:em|tôi|mình|tớ|tui|tao|chúng\\s+(?:tôi|ta|mình)|bên\\s+em|i|i'll|i'm|i've|i'd|we|we'll|we're|me|my|our|let\\s+me|myself)${AFTER}`, 'iu');
const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A word that is also a pronoun, a title or a common word is never taken from the end of a label as a name.
const NOT_A_NAME = new Set(['anh', 'chị', 'em', 'ông', 'bà', 'cô', 'chú', 'bác', 'con', 'mai', 'bạn']);
// The names by which another speaker is called in a sentence: the whole label, and its last word when the label is all capitalized words ("Minh Anh" is also "Anh" unless that is a pronoun).
function namesOf(label: string): string[] {
  const whole = label.normalize('NFC').replace(/\s+/g, ' ').trim();
  const words = whole.split(' ');
  const names = [whole];
  const last = words[words.length - 1] ?? '';
  if (words.length > 1 && words.every((word) => /^\p{Lu}/u.test(word)) && /^\p{L}{2,}$/u.test(last) && !NOT_A_NAME.has(last.toLowerCase())) names.push(last);
  return names.filter((name) => name.length >= 2);
}

const refusalIn = (part: string): boolean => REFUSAL.test(part) && !PROMISE_NEGATION.test(part);

// A sentence that starts with a condition (or whose clause that shares words with the text holds one) is conditional; one whose condition comes after the promise in a clause that says something else is not.
function conditionalBranch(branch: string, said: ReadonlySet<string>): boolean {
  const clauses = clausesIn(branch);
  if (clauses.length === 0 || !CONDITION.test(branch)) return false;
  const first = clauses[0] ?? '';
  if (CONDITION.test(first) && new RegExp(`^\\s*${CONDITION.source}`, 'iu').test(first)) return true;
  return clauses.some((clause) => CONDITION.test(clause) && shares(said, clause) > 0);
}

/**
 * Whether a commitment is not what its cited speaker said they will do. `cited` is what that speaker said at the cited second, `text` the proposed commitment, `own` the speaker's label and `others` the
 * labels of the other speakers of the transcript. True removes the line; false when it cannot tell.
 */
export function commitmentNotTheirs(cited: string, text: string, own: string, others: readonly string[]): boolean {
  const said = contentWords(text);
  if (said.size === 0) return false;
  const line = cited.normalize('NFC');
  const proposed = text.normalize('NFC');
  const sentences = sentencesOf(line).filter((sentence) => shares(said, sentence) > 0);
  if (sentences.length === 0) return false;
  // A refusal said, or the reverse (the text refuses what was promised): every clause that says it reads against the text.
  const clauses = sentences.flatMap((sentence) => branchesOf(sentence)).flatMap(clausesIn).filter((clause) => shares(said, clause) > 0);
  const textNegated = ANY_NEGATION.test(normalize(proposed));
  if (clauses.length > 0 && clauses.every((clause) => negationFlipped(clause, proposed) && (refusalIn(normalize(clause)) || textNegated))) return true;
  // A question: every sentence that says it ends with a question mark and holds no word by which the speaker names themselves ("Em gửi chiều nay nhé?" is an offer).
  if (sentences.every((sentence) => sentence.endsWith('?') && !FIRST_PERSON.test(normalize(sentence)))) return true;
  // A condition the text does not state: every branch that says it is conditional.
  if (!CONDITION.test(normalize(proposed))) {
    const branches = sentences.flatMap((sentence) => branchesOf(sentence)).filter((branch) => shares(said, branch) > 0);
    if (branches.length > 0 && branches.every((branch) => conditionalBranch(normalize(branch), said))) return true;
  }
  // Another speaker's task: every sentence starts with another speaker's name (not as the one spoken to) and holds no word by which the speaker names themselves.
  const mine = new Set(namesOf(own).map((name) => name.toLowerCase()));
  const theirs = others.flatMap(namesOf).filter((name) => !mine.has(name.toLowerCase()));
  if (theirs.length === 0) return false;
  // A short one-word name ("An", "Nam") must be written with a capital: "an toàn" and "Việt Nam" are not a speaker.
  const startsWithOther = (sentence: string): boolean =>
    theirs.some((name) => {
      const found = new RegExp(`^\\s*(?:(?:anh|chị|bạn|ông|bà|cô|chú|bác|mr|ms|mrs)\\.?\\s+)?(${escapeRe(name)})${AFTER}(?!\\s*(?:,|ơi))`, 'iu').exec(sentence);
      if (found === null) return false;
      const shortWord = !name.includes(' ') && name.length <= 5;
      return !shortWord || /^\p{Lu}/u.test(found[1] ?? '');
    });
  return sentences.every((sentence) => startsWithOther(sentence) && !FIRST_PERSON.test(normalize(sentence)));
}
