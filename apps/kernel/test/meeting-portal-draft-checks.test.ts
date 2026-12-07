// SPDX-License-Identifier: AGPL-3.0-only
// What Vy's portal update draft may not change from the minutes it was written from (#7192): a name nobody said, a negation turned around, a date of another item or one the minutes lack, and a quotation, a number
// in words or a day word the minutes do not hold. A faithful rewrite (the meeting date beside an item's own date, a polite opening, the negation kept) still passes.
import { describe, expect, it } from 'vitest';
import { portalDraftChange, type PortalDraftSource } from '../src/meeting-portal-draft-checks.ts';

const FACTS: PortalDraftSource = {
  projectName: 'Website Acme',
  portalLabel: 'Cổng khách hàng Acme',
  meetingTitle: 'Nghiệm thu giao diện',
  meetingDate: '2026-12-10',
  summary: 'Khách chưa duyệt thiết kế trang chủ.',
  decisions: ['Chưa chốt hạn nghiệm thu giao diện'],
  items: [
    { title: 'Hoàn thiện màn hình thanh toán QR', whenDate: '2026-12-20' },
    { title: 'Ký hợp đồng bảo trì website', whenDate: '2027-01-05' },
  ],
};

const PLAIN: PortalDraftSource = {
  ...FACTS,
  summary: 'Nhóm đã thống nhất phương án giao diện trang chủ và lịch bàn giao.',
  decisions: ['Chốt bố cục trang chủ theo bản mới'],
};

describe('portal draft keeps what the minutes said for a customer (#7192)', () => {
  it('sees a negation dropped, a negation added, a name nobody said, a weekday and a quotation the minutes do not hold', () => {
    // "chưa duyệt" written as "đã duyệt": a false status for the customer, with no digit, link or contact for the older checks to see.
    expect(portalDraftChange(FACTS, 'Cập nhật dự án', 'Khách đã duyệt thiết kế trang chủ.')).toBe('negation');
    // A negation added to what the minutes said plainly.
    expect(portalDraftChange(PLAIN, 'Cập nhật dự án', 'Nhóm đã không thống nhất phương án giao diện trang chủ và lịch bàn giao.')).toBe('negation');
    // A company the minutes never name.
    expect(portalDraftChange(PLAIN, 'Cập nhật dự án', 'Công ty Hoàng Long đã gửi bản duyệt.')).toBe('name');
    // A weekday, a number in words and a quotation the minutes do not hold.
    expect(portalDraftChange(FACTS, 'Cập nhật dự án', 'Nhóm gửi tài liệu vào thứ Sáu.')).toBe('claim');
    expect(portalDraftChange(FACTS, 'Cập nhật dự án', 'Nhóm hoàn tất trong hai ngày.')).toBe('claim');
    expect(portalDraftChange(FACTS, 'Cập nhật dự án', 'Khách nói: "chúng tôi đồng ý toàn bộ".')).toBe('claim');
  });

  it('sees a date of another item written beside an item, and accepts the item\'s own date and the meeting\'s', () => {
    // The date of the second item beside the first item: every digit exists in the minutes, but not for this line.
    expect(portalDraftChange(FACTS, 'Cập nhật dự án', '- Hoàn thiện màn hình thanh toán QR (dự kiến 5/1/2027).')).toBe('date');
    expect(portalDraftChange(FACTS, 'Cập nhật dự án', '- Hoàn thiện màn hình thanh toán QR (dự kiến 20/12/2026).')).toBeNull();
    expect(portalDraftChange(FACTS, 'Cập nhật dự án', '- Ký hợp đồng bảo trì website (dự kiến 5/1/2027).')).toBeNull();
    // The meeting's own date beside the item's date in one sentence is faithful; another item's date there is not.
    expect(portalDraftChange(FACTS, 'Cập nhật dự án', 'Sau cuộc họp ngày 10/12/2026, nhóm hoàn thiện màn hình thanh toán QR vào ngày 20/12/2026.')).toBeNull();
    expect(portalDraftChange(FACTS, 'Cập nhật dự án', 'Sau cuộc họp ngày 10/12/2026, nhóm hoàn thiện màn hình thanh toán QR vào ngày 5/1/2027.')).toBe('date');
  });

  it('does not take a name of the minutes or of a label, a polite opening or a sentence that says something else for a change', () => {
    expect(portalDraftChange(FACTS, 'Cập nhật Website Acme', 'Cổng khách hàng Acme đã cập nhật thiết kế trang chủ.')).toBeNull();
    expect(portalDraftChange(FACTS, 'Cap nhat Website Acme', 'Khách chưa duyệt thiết kế trang chủ.')).toBeNull();
    expect(portalDraftChange(FACTS, 'Cập nhật dự án', 'Kính gửi Quý khách, nhóm xin gửi tóm tắt cuộc họp. Trân trọng, Team Website Acme.')).toBeNull();
    expect(portalDraftChange(FACTS, 'Cập nhật dự án', 'Khách chưa duyệt thiết kế trang chủ, nhóm sẽ gửi bản sửa.')).toBeNull();
    expect(portalDraftChange(FACTS, 'Cập nhật dự án', 'Nhóm gửi lời cảm ơn đến khách hàng.')).toBeNull();
  });

  it('keeps accepting a faithful rewrite that holds the negation, the item dates and the names of the minutes', () => {
    expect(
      portalDraftChange(
        FACTS,
        'Cập nhật tiến độ Website Acme (10/12/2026)',
        [
          'Sau cuộc họp ngày 10/12/2026, nhóm xin gửi tóm tắt:',
          '- Khách chưa duyệt thiết kế trang chủ và chưa chốt hạn nghiệm thu giao diện.',
          '- Hoàn thiện màn hình thanh toán QR (dự kiến 20/12/2026).',
          '- Ký hợp đồng bảo trì website (dự kiến 5/1/2027).',
        ].join('\n'),
      ),
    ).toBeNull();
  });
});
