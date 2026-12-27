// SPDX-License-Identifier: AGPL-3.0-only
// A verb of the minutes turned to its opposite in the personal follow-up note (#12192): "Duyệt đề xuất giá mới" written as "Hủy đề xuất giá mới", "Approve the new price" as "Reject the new price", "Giữ giá bơ" as
// "Không giữ giá bơ" or as "Bỏ giá bơ". The negation check counts negation words, and a word that negates by itself ("hủy", "dừng", "hết") makes it say "not flipped" on purpose (a fair translation of
// "không đồng ý" is "disagreed"), so an exchange of verbs with no negation word is invisible to it. This is the coverage guard's own check, a small closed list in the two languages the product serves, read
// clause against clause with the same alignment the negation check uses: it speaks only when the two sides hold OPPOSITE verbs of one pair that act on the same word and the two clauses are otherwise the same word for word (the verbs of the pair, negations and lead-in words aside). A cancelling verb present on one side and missing on the other is NOT
// a signal (reviewer sweeps of #12249: it refused faithful rewordings that move the same verb into a passive, a relative or a reported clause). Code on the model's text, linear in it, never the model; it says "no" only when it can see the change.

import { safeNormalize } from '../mark-run-cap.ts';

const BEFORE = '(?<![\\p{L}\\p{N}_])';
const AFTER = '(?![\\p{L}\\p{N}_])';
const verbs = (alternatives: string): RegExp => new RegExp(`${BEFORE}(?:${alternatives})${AFTER}`, 'giu');

interface Pair {
  // The two ends of one pair, as read in a clause ("go": the thing happens or is kept; "stop": it is cancelled or stopped).
  go: RegExp;
  stop: RegExp;
}

// "Decline" cancels as a verb of someone who declines something (the sure-verb rules below decide who: "Decline the offer", "We declined to sign", "We have declined the quote"), before a determiner or "to". "Sales declined to five percent", "Orders declined this month" are the fall of a figure and not a refusal.
const DECLINE = 'declin(?:e|es|ed)(?=\\s+(?:the|a|an|this|that|these|those|his|her|their|our|your|its|to|it)(?![\\p{L}\\p{N}_]))';

const PAIRS: readonly Pair[] = [
  {
    go: verbs('duyệt|phê\\s+duyệt|chấp\\s+nhận|chấp\\s+thuận|đồng\\s+ý|approv(?:e|es|ed|ing)|accept(?:s|ed|ing)?|agree(?:s|d)?|agreeing|keep|kept|keeps|giữ|giữ\\s+nguyên|tiếp\\s+tục|continu(?:e|es|ed|ing)|proceed(?:s|ed|ing)?|go\\s+ahead|sign\\s+off|confirm(?:s|ed|ing)?|xác\\s+nhận'),
    stop: verbs('hủy|huỷ|từ\\s+chối|bác\\s+bỏ|dừng|ngừng|bỏ(?!\\s+(?:phiếu|vào|túi))|reject(?:s|ed|ing)?|' + DECLINE + '|cancel(?:s|l?ed|l?ing)?|den(?:y|ies|ied)|refus(?:e|es|ed|ing)|stop(?:s|ped|ping)?|halt(?:s|ed|ing)?|drop(?:s|ped|ping)?|discontinu(?:e|es|ed|ing)|abandon(?:s|ed|ing)?|turn(?:ed|s)?\\s+down'),
  },
  { go: verbs('tăng|nâng|increas(?:e|es|ed|ing)|rais(?:e|es|ed|ing)'), stop: verbs('giảm|hạ(?!\\s+tầng)|decreas(?:e|es|ed|ing)|reduc(?:e|es|ed|ing)|lower(?:s|ed|ing)?') },
  { go: verbs('mở|open(?:s|ed|ing)?|bắt\\s+đầu|start(?:s|ed|ing)?|begin(?:s|ning)?|began|begun|launch(?:es|ed|ing)?'), stop: verbs('đóng(?!\\s+(?:gói|góp|thuế|tiền|phí|bảo|học))|kết\\s+thúc|clos(?:e|es|ed|ing)|finish(?:es|ed|ing)?') },
];

// What may stand between a negation word and its verb ("không được giữ", "not going to keep"): up to six words back, only these.
const LEAD_IN = new Set(['được', 'nên', 'cần', 'thể', 'sẽ', 'còn', 'hề', 'nữa', 'do', 'does', 'did', 'to', 'will', 'would', 'should', 'be', 'going', 'have', 'has', 'had', 'been', 'is', 'are', 'was', 'were', 'yet', 'immediately', 'always', 'really', 'ever', 'simply', 'just', 'actually', 'currently', 'still', 'also', 'then', 'now', 'from', 'ngay', 'tiếp', 'tục', 'bắt', 'đầu', 'luôn', 'vẫn', 'phép', 'đâu']);
// "Cấm" and the English prohibitions turn the verb after them around the way a negation does ("Không được hủy" and "Cấm hủy" say the same).
const NEGATION_WORDS = new Set(['không', 'chưa', 'chẳng', 'đừng', 'chớ', 'cấm', 'not', 'never', 'cannot', 'no', 'without', 'prohibit', 'prohibits', 'prohibited', 'forbid', 'forbids', 'forbidden', 'avoid', 'refrain', 'refrains', 'refrained', 'refraining', 'abstain']);

const lower = (text: string): string => safeNormalize(text, 'NFC').toLowerCase().replace(/[‘’ʼ]/g, "'").replace(/đâu\s+có/gu, 'không');

// How the verb at `at` is used in its clause (the text between clause marks):
//  - "negated": an odd number of negation words stand directly before it, with nothing but lead-ins between ("không được giữ", "not going to keep", "Staff are prohibited from cancelling");
//  - "plain": no negation word in the clause (or an even number directly before it: "không thể không giữ") and the verb is a plain finite or imperative use: at the start of the clause, or after a subject pronoun or a modal;
//  - "unsure": anything else. A negation or prohibition word anywhere else in the clause ("Cancelling the order is not allowed", "Không bao giờ giữ", "Hủy đơn là không được"), a verb after a noun or an article
//    (a participle or a noun: "Cancelled flights", "Phí hủy đơn trễ"), a passive ("are cancelled"), or an inflected form that opens the clause ("Cancelling ..."). An unsure verb never fires.
type Use = 'negated' | 'plain' | 'unsure';
const WINDOW_WORDS = 6;
const SUBJECTS = new Set(['we', 'i', 'they', 'he', 'she', 'you', 'it', 'will', 'would', 'should', 'must', 'can', 'could', 'may', 'might', 'shall', 'to', 'and', 'or', 'then', 'also', 'please', 'tôi', 'chúng', 'ta', 'họ', 'mình', 'em', 'anh', 'chị', 'bạn', 'ông', 'bà', 'và', 'rồi', 'sau', 'đó']);
// Aspect and mood words of Vietnamese are no subject and no noun: the word before them decides ("Chúng tôi đã hủy" is a verb, "Hợp đồng đã hủy" is the contract that was cancelled).
const VI_ASPECT = new Set(['sẽ', 'đã', 'đang', 'cần', 'phải', 'nên', 'muốn', 'hãy', 'được', 'vừa', 'mới', 'sắp', 'xin', 'vui', 'lòng', 'cứ', 'vẫn']);
// A modal or an auxiliary right before the verb ("The team will reject", "We have declined", "to cancel") makes it a finite or infinitive verb whatever the subject is.
const AUXILIARIES = new Set(['do', 'does', 'did', 'have', 'has', 'had', 'having']);
const OPENERS = new Set(['please', 'xin', 'vui', 'lòng', 'hãy', 'then', 'also', 'and', 'và', 'rồi']);
const INFLECTED = /(?:ed|ing|es)$/u;
// A past form that opens a clause is a verb when a determiner follows ("Declined the offer") and a participle before a noun otherwise ("Cancelled flights"); a gerund that opens a clause never counts.
const DETERMINERS = new Set(['the', 'a', 'an', 'this', 'that', 'these', 'those', 'his', 'her', 'their', 'our', 'your', 'its', 'all', 'any', 'each', 'to']);
// "Not just keep ... but also offer" and "not simply keep" do not say that the verb is not done: a negation that reaches its verb through one of these is unsure (the negation check has the same exception).
const FOCUS = new Set(['just', 'simply']);
// A verb that turns the verb after its "to" around the way a negation does ("We refuse to cancel" keeps, "We forgot to cancel" does not cancel): read as a negation only in the walk back from a verb.
const GOVERNORS = new Set(['refuse', 'refuses', 'refused', 'refusing', 'decline', 'declines', 'declined', 'declining', 'fail', 'fails', 'failed', 'failing', 'forget', 'forgets', 'forgot', 'forgotten', 'neglect', 'neglects', 'neglected', 'hesitate', 'hesitates', 'hesitated', 'unable', 'unwilling', 'reluctant', 'afraid', 'scared']);
const isNegation = (w: string): boolean => NEGATION_WORDS.has(w) || w.endsWith("n't");
const wordsOf = (clause: string): string[] => clause.split(/[^\p{L}\p{N}']+/u).filter((w) => w !== '');
function useAt(text: string, at: number, length: number): Use {
  const before = wordsOf((text.slice(Math.max(0, at - 120), at).split(/[,;:.!?\n]/u).pop() ?? ''));
  const after = wordsOf(text.slice(at + length, at + length + 120).split(/[,;:.!?\n]/u)[0] ?? '');
  const token = wordsOf(text.slice(at, at + length)).join(' ');
  let negations = 0;
  let back = 0;
  let modal = false;
  let focus = false;
  for (; back < before.length && back < WINDOW_WORDS; back += 1) {
    const w = before[before.length - 1 - back] as string;
    if (isNegation(w) || GOVERNORS.has(w)) negations += 1;
    else if (!LEAD_IN.has(w)) break;
    else if (FOCUS.has(w)) focus = true;
    else if (SUBJECTS.has(w) || AUXILIARIES.has(w)) modal = true;
  }
  const rest = before.slice(0, before.length - back);
  if (rest.some(isNegation) || after.some(isNegation)) return 'unsure';
  // "Stop the shop from closing" and "Keep the shop from closing" both prevent: a verb that is followed by "from" and a gerund is not read.
  if (/(?:^| )from [\p{L}]+ing(?: |$)/u.test(after.join(' '))) return 'unsure';
  if (negations > 0 && focus) return 'unsure';
  if (negations > 0) return negations % 2 === 1 ? 'negated' : 'plain';
  if (modal) return 'plain';
  // A list joined by a bare "and" or "và" ("Open the new branch and close the old one"): the word right before the verb opens a new clause, so what stands before it is no matter.
  const open = rest.length > 0 && OPENERS.has(rest[rest.length - 1] as string) ? [] : rest.filter((w) => !OPENERS.has(w));
  while (open.length > 0 && VI_ASPECT.has(open[open.length - 1] as string)) open.pop();
  const aspected = open.length < rest.filter((w) => !OPENERS.has(w)).length;
  if (open.length === 0) return !aspected && INFLECTED.test(token) && !(token.endsWith('ed') && DETERMINERS.has(after[0] ?? '')) ? 'unsure' : 'plain';
  return SUBJECTS.has(open[open.length - 1] as string) ? 'plain' : 'unsure';
}

// A verb that is not done yet and is expected, said in one of the forms that say so: "yet to reject", "not yet rejected", "not rejected yet", "still have to reject", "still need to reject",
// "are still to reject", "have still to reject". The reading of the verb is unchanged (a negation stays a negation, "have yet to" stays plain); this only tells the flip that two such clauses say one thing.
const STILL_AUX = new Set(['have', 'has', 'had', 'need', 'needs', 'am', 'is', 'are', 'be']);
const AUX_PENDING = new Set(['did', 'have', 'has', 'had', 'am', 'is', 'are', 'was', 'were']);
const AUX_NOT_YET = new Set(['did', 'have', 'has', 'had']);
// "need not", "should not", "will never", "cannot" say something else than "not yet": a negated modal makes no pending form.
const NEGATED_MODALS = new Set(["don't", "doesn't", "can't", "couldn't", "shouldn't", "wouldn't", "won't", "shan't", "mustn't", "mightn't", "needn't", "oughtn't", "daren't", "mayn't"]);
// A clause that opens with do/does is an order or a present habit, not a report: "Do not yet cancel X", "Don't cancel X yet", "Please do not cancel X yet" (the present-tense do/does are no pending aux anywhere; the first word is otherwise skipped as the subject).
const IMPERATIVE_FIRST = new Set(['do', 'does', "don't", "doesn't"]);
const MODALS = new Set(['need', 'should', 'must', 'will', 'would', 'can', 'could', 'may', 'might', 'shall', 'ought', 'dare']);
function pendingAt(text: string, at: number, length: number, use: Use): boolean {
  const before = wordsOf((text.slice(Math.max(0, at - 120), at).split(/[,;:.!?\n]/u).pop() ?? ''));
  const after = wordsOf(text.slice(at + length, at + length + 120).split(/[,;:.!?\n]/u)[0] ?? '');
  const at1 = (i: number): string => before[i] ?? '';
  const n = before.length;
  // "yet to reject", "still have to reject", "still need to reject", "are still to reject", 
  const last = n - 1;
  // Only a plain verb: a negated frame ("don't still have to cancel", "are not yet to") keeps dev's reading.
  if (use === 'plain' && at1(last) === 'to' && (at1(last - 1) === 'yet' || at1(last - 1) === 'still' || (STILL_AUX.has(at1(last - 1)) && at1(last - 2) === 'still'))) return true;
  // "have not yet rejected": a bare "not" right before the "yet", after a subject and only do/have/be forms, (a clause with another negation word is not read at all).
  const notWord = at1(n - 2);
  if (at1(n - 1) === 'yet' && (notWord === 'not' || (notWord.endsWith("n't") && !NEGATED_MODALS.has(notWord)))) {
    return !IMPERATIVE_FIRST.has(at1(0)) && before.slice(1, n - 2).every((w) => AUX_PENDING.has(w));
  }
  // "did not reject yet": a negated verb that ends its clause with "yet", the bare negation right before the verb after a subject and do/have only.
  if (!(use === 'negated' && after[after.length - 1] === 'yet')) return false;
  const neg = before.findIndex((w) => w === 'not' || w.endsWith("n't"));
  if (neg < 0 || NEGATED_MODALS.has(at1(neg)) || neg !== n - 1) return false;
  return !IMPERATIVE_FIRST.has(at1(0)) && before.slice(0, neg).every((w, i) => i === 0 || (AUX_NOT_YET.has(w) && !MODALS.has(w)));
}

// The words that may stand between a verb and its object word ("Approve the new price", "Duyệt các đề xuất").
const OBJECT_SKIP = new Set(['the', 'a', 'an', 'this', 'that', 'these', 'those', 'his', 'her', 'their', 'our', 'your', 'its', 'all', 'any', 'each', 'to', 'of', 'các', 'những', 'cái', 'mọi', 'mỗi', 'một', 'việc']);
const fold = (w: string): string => safeNormalize(w, 'NFD').replace(/\p{M}/gu, '').replace(/đ/gu, 'd');
// The first word after the verb that is no determiner, folded; '' when the clause ends there.
function objectAfter(text: string, end: number): string {
  const words = wordsOf(text.slice(end, end + 120).split(/[,;:.!?\n]/u)[0] ?? '');
  for (const w of words) if (!OBJECT_SKIP.has(w)) return fold(w);
  return '';
}

// Which end of a pair a clause says: "go" or "stop" (a negated verb is read as its opposite), with the object word of each verb that says it, or null when it holds neither end, or both. An unsure verb is neither.
function endOf(text: string, pair: Pair): { end: 'go' | 'stop'; objects: Set<string>; pending: boolean; verbEnds: Set<'go' | 'stop'> } | null {
  const objects = { go: new Set<string>(), stop: new Set<string>() };
  const pending = { go: true, stop: true };
  const verbEnds = { go: new Set<'go' | 'stop'>(), stop: new Set<'go' | 'stop'>() };
  const unsure = { go: false, stop: false };
  for (const [re, end] of [[pair.go, 'go'], [pair.stop, 'stop']] as const) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const use = useAt(text, m.index, m[0].length);
      if (use === 'unsure') {
        unsure[end] = true;
        continue;
      }
      const read = (end === 'go') !== (use === 'negated') ? 'go' : 'stop';
      objects[read].add(objectAfter(text, m.index + m[0].length));
      if (!pendingAt(text, m.index, m[0].length, use)) pending[read] = false;
      verbEnds[read].add(end);
    }
  }
  if ((objects.go.size > 0) === (objects.stop.size > 0)) return null;
  const end = objects.go.size > 0 ? 'go' : 'stop';
  // A clause that also holds the other end of the pair in a use it cannot place ("Keep the project stopped", a list of two things after a noun subject) is silent.
  if (unsure[end === 'go' ? 'stop' : 'go']) return null;
  return { end, objects: objects[end], pending: pending[end], verbEnds: verbEnds[end] };
}

// What is left of a clause when the verbs of the pair, the negation words and the lead-in words (modals, auxiliaries, "immediately", "ngay", "vẫn") are taken out, folded. Two clauses say one thing turned only when this is the same
// word for word: any other word that differs ("the waiting time" and "the speed of service", "the ratio of late deliveries" and "of on-time deliveries") is a different thing, and a flip is not claimed.
function restOf(text: string, pair: Pair): string {
  let rest = text;
  for (const re of [pair.go, pair.stop]) {
    re.lastIndex = 0;
    rest = rest.replace(re, ' ');
  }
  return wordsOf(rest).filter((w) => !isNegation(w) && !LEAD_IN.has(w) && !GOVERNORS.has(w)).map(fold).join(' ');
}

// Two clauses that both say one and the same verb is expected and not done yet ("have yet to reject" and "have not yet rejected") say one thing, whatever the reading of each form: no flip. Pending forms of the
// two ends of a pair ("yet to approve" and "yet to reject") are still a flip.
function samePending(a: { pending: boolean; verbEnds: Set<'go' | 'stop'> }, b: { pending: boolean; verbEnds: Set<'go' | 'stop'> }): boolean {
  return a.pending && b.pending && a.verbEnds.size === 1 && b.verbEnds.size === 1 && [...a.verbEnds][0] === [...b.verbEnds][0];
}

/**
 * Whether a clause of the note says the opposite verb of the clause of the minutes it rests on: an end of one pair against the other end, a negated verb read as its opposite ("không giữ" as "dừng"). Both
 * sides must hold a sure verb; silent when it cannot tell.
 */
export function followupNoteTurnsVerb(source: string, line: string): boolean {
  const from = lower(source);
  const into = lower(line);
  for (const pair of PAIRS) {
    const a = endOf(from, pair);
    const b = endOf(into, pair);
    // The same thing is turned: the two verbs share the word they act on ("Reduce the waiting time" and "Increase the speed of service" say one decision of two different things).
    if (a !== null && b !== null && a.end !== b.end && !samePending(a, b) && [...a.objects].some((x) => b.objects.has(x)) && restOf(from, pair) === restOf(into, pair)) return true;
  }
  return false;
}
