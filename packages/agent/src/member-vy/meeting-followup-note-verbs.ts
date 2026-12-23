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

// "Decline" cancels as a verb of someone who declines something: at the start of a clause or after a subject pronoun or a modal ("Decline the offer", "We declined to sign", "They will decline the quote"), before a
// determiner or "to". "Sales declined to five percent", "Orders declined this month" are the fall of a figure and not a refusal.
const DECLINE = '(?:(?<=^|[,;:.!?\\n]\\s*|(?<![\\p{L}\\p{N}_])(?:we|i|they|he|she|you|it|will|would|should|must|can|could|please|not|then|also|to)\\s+)declin(?:e|es|ed)(?=\\s+(?:the|a|an|this|that|these|those|his|her|their|our|your|its|to|it)(?![\\p{L}\\p{N}_])))';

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
const LEAD_IN = new Set(['được', 'nên', 'cần', 'thể', 'sẽ', 'còn', 'hề', 'nữa', 'do', 'does', 'did', 'to', 'will', 'would', 'should', 'be', 'going', 'been', 'is', 'are', 'was', 'were', 'yet', 'immediately', 'always', 'really', 'ever', 'simply', 'just', 'actually', 'currently', 'still', 'also', 'then', 'now', 'from', 'ngay', 'luôn', 'vẫn', 'đâu']);
// "Cấm" and the English prohibitions turn the verb after them around the way a negation does ("Không được hủy" and "Cấm hủy" say the same).
const NEGATION_WORDS = new Set(['không', 'chưa', 'chẳng', 'đừng', 'chớ', 'cấm', 'not', 'never', 'cannot', 'no', 'without', 'prohibit', 'prohibits', 'prohibited', 'forbid', 'forbids', 'forbidden', 'avoid', 'refrain', 'refrains', 'refrained', 'refraining', 'abstain']);

const lower = (text: string): string => safeNormalize(text, 'NFC').toLowerCase().replace(/[‘’ʼ]/g, "'");

// Whether the verb at `at` is negated: an odd number of negation words before it, with nothing but lead-ins between ("không được giữ", "not going to keep"; "không thể không giữ" is two, so not negated). The walk stops
// at a clause mark ("Không, vẫn giữ" is two clauses). A word that is no lead-in with a negation word still inside the window behind it ("Không bao giờ giữ", "We will not be able to keep") is a negation this list does
// not reach: "unsure", and the caller stays silent on that verb.
type Negation = 'yes' | 'no' | 'unsure';
const WINDOW_WORDS = 6;
function negationBefore(text: string, at: number): Negation {
  const clause = text.slice(Math.max(0, at - 80), at).split(/[,;:.!?\n]/u).pop() ?? '';
  const words = clause.split(/[^\p{L}\p{N}']+/u).filter((w) => w !== '').slice(-WINDOW_WORDS);
  const isNegation = (w: string): boolean => NEGATION_WORDS.has(w) || w.endsWith("n't");
  let negations = 0;
  let back = 1;
  for (; back <= words.length; back += 1) {
    const w = words[words.length - back] as string;
    if (isNegation(w)) negations += 1;
    else if (!LEAD_IN.has(w)) break;
  }
  for (let rest = back; rest <= words.length; rest += 1) if (isNegation(words[words.length - rest] as string)) return 'unsure';
  return negations % 2 === 1 ? 'yes' : 'no';
}

// Which end of a pair a clause says: "go" or "stop" (a negated verb is read as its opposite), or null when it holds neither, or both.
function endOf(text: string, pair: Pair): 'go' | 'stop' | null {
  let go = false;
  let stop = false;
  for (const [re, end] of [[pair.go, 'go'], [pair.stop, 'stop']] as const) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const negation = negationBefore(text, m.index);
      if (negation === 'unsure') continue;
      if ((end === 'go') !== (negation === 'yes')) go = true;
      else stop = true;
    }
  }
  if (go === stop) return null;
  return go ? 'go' : 'stop';
}

const cancelsIn = (text: string): boolean => {
  CANCELS.lastIndex = 0;
  for (let m = CANCELS.exec(text); m !== null; m = CANCELS.exec(text)) if (negationBefore(text, m.index) === 'no') return true;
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
