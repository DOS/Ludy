// SPDX-License-Identifier: AGPL-3.0-only
// The code-built chat recap of published minutes (#8896): decisions first, then "• title (owner, date)", at most six lines (three when shorter), one line each; it needs no AI and states only what the rows hold.
import { describe, expect, it } from 'vitest';
import { CHAT_RECAP_LINE_MAX, CHAT_RECAP_LINES_MAX, CHAT_RECAP_SHORT_LINES_MAX, chatRecapLines, zChatRecapAnswer, zChatRecapStatus } from '../src/meeting-chat-recap.ts';

const ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const item = (title: string, who = '', when = '') => ({ id: ID, title, who, when });

describe('chatRecapLines (#8896)', () => {
  it('lists the decisions first, then each item as "• title (owner, date)"', () => {
    const out = chatRecapLines(
      { decisions: ['Giữ lịch giao hàng ngày 15.', 'Dùng mẫu báo cáo mới.'], items: [item('Gửi báo giá', 'An', 'thứ Sáu'), item('Rà soát đơn', 'Lan'), item('Chốt lịch', '', 'tuần tới'), item('Gọi khách')] },
      false,
    );
    expect(out.lines).toEqual([
      '• Giữ lịch giao hàng ngày 15.',
      '• Dùng mẫu báo cáo mới.',
      '• Gửi báo giá (An, thứ Sáu)',
      '• Rà soát đơn (Lan)',
      '• Chốt lịch (tuần tới)',
      '• Gọi khách',
    ]);
    expect(out.total).toBe(6);
  });

  it('cuts the recap at six lines, or three when shorter, and says how many rows it drew from', () => {
    const decisions = Array.from({ length: 5 }, (_, i) => `Quyết định số ${i + 1}.`);
    const items = Array.from({ length: 4 }, (_, i) => item(`Việc ${i + 1}`, 'An'));
    const full = chatRecapLines({ decisions, items }, false);
    expect(full.lines).toHaveLength(CHAT_RECAP_LINES_MAX);
    expect(full.total).toBe(9);
    const short = chatRecapLines({ decisions, items }, true);
    expect(short.lines).toEqual(full.lines.slice(0, CHAT_RECAP_SHORT_LINES_MAX));
    expect(short.total).toBe(9);
  });

  it('puts each row on one line: whitespace collapsed, empty rows skipped, a long row cut with an ellipsis', () => {
    const out = chatRecapLines({ decisions: ['  Hai\n dòng   trong một.  ', '   ', 'x'.repeat(400)], items: [item('   '), item('Việc\tcó  tab', ' An ', ' ')] }, false);
    expect(out.lines[0]).toBe('• Hai dòng trong một.');
    expect(out.lines[1]?.endsWith('…')).toBe(true);
    expect(Array.from(out.lines[1] ?? '').length).toBeLessThanOrEqual(CHAT_RECAP_LINE_MAX);
    expect(out.lines[2]).toBe('• Việc có tab (An)');
    expect(out.lines).toHaveLength(3);
    expect(out.total).toBe(3);
  });

  it('leaves out a line that holds a phone number written with a carriage return or a thin space, and keeps the rest', () => {
    const out = chatRecapLines(
      { decisions: ['Gọi 090\r123\u20094567 để chốt.', 'Giữ lịch giao hàng ngày 15.'], items: [item('Gửi báo giá', 'An', 'thứ Sáu'), item('Liên hệ 090 123 4567 ngay', 'Lan')] },
      false,
    );
    expect(out.lines).toEqual(['• Giữ lịch giao hàng ngày 15.', '• Gửi báo giá (An, thứ Sáu)']);
    expect(out.total).toBe(2);
  });

  it('gives an empty recap for no rows, and every line it builds fits the answer and status shapes', () => {
    expect(chatRecapLines({ decisions: [], items: [] }, false)).toEqual({ lines: [], total: 0 });
    const built = chatRecapLines({ decisions: ['y'.repeat(400)], items: [item('z'.repeat(400), 'An', 'thứ Sáu')] }, false);
    expect(() => zChatRecapAnswer.parse({ state: 'fallback', errorCode: null, lines: built.lines, total: built.total, dropped: 0 })).not.toThrow();
    expect(() =>
      zChatRecapStatus.parse({
        meetingId: ID,
        ready: true,
        notReadyReason: null,
        lines: built.lines,
        shortLines: built.lines.slice(0, CHAT_RECAP_SHORT_LINES_MAX),
        total: built.total,
        available: false,
        reason: 'off',
        estimate: null,
      }),
    ).not.toThrow();
  });
});
