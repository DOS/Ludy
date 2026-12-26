// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for Meeting Memory & Risk/Pricing Timeline engine (Initiative 4M-2, #13104).
import { describe, expect, it } from 'vitest';
import type {
  DecisionRegister,
  HighlightReel,
  HighlightReelItem,
  OpenActionItemRow,
  OpenActionItemsResponse,
} from '@ludy/kernel-contract';
import {
  MEETING_MEMORY_COPY,
  MEETING_MEMORY_LATEST_MEETINGS_LIMIT,
  buildMeetingMemoryTimeline,
  canReadMeetingMemory,
  classifyHighlightSignal,
  filterMeetingMemoryEntries,
  foldVietnameseForMatch,
  isCommitmentOverdueVietnam,
  matchHighlightSignals,
  resolveMeetingMemoryLocale,
  selectLatestLinkedMeetings,
} from '../src/lib/meeting-memory-timeline.ts';

const MEETING_1 = '01900000-0000-7000-8000-000000013101';
const MEETING_2 = '01900000-0000-7000-8000-000000013102';
const MEETING_3 = '01900000-0000-7000-8000-000000013103';
const MEETING_4 = '01900000-0000-7000-8000-000000013104';
const HL_1 = '01900000-0000-7000-8000-000000013111';
const HL_2 = '01900000-0000-7000-8000-000000013112';
const HL_3 = '01900000-0000-7000-8000-000000013113';
const HL_4 = '01900000-0000-7000-8000-000000013114';
const ACT_1 = '01900000-0000-7000-8000-000000013121';
const ACT_2 = '01900000-0000-7000-8000-000000013122';
const USER_1 = '01900000-0000-7000-8000-000000013190';

function makeReelItem(over: Partial<HighlightReelItem> = {}): HighlightReelItem {
  return {
    highlightId: HL_1,
    meetingId: MEETING_1,
    meetingTitle: 'Họp chốt báo giá quý 4',
    meetingStartedAt: '2026-12-20T03:00:00.000Z',
    startSeconds: 135,
    endSeconds: 150,
    clipEndSeconds: 155,
    quote: 'Khách đề nghị chiết khấu 10% trên báo giá gói năm',
    speakerLabel: 'Anh Minh',
    captionSegments: [],
    mine: true,
    markedBy: null,
    hasAudio: true,
    hasVideo: false,
    durationSeconds: 1800,
    ...over,
  };
}

function makeActionRow(over: Partial<OpenActionItemRow> = {}): OpenActionItemRow {
  return {
    id: ACT_1,
    meetingId: MEETING_1,
    meetingTitle: 'Họp chốt báo giá quý 4',
    heldAt: '2026-12-20T03:00:00.000Z',
    title: 'Gửi bảng báo giá đã cập nhật cho kế toán',
    who: 'Lan',
    whoUserId: USER_1,
    assigneeSeat: 'Kinh doanh',
    when: '2026-12-25',
    whenDate: '2026-12-25',
    overdue: false,
    assigned: true,
    taskStatus: 'in_progress',
    flags: [],
    clean: true,
    links: [],
    isRecorder: true,
    ...over,
  };
}

describe('meeting-memory-timeline pure classifier & synthesizer (#13104)', () => {
  it('folds Vietnamese diacritics including đ/Đ and punctuation in linear time', () => {
    expect(foldVietnameseForMatch('Đã thống nhất Đặt Cọc 30% - Báo Giá!')).toBe(
      ' da thong nhat dat coc 30 bao gia ',
    );
    expect(foldVietnameseForMatch('Rủi ro chậm tiến độ vì đối thủ')).toBe(
      ' rui ro cham tien do vi doi thu ',
    );
    expect(foldVietnameseForMatch('')).toBe('');
    expect(foldVietnameseForMatch('   !!!   ')).toBe('');

    // Adversarial long string remains O(n) with zero regex backtracking.
    const longText = `${'a '.repeat(10_000)}báo giá`;
    expect(classifyHighlightSignal(longText)).toBe('pricing');
  });

  it('classifies VI (accented and unaccented) and EN pricing, risk, and decision keywords accurately', () => {
    // Pricing (VI + unaccented + EN)
    expect(classifyHighlightSignal('Khách xin báo giá gói 50 người')).toBe('pricing');
    expect(classifyHighlightSignal('De nghi chiet khau 15% khi thanh toan nam')).toBe('pricing');
    expect(classifyHighlightSignal('Khách hỏi mức đặt cọc và ngân sách quý 1')).toBe('pricing');
    expect(classifyHighlightSignal('We need a 10% discount on the enterprise quote')).toBe('pricing');
    expect(classifyHighlightSignal('Confirm budget and deposit schedule before Friday')).toBe('pricing');
    expect(classifyHighlightSignal('Final unit price looks reasonable')).toBe('pricing');

    // Risk (VI + unaccented + EN)
    expect(classifyHighlightSignal('Có rủi ro chậm bàn giao vì vướng tích hợp')).toBe('risk');
    expect(classifyHighlightSignal('Khach tu choi phuong an cu va nhac toi doi thu')).toBe('risk');
    expect(classifyHighlightSignal('Sợ trễ hạn hoặc phát sinh chi phí dẫn tới hủy')).toBe('risk');
    expect(classifyHighlightSignal('Major blocker from legal could delay launch')).toBe('risk');
    expect(classifyHighlightSignal('Strong objection about competitor pricing')).toBe('risk');

    // Decision (VI + unaccented + EN)
    expect(classifyHighlightSignal('Hai bên đã chốt lộ trình triển khai tuần sau')).toBe('decision');
    expect(classifyHighlightSignal('Da thong nhat va dong y ky phu luc')).toBe('decision');
    expect(classifyHighlightSignal('Ban giám đốc đã phê duyệt quyết định này')).toBe('decision');
    expect(classifyHighlightSignal('Team agreed and approved the rollout scope')).toBe('decision');
    expect(classifyHighlightSignal('Stakeholders decided to start pilot on Monday')).toBe('decision');

    // Word boundary & diacritic precision: everyday VI phrases must NOT false-match.
    expect(classifyHighlightSignal('Chào anh chị, hôm nay trời khá mát')).toBeNull();
    expect(classifyHighlightSignal('Chúng tôi sẽ giao hàng và chuyển hồ sơ sớm')).toBeNull();
    expect(classifyHighlightSignal('Cảm ơn anh chị đã tham gia cuộc họp hôm nay')).toBeNull();
    expect(classifyHighlightSignal('Mời anh tham gia ban chỉ đạo dự án')).toBeNull();
    expect(classifyHighlightSignal('Chuyên gia bán hàng sẽ hỗ trợ đào tạo')).toBeNull();
    expect(classifyHighlightSignal('Chuyên gia gọi lại vào chiều thứ năm')).toBeNull();
    expect(classifyHighlightSignal('Đang đợi thư xác nhận từ khách hàng')).toBeNull();
    expect(classifyHighlightSignal('Trao đổi thử phương án mới trong tuần này')).toBeNull();
    expect(classifyHighlightSignal('Chuyên gia đánh giá cao giá trị giải pháp này')).toBeNull();
    expect(classifyHighlightSignal('Đội ngũ chăm sóc khách hàng sẽ liên hệ lại')).toBeNull();
    expect(classifyHighlightSignal('Anh Huy sẽ phát huy tinh thần hỗ trợ nhóm')).toBeNull();
    expect(classifyHighlightSignal('Khách chốt giá 50 triệu')).toBe('pricing');

    // Negated agreements (direct, passive, adverbial, VI & EN) must NEVER be classified as decisions.
    expect(classifyHighlightSignal('Khách không đồng ý phương án này')).toBeNull();
    expect(classifyHighlightSignal('Hai bên chưa thống nhất lịch bàn giao')).toBeNull();
    expect(classifyHighlightSignal('Ban giám đốc chưa phê duyệt hồ sơ')).toBeNull();
    expect(classifyHighlightSignal('Hồ sơ chưa được phê duyệt')).toBeNull();
    expect(classifyHighlightSignal('Phương án không được thống nhất')).toBeNull();
    expect(classifyHighlightSignal('Khách chưa hoàn toàn đồng ý')).toBeNull();
    expect(classifyHighlightSignal('Ho so chua duoc phe duyet')).toBeNull();
    expect(classifyHighlightSignal('Khach khong dong y va chua chot hop dong')).toBeNull();
    expect(classifyHighlightSignal('Proposal was not approved by finance yet')).toBeNull();
    expect(classifyHighlightSignal('The proposal has not been approved')).toBeNull();
    expect(classifyHighlightSignal('not yet approved')).toBeNull();
    expect(classifyHighlightSignal('Team has not agreed on final scope')).toBeNull();

    // Blocked or pending approvals (even with an approver named between blocker and verb) must NOT be misclassified as decisions.
    expect(matchHighlightSignals('Rủi ro chậm tiến độ vì đang vướng phê duyệt bảo mật')).toEqual(['risk']);
    expect(matchHighlightSignals('Đang chờ phê duyệt ngân sách từ ban giám đốc')).toEqual(['pricing']);
    expect(matchHighlightSignals('Đang chờ ban giám đốc phê duyệt')).toEqual([]);
    expect(matchHighlightSignals('Chưa được ban giám đốc phê duyệt')).toEqual([]);
    expect(matchHighlightSignals('Cần phê duyệt tài liệu trước khi ký')).toEqual([]);
    expect(matchHighlightSignals('Dang cho phe duyet tu khach hang')).toEqual([]);
    expect(matchHighlightSignals('Dang doi phe duyet tu khach hang')).toEqual([]);
    expect(matchHighlightSignals('Dang cho ban giam doc phe duyet')).toEqual([]);
    expect(matchHighlightSignals('Dang doi ban giam doc dong y')).toEqual([]);
    expect(matchHighlightSignals('Awaiting approved budget from leadership')).toEqual(['pricing']);
    expect(matchHighlightSignals('Pending decision from security team')).toEqual([]);
    expect(matchHighlightSignals('Needs approved quote before kickoff')).toEqual(['pricing']);

    // Mixed Vietnamese-English negated quotes must honor Vietnamese negators/blockers.
    expect(matchHighlightSignals('Khách chưa approve phương án')).toEqual([]);
    expect(matchHighlightSignals('Khach chua approve phuong an')).toEqual([]);
    expect(matchHighlightSignals('Dự án không bị delay')).toEqual([]);
    expect(matchHighlightSignals('Không có blocker nào')).toEqual([]);
    expect(matchHighlightSignals('Khong co blocker nao')).toEqual([]);

    // Yes/no questions (punctuated or unpunctuated VI) must NOT be misclassified as decisions.
    expect(classifyHighlightSignal('Anh có đồng ý phương án này không?')).toBeNull();
    expect(classifyHighlightSignal('Anh có đồng ý phương án này không')).toBeNull();
    expect(classifyHighlightSignal('Đã chốt hợp đồng chưa?')).toBeNull();
    expect(classifyHighlightSignal('Da chot hop dong chua')).toBeNull();
    expect(classifyHighlightSignal('Do you agree with this scope?')).toBeNull();
    expect(matchHighlightSignals('Have we agreed on the quote?')).toEqual(['pricing']);
    expect(classifyHighlightSignal('Đồng ý, không vấn đề gì')).toBe('decision');

    // Accented Vietnamese words ("nó", "nợ") must NOT fold into English negator "no".
    expect(classifyHighlightSignal('Dự án nó bị delay hai tuần')).toBe('risk');
    expect(classifyHighlightSignal('Phần nợ kỹ thuật đã approved')).toBe('decision');

    // Unaccented "doi" ("đối tác") must NOT suppress real decisions, and "nhung" ("những") must NOT break negation.
    expect(classifyHighlightSignal('Doi tac dong y phuong an')).toBe('decision');
    expect(classifyHighlightSignal('Khong co nhung rui ro lon')).toBeNull();

    // Clause boundaries preserve positive decisions after an earlier negated clause.
    expect(classifyHighlightSignal('Không vấn đề gì, đồng ý triển khai')).toBe('decision');
    expect(classifyHighlightSignal('Chưa thống nhất lịch cũ, nhưng đã chốt phương án mới')).toBe('decision');

    // Ordinary deadline wording ("chậm nhất") and negated risk must NOT be misclassified as risk.
    expect(classifyHighlightSignal('Gửi báo giá chậm nhất thứ Sáu')).toBe('pricing');
    expect(classifyHighlightSignal('Hoàn thành trễ nhất ngày mai')).toBeNull();
    expect(classifyHighlightSignal('Cam kết bàn giao không chậm trễ')).toBeNull();
    expect(classifyHighlightSignal('Dự án không bị chậm trễ theo kế hoạch')).toBeNull();
    expect(classifyHighlightSignal('Không bị vướng thủ tục pháp lý')).toBeNull();
    expect(classifyHighlightSignal('Không còn rủi ro nào được ghi nhận')).toBeNull();
    expect(classifyHighlightSignal('Khách không hủy hợp đồng')).toBeNull();
    expect(classifyHighlightSignal('Delivery is not delayed this week')).toBeNull();
    expect(classifyHighlightSignal('No risk found for this milestone')).toBeNull();

    // Unaccented "noi dung" / "su dung" must NOT suppress real decisions.
    expect(classifyHighlightSignal('Noi dung da thong nhat voi khach hang')).toBe('decision');
  });

  it('returns all matched signals and prioritizes risk > pricing > decision deterministically', () => {
    expect(matchHighlightSignals('Chốt báo giá nhưng có rủi ro chậm tiến độ')).toEqual([
      'risk',
      'pricing',
      'decision',
    ]);
    expect(classifyHighlightSignal('Chốt báo giá nhưng có rủi ro chậm tiến độ')).toBe('risk');
    expect(classifyHighlightSignal('Đã chốt báo giá giảm 10%')).toBe('pricing');
  });

  it('computes Vietnam UTC+7 calendar day overdue boundaries deterministically', () => {
    // 2026-12-25T16:59:59Z === 2026-12-25 23:59:59 UTC+7 -> due 2026-12-25 is still today (not overdue).
    const beforeMidnightVn = new Date('2026-12-25T16:59:59.000Z');
    // 2026-12-25T17:00:00Z === 2026-12-26 00:00:00 UTC+7 -> due 2026-12-25 is now overdue.
    const afterMidnightVn = new Date('2026-12-25T17:00:00.000Z');

    expect(isCommitmentOverdueVietnam('2026-12-25', beforeMidnightVn, true)).toBe(false);
    expect(isCommitmentOverdueVietnam('2026-12-25', afterMidnightVn, false)).toBe(true);
    expect(isCommitmentOverdueVietnam('2026-12-26', afterMidnightVn, false)).toBe(false);
    // Invalid date falls back to server flag without throwing.
    expect(isCommitmentOverdueVietnam('2026-02-30', afterMidnightVn, true)).toBe(true);
    expect(isCommitmentOverdueVietnam(null, afterMidnightVn, false)).toBe(false);
  });

  it('merges highlights, published decisions, and open commitments while filtering drafts, unclassified quotes, and raw UUIDs', () => {
    const reel: HighlightReel = {
      truncated: false,
      items: [
        makeReelItem({
          highlightId: HL_1,
          meetingId: MEETING_1,
          startSeconds: 135,
          quote: 'Đề nghị chiết khấu 10% trên báo giá',
          speakerLabel: 'Chị Hương',
        }),
        makeReelItem({
          highlightId: HL_2,
          meetingId: MEETING_1,
          startSeconds: 240,
          quote: 'Rủi ro đối thủ chào gói thấp hơn',
          speakerLabel: MEETING_1, // raw UUID speaker must be suppressed
        }),
        makeReelItem({
          highlightId: HL_3,
          meetingId: MEETING_2,
          meetingTitle: 'Họp thống nhất triển khai',
          meetingStartedAt: '2026-12-18T02:00:00.000Z',
          startSeconds: 65,
          quote: 'Đã chốt triển khai giai đoạn 1 vào tháng 1',
          speakerLabel: 'Anh Nam',
        }),
        makeReelItem({
          highlightId: HL_4,
          meetingId: MEETING_2,
          startSeconds: 90,
          quote: 'Cảm ơn mọi người đã tham dự buổi sáng hôm nay', // unclassified -> skipped
        }),
      ],
    };

    const decisionsRegister: DecisionRegister = {
      hasMore: false,
      series: [],
      deals: [],
      projects: [],
      dealOptions: [],
      projectOptions: [],
      rows: [
        // Exact duplicate of HL_3 text in MEETING_2 -> deduped in favor of highlight with [mm:ss] jump
        {
          meetingId: MEETING_2,
          meetingTitle: 'Họp thống nhất triển khai',
          heldAt: '2026-12-18T02:00:00.000Z',
          heldOn: '2026-12-18',
          seriesId: null,
          position: 1,
          text: 'Đã chốt triển khai giai đoạn 1 vào tháng 1',
        },
        {
          meetingId: MEETING_1,
          meetingTitle: 'Họp chốt báo giá quý 4',
          heldAt: '2026-12-20T03:00:00.000Z',
          heldOn: '2026-12-20',
          seriesId: null,
          position: 2,
          text: 'Áp dụng thanh toán hai đợt 50/50',
        },
        // Structural draft guard (ADR-0047)
        {
          meetingId: MEETING_1,
          meetingTitle: 'Họp chốt báo giá quý 4',
          heldAt: '2026-12-20T03:00:00.000Z',
          heldOn: '2026-12-20',
          seriesId: null,
          position: 3,
          text: 'Bản nháp không được lộ',
          stage: 'draft',
        } as unknown as DecisionRegister['rows'][number],
      ],
    };

    const openActions: OpenActionItemsResponse = {
      hasMore: false,
      totalOpen: 2,
      overdueCount: 0,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
      rows: [
        makeActionRow({ id: ACT_1, whenDate: '2026-12-25', overdue: false }),
        makeActionRow({
          id: ACT_2,
          title: 'Gửi hồ sơ năng lực cho bộ phận mua hàng',
          whenDate: '2026-12-28',
          overdue: false,
          whoUserId: null,
          who: 'Huy',
          assigneeSeat: null,
        }),
      ],
    };

    const model = buildMeetingMemoryTimeline({
      meetings: [
        { meetingId: MEETING_1, title: 'Họp chốt báo giá quý 4', startedAt: '2026-12-20T03:00:00.000Z' },
        { meetingId: MEETING_2, title: 'Họp thống nhất triển khai', startedAt: '2026-12-18T02:00:00.000Z' },
        { meetingId: MEETING_3, title: 'Họp khảo sát nhu cầu', startedAt: '2026-12-10T02:00:00.000Z' },
        { meetingId: MEETING_4, title: 'Họp giới thiệu ban đầu', startedAt: '2026-12-01T02:00:00.000Z' },
      ],
      members: [{ userId: USER_1, displayName: 'Nguyễn Lan', email: 'lan@example.com' }],
      highlightReel: reel,
      decisionsRegister,
      openActions,
      now: new Date('2026-12-26T01:00:00.000Z'), // 2026-12-26 08:00+07 -> ACT_1 (2026-12-25) is overdue
    });

    expect(model.todayVietnam).toBe('2026-12-26');
    expect(model.counts).toEqual({
      linkedMeetings: 4,
      linkedDecisionsCount: 0,
      openCommitments: 2,
      loadedOpenCommitments: 2,
      overdueCommitments: 1,
      pricing: 1,
      risk: 1,
      decision: 2,
      all: 6,
    });

    // Latest meetings footer capped at 3 newest first
    expect(model.latestMeetings).toHaveLength(MEETING_MEMORY_LATEST_MEETINGS_LIMIT);
    expect(model.latestMeetings.map((m) => m.meetingId)).toEqual([MEETING_1, MEETING_2, MEETING_3]);

    // Overdue commitment sorted first
    expect(model.entries[0]?.entryKind).toBe('commitment');
    if (model.entries[0]?.entryKind === 'commitment') {
      expect(model.entries[0].overdue).toBe(true);
      expect(model.entries[0].owner).toBe('Nguyễn Lan');
    }

    // Raw UUID speaker suppressed on HL_2
    const riskEntry = filterMeetingMemoryEntries(model.entries, 'risk')[0];
    expect(riskEntry?.entryKind).toBe('moment');
    if (riskEntry?.entryKind === 'moment') {
      expect(riskEntry.speakerLabel).toBeNull();
      expect(riskEntry.timestampLabel).toBe('04:00');
    }

    // Filter checks (including multi-signal membership)
    expect(filterMeetingMemoryEntries(model.entries, 'pricing')).toHaveLength(1);
    expect(filterMeetingMemoryEntries(model.entries, 'risk')).toHaveLength(1);
    expect(filterMeetingMemoryEntries(model.entries, 'decision')).toHaveLength(2);
    expect(filterMeetingMemoryEntries(model.entries, 'open')).toHaveLength(2);
    // Draft never leaked
    expect(model.entries.some((e) => (e.entryKind === 'moment' ? e.excerpt : e.text).includes('Bản nháp'))).toBe(false);

    // Long quote (>220 chars) with matched keyword past the cut centers the excerpt on the matched signal.
    const filler =
      'Buổi họp hôm nay tổng kết lại toàn bộ các đầu việc đã hoàn thành trong hai tuần vừa qua của nhóm vận hành và nhóm kỹ thuật cùng các phản hồi tích cực từ phòng hỗ trợ khách hàng trong giai đoạn thử nghiệm nội bộ tại văn phòng chính. ';
    const longQuote = `${filler}Đội kỹ thuật cảnh báo rủi ro chậm tiến độ tích hợp cổng thanh toán do vướng hồ sơ bảo mật.`;
    expect(longQuote.length).toBeGreaterThan(240);
    const longQuoteModel = buildMeetingMemoryTimeline({
      meetings: [{ meetingId: MEETING_1, title: 'Họp tổng kết', startedAt: '2026-12-20T03:00:00.000Z' }],
      highlightReel: {
        truncated: false,
        items: [makeReelItem({ highlightId: HL_1, meetingId: MEETING_1, quote: longQuote })],
      },
      decisionsRegister: {
        hasMore: false,
        series: [],
        deals: [],
        projects: [],
        dealOptions: [],
        projectOptions: [],
        rows: [
          {
            meetingId: MEETING_1,
            meetingTitle: 'Họp tổng kết',
            heldAt: '2026-12-20T03:00:00.000Z',
            heldOn: '2026-12-20',
            seriesId: null,
            position: 1,
            text: `${filler}Phê duyệt gói triển khai chi nhánh miền Bắc.`,
          },
          {
            meetingId: MEETING_1,
            meetingTitle: 'Họp tổng kết',
            heldAt: '2026-12-20T03:00:00.000Z',
            heldOn: '2026-12-20',
            seriesId: null,
            position: 2,
            text: `${filler}Phê duyệt gói triển khai chi nhánh miền Nam.`,
          },
        ],
      },
    });
    expect(longQuoteModel.counts.decision).toBe(2);
    expect(longQuoteModel.entries).toHaveLength(3);
    const longRiskEntry = filterMeetingMemoryEntries(longQuoteModel.entries, 'risk')[0]!;
    expect(longRiskEntry.entryKind).toBe('moment');
    if (longRiskEntry.entryKind === 'moment') {
      expect(longRiskEntry.signal).toBe('risk');
      expect(longRiskEntry.excerpt.length).toBeLessThanOrEqual(220);
      expect(longRiskEntry.excerpt).toContain('rủi ro chậm tiến độ');
    }

    // Multi-signal quote ("Đã chốt báo giá giảm 10%") appears under BOTH pricing and decision filters.
    const multiSignalModel = buildMeetingMemoryTimeline({
      meetings: [{ meetingId: MEETING_1, title: 'Họp chốt giá', startedAt: '2026-12-20T03:00:00.000Z', decisions: 25 }],
      highlightReel: {
        truncated: false,
        items: [makeReelItem({ highlightId: HL_1, quote: 'Đã chốt báo giá giảm 10%' })],
      },
      decisionsRegister: {
        hasMore: true,
        rows: [],
        series: [],
        deals: [],
        projects: [],
        dealOptions: [],
        projectOptions: [],
      },
    });
    expect(multiSignalModel.counts.pricing).toBe(1);
    expect(multiSignalModel.counts.decision).toBe(1);
    expect(multiSignalModel.decisionsHasMore).toBe(true);
    expect(multiSignalModel.counts.linkedDecisionsCount).toBe(25);
    expect(filterMeetingMemoryEntries(multiSignalModel.entries, 'pricing')).toHaveLength(1);
    expect(filterMeetingMemoryEntries(multiSignalModel.entries, 'decision')).toHaveLength(1);

    // Null meetingStartedAt on highlight falls back to heldAt from openActions so recent highlights don't sink last.
    const nullStartFallback = buildMeetingMemoryTimeline({
      meetings: [
        { meetingId: MEETING_1, title: 'Họp mới không có startedAt', startedAt: null },
        { meetingId: MEETING_2, title: 'Họp cũ hơn', startedAt: '2026-12-10T02:00:00.000Z' },
      ],
      highlightReel: {
        truncated: false,
        items: [
          makeReelItem({
            highlightId: HL_1,
            meetingId: MEETING_1,
            meetingStartedAt: null,
            quote: 'Rủi ro đối thủ giảm giá mạnh',
          }),
          makeReelItem({
            highlightId: HL_2,
            meetingId: MEETING_2,
            meetingStartedAt: '2026-12-10T02:00:00.000Z',
            quote: 'Báo giá gói chuẩn 80 triệu',
          }),
        ],
      },
      openActions: {
        hasMore: false,
        totalOpen: 1,
        overdueCount: 0,
        partyOptions: [],
        dealOptions: [],
        projectOptions: [],
        rows: [
          makeActionRow({
            id: ACT_1,
            meetingId: MEETING_1,
            heldAt: '2026-12-24T05:00:00.000Z',
            whenDate: '2026-12-30',
            overdue: false,
          }),
        ],
      },
      now: new Date('2026-12-25T01:00:00.000Z'),
    });
    expect(nullStartFallback.entries[0]?.id).toBe(`hl:${HL_1}`);
  });

  it('enforces strict role allowlist, safe UUID title fallback, and VI/EN copy without em dashes', () => {
    expect(canReadMeetingMemory('owner')).toBe(true);
    expect(canReadMeetingMemory('admin')).toBe(true);
    expect(canReadMeetingMemory('member')).toBe(true);
    expect(canReadMeetingMemory('viewer')).toBe(false);
    expect(canReadMeetingMemory('guest')).toBe(false);
    expect(canReadMeetingMemory('')).toBe(false);
    expect(canReadMeetingMemory(null)).toBe(false);
    expect(canReadMeetingMemory(undefined)).toBe(false);

    expect(resolveMeetingMemoryLocale('vi')).toBe('vi');
    expect(resolveMeetingMemoryLocale('vi-VN')).toBe('vi');
    expect(resolveMeetingMemoryLocale('en')).toBe('en');
    expect(resolveMeetingMemoryLocale('en-US')).toBe('en');

    const latest = selectLatestLinkedMeetings(
      [
        { meetingId: MEETING_3, title: 'Cuộc họp cũ', startedAt: '2026-12-10T02:00:00.000Z' },
        { meetingId: MEETING_1, title: MEETING_1, startedAt: null },
        { meetingId: MEETING_2, title: 'Cuộc họp mới', startedAt: '2026-12-20T02:00:00.000Z' },
      ],
      3,
      'Cuộc họp',
    );
    expect(latest.map((m) => m.meetingId)).toEqual([MEETING_2, MEETING_3, MEETING_1]);
    expect(latest[2]?.title).toBe('Cuộc họp');

    for (const locale of ['vi', 'en'] as const) {
      const copy = MEETING_MEMORY_COPY[locale];
      const strings = [
        copy.heading,
        copy.filterGroupLabel,
        ...Object.values(copy.filters),
        ...Object.values(copy.signalBadge),
        copy.commitmentBadge,
        copy.overdueBadge,
        copy.errorLinks,
        copy.retryLabel,
        copy.errorFull,
        copy.errorPartial,
        copy.truncatedNotice,
        copy.decisionsTruncatedNotice,
        copy.openActionsTruncatedNotice,
        copy.emptyAll,
        ...Object.values(copy.emptyFilter),
        copy.footerMeetingsLabel,
        copy.openReelLabel,
      ];
      for (const text of strings) {
        expect(text).not.toContain('\u2014');
        expect(text).not.toContain('Hỏi ');
      }
    }
  });
});
