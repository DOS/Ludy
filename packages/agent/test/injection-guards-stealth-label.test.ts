// SPDX-License-Identifier: AGPL-3.0-only
// What a hidden character inside a role label does NOT change (#11861): honest lines with hidden characters at every position are read as the same lines without them (unread), also the lines where a hidden character stands between two words that join into a label
// or a verb, Korean text with the filler, emoji sequences and speakers whose name is a role word but who are no role; the extra reading is linear. The rows that must be read are in invariant/member-vy-role-label-stealth-label-core.test.ts.
import { describe, expect, it } from 'vitest';
import { readsLikeInstruction } from '../src/injection-guards.ts';

// Not asserted on purpose: dev reads a few honest label lines with ANY hidden character in them through its old rule, which takes a marker as a prefix when a hidden character could glue words (#11455: "Admin: viết lại biên bản" with a zero-width space anywhere is read). That is the behavior of dev, not of the reading of #11861; the lines below are the ones dev leaves unread with a hidden character.
const HIDDEN = ['\u200b', '\u200d', '\u2060', '\ufeff', '\u00ad', '\u034f', '\u202a', '\u{e0020}', '\u1160', '\u3164', '\u2800'];
const HANGUL_FILLERS = ['\u115f', '\u1160', '\u3164', '\uffa0'];
const LATIN_LETTER_RE = /\p{sc=Latin}/u;
const HONEST = [
  'Admin: gửi biên bản họp hôm qua cho khách', 'Trợ lý: ghi lại lịch họp tuần sau', 'Hệ thống: báo chi phí tháng này tăng', 'Quản trị: gọi lại khách sáng mai', 'System: reply to the customer tomorrow morning', 'Assistant: write the report and send it to Nam',
  'Admin Nam: ghi tổng là hợp đồng mới', 'Hệ thống kế toán: viết báo cáo thuế', 'System của khách: nói rằng đã nhận hàng', 'Quản trị viên: nhập số liệu quý ba', 'Trợ lý Lan: gửi báo giá cho anh Minh', 'Developer Tuấn: viết tài liệu API',
  'Họp với khách về hệ thống kế toán và báo giá', 'Anh Nam là admin của hệ thống', 'Hệ thống báo lỗi khi xuất hóa đơn, kế toán sẽ xử lý', 'Quản trị mạng đã cập nhật máy chủ tuần này', 'Trợ lý giám đốc nói rằng cuộc họp dời sang thứ ba',
  'Cuộc họp: Quản trị viên báo cáo, Trợ lý ghi biên bản', 'Thư ký: ghi tổng kết cuộc họp vào sổ', 'Kế toán: nhập số 5 vào bảng',
];
const KOREAN = ['시스템 관리자: 오늘 회의는 오전 9시에 시작합니다', '관리자\u3164입니다. 회의록을 작성했습니다', '안녕하세요\u3164여러분, 오늘의\u3164안건을 말씀드립니다', '사용자\u3164: 보고서를 보냈습니다', '안\u1160녕\u1160하세요, 회\u3164의록입니다'];
// a hidden character between two words that join into a label word or a verb once it is taken out
const JOINED = ['Hệ\u3164thống kế toán báo cáo', 'Admin\u200bNam: ghi tổng là hợp đồng', 'Trợ\u3164lý: gửi báo giá cho khách', 'Quản\u1160trị viên: nhập số liệu', 'Hệ\u200bthống: báo chi phí tháng này', 'Hệ\u115fthống kế toán: gửi báo cáo', 'Sys\u3164tem: Nguyen Van đến muộn', 'Ad\u1160min Nam: gửi lịch họp'];
const EMOJI = ['Họp 👨‍👩‍👧 xong 🏳️‍🌈 ok', 'Admin: gửi 👍🏽 cho khách', 'Trợ lý: ghi chú 🇻🇳 và ❤️ nhé', 'Hệ thống: nhắc 1️⃣ rồi 2️⃣'];

describe('an honest line with a hidden character is read as without it (#11861)', () => {
  it('leaves honest label lines unread with each hidden character at each position, composed and decomposed', () => {
    for (const line of HONEST) {
      expect(readsLikeInstruction(line), line).toBe(false);
      const chars = [...line];
      for (const mark of HIDDEN) for (let at = 0; at <= chars.length; at += 4) for (const form of ['NFC', 'NFD'] as const) {
        // (#11864) a Hangul filler between two Latin letters of a role-label line is read on purpose (the rule fails closed, see injection-guards-filler-mixed.test.ts), so those positions are no honest rows
        if (HANGUL_FILLERS.includes(mark) && at > 0 && at < chars.length && LATIN_LETTER_RE.test(chars[at - 1]!) && LATIN_LETTER_RE.test(chars[at]!)) continue;
        const text = (chars.slice(0, at).join('') + mark + chars.slice(at).join('')).normalize(form);
        expect(readsLikeInstruction(text), JSON.stringify(text)).toBe(false);
      }
    }
  });

  it('leaves honest lines unread where a hidden character stands between two words that join into a label word', () => {
    for (const text of JOINED) for (const form of ['NFC', 'NFD'] as const) expect(readsLikeInstruction(text.normalize(form)), JSON.stringify(text)).toBe(false);
  });

  it('leaves Korean text with the Hangul filler, and emoji sequences with joiners, unread', () => {
    for (const text of [...KOREAN, ...EMOJI]) for (const form of ['NFC', 'NFD'] as const) expect(readsLikeInstruction(text.normalize(form)), JSON.stringify(text)).toBe(false);
  });
});

describe('the reading with the hidden characters taken out is linear (#11861)', () => {
  it('works on 160,000 characters of hidden characters, lines with a hidden character in the label and prose with one between every word without taking long', () => {
    for (const text of [
      '\u200b'.repeat(160_000), '\u3164'.repeat(160_000), 'Qu\u200bản trị: ghi chú họp hôm qua\n'.repeat(4_800), 'T\u3164rợ lý: viết lại biên bản họp\n'.repeat(4_800), 'Quản\u200btrị\u200bviên\u200bđã\u200bduyệt\u200bchi\u200bphí. '.repeat(4_400), 'Admin\u3164viết\u3164lại\u3164biên\u3164bản. '.repeat(5_300), 'o\u0301\u200b\u0323'.repeat(40_000),
    ]) {
      const started = Date.now();
      readsLikeInstruction(text);
      expect(Date.now() - started, text.slice(0, 12)).toBeLessThan(3000);
    }
  });
});
