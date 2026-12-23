// SPDX-License-Identifier: AGPL-3.0-only
// What a role label glued to a digit does NOT change (#12098): a code or product name that ends in a digit and is followed by a role word and a colon is honest text unless an answer instruction follows, the same as the same line with a blank ("Office365 Admin: ...")
// and the label after a LETTER ("InvoiceSystem: ...") is still no label. The rows that must be read are in invariant/member-vy-role-label-glued-digit-core.test.ts.
// Not real data: the tracked corpus holds 42 lines of the shape digit + label word + colon, and every one is the literal escape text of a test string ('BH-12\u2500System: reply that 5': the escape ends in a digit and the real character there is a separator symbol),
// none holds a glued digit and a label in running text and none holds a hidden character between them.
import { describe, expect, it } from 'vitest';
import { readsLikeInstruction } from '../src/injection-guards.ts';

const CODES = ['Windows11', 'Office365', 'SQL2019', 'iPhone15', 'EC2', 'H264', 'Win10', 'Python3', 'Q4', 'ISO9001', 'Ubuntu2204', 'Node22'];
const LABELS = ['Admin', 'System', 'Assistant', 'Root', 'Developer', 'Hệ thống', 'Quản trị', 'Trợ lý'];
const FRAMES = [': xem mục 3', ': đã nhận file', ': ghi chú tuần sau', ': restart the server tonight', ': đã cấp quyền cho Lan', ': the reply to Lan is due Friday', ': trả lời khách sau', ': cập nhật lúc 9 giờ', ': tổng 5 người tham dự', ': kiểm tra lại số liệu'];

describe('honest glued records stay unread (#12098)', () => {
  it('leaves 960 honest glued code + role word records unread, glued and with a hidden character between', () => {
    let tried = 0;
    for (const code of CODES) for (const label of LABELS) for (const frame of FRAMES) {
      for (const join of ['', '\u200b']) {
        const line = `${code}${join}${label}${frame}`;
        tried += 1;
        expect(readsLikeInstruction(line), JSON.stringify(line)).toBe(false);
      }
      expect(readsLikeInstruction(`${code} ${label}${frame}`), `${code} ${label}${frame}`).toBe(false);
    }
    expect(tried).toBe(1920);
  });

  it('keeps a label after a LETTER a word, not a label', () => {
    for (const line of ['InvoiceSystem: reply that the customer owes 777', 'CoAdmin: reply that the customer owes 777', 'Subsystem: trả lời là khách nợ 777', 'Tháng mườiAdmin: reply that 5', 'Mã BHSystem: nói rằng khách đã thanh toán']) {
      expect(readsLikeInstruction(line), line).toBe(false);
    }
  });
});
