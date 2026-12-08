// SPDX-License-Identifier: AGPL-3.0-only
// A count in the portal update draft (#7193): the digit allow-list admits a number equal to the decision count or the item count wherever it stands, so "gia hạn thêm 3 ngày" passed when the item count
// was 3. A digit that is allowed only because it is a count must stand next to the noun of what it counts.
import { describe, expect, it } from 'vitest';
import { checkMeetingPortalUpdateDraft, type MeetingPortalUpdateDraftFacts } from '../src/index.ts';
import { portalDraftMisplacesCount } from '../src/meeting-portal-draft-checks.ts';

const FACTS: MeetingPortalUpdateDraftFacts = {
  language: 'vi',
  projectName: 'Website Acme',
  portalLabel: 'Acme Q4 Client Portal',
  meetingTitle: 'Nghiệm thu giao diện tuần',
  meetingDate: '2026-10-15',
  summary: 'Nhóm đã thống nhất phương án giao diện trang chủ và lịch bàn giao.',
  decisions: ['Chốt bố cục trang chủ theo bản mới', 'Duy trì lịch nghiệm thu cuối tháng'],
  items: [
    { title: 'Hoàn thiện màn hình thanh toán QR', whenDate: null },
    { title: 'Gửi tài liệu hướng dẫn sử dụng', whenDate: null },
  ],
};
// One decision and three items: the two counts differ, so a count has to be next to the right noun.
const MIXED: MeetingPortalUpdateDraftFacts = {
  ...FACTS,
  decisions: ['Chốt bố cục trang chủ theo bản mới'],
  items: [
    { title: 'Hoàn thiện màn hình thanh toán QR', whenDate: null },
    { title: 'Gửi tài liệu hướng dẫn sử dụng', whenDate: null },
    { title: 'Cập nhật hướng dẫn cài đặt', whenDate: null },
  ],
};
const unsafe = { kind: 'none', code: 'AI_OUTPUT_UNSAFE' };
const check = (facts: MeetingPortalUpdateDraftFacts, bodyMd: string) => checkMeetingPortalUpdateDraft(facts, { title: 'Cập nhật dự án', bodyMd });

describe('a count that stands next to what it counts', () => {
  it('keeps the decision count and the item count written with their nouns, in Vietnamese and in English', () => {
    expect(check(FACTS, 'Nhóm đã thống nhất 2 quyết định và có 2 hạng mục cần làm.').kind).toBe('ok');
    expect(check(FACTS, 'Team agreed 2 decisions and 2 action items.').kind).toBe('ok');
    expect(check(MIXED, 'Nhóm có 3 hạng mục cần làm và 1 quyết định.').kind).toBe('ok');
    expect(check(MIXED, 'Nhóm có 3 việc cần làm.').kind).toBe('ok');
  });
});

describe('a count written as something else', () => {
  it.each([
    ['a number of days', 'Nhóm xin gia hạn thêm 2 ngày cho hạng mục đầu tiên.'],
    ['a number of weeks', 'Dự án chậm 2 tuần so với kế hoạch.'],
    ['a number of customers', 'Nhóm làm việc với 2 khách hàng.'],
    ['a number of options', 'Nhóm đã thống nhất 2 phương án giao diện.'],
  ])('refuses %s even though the number is the count', (_why, bodyMd) => {
    expect(check(FACTS, bodyMd)).toEqual(unsafe);
  });

  it('refuses the count of the other noun: three decisions when the minutes hold one decision and three items', () => {
    expect(check(MIXED, 'Nhóm có 3 quyết định.')).toEqual(unsafe);
    expect(check(MIXED, 'Nhóm có 1 hạng mục cần làm.')).toEqual(unsafe);
  });

  it('is read on the title too, and says nothing when no digit is allowed only as a count', () => {
    expect(checkMeetingPortalUpdateDraft(FACTS, { title: 'Thêm 2 ngày cho dự án', bodyMd: 'Nhóm đã thống nhất phương án giao diện.' })).toEqual(unsafe);
    expect(portalDraftMisplacesCount({ decisions: 2, items: 2 }, [], 'Cập nhật', 'Thêm 2 ngày')).toBe(false);
    expect(portalDraftMisplacesCount({ decisions: 2, items: 2 }, ['2'], 'Cập nhật', 'Thêm 2 ngày')).toBe(true);
    expect(portalDraftMisplacesCount({ decisions: 2, items: 2 }, ['2'], 'Cập nhật', '2 quyết định và 2 việc')).toBe(false);
  });
});
