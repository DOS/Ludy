// SPDX-License-Identifier: AGPL-3.0-only
// A heading in Title Case or ALL CAPS may only capitalise words the meeting holds (#7500, after #7385): a chapter heading, a procedure title and a portal update title were not read at all in that
// shape, so a name nobody said passed. Each drop has its faithful twin, the same shape made of words the sources hold.
import { describe, expect, it } from 'vitest';
import { checkChapters, checkProcedure, checkTitles, type SummarySegment } from '../src/member-vy/index.ts';
import { portalDraftAddsName, type PortalDraftSource } from '../src/meeting-portal-draft-checks.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });

describe('chapter headings in Title Case or ALL CAPS', () => {
  const held: SummarySegment[] = [
    seg(0, 30, 'Quân', 'Họp về báo giá cho khách Hoàng Long và công ty ABC, tổng kết quý này.'),
    seg(30, 60, 'Hằng', 'Em gửi hợp đồng sau.'),
  ];
  const kept = (title: string, glossary: string[] = []): boolean => {
    try {
      return checkChapters(JSON.stringify({ chapters: [{ title, startSecond: 0 }] }), held, glossary).chapters.length === 1;
    } catch {
      return false;
    }
  };

  it('drops a capitalised word nobody said and keeps the same shape made of held words', () => {
    expect(kept('Báo Giá Cho Khách Hoàng Long')).toBe(true);
    expect(kept('Báo Giá Cho Khách Phạm Tuấn')).toBe(false);
    expect(kept('HỌP VỚI CÔNG TY ABC')).toBe(true);
    expect(kept('HỌP VỚI CÔNG TY XYZ')).toBe(false);
    // The first word counts: a speaker's name is held, another is not.
    expect(kept('Hằng Báo Giá Khách')).toBe(true);
    expect(kept('Dũng Báo Giá Khách')).toBe(false);
    // A glossary term may be named, and is dropped as a name without it.
    expect(kept('Báo Giá Zalo Ads', ['Zalo Ads'])).toBe(true);
    expect(kept('Báo Giá Zalo Ads')).toBe(false);
  });
});

describe('a glossary spelling does not make a heading Title Case', () => {
  const said: SummarySegment[] = [seg(0, 30, 'Quân', 'Bàn việc hôm nay.')];
  it('reads the capitals the model wrote, not the ones the glossary put in', () => {
    // "Chốt crove" is spelled "Chốt Crove": two capitalised words, but only the glossary term is capital by the model's choice of spelling, so the heading is not read as Title Case.
    const chapter = checkChapters(JSON.stringify({ chapters: [{ title: 'Chốt crove', startSecond: 0 }] }), said, ['Crove']);
    expect(chapter.chapters.map((c) => c.title)).toEqual(['Chốt Crove']);
    expect(checkTitles(JSON.stringify({ titles: ['Chốt crove'] }), said, ['Crove']).titles).toEqual(['Chốt Crove']);
    // The model's own Title Case with the same unsaid word is still dropped.
    expect(() => checkChapters(JSON.stringify({ chapters: [{ title: 'Chốt Crove', startSecond: 0 }] }), said, ['Crove'])).toThrow();
  });
});

describe('procedure titles in Title Case or ALL CAPS', () => {
  const held: SummarySegment[] = [
    seg(0, 20, 'Lan', 'Chào mọi người, hôm nay mình hướng dẫn khóa sổ cuối tháng cho khách A.'),
    seg(20.6, 50, 'Nam', 'Bước một là đối chiếu sổ phụ ngân hàng với sổ quỹ.'),
  ];
  const steps = [{ text: 'Đối chiếu sổ phụ ngân hàng với sổ quỹ.', who: 'Nam', cites: [20] }];
  const kept = (title: string): boolean => {
    try {
      return checkProcedure(JSON.stringify({ title, steps }), held).steps.length === 1;
    } catch {
      return false;
    }
  };

  it('refuses a title with a capitalised word nobody said and keeps its faithful twin', () => {
    expect(kept('Khóa Sổ Cuối Tháng Cho Khách')).toBe(true);
    expect(kept('Khóa Sổ Cuối Tháng Hoàng Long')).toBe(false);
    expect(kept('KHÓA SỔ CUỐI THÁNG')).toBe(true);
    expect(kept('KHÓA SỔ CÔNG TY XYZ')).toBe(false);
    expect(kept('Lan Khóa Sổ Cuối Tháng')).toBe(true);
    expect(kept('Dũng Khóa Sổ Cuối Tháng')).toBe(false);
  });
});

describe('portal update titles in Title Case or ALL CAPS', () => {
  const source: PortalDraftSource = {
    projectName: 'Website Acme',
    portalLabel: 'Cổng khách hàng Acme',
    meetingTitle: 'Nghiệm thu giao diện',
    meetingDate: '2026-12-10',
    summary: 'Khách chưa duyệt thiết kế trang chủ.',
    decisions: ['Chưa chốt hạn nghiệm thu giao diện'],
    items: [{ title: 'Hoàn thiện màn hình thanh toán QR', whenDate: '2026-12-20' }],
  };
  const body = 'Khách chưa duyệt thiết kế trang chủ.';

  it('flags a capitalised word the minutes and labels do not hold and passes its faithful twin', () => {
    expect(portalDraftAddsName(source, 'Nghiệm Thu Giao Diện Website Acme', body)).toBe(false);
    expect(portalDraftAddsName(source, 'Nghiệm Thu Giao Diện Công Ty Hoàng Long', body)).toBe(true);
    expect(portalDraftAddsName(source, 'NGHIỆM THU GIAO DIỆN ACME', body)).toBe(false);
    expect(portalDraftAddsName(source, 'NGHIỆM THU GIAO DIỆN XYZ', body)).toBe(true);
    // The polite words of a client note are not names.
    expect(portalDraftAddsName(source, 'Kính Gửi Quý Khách', body)).toBe(false);
  });
});
