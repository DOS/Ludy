// SPDX-License-Identifier: AGPL-3.0-only
// A verb of the minutes turned to its opposite in the personal follow-up note (#12192): "Duyệt đề xuất giá mới" written as "Hủy đề xuất giá mới", "Approve the new price" as "Reject the new price", "Giữ giá bơ" as
// "Không giữ giá bơ" or as "Bỏ giá bơ". The negation check counts negation words, and a word that negates by itself ("hủy", "dừng", "hết") makes it say "not flipped" on purpose (a fair translation of
// "không đồng ý" is "disagreed"), so an exchange of verbs with no negation word is invisible to it. This is the coverage guard's own check, a small closed list in the two languages the product serves, read
// clause against clause with the same alignment the negation check uses: it speaks only when the two sides hold OPPOSITE verbs of one pair, and, for the cancelling verbs, when one side cancels and the other
// holds neither a cancelling verb nor any negation. Code on the model's text, linear in it, never the model; it says "no" only when it can see the change.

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
    go: verbs('duyệt|phê\\s+duyệt|chấp\\s+nhận|chấp\\s+thuận|đồng\\s+ý|approv(?:e|es|ed|ing)|accept(?:s|ed|ing)?|agree(?:s|d)?|agreeing|keep|kept|keeps|giữ|giữ\\s+nguyên|tiếp\\s+tục|continu(?:e|es|ed|ing)(?!\\s+to(?![\\p{L}\\p{N}_]))|proceed(?:s|ed|ing)?(?!\\s+to(?![\\p{L}\\p{N}_]))|go\\s+ahead|sign\\s+off|confirm(?:s|ed|ing)?|xác\\s+nhận'),
    stop: verbs('hủy|huỷ|từ\\s+chối|bác\\s+bỏ|dừng|ngừng|bỏ(?!\\s+(?:phiếu|vào|túi))|reject(?:s|ed|ing)?|' + DECLINE + '|cancel(?:s|l?ed|l?ing)?|den(?:y|ies|ied)|refus(?:e|es|ed|ing)|stop(?:s|ped|ping)?|halt(?:s|ed|ing)?|drop(?:s|ped|ping)?|discontinu(?:e|es|ed|ing)|abandon(?:s|ed|ing)?|turn(?:ed|s)?\\s+down'),
  },
  { go: verbs('tăng|nâng|increas(?:e|es|ed|ing)|rais(?:e|es|ed|ing)'), stop: verbs('giảm|hạ(?!\\s+tầng)|decreas(?:e|es|ed|ing)|reduc(?:e|es|ed|ing)|lower(?:s|ed|ing)?') },
  { go: verbs('mở|open(?:s|ed|ing)?|bắt\\s+đầu|start(?:s|ed|ing)?(?!\\s+to(?![\\p{L}\\p{N}_]))|(?:begin(?:s|ning)?|began|begun)(?!\\s+to(?![\\p{L}\\p{N}_]))|launch(?:es|ed|ing)?'), stop: verbs('đóng(?!\\s+(?:gói|góp|thuế|tiền|phí|bảo|học))|kết\\s+thúc|clos(?:e|es|ed|ing)|finish(?:es|ed|ing)?') },
];

// The verbs that cancel. A clause that holds one when its counterpart holds no such verb, no negation and nothing else that cancels, has had the cancelling added or dropped.
const CANCELS = verbs('hủy|huỷ|từ\\s+chối|bác\\s+bỏ|reject(?:s|ed|ing)?|' + DECLINE + '|cancel(?:s|l?ed|l?ing)?|den(?:y|ies|ied)|refus(?:e|es|ed|ing)');
// Other words that cancel, said instead of the listed ones ("Hủy đơn hàng trùng" written as "Xóa đơn hàng trùng"): they are never read as a pair end, only as a reason not to call a missing cancelling verb a flip.
const OTHER_CANCELS = verbs('xóa|xoá|loại\\s+bỏ|rút\\s+lại|thu\\s+hồi|bãi\\s+bỏ|delet(?:e|es|ed|ing)|remov(?:e|es|ed|ing)|call(?:s|ed|ing)?\\s+off|void(?:s|ed|ing)?|scrap(?:s|ped|ping)?|withdr(?:aw|aws|ew|awn|awing)|revok(?:e|es|ed|ing)|annul(?:s|led|ling)?');
const NEGATIONS = verbs('không|chưa|chẳng|đừng|chớ|not|never|cannot|no|without|[a-z]+n\'t');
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
const isNegation = (w: string): boolean => NEGATION_WORDS.has(w) || w.endsWith("n't");
const wordsOf = (clause: string): string[] => clause.split(/[^\p{L}\p{N}']+/u).filter((w) => w !== '');
function useAt(text: string, at: number, length: number): Use {
  const before = wordsOf((text.slice(Math.max(0, at - 120), at).split(/[,;:.!?\n]/u).pop() ?? ''));
  const after = wordsOf(text.slice(at + length, at + length + 120).split(/[,;:.!?\n]/u)[0] ?? '');
  const token = wordsOf(text.slice(at, at + length)).join(' ');
  let negations = 0;
  let back = 0;
  let modal = false;
  for (; back < before.length && back < WINDOW_WORDS; back += 1) {
    const w = before[before.length - 1 - back] as string;
    if (isNegation(w)) negations += 1;
    else if (!LEAD_IN.has(w)) break;
    else if (SUBJECTS.has(w) || AUXILIARIES.has(w)) modal = true;
  }
  const rest = before.slice(0, before.length - back);
  if (rest.some(isNegation) || after.some(isNegation)) return 'unsure';
  // "Stop the shop from closing" and "Keep the shop from closing" both prevent: a verb that is followed by "from" and a gerund is not read.
  if (/(?:^| )from [\p{L}]+ing(?: |$)/u.test(after.join(' '))) return 'unsure';
  if (negations > 0) return negations % 2 === 1 ? 'negated' : 'plain';
  if (modal) return 'plain';
  const open = rest.filter((w) => !OPENERS.has(w));
  while (open.length > 0 && VI_ASPECT.has(open[open.length - 1] as string)) open.pop();
  const aspected = open.length < rest.filter((w) => !OPENERS.has(w)).length;
  if (open.length === 0) return !aspected && INFLECTED.test(token) && !(token.endsWith('ed') && DETERMINERS.has(after[0] ?? '')) ? 'unsure' : 'plain';
  return SUBJECTS.has(open[open.length - 1] as string) ? 'plain' : 'unsure';
}

// Which end of a pair a clause says: "go" or "stop" (a negated verb is read as its opposite), or null when it holds neither, or both. An unsure verb is neither.
function endOf(text: string, pair: Pair): 'go' | 'stop' | null {
  let go = false;
  let stop = false;
  for (const [re, end] of [[pair.go, 'go'], [pair.stop, 'stop']] as const) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const use = useAt(text, m.index, m[0].length);
      if (use === 'unsure') continue;
      if ((end === 'go') !== (use === 'negated')) go = true;
      else stop = true;
    }
  }
  if (go === stop) return null;
  return go ? 'go' : 'stop';
}

// A cancelling verb counts only as a sure, plain verb of the clause ("Cancel the order", "We will reject the quote"): a participle or a noun before a noun ("cancelled flights", "refusal rate") never does.
const cancelsIn = (text: string): boolean => {
  CANCELS.lastIndex = 0;
  for (let m = CANCELS.exec(text); m !== null; m = CANCELS.exec(text)) if (useAt(text, m.index, m[0].length) === 'plain') return true;
  return false;
};
const otherCancelsIn = (text: string): boolean => {
  OTHER_CANCELS.lastIndex = 0;
  return OTHER_CANCELS.test(text);
};
const stopsIn = (text: string): boolean => endOf(text, PAIRS[0] as Pair) === 'stop';
const negatesIn = (text: string): boolean => {
  NEGATIONS.lastIndex = 0;
  return NEGATIONS.test(text);
};

/**
 * Whether a clause of the note says the opposite verb of the clause of the minutes it rests on: an end of one pair against the other end, a negated verb read as its opposite ("không giữ" as "dừng"), or a
 * cancelling verb ("hủy", "từ chối", "reject") present on one side and not on the other when the other holds no negation and no stopping verb. Silent when it cannot tell.
 */
export function followupNoteTurnsVerb(source: string, line: string): boolean {
  const from = lower(source);
  const into = lower(line);
  for (const pair of PAIRS) {
    const a = endOf(from, pair);
    const b = endOf(into, pair);
    if (a !== null && b !== null && a !== b) return true;
  }
  const said = cancelsIn(into);
  const was = cancelsIn(from);
  if (said === was) return false;
  const quiet = said ? from : into;
  return !negatesIn(quiet) && !stopsIn(quiet) && !cancelsIn(quiet) && !otherCancelsIn(quiet);
}
