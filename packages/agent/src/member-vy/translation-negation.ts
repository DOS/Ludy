// SPDX-License-Identifier: AGPL-3.0-only
// A dropped or added negation in a translation (meetings translate audit, #7154): "Khách chưa đồng ý giá 2 triệu" translated as "The customer agreed to the price of 2 million"
// reads as the opposite of what was said. This is a heuristic, run by code and never by the model, in the same family as the digit and amount checks: it counts the explicit
// negation words of the two languages the product serves (Vietnamese and English) in the source and in the translation, and says "flipped" only when the parity of the counts
// differs (one negation against none, two against one) and the side that reads as not negated has no word that negates by itself (declined, unable, từ chối, thiếu), because
// "không đồng ý" is fairly translated as "disagreed". Whenever it cannot tell it says "not flipped": a text it does not understand shows as it did before this check. The
// parts of speech that are not a negation of the meaning are blanked first ("không chỉ ... mà còn", "not only", "whether or not", a question tag, "no later than", "không gian").
// A longer text is compared sentence by sentence when both sides hold the same number of sentences, so one paraphrase does not hide behind a flip somewhere else.

const NO_LETTER_BEFORE = '(?<![\\p{L}\\p{N}_])';
const NO_LETTER_AFTER = '(?![\\p{L}\\p{N}_])';
const wordsRe = (alternatives: string, flags = 'giu'): RegExp => new RegExp(`${NO_LETTER_BEFORE}(?:${alternatives})${NO_LETTER_AFTER}`, flags);

// Phrases that carry a negation word without negating the meaning. Each is blanked (replaced by a space) before the words are counted.
const NOT_A_NEGATION: readonly RegExp[] = [
  // Vietnamese: "not only ... but also", "whether or not", space, air, air force, aviation, for example, ceaselessly, and "không" as the number zero.
  wordsRe('không\\s+(?:chỉ|những|riêng|phải\\s+chỉ)'),
  wordsRe('(?:hay|hoặc)\\s+không'),
  wordsRe('không\\s+(?:gian|khí|trung|quân|ngừng|ngớt)'),
  wordsRe('hàng\\s+không'),
  wordsRe('chẳng\\s+hạn'),
  wordsRe('không\\s+(?:trăm|nghìn|ngàn|chục|phẩy|giờ|độ|tuổi)'),
  wordsRe('số\\s+không'),
  wordsRe('không\\s+sao'),
  // English: the same figures of speech, and "no" as an abbreviation of "number", "no later than" and the like, and "no-show".
  wordsRe('not\\s+(?:only|just|merely|simply|to\\s+mention)'),
  wordsRe('(?:whether\\s+)?or\\s+not'),
  wordsRe('no\\s+(?:later|more|less|fewer|earlier|sooner|greater|higher|lower)\\s+than'),
  wordsRe('no[-\\s](?:show|shows|cost|charge|fee)'),
  new RegExp(`${NO_LETTER_BEFORE}no\\.?\\s*\\d`, 'giu'),
];

const VI_NEGATION = wordsRe('không|chưa|chẳng|đừng|chớ|đâu\\s+có');
// "nor" is not counted: "neither A nor B" and "not A, nor B" are one negation each. "no" is skipped in a text that is Vietnamese, where it is a plain word ("ăn no").
const EN_NEGATION = wordsRe('not|no|never|cannot|without|nothing|nobody|nowhere|none|neither|[a-z]+n\'t');
const EN_NEGATION_NO_NO = wordsRe('not|never|cannot|without|nothing|nobody|nowhere|none|neither|[a-z]+n\'t');

// A word that negates by itself: the side without an explicit negation word may be a fair translation when it holds one of these ("không đồng ý" as "disagreed", "unable" as
// "không thể"). Broad on purpose: a miss here only means the check does not speak.
const EN_IMPLICIT = wordsRe(
  [
    'unable|unwilling|unlikely|impossible|unavailable|incomplete|unpaid|unsigned|unapproved|unconfirmed|unchanged|unresolved|unclear|uncertain|unsettled|unacceptable',
    'unfulfilled|unanswered|unfinished|undone|unsure|unagreed|undecided|uncommitted|invalid|inactive|incorrect|inaccurate|insufficient|inability',
    'non-?[a-z]+|disagree[a-z]*|disapprov[a-z]*|dislik[a-z]*|disallow[a-z]*|disabl[a-z]*|discontinu[a-z]*|disqualif[a-z]*|dismiss[a-z]*|disput[a-z]*|disclaim[a-z]*',
    'fail[a-z]*|declin[a-z]*|refus[a-z]*|reject[a-z]*|den(?:y|ies|ied|ial)|lack[a-z]*|absen[a-z]*|miss(?:ing|ed|es)?|cancel[a-z]*|hardly|barely|rarely|seldom|zero|nil',
    'lost|lose|loses|losing|stopp?[a-z]*|halt[a-z]*|drop[a-z]*|delay[a-z]*|postpon[a-z]*|withdr[a-z]*|exclud[a-z]*|unless|except[a-z]*|against|oppos[a-z]*|doubt[a-z]*',
    'avoid[a-z]*|prevent[a-z]*|prohibit[a-z]*|forbid[a-z]*|forbad[a-z]*|ban|bans|banned|block[a-z]*|waiv[a-z]*|exempt[a-z]*|expir[a-z]*|overdue|late|short|empty|free',
    'object[a-z]*|turn(?:ed|s)?\\s+down|pending|outstanding|yet|still|remain[a-z]*|skip[a-z]*|ignor[a-z]*|hold|held|paus[a-z]*|wait[a-z]*|defer[a-z]*|later',
  ].join('|'),
  'iu',
);
const VI_IMPLICIT = wordsRe(
  [
    'từ\\s+chối|chối|bác\\s+bỏ|bác|hủy|huỷ|hoãn|dừng|ngừng|thiếu|vắng|hết|thất\\s+bại|trượt|bỏ|tránh|cấm|ngăn|phản\\s+đối|phủ\\s+nhận|nghi\\s+ngờ',
    'bất\\s*\\p{L}+|vô\\s+\\p{L}+|phi\\s+\\p{L}+|mất|trừ|ngoại\\s+trừ|miễn|thay\\s+vì|khó|chậm|trễ|quá\\s+hạn|rỗng|trống|thôi|khỏi|loại\\s+trừ|từ\\s+bỏ',
    'tạm|đợi|chờ|vẫn|để\\s+sau',
  ].join('|'),
  'iu',
);

// A tag that asks ("Anh đã gửi chưa?", "Có đúng không?"): the last "không" or "chưa" before the question mark is the question, not a negation.
const QUESTION_LEAD = wordsRe('có|đã|được|phải|là|đúng|ổn|xong|rồi', 'iu');
const QUESTION_TAIL = /(không|chưa)\s*\?+\s*$/iu;

const normalize = (text: string): string => text.normalize('NFC').replace(/[‘’ʼ]/g, "'").toLowerCase();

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

function countExplicit(sentence: string): number {
  let text = blank(sentence).trim();
  const vi = mostlyVietnamese(text);
  let dropTag = false;
  if (QUESTION_TAIL.test(text) && QUESTION_LEAD.test(text.replace(QUESTION_TAIL, ''))) dropTag = true;
  if (dropTag) text = text.replace(QUESTION_TAIL, '?');
  const viCount = (text.match(VI_NEGATION) ?? []).length;
  const enCount = (text.match(vi ? EN_NEGATION_NO_NO : EN_NEGATION) ?? []).length;
  return viCount + enCount;
}

const negatesByItself = (sentence: string): boolean => EN_IMPLICIT.test(sentence) || VI_IMPLICIT.test(sentence);

// One pair of sentences: true only when the parities differ and the side that reads as not negated holds no word that negates by itself.
function pairFlipped(source: string, target: string): boolean {
  const from = countExplicit(normalize(source));
  const into = countExplicit(normalize(target));
  if (from % 2 === into % 2) return false;
  const plain = from % 2 === 0 ? normalize(source) : normalize(target);
  return !negatesByItself(plain);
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
