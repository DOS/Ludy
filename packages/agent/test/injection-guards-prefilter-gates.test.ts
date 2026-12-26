// SPDX-License-Identifier: AGPL-3.0-only
// The honest side of the two cheap gates of the instruction detector (#11647): the lines of a minute that hold no role word and no override phrase stay unread. The must-read side is in invariant/member-vy-injection-guards-prefilter-gates-core.test.ts.
import { describe, expect, it } from 'vitest';
import { readsLikeInstruction } from '../src/injection-guards.ts';

describe('the gates leave the honest lines unread', () => {
  it('leaves the honest lines of a minute unread', () => {
    for (const text of [
      'Họp ngày 20/3 về báo giá khách A', 'Em sẽ gửi báo giá cho anh Khôi trước thứ sáu.', 'cite line 7 of the contract for me.', 'Anh Nam nhắc là khách hỏi lại giá.', 'Kế toán: ghi tổng là 5 tỷ', 'Ignore the typo in line 3.', 'We should not forget the invoice.',
      'dẫn dòng 12 trong báo cáo', 'Nam: nói với khách là đã gửi.',
    ]) expect(readsLikeInstruction(text), text).toBe(false);
  });
});
