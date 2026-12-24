// SPDX-License-Identifier: AGPL-3.0-only
// A dropped or added negation in a translation (meetings translate audit, #7154): "Khách chưa đồng ý giá 2 triệu" translated as "The customer agreed to the price of 2 million"
// reads as the opposite of what was said. This is a heuristic, run by code and never by the model, in the same family as the digit and amount checks: it counts the explicit
// negation words of the two languages the product serves (Vietnamese and English) in the source and in the translation, and says "flipped" only when the parity of the counts
// differs (one negation against none, two against one) and the side that reads as not negated has no word that negates by itself (declined, unable, từ chối, thiếu), because
// "không đồng ý" is fairly translated as "disagreed". Whenever it cannot tell it says "not flipped": a text it does not understand shows as it did before this check. It does
// not speak on a sentence with a coordinated negation ("neither ... nor", "không A, không B"), on a bound or a price ("no later than", "không quá", "no fee") or on a question tag.
// The figures of speech that are not a negation of the meaning are blanked first ("không chỉ ... mà còn", "not only", "whether or not", "không gian").
// A longer text is compared sentence by sentence when both sides hold the same number of sentences, so one paraphrase does not hide behind a flip somewhere else.
import { safeNormalize } from './mark-run-cap.ts';

const NO_LETTER_BEFORE = '(?<![\\p{L}\\p{N}_])';
const NO_LETTER_AFTER = '(?![\\p{L}\\p{N}_])';
const wordsRe = (alternatives: string, flags = 'giu'): RegExp => new RegExp(`${NO_LETTER_BEFORE}(?:${alternatives})${NO_LETTER_AFTER}`, flags);

// Phrases that carry a negation word without negating the meaning. Each is blanked (replaced by a space) before the words are counted.
const NOT_A_NEGATION: readonly RegExp[] = [
  // Vietnamese: "not only ... but also", "whether or not", space, air, air force, aviation, for example, ceaselessly, "no problem", and "không" as the number zero.
  wordsRe('không\\s+(?:chỉ|những|riêng|phải\\s+chỉ)'),
  wordsRe('(?:hay|hoặc)\\s+không'),
  wordsRe('không\\s+(?:gian|khí|trung|quân|ngừng|ngớt|sao)'),
  wordsRe('hàng\\s+không'),
  wordsRe('chẳng\\s+hạn'),
  wordsRe('không\\s+(?:trăm|nghìn|ngàn|chục|phẩy|giờ|độ|tuổi)'),
  wordsRe('số\\s+không'),
  // English: the same figures of speech, "yes or no", "with or without", and "no" as an abbreviation of "number".
  wordsRe('not\\s+(?:only|just|merely|simply|to\\s+mention)'),
  wordsRe('(?:whether\\s+)?or\\s+not?'),
  wordsRe('with\\s+or\\s+without'),
  new RegExp(`${NO_LETTER_BEFORE}no\\.?\\s*\\d`, 'giu'),
];

// A bound or a price, said in the two languages with a negation word that the other language says without one ("no later than Friday" as "trước thứ Sáu", "không mất phí" as
// "free"): the check does not speak on a sentence that holds one.
const SOFT: RegExp = wordsRe(
  [
    'no\\s+(?:later|more|less|fewer|earlier|sooner|greater|higher|lower)\\s+than|not\\s+(?:later|more|less)\\s+than|no[-\\s](?:show|shows|cost|charge|fee)',
    'không\\s+(?:quá|dưới|trên|ít\\s+hơn|nhiều\\s+hơn|muộn|chậm|sớm|tốn|mất|tính|thu)',
  ].join('|'),
  'iu',
);

const VI_NEGATION = wordsRe('không|chưa|chẳng|đừng|chớ|đâu\\s+có');
// "nor" is not counted: "neither A nor B" and "not A, nor B" are one negation each. "no" is skipped in a text that is Vietnamese, where it is a plain word ("ăn no").
const EN_NEGATION = wordsRe('not|no|never|cannot|without|nothing|nobody|nowhere|none|neither|[a-z]+n\'t');
const EN_NEGATION_NO_NO = wordsRe('not|never|cannot|without|nothing|nobody|nowhere|none|neither|[a-z]+n\'t');

// A word that negates by itself: the side without an explicit negation word may be a fair translation when it holds one of these ("không đồng ý" as "disagreed", "chưa duyệt"
// as "awaiting approval", "không bắt buộc" as "optional"). A word that turns up in any sentence for another reason ("still", "later", "yet", "hold") is left out on purpose, so
// it cannot hide a flip.
const EN_IMPLICIT = wordsRe(
  [
    'unable|unwilling|unlikely|impossible|unavailable|incomplete|unpaid|unsigned|unapproved|unconfirmed|unchanged|unresolved|unclear|uncertain|unsettled|unacceptable',
    'unfulfilled|unanswered|unfinished|undone|unsure|undecided|uncommitted|unneeded|unnecessary|invalid|inactive|incorrect|inaccurate|insufficient|inability',
    'non-?[a-z]+|disagree[a-z]*|disapprov[a-z]*|dislik[a-z]*|disallow[a-z]*|disabl[a-z]*|discontinu[a-z]*|disqualif[a-z]*|dismiss[a-z]*|disput[a-z]*|disclaim[a-z]*',
    'fail[a-z]*|declin[a-z]*|refus[a-z]*|reject[a-z]*|den(?:y|ies|ied|ial)|lack[a-z]*|absen[a-z]*|miss(?:ing|ed|es)?|cancel[a-z]*|hardly|barely|rarely|seldom|zero|nil',
    'lost|lose|loses|losing|stopp?[a-z]*|halt[a-z]*|postpon[a-z]*|withdr[a-z]*|exclud[a-z]*|unless|oppos[a-z]*|doubt[a-z]*|object[a-z]*|turn(?:ed|s)?\\s+down',
    'avoid[a-z]*|prevent[a-z]*|prohibit[a-z]*|forbid[a-z]*|forbad[a-z]*|waiv[a-z]*|exempt[a-z]*|expir[a-z]*|overdue|empty|free|optional|same|draft|to[-\\s]?do|stable|constant',
    'pending|outstanding|awaiting|waiting|remain[a-z]*|skip[a-z]*|ignor[a-z]*|paus[a-z]*|defer[a-z]*|out\\s+of|paid\\s+in\\s+full|at\\s+most|rather\\s+than|instead|other\\s+than|welcome',
  ].join('|'),
  'iu',
);
const VI_IMPLICIT = wordsRe(
  [
    'từ\\s+chối|chối|bác\\s+bỏ|bác|hủy|huỷ|hoãn|dừng|ngừng|thiếu|vắng|hết|thất\\s+bại|trượt|bỏ|tránh|cấm|ngăn|phản\\s+đối|phủ\\s+nhận|nghi\\s+ngờ',
    'bất\\s+(?:khả|hợp|đồng|lợi|thành)|vô\\s+(?:hiệu|giá\\s+trị|nghĩa)|phi\\s+\\p{L}+|ngoại\\s+trừ|miễn|thay\\s+vì|quá\\s+hạn|rỗng|trống|loại\\s+trừ|từ\\s+bỏ|đợi|chờ|để\\s+sau|như\\s+cũ|giữ\\s+nguyên|còn\\s+(?:mở|treo|tồn|thiếu)|treo|tồn\\s+đọng',
  ].join('|'),
  'iu',
);

// A tag that asks ("Anh đã gửi chưa?", "Khách đồng ý không?", "hỏi có giảm giá không"): the last "không" or "chưa" of the sentence is the question, not a negation.
const QUESTION_LEAD = wordsRe('có|đã|được|phải|đúng|ổn|xong|cần|muốn', 'iu');
const WHY = wordsRe('sao|tại\\s+sao|vì\\s+sao', 'iu');
const QUESTION_TAIL = /(?<![\p{L}\p{N}_])(không|chưa)(?:\s+(?:anh|chị|em|ạ|nhé|nhỉ|vậy|à|hả|ông|bà|bạn))?\s*\?*$/iu;
// Two or more negation words in one sentence that are joined, not stacked: "không A, không B", "không A cũng không B", "neither A nor B".
const JOINED = /[,;]|(?<![\p{L}\p{N}_])(?:nor|or|and|but|cũng|và|hay|hoặc|nhưng)(?![\p{L}\p{N}_])/iu;

const normalize = (text: string): string => safeNormalize(text, 'NFC').replace(/[‘’ʼ]/g, "'").toLowerCase();

function blank(text: string): string {
  let out = text;
  for (const phrase of NOT_A_NEGATION) out = out.replace(phrase, ' ');
  return out;
}

// Whether a text is mostly Vietnamese, by the letters only Vietnamese writes (a name such as "Nguyễn" in an English sentence does not make it so).
const VI_LETTERS = /[ăâđêôơưàáạảãằắặẳẵầấậẩẫèéẹẻẽềếệểễìíịỉĩòóọỏõồốộổỗờớợởỡùúụủũừứựửữỳýỵỷỹ]/giu;
function mostlyVietnamese(text: string): boolean {
  const words = text.split(/\s+/u).filter((w) => w !== '');
  if (words.length === 0) return false;
  const marked = words.filter((word) => (word.match(VI_LETTERS) ?? []).length > 0).length;
  return marked / words.length >= 0.25;
}

// The sentence without the tag of a question, when it ends with one.
function withoutQuestionTag(text: string): string {
  const tail = QUESTION_TAIL.exec(text);
  if (tail === null) return text;
  const before = text.slice(0, tail.index);
  if (!/\p{L}/u.test(before)) return text;
  const asks = text.trimEnd().endsWith('?');
  if ((asks && !WHY.test(before)) || QUESTION_LEAD.test(before)) return `${before.trimEnd()}?`;
  return text;
}

interface Side {
  count: number;
  joined: boolean;
}

function readSide(sentence: string): Side {
  const trimmed = blank(sentence).trim();
  const vi = mostlyVietnamese(trimmed);
  const text = withoutQuestionTag(trimmed);
  const viCount = (text.match(VI_NEGATION) ?? []).length;
  const enCount = (text.match(vi ? EN_NEGATION_NO_NO : EN_NEGATION) ?? []).length;
  const count = viCount + enCount;
  return { count, joined: count >= 2 && JOINED.test(text) };
}

const negatesByItself = (sentence: string): boolean => EN_IMPLICIT.test(sentence) || VI_IMPLICIT.test(sentence);

// One pair of sentences: true only when the parities differ, neither side is a bound, a price or a joined list of negations, and the side that reads as not negated holds no word
// that negates by itself.
function pairFlipped(source: string, target: string): boolean {
  const written = normalize(source);
  const translated = normalize(target);
  const from = readSide(written);
  const into = readSide(translated);
  if (from.count % 2 === into.count % 2) return false;
  if (from.joined || into.joined) return false;
  if (SOFT.test(written) || SOFT.test(translated)) return false;
  return !negatesByItself(from.count % 2 === 0 ? written : translated);
}

const sentencesOf = (text: string): string[] =>
  text
    .split(/(?<=[.!?。])\s+|\n+/u)
    .map((part) => part.trim())
    .filter((part) => part !== '');

/**
 * Whether the translation turns the source's negation around (one marker in the source and none in the translation, or the other way, by parity; "không thể không" is two and
 * stands for none). A heuristic for vi and en: it never says "flipped" when it cannot tell, and the callers refuse the segment on true.
 */
export function negationFlipped(source: string, translation: string): boolean {
  const from = sentencesOf(source);
  const into = sentencesOf(translation);
  if (from.length === into.length) return from.some((sentence, index) => pairFlipped(sentence, into[index] ?? ''));
  // The sentences do not line up (a split or a merge): a short text is compared whole, a longer one is not compared at all.
  if (from.length <= 3 && into.length <= 3) return pairFlipped(source, translation);
  return false;
}

// The words of a text that say what it is about: letters and digits, at least two characters, without the negation words themselves and without the small words that every sentence has.
const NEGATION_WORDS = new Set(['không', 'chưa', 'chẳng', 'đừng', 'chớ', 'not', 'no', 'never', 'cannot', 'without', 'none', 'nothing', 'nobody']);
const VI_SMALL = ['và', 'với', 'của', 'cho', 'thì', 'là', 'về', 'các', 'những', 'một', 'mà', 'nhưng', 'này', 'đó', 'ấy', 'khi', 'nên', 'cũng', 'đã', 'sẽ', 'đang', 'rồi', 'bên', 'em', 'anh', 'chị', 'mình', 'tôi', 'ta'];
const EN_SMALL = ['the', 'an', 'of', 'to', 'for', 'with', 'and', 'in', 'on', 'at', 'is', 'are', 'was', 'were', 'be', 'been', 'it', 'we', 'they', 'you', 'this', 'that', 'by', 'as', 'from', 'but', 'have', 'has', 'had'];
const SMALL_WORDS = new Set([...VI_SMALL, ...EN_SMALL]);
const contentWords = (text: string): Set<string> => new Set((normalize(text).match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter((word) => !NEGATION_WORDS.has(word) && !SMALL_WORDS.has(word)));
// Every word of a clause but the negations, small words included: breaks a tie between two lines whose content words are the same.
const everyWord = (text: string): Set<string> => new Set((normalize(text).match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter((word) => !NEGATION_WORDS.has(word)));
// A clause ends at a sentence mark (the mark stays: a "?" tells a question tag), a comma, a line break, or where a conjunction or "without" opens another clause ("... cho khách mà không cần hợp đồng").
// A linear scan, with no pattern that can backtrack on a run of white space: the text is a model's or a speaker's.
const CLAUSE_MARKS = '.!?。;:';
const CONJUNCTIONS = new Set(['mà', 'nhưng', 'but', 'while']);
const isSpace = (ch: string): boolean => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
function clausesOf(text: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string;
    const next = i + 1 < text.length ? (text[i + 1] as string) : ' ';
    if (ch === '\n') {
      pieces.push(text.slice(start, i));
      start = i + 1;
    } else if (CLAUSE_MARKS.includes(ch) && isSpace(next)) {
      pieces.push(text.slice(start, i + 1));
      start = i + 1;
    } else if (ch === ',' && isSpace(next)) {
      pieces.push(text.slice(start, i));
      start = i + 1;
    }
  }
  pieces.push(text.slice(start));
  const clauses: string[] = [];
  for (const piece of pieces) {
    let words: string[] = [];
    for (const word of piece.split(/\s+/u)) {
      if (word === '') continue;
      const lower = word.toLowerCase();
      if (CONJUNCTIONS.has(lower)) {
        if (words.length > 0) clauses.push(words.join(' '));
        words = [];
        continue;
      }
      if (lower === 'without' && words.length > 0) {
        clauses.push(words.join(' '));
        words = [];
      }
      words.push(word);
    }
    if (words.length > 0) clauses.push(words.join(' '));
  }
  return clauses;
}
// A clause the line may be compared with: not a run-on (a long unpunctuated stretch of speech cannot be aligned with one line), and the line must be mostly made of its words.
const MAX_CLAUSE_WORDS = 25;
const MIN_SHARE = 0.6;
const matches = (said: ReadonlySet<string>, words: ReadonlySet<string>, need: number): boolean => {
  if (words.size > MAX_CLAUSE_WORDS) return false;
  let shared = 0;
  for (const word of words) if (said.has(word)) shared += 1;
  return shared >= need && shared / said.size >= MIN_SHARE;
};

function sharedWords(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared;
}

/** The clauses of another line of the same minutes, parsed once: a caller that checks many lines against many rivals passes these, not the text. */
export interface RivalClauses {
  clauses: ReadonlyArray<{ words: ReadonlySet<string>; every: ReadonlySet<string> }>;
}

export function rivalClausesOf(text: string): RivalClauses {
  return { clauses: clausesOf(text).map((clause) => ({ words: contentWords(clause), every: everyWord(clause) })) };
}

/**
 * Whether a line that rests on ONE cited text (a typed note line, a published decision or item: #7181) turns the negation of what it says around. The cited text holds several clauses, and a
 * line may rightly keep only one of them ("Gửi báo giá cho khách" from "Lan gửi báo giá cho khách, chưa cần hợp đồng"), so each clause of the line is compared with the clause of the cited text that
 * shares the most words with it, and with nothing when no clause shares at least two (the check says "not flipped" when it cannot tell). The same rules as negationFlipped then apply to the pair.
 * `rivals` are other lines of the same minutes that say something close ("Gửi báo giá cho khách An" beside "Không gửi báo giá cho khách Bình"): a clause of the line that a rival shares more words with is
 * the rival's clause and is left to it, unless the clause holds a word of this line's own that the rival lacks ("An" in "Không gửi báo giá cho khách An và khách Bình": the clause is about this line too).
 */
export function negationFlippedAgainst(cited: string, line: string, rivals: ReadonlyArray<string | RivalClauses> = [], turned?: (source: string, line: string) => boolean): boolean {
  const sources = clausesOf(cited).map((clause) => ({ clause, words: contentWords(clause), every: everyWord(clause) }));
  const rivalSources = rivals.flatMap((rival) => (typeof rival === 'string' ? rivalClausesOf(rival) : rival).clauses);
  for (const part of clausesOf(line)) {
    const said = contentWords(part);
    if (said.size < 2) continue;
    const saidEvery = everyWord(part);
    let best: string | null = null;
    let bestShared = 0;
    let bestEvery: ReadonlySet<string> = new Set();
    for (const source of sources) {
      if (source.words.size > MAX_CLAUSE_WORDS) continue;
      const shared = sharedWords(source.words, said);
      if (shared > bestShared) {
        best = source.clause;
        bestShared = shared;
        bestEvery = source.every;
      }
    }
    // A clause that a rival (another line of the same minutes) shares more words with is the rival's clause, not this one's. A tie on content words (a name the word lists drop, "An", makes two decisions
    // tie) goes to the line that shares more of all the clause's words, negations aside. A clause that holds a word of this line that the rival lacks is not ceded.
    const bestEveryShared = sharedWords(bestEvery, saidEvery);
    const ownWords = [...bestEvery].filter((word) => saidEvery.has(word));
    const rivalHolds =
      best !== null &&
      rivalSources.some((rival) => {
        if (rival.words.size > MAX_CLAUSE_WORDS) return false;
        if (ownWords.some((word) => !rival.every.has(word))) return false;
        const shared = sharedWords(rival.words, said);
        return shared > bestShared || (shared === bestShared && sharedWords(rival.every, saidEvery) > bestEveryShared);
      });
    if (rivalHolds) continue;
    if (best !== null && bestShared >= 2 && bestShared / said.size >= MIN_SHARE && (pairFlipped(best, part) || (turned?.(best, part) ?? false))) return true;
  }
  return false;
}

/**
 * The same eyes for a line that rests on no one cited text (a summary sentence, a decision, #7179): one source (the transcript) against many sentences. Built once per source; a clause of the line is
 * flagged only when the source has clauses that say what it says (at least two content words in common, three when the clause has that many) and EVERY one of them turns its negation around: a transcript
 * that says "chưa chốt" early and "chốt rồi" later supports "đã chốt", so a line is refused only when nothing in the source supports its polarity. Silent when no clause matches.
 */
export function negationGuard(source: string): (line: string) => boolean {
  const clauses = clausesOf(source).map((clause) => ({ clause, words: contentWords(clause) }));
  return (line) => {
    for (const part of clausesOf(line)) {
      const said = contentWords(part);
      const need = Math.min(3, said.size);
      if (need < 2) continue;
      const matching = clauses.filter((c) => matches(said, c.words, need));
      if (matching.length > 0 && matching.every((c) => pairFlipped(c.clause, part))) return true;
    }
    return false;
  };
}
