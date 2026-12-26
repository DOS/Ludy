// SPDX-License-Identifier: AGPL-3.0-only
// A commitment is something the cited speaker said THEY will do (#7384). The model is asked for that in the prompt only, so these checks read the line the commitment rests on: a refusal ("Em sẽ không gửi báo giá"),
// a question ("Anh gửi báo giá chưa?"), a condition ("Nếu khách đồng ý thì em gửi") or someone else's task ("Nam gửi báo giá nhé", said by Lan) must not come back as "Lan will send the quote". A heuristic for
// Vietnamese and English, run by code, that speaks only when it can tell: it errs towards keeping a line. The parts of the cited line that say what the commitment says (they share a content word with it) are the
// support, and a commitment is dropped only when EVERY part of the support reads as a refusal, a question, a condition the text does not state, or another speaker's task. So "chưa gửi, mai em gửi" keeps "Gửi báo giá".
// A refusal is a word that refuses ("không", "won't", "never"), not "chưa" or "haven't" (not yet), and not "không quên" or "won't forget" (a promise). A question with a first person word ("Em gửi chiều nay nhé?")
// is the speaker's offer, not a question to someone. Another speaker's task is a sentence that starts with that speaker's name (not called as "Nam," or "Nam ơi") and holds no first person word.
// What the speaker calls themselves is read from their own lines (#9320): "em" in the line of a speaker who says "chị sẽ", "chị nghĩ" is the person spoken to, so "Hà này, em gửi bộ mẫu nhé" said by such a speaker is Hà's task; a first
// person word that only receives ("gọi tui liền"), a request for oneself ("review dùm em"), a wish ("em muốn"), a wait ("đang chờ", "chờ ... rồi mới"), a refusal worded "khó" and a figure the line counters with another ("ba mươi ngày thì khó ...
// hai mươi ngày thôi") are not the speaker's own promise either; a question with "có ... không" or a question word is a question whoever asks it. Every one of these only adds drops.
// Limits: a shared word is a loose match; a condition said after the promise ("Em gửi báo giá, nếu khách đồng ý.") and a spoken question with no question mark are not seen.
import { negationFlipped } from '../translation-negation.ts';
import { safeNormalize } from '../mark-run-cap.ts';

const normalize = (text: string): string => safeNormalize(text, 'NFC').replace(/[‘’ʼ]/g, "'").toLowerCase();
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

// The first person words without "em" (and "bên em"): where the speaker calls themselves something else, "em" in their line is the person spoken to.
const FIRST_PERSON_NO_EM = new RegExp(`${BEFORE}(?:tôi|mình|tớ|tui|tao|chúng\\s+(?:tôi|ta|mình)|i|i'll|i'm|i've|i'd|we|we'll|we're|me|my|our|let\\s+me|myself)${AFTER}`, 'iu');
export type SelfKin = 'em' | 'anh' | 'chị' | 'none';
// What a speaker calls themselves, from their own lines (all of them, `spoken`): the kin word they put in front of a word only a speaker says of themselves ("chị sẽ", "em muốn", "anh nghĩ"), or "none" when they say
// "tui", "tôi", "tớ" or "tao" and no kin word. Null when the lines do not tell (the winner needs 3 uses and 3 times the runner-up; questions and quoted speech do not count): then the old reading stays.
const SELF_PREDICATE = '(?:sẽ|muốn|nghĩ|thấy|cần|quyết|chốt|hứa|định|cam\\s+kết|thích|biết|hiểu|đồng\\s+ý|chấp\\s+nhận|đề\\s+nghị|nhắc|xin|cho\\s+phép|tính|mong|hơi|rất)';
const SELF_TERMS = (['em', 'anh', 'chị', 'none'] as const).map((term) => ({ term, re: new RegExp(`${BEFORE}${term === 'none' ? '(?:tui|tôi|tớ|tao)' : term}\\s+${SELF_PREDICATE}${AFTER}`, 'giu') }));
export function selfKinOf(spoken: string): SelfKin | null {
  return readSelfKin(spoken);
}
// Said in someone else's voice ("khách nói chị sẽ đặt thêm"): not what the speaker calls themselves.
const SPEECH_BEFORE = new RegExp(`${BEFORE}(?:nói|bảo|kể|hỏi|báo|nhắn|rằng|thưa)${AFTER}[^.!?]{0,14}$`, 'iu');
function readSelfKin(spoken: string): SelfKin | null {
  // Only what the speaker states: a question to the person spoken to ("Chị thấy mẫu này sao ạ?") uses that person's word.
  const statements = sentencesOf(normalize(spoken)).filter((sentence) => !sentence.endsWith('?')).join(' ');
  const counts = SELF_TERMS.map(({ term, re }) => {
    let count = 0;
    for (const match of statements.matchAll(re)) if (!SPEECH_BEFORE.test(statements.slice(Math.max(0, match.index - 24), match.index))) count += 1;
    return { term, count };
  }).sort((a, b) => b.count - a.count);
  const [best, next] = counts;
  if (best === undefined || next === undefined || best.count < 3 || best.count < 3 * next.count) return null;
  return best.term;
}

// A word that is also a pronoun, a title or a common word is never taken from the end of a label as a name.
const NOT_A_NAME = new Set(['anh', 'chị', 'em', 'ông', 'bà', 'cô', 'chú', 'bác', 'con', 'mai', 'bạn']);
// The names by which another speaker is called in a sentence: the whole label, and its last word when the label is all capitalized words ("Minh Anh" is also "Anh" unless that is a pronoun).
function namesOf(label: string): string[] {
  const whole = safeNormalize(label, 'NFC').replace(/\s+/g, ' ').trim();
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

// A question that is one whoever asks it (#9320): a question word, or the frame "có ... không?" ("khách có được hưởng ... không?", "em có thể làm ... không?"). "Em gửi chiều nay nhé?" is neither, and stays an offer.
const QUESTION_WORD = new RegExp(`${BEFORE}(?:bao\\s+nhiêu|bao\\s+giờ|bao\\s+lâu|khi\\s+nào|lúc\\s+nào|mấy\\s+giờ|thế\\s+nào|ra\\s+sao|ở\\s+đâu|vì\\s+sao|tại\\s+sao|sao|gì|ai)${AFTER}`, 'iu');
const POLAR_END = new RegExp(`${BEFORE}(?:không|hông|hổng|ko|chưa)${AFTER}[^?]{0,12}\\?$`, 'iu');
const HAS_CO = new RegExp(`${BEFORE}có${AFTER}`, 'iu');
// "có ... không?": the end is found first and a "có" is looked for in the 200 characters before it (a scan from every "có" to the end was quadratic).
const polarQuestion = (last: string): boolean => {
  const end = POLAR_END.exec(last);
  return end !== null && HAS_CO.test(last.slice(Math.max(0, end.index - 200), end.index));
};
// The question mark ends the last clause of the sentence: "Để em nói rõ chuyện gì đã xảy ra, ..., được không anh?" holds a question word in a clause that is no question.
const lastClauseOf = (sentence: string): string => clausesIn(sentence).slice(-1)[0] ?? sentence;
const asksSomething = (sentence: string): boolean => {
  const last = normalize(lastClauseOf(sentence));
  return sentence.endsWith('?') && (QUESTION_WORD.test(last) || polarQuestion(last));
};
// The speaker waits (not "will do"): "em đang chờ review" (and nothing after the wait: "đang chờ báo giá rồi em gửi" promises), "em chờ có câu trả lời ... rồi mới đặt" (the thing is done only after the wait: a condition without "nếu"). Bounded repeats only.
const WAITING = new RegExp(`${BEFORE}(?:đang|còn)\\s+(?:chờ|đợi)${AFTER}(?:(?!${BEFORE}(?:rồi|xong|thì|sau|để)${AFTER})[^,;.!?]){0,80}[.!?]*$|${BEFORE}(?:chờ|đợi)${AFTER}[^,;.!?]{0,60}${BEFORE}(?:rồi|thì|xong)\\s+mới${AFTER}`, 'iu');
// A refusal worded "khó" that ends its clause ("Ba mươi ngày thì khó chị ơi", "khó lắm"), not "khó" in a word or a clause that goes on ("hơi khó tính nên em sẽ gặp", "phần khó", "dù khó em cũng ...", "khó khăn").
const KHO_TAIL = '(?:\\s+(?:á|ạ|nha|nhé|nghen|ơi|chị|anh|em|bạn|đó|đấy|à|rồi|chứ|hả)){0,3}[\\s.!?]*$';
const SOFT_REFUSAL = new RegExp(`${BEFORE}(?:thì|hơi|rất|quá|chắc|cũng)\\s+khó${KHO_TAIL}|${BEFORE}khó\\s+(?:lắm|quá)${KHO_TAIL}`, 'iu');
// A wish, not a promise: "em muốn thêm test" (unless the same clause says "sẽ").
const WISH = new RegExp(`${BEFORE}(?:muốn|mong|ước|hy\\s+vọng)${AFTER}`, 'iu');
const WILL = new RegExp(`${BEFORE}(?:sẽ|will|'ll)${AFTER}`, 'iu');
// A request for oneself, with the speaker's own word: "review dùm em" by an "em", "nói rõ lại giùm tui", "giải thích hộ chị" by a "chị": the speaker is the one who gets it done, not the one who does it ("em giúp chị" by an "em" is an offer).
const ASKS_FOR_SELF: Record<string, RegExp> = Object.fromEntries(
  (['em', 'anh', 'chị', 'none', 'unknown'] as const).map((self) => [self, new RegExp(`${BEFORE}(?:dùm|giùm|hộ|giúp)\\s+(?:cho\\s+)?(?:${self === 'em' || self === 'anh' || self === 'chị' ? `${self}|` : ''}tôi|mình|tớ|tui|tao)${AFTER}`, 'iu')]),
);
// The words that give or tell something to a person: a first person word right behind one of them is the one who receives ("gọi tui liền", "gửi riêng cho em").
const TRANSFER_BEFORE = new RegExp(`${BEFORE}(?:gọi|báo|nhắn|nói|gửi|đưa|trả\\s+lời|hỏi|liên\\s+hệ|liên\\s+lạc|chỉ|dạy)\\s+(?:(?:cho|với|lại)\\s+)?$`, 'iu');
const FIRST_PERSON_GLOBAL_RE = new RegExp(FIRST_PERSON.source, 'giu');
const FIRST_PERSON_NO_EM_GLOBAL_RE = new RegExp(FIRST_PERSON_NO_EM.source, 'giu');
const FIRST_PERSON_GLOBAL = (self: SelfKin | null): RegExp => (self === 'anh' || self === 'chị' || self === 'none' ? FIRST_PERSON_NO_EM_GLOBAL_RE : FIRST_PERSON_GLOBAL_RE);
// Every first person word of the clause only receives: no promise of the speaker's own to do what it says.
function onlyReceives(clause: string, self: SelfKin | null): boolean {
  const text = normalize(clause);
  let found = 0;
  for (const match of text.matchAll(FIRST_PERSON_GLOBAL(self))) {
    found += 1;
    if (!TRANSFER_BEFORE.test(text.slice(Math.max(0, match.index - 24), match.index))) return false;
  }
  return found > 0;
}
const GRANTS = new RegExp(`^\\s*(?:anh|chị|em)\\s+(?:để\\s+)?cho\\s+`, 'iu');
const RECEIVER_BEFORE = new RegExp(`${BEFORE}(?:cho|gửi|báo|nhắn|nói|trả\\s+lời|hỏi|với)\\s+(?:(?:cho|với|lại)\\s+)?$`, 'iu');
// A clause that starts with a kin word for the person spoken to ("Anh viết thành kế hoạch ...", "em nhắn bạn ấy ...", "bên chị cam kết ..."), where the speaker calls themselves something else. Not a call ("Anh ơi,").
const STARTS_WITH_KIN = new RegExp(`^\\s*(?:(?:mà|thì|vậy|còn|và|nên|rồi)\\s+)?(?:bên\\s+)?(anh|chị|em)${AFTER}(?!\\s*(?:,|ơi))`, 'iu');
const SELF_OWN: Record<'em' | 'anh' | 'chị', RegExp> = { em: new RegExp(`${BEFORE}em${AFTER}`, 'giu'), anh: new RegExp(`${BEFORE}anh${AFTER}`, 'giu'), chị: new RegExp(`${BEFORE}chị${AFTER}`, 'giu') };
function startsWithOtherKin(clause: string, self: SelfKin | null): boolean {
  if (self === null) return false;
  const folded = normalize(clause);
  const found = STARTS_WITH_KIN.exec(folded);
  // The clause holds the speaker's own word as a subject too ("Em yên tâm anh gửi báo giá liền" by an "anh"): the person spoken to is only reassured. As the one who receives ("cho chị xem") it is the task of the other.
  if (found === null || found[1] === self || FIRST_PERSON_NO_EM.test(folded)) return false;
  // "Chị cho em gửi báo giá trước nhé", "Chị để cho em làm phần thiết kế": the person spoken to grants it, and the speaker does it.
  if (GRANTS.test(folded)) return false;
  if (self === 'none') return true;
  for (const own of folded.matchAll(SELF_OWN[self])) if (!RECEIVER_BEFORE.test(folded.slice(Math.max(0, own.index - 16), own.index))) return false;
  return true;
}
// The numbers a text says with their unit, in words or digits ("ba mươi ngày" is ("ba mươi", "ngày")): a line that says another number of the same unit does not say this one.
const NUMBER_WORDS = '(?:một|hai|ba|bốn|năm|sáu|bảy|tám|chín|mười|mươi|mốt|lăm|tư|trăm|nghìn|ngàn|triệu|tỷ|rưỡi|\\d+)';
const FIGURE_UNIT = new RegExp(`${BEFORE}(${NUMBER_WORDS}(?:\\s+${NUMBER_WORDS}){0,5})\\s+(ngày|tuần|tháng|giờ|phút|phần\\s+trăm|đồng|ký|cái|chiếc|bộ|người|lần|bản|xe|thùng|hộp)${AFTER}`, 'giu');
// "lăm" is how "năm" is said after ten, "mốt" is "một" after twenty, "tư" is "bốn": the same figure.
const SAID_AS = (word: string): string => (word === 'lăm' ? 'năm' : word === 'mốt' ? 'một' : word === 'tư' ? 'bốn' : word);
const figuresOf = (text: string): Array<[string, string]> => [...normalize(text).matchAll(FIGURE_UNIT)].map((m) => [(m[1] ?? '').replace(/\s+/g, ' ').split(' ').map(SAID_AS).join(' '), (m[2] ?? '').replace(/\s+/g, ' ')]);
function countersFigure(clause: string, said: ReadonlyArray<[string, string]>): boolean {
  const clauseFigures = figuresOf(clause);
  if (said.length === 0 || clauseFigures.length === 0) return false;
  return clauseFigures.some(([figure, unit]) => said.some(([other, otherUnit]) => otherUnit === unit && other !== figure)) && !clauseFigures.some(([figure, unit]) => said.some(([other, otherUnit]) => otherUnit === unit && other === figure));
}
// The word the text promises with: the first content word behind "sẽ" (or the first behind the speaker's name): a clause that does not say it is no support for the text ("Bộ ba mùi: sả chanh, ..." shares "bộ" and promises nothing).
const SE_SPLIT = new RegExp(`${BEFORE}sẽ${AFTER}`, 'u');
function promisedWord(text: string, own: string): string | null {
  const words = (normalize(text).match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter((word) => !SMALL.has(word));
  const labelWords = new Set(normalize(own).match(/[\p{L}\p{N}]{2,}/gu) ?? []);
  const after = normalize(text).split(SE_SPLIT)[1];
  const pool = after === undefined ? words : (after.match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter((word) => !SMALL.has(word));
  return pool.find((word) => !labelWords.has(word)) ?? null;
}

/**
 * Whether a commitment is not what its cited speaker said they will do. `cited` is what that speaker said at the cited second, `text` the proposed commitment, `own` the speaker's label and `others` the
 * labels of the other speakers of the transcript. `self` is what that speaker calls themselves, read from everything they say in the transcript (`selfKinOf`, #9320; null when unknown). True removes the line; false when it cannot tell.
 */
export function commitmentNotTheirs(cited: string, text: string, own: string, others: readonly string[], self: SelfKin | null = null): boolean {
  const said = contentWords(text);
  if (said.size === 0) return false;
  const line = safeNormalize(cited, 'NFC');
  const proposed = safeNormalize(text, 'NFC');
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
  // A short one-word name ("An", "Nam") must be written with a capital: "an toàn" and "Việt Nam" are not a speaker.
  // The patterns are built once per call, on first use (the third review of #9320: one per name and clause was a cost of speakers times clauses on long segments).
  let otherNames: { readonly re: RegExp; readonly shortWord: boolean }[] | null = null;
  const startsWithOther = (sentence: string): boolean => {
    const names = (otherNames ??= theirs.map((name) => ({
      re: new RegExp(`^\\s*(?:(?:anh|chị|bạn|ông|bà|cô|chú|bác|mr|ms|mrs)\\.?\\s+)?(${escapeRe(name)})${AFTER}(?!\\s*(?:,|ơi))`, 'iu'),
      shortWord: !name.includes(' ') && name.length <= 5,
    })));
    return names.some(({ re, shortWord }) => {
      const found = re.exec(sentence);
      if (found === null) return false;
      return !shortWord || /^\p{Lu}/u.test(found[1] ?? '');
    });
  };
  if (theirs.length > 0 && sentences.every((sentence) => startsWithOther(sentence) && !FIRST_PERSON.test(normalize(sentence)))) return true;
  // What each clause that carries the promise says (#9320): it is no promise of the speaker's own when it starts with a kin word for the person spoken to, only receives ("gọi tui liền"), asks for oneself ("review dùm em"),
  // wishes ("em muốn"), waits ("đang chờ", "chờ ... rồi mới"), refuses with "khó" or counters the figure with another of the same unit; and a sentence that asks something is no promise whoever asks it. Every clause must read so.
  const promised = promisedWord(proposed, own);
  // A request for leave: a question whose last clause says "có thể" or "được" with a first person word ("Em có thể làm trong sprint này không?"), not any question of the line.
  const asksLeave = sentencesOf(line).some((sentence) => {
    const last = normalize(lastClauseOf(sentence));
    return sentence.endsWith('?') && /(?:có\s+thể|được)/u.test(last) && FIRST_PERSON.test(last);
  });
  const all = sentences.flatMap((sentence) => {
    // The question mark ends the last clause cut at a comma: a piece cut at "còn" ("... em phải trả còn bao nhiêu?") that reaches into it is part of the question. Each clause is placed by walking on from the end of
    // the one before (a clause said twice is two places), and the question is judged once for the sentence.
    const lastStart = sentence.length - lastClauseOf(sentence).length;
    const asks = asksSomething(sentence);
    let cursor = 0;
    const entries: Array<{ clause: string; last: boolean; asks: boolean }> = [];
    for (const clause of branchesOf(sentence).flatMap(clausesIn)) {
      const found = sentence.indexOf(clause, cursor);
      const start = found < 0 ? cursor : found;
      cursor = start + clause.length;
      if (shares(said, clause) > 0) entries.push({ clause, last: cursor > lastStart, asks });
    }
    return entries;
  });
  const carrying = promised === null ? all : all.filter(({ clause }) => contentWords(clause).has(promised));
  const support = carrying.length > 0 ? carrying : all;
  const figures = figuresOf(proposed);
  const against = ({ clause, last, asks }: { clause: string; last: boolean; asks: boolean }): boolean => {
    const folded = normalize(clause);
    return (
      (last && asks) ||
      SOFT_REFUSAL.test(folded) ||
      WAITING.test(folded) ||
      (ASKS_FOR_SELF[self ?? 'unknown'] as RegExp).test(folded) ||
      // A wish next to a request for leave ("Em muốn thêm test ... Em có thể làm trong sprint này không?"); a wish alone ("em muốn gửi hôm nay") or beside another question says nothing against the promise.
      (asksLeave && WISH.test(folded) && !WILL.test(folded)) ||
      countersFigure(clause, figures) ||
      startsWithOtherKin(clause, self) ||
      onlyReceives(clause, self) ||
      (theirs.length > 0 && startsWithOther(clause) && !FIRST_PERSON.test(folded))
    );
  };
  return support.length > 0 && support.every(against);
}
