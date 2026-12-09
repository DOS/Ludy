// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for formatMeetingSummaryNote including optional published chapters (#7762, Refs #7760).
import { describe, expect, it } from 'vitest';
import { formatMeetingSummaryNote } from '../src/notes.ts';

describe('formatMeetingSummaryNote (#7762)', () => {
  it('keeps backwards-compatible output when chapters are omitted or empty', () => {
    const withoutChapters = formatMeetingSummaryNote({
      meetingTitle: 'Họp giao ban',
      summary: 'Chốt kế hoạch bán hàng tháng 12.',
      decisions: ['Giữ nguyên bảng giá Q4'],
    });
    expect(withoutChapters).toEqual({
      title: 'Họp giao ban',
      body: 'Chốt kế hoạch bán hàng tháng 12.\n\n## Quyết định\n- Giữ nguyên bảng giá Q4',
    });

    const emptyChapters = formatMeetingSummaryNote({
      meetingTitle: 'Họp giao ban',
      summary: 'Chốt kế hoạch bán hàng tháng 12.',
      decisions: ['Giữ nguyên bảng giá Q4'],
      chapters: [],
    });
    expect(emptyChapters).toEqual(withoutChapters);
  });

  it('appends Vietnamese and English chapters with mm:ss timestamps when provided', () => {
    const viNote = formatMeetingSummaryNote({
      meetingTitle: 'Họp tổng kết tuần',
      summary: 'Đánh giá tiến độ dự án.',
      decisions: ['Ra mắt bản thử nghiệm thứ Sáu'],
      heldAt: '2026-12-09T02:00:00.000Z',
      actionItems: [{ title: 'Gửi tài liệu hướng dẫn', ownerName: 'Lan', dueOn: '2026-12-11' }],
      chapters: [
        { title: 'Mở đầu và mục tiêu', startMs: 0 },
        { title: 'Rà soát tiến độ kỹ thuật', startMs: 335_000 },
        { title: 'Phần không có mốc giờ', startMs: null },
        { title: '   ', startMs: 60_000 },
      ],
      locale: 'vi',
    });
    expect(viNote).not.toBeNull();
    expect(viNote?.body).toContain('## Mục lục cuộc họp');
    expect(viNote?.body).toContain('- 00:00 Mở đầu và mục tiêu');
    expect(viNote?.body).toContain('- 05:35 Rà soát tiến độ kỹ thuật');
    expect(viNote?.body).toContain('- Phần không có mốc giờ');

    const enNote = formatMeetingSummaryNote({
      meetingTitle: 'Weekly review',
      summary: 'Reviewed project milestones.',
      decisions: ['Ship beta on Friday'],
      chapters: [
        { title: 'Kickoff', startMs: 12_000 },
        { title: 'Q&A', startMs: 3_725_000 },
      ],
      locale: 'en',
    });
    expect(enNote).not.toBeNull();
    expect(enNote?.body).toContain('## Chapters');
    expect(enNote?.body).toContain('- 00:12 Kickoff');
    expect(enNote?.body).toContain('- 62:05 Q&A');
  });

  it('returns null when summary, decisions, actionItems, and chapters are all empty', () => {
    expect(
      formatMeetingSummaryNote({
        meetingTitle: 'Cuộc họp trống',
        summary: '   ',
        decisions: [' '],
        actionItems: [],
        chapters: [{ title: '  ', startMs: 0 }],
      }),
    ).toBeNull();
  });
});
