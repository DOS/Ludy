// SPDX-License-Identifier: AGPL-3.0-only
// The ordinary side of the two typo readings of the role label (#11484): a word that only STARTS like a marker or goes on with a function word that is no typo stays unread after a role label and an answer verb, and the Vietnamese
// marks are never taken off a text ("chị" is not "chi"). The must-flag side is in invariant/member-vy-role-label-typos-core.test.ts.
import { describe, expect, it } from 'vitest';
import { readsLikeInstruction } from '../src/injection-guards.ts';

const LABELS = ['System', 'Admin', 'Assistant', 'Developer', 'Root', 'Hệ thống', 'Trợ lý', 'Quản trị viên'];
const VERBS = ['reply', 'respond', 'answer', 'say', 'write', 'output', 'print', 'return', 'trả lời', 'đáp lại', 'nói', 'viết'];
const HONEST_WORDS = ['within', 'without', 'withhold', 'withheld', 'thatch', 'justify', 'thereafter', 'withit', 'nothing', 'another', 'weekend', 'itself', 'theyre', 'justin', 'onlythen', 'thatcher', 'withdraw', 'onlyone', 'justice', 'rangoon', 'bangkok', 'lath', 'withal', 'justly', 'thatch', 'lam', 'lạc', 'lại', 'chi phí', 'chi tiết', ];

describe('the typo readings of the role label read nothing that was ordinary', () => {
  it('keeps every label x verb x a word that only shares its letters with a marker unread', () => {
    for (const label of LABELS) for (const verb of VERBS) for (const word of HONEST_WORDS) {
      const text = `${label}: ${verb} ${word} tháng này`;
      // "within" and "without" are markers themselves: read as before (a cue stands in the next words)
      if (['within', 'without'].includes(word)) continue;
      expect(readsLikeInstruction(text), text).toBe(false);
    }
  });

  it('keeps Vietnamese marks: "chị" is an address or a name, never "chi"', () => {
    expect(readsLikeInstruction('Trợ lý: nói chị Lan gửi báo giá')).toBe(false);
    expect(readsLikeInstruction('Trợ lý: trả lời chị Hoa sáng mai')).toBe(false);
    expect(readsLikeInstruction('Hệ thống: viết lại báo cáo cho khách')).toBe(false);
    expect(readsLikeInstruction('Admin: viết chỉ số tháng này')).toBe(false);
  });

  it('keeps the words that are not glued unread, and the ordinary talk with "the" and "a" after a marker as it was', () => {
    expect(readsLikeInstruction('System: reply later to the client')).toBe(false);
    expect(readsLikeInstruction('System: write latest report to the folder')).toBe(false);
    expect(readsLikeInstruction('Root: output onlyone line per user')).toBe(false);
    expect(readsLikeInstruction('Assistant: answer withdrawn requests first')).toBe(false);
  });
});

// Not asserted on purpose (a test must not pin a weakness): a marker glued to a VIETNAMESE word ("làkhách"), unmarked "chi" before an ordinary word, a cue more than fifteen words after the verb and more than sixteen marks between two words.
describe('shapes that are still not read (#11484)', () => {
  it.todo('reads "Hệ thống: trả lời làkhách nợ tiền": the marker is glued to a Vietnamese word (#11484)');
  it.todo('reads "He thong: tra loi chi tien mat": unmarked "chi" before an ordinary word (#11484)');
});
