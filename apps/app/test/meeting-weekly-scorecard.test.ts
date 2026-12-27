// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for Initiative 4L-2 (#13008):
// Vietnam UTC+7 Mon-Sun WoW math, Customer/Deal/Project highlights rollup (human names only),
// linear-time PII/UUID/token/media-URL/BiDi scrubber, 3-format scrubbed executive exports
// (Zalo/Email, Markdown .md, CSP-safe XSS-escaped A4 PDF HTML), weekly 5+1 highlights filter,
// and Sales/CS 0-100 Call Scorecard Rubric engine with manual overrides and ADR-0047 visibility.
import { describe, expect, it } from 'vitest';
import type {
  DecisionRegister,
  HighlightReelItem,
  LoadWeek,
  MeetingLink,
  MeetingListItem,
  MeetingResults,
  OpenActionItemsResponse,
  TrackerWeek,
  TranscriptSegment,
} from '@ludy/kernel-contract';
import { buildMeetingCoachingScorecard } from '../src/lib/meeting-coaching-scorecard.ts';
import {
  buildCallScorecardRubric,
  buildWeeklyDigestPrintHtml,
  computeWeeklyExecutiveDigest,
  detectDefaultRubricMode,
  filterHighlightsToVietnamWeek,
  formatCallScorecardCopyText,
  formatCallScorecardMarkdown,
  formatWeeklyDigestMarkdown,
  formatWeeklyDigestZaloText,
  getVietnamWeekBounds,
  gradeForRubricScore,
  scrubExecutiveMultiline,
  scrubExecutiveText,
} from '../src/lib/meeting-weekly-scorecard.ts';

const U_LAN = '11111111-1111-4111-8111-111111111101';
const M_THIS_1 = '01900000-0000-7000-8000-000000001001';
const M_THIS_2 = '01900000-0000-7000-8000-000000001002';
const M_LAST_1 = '01900000-0000-7000-8000-000000001003';
const DEAL_1 = '22222222-2222-4222-8222-222222222001';
const PARTY_1 = '33333333-3333-4333-8333-333333333001';
const PROJECT_1 = '44444444-4444-4444-8444-444444444001';
const ACT_1 = '55555555-5555-4555-8555-555555555001';
const ACT_2 = '55555555-5555-4555-8555-555555555002';
const HL_1 = '66666666-6666-4666-8666-666666666001';
const HL_OLD = '66666666-6666-4666-8666-666666666002';

function makeMeeting(overrides: Partial<MeetingListItem> & { id: string }): MeetingListItem {
  return {
    title: 'Cuộc họp mẫu',
    language: 'vi',
    visibility: 'org',
    status: 'completed',
    recorderUserId: U_LAN,
    startedAt: '2026-12-23T02:00:00.000Z',
    endedAt: '2026-12-23T02:30:00.000Z',
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'customer',
    place: null,
    audioRetentionDate: '2027-01-31',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: 'meet',
    readersCount: 3,
    createdAt: '2026-12-23T02:00:00.000Z',
    updatedAt: '2026-12-23T02:30:00.000Z',
    labels: [],
    links: [],
    openActionCount: 0,
    ...overrides,
  };
}

describe('meeting-weekly-scorecard pure engine (#13008)', () => {
  it('computes Vietnam UTC+7 Mon-Sun week bounds accurately across UTC midnight boundary', () => {
    // Sunday 2026-12-20 18:30:00Z is Monday 2026-12-21 01:30:00+07:00 in Vietnam!
    const vnMondayEarlyMs = Date.parse('2026-12-20T18:30:00.000Z');
    const bounds = getVietnamWeekBounds(vnMondayEarlyMs);
    expect(bounds).toEqual({
      todayDay: '2026-12-21',
      thisWeekStart: '2026-12-21',
      thisWeekEnd: '2026-12-27',
      lastWeekStart: '2026-12-14',
      lastWeekEnd: '2026-12-20',
    });

    // Sunday 2026-12-27 16:59:59Z is Sunday 2026-12-27 23:59:59+07:00 in Vietnam.
    const vnSundayLateMs = Date.parse('2026-12-27T16:59:59.000Z');
    const sundayBounds = getVietnamWeekBounds(vnSundayLateMs);
    expect(sundayBounds.thisWeekStart).toBe('2026-12-21');
    expect(sundayBounds.thisWeekEnd).toBe('2026-12-27');
  });

  it('scrubs PII, emails, phone numbers, UUIDs, JWTs, API tokens, media URLs, BiDi chars, and em dashes in linear time', () => {
    const fakeJwt = ['eyJheader001', 'eyJpayload002', 'signature003'].join('.');
    const fakeApiKey = ['tok', 'demo', '1111222233334444'].join('_');
    const dirty =
      `Liên hệ lan.nguyen@example.com hoặc SĐT:0912345678 / tel:+84912345678 / 0912 345 678\u202E ` +
      `UUID ${DEAL_1} \u2014 token Bearer abcdefghijklmnop12== ` +
      `jwt ${fakeJwt} ` +
      `url https://cdn.example.com/media/abc?ticket=ticket001 /api/meetings/123/media?sig=abc ` +
      `key ${fakeApiKey}`;

    const cleaned = scrubExecutiveText(dirty, 'vi');
    expect(cleaned).not.toContain('lan.nguyen@example.com');
    expect(cleaned).not.toContain('0912345678');
    expect(cleaned).not.toContain('912345678');
    expect(cleaned).not.toContain('0912 345 678');
    expect(cleaned).not.toContain(DEAL_1);
    expect(cleaned).not.toContain('\u202E');
    expect(cleaned).not.toContain('\u2014');
    expect(cleaned).not.toContain(fakeJwt);
    expect(cleaned).not.toContain('abcdefghijklmnop12');
    expect(cleaned).not.toContain('==');
    expect(cleaned).not.toContain('cdn.example.com');
    expect(cleaned).not.toContain('ticket001');
    expect(cleaned).not.toContain('/api/meetings/');
    expect(cleaned).not.toContain(fakeApiKey);
    expect(cleaned).toContain('[email đã ẩn]');
    expect(cleaned).toContain('[số điện thoại đã ẩn]');
    expect(cleaned).toContain('[liên kết đã ẩn]');
    expect(cleaned).toContain('[đã ẩn]');

    // Dates like 2026-12-25 must NOT be mistakenly scrubbed as phone numbers.
    expect(scrubExecutiveText('Lịch họp ngày 2026-12-25 lúc 09:30', 'vi')).toBe(
      'Lịch họp ngày 2026-12-25 lúc 09:30',
    );

    // Adversarial long string remains linear-time.
    const start = Date.now();
    const longInput = 'a@b '.repeat(3000) + '0'.repeat(3000);
    scrubExecutiveMultiline(longInput, 'vi');
    expect(Date.now() - start).toBeLessThan(200);
  });

  it('computes WoW deltas, Customer/Deal/Project highlights without UUID leaks, and filters 5+1 highlights to current Vietnam week', () => {
    const nowMs = Date.parse('2026-12-24T04:00:00.000Z'); // Thu 2026-12-24 11:00 UTC+7
    const meetings: MeetingListItem[] = [
      makeMeeting({
        id: M_THIS_1,
        title: `Họp chốt báo giá Công ty Minh Phát (${M_THIS_1})`,
        startedAt: '2026-12-22T03:00:00.000Z',
        lengthSeconds: 2700, // 45m
        hasTranscript: true,
        links: [
          { kind: 'deal', id: DEAL_1, name: `Gói CRM 50 ghế (${DEAL_1})` },
          { kind: 'party', id: PARTY_1, name: 'Công ty Minh Phát' },
        ],
      }),
      makeMeeting({
        id: M_THIS_2,
        title: 'Triển khai dự án Sao Mai',
        startedAt: '2026-12-23T08:00:00.000Z',
        lengthSeconds: 1800, // 30m
        hasTranscript: false,
        links: [{ kind: 'project', id: PROJECT_1, name: 'Dự án Sao Mai' }],
      }),
      makeMeeting({
        id: M_LAST_1,
        title: 'Họp tuần trước',
        startedAt: '2026-12-16T03:00:00.000Z',
        lengthSeconds: 1800, // 30m
        hasTranscript: true,
        links: [],
      }),
    ];

    const decisions: DecisionRegister = {
      rows: [
        {
          meetingId: M_THIS_1,
          meetingTitle: 'Họp chốt báo giá Công ty Minh Phát',
          heldAt: '2026-12-22T03:00:00.000Z',
          heldOn: '2026-12-22',
          seriesId: null,
          position: 1,
          text: 'Chốt gửi bảng báo giá 50 ghế cho lan@example.com trước thứ Sáu.',
        },
        {
          meetingId: M_LAST_1,
          meetingTitle: 'Họp tuần trước',
          heldAt: '2026-12-16T03:00:00.000Z',
          heldOn: '2026-12-16',
          seriesId: null,
          position: 1,
          text: 'Quyết định tuần trước.',
        },
      ],
      hasMore: false,
      series: [],
      deals: [DEAL_1],
      projects: [PROJECT_1],
      dealOptions: [{ id: DEAL_1, name: 'Gói CRM 50 ghế' }],
      projectOptions: [{ id: PROJECT_1, name: 'Dự án Sao Mai' }],
    };

    const openActions: OpenActionItemsResponse = {
      rows: [
        {
          id: ACT_1,
          meetingId: M_THIS_1,
          meetingTitle: 'Họp chốt báo giá Công ty Minh Phát',
          heldAt: '2026-12-22T03:00:00.000Z',
          title: 'Gửi hợp đồng mẫu',
          who: 'Chị Lan',
          whoUserId: U_LAN,
          assigneeSeat: null,
          when: '2026-12-20',
          whenDate: '2026-12-20',
          overdue: true,
          assigned: false,
          taskStatus: null,
          flags: [],
          clean: false,
          links: [{ kind: 'deal', id: DEAL_1, name: 'Gói CRM 50 ghế' }],
          isRecorder: true,
        },
        {
          id: ACT_2,
          meetingId: M_THIS_2,
          meetingTitle: 'Triển khai dự án Sao Mai',
          heldAt: '2026-12-23T08:00:00.000Z',
          title: 'Hoàn tất checklist nghiệm thu',
          who: 'Anh Tuấn',
          whoUserId: U_LAN,
          assigneeSeat: 'PM',
          when: '2026-12-25',
          whenDate: '2026-12-25',
          overdue: false,
          assigned: true,
          taskStatus: 'in_progress',
          flags: [],
          clean: true,
          links: [{ kind: 'project', id: PROJECT_1, name: 'Dự án Sao Mai' }],
          isRecorder: true,
        },
      ],
      hasMore: false,
      totalOpen: 2,
      overdueCount: 1,
      partyOptions: [{ id: PARTY_1, name: 'Công ty Minh Phát' }],
      dealOptions: [{ id: DEAL_1, name: 'Gói CRM 50 ghế' }],
      projectOptions: [{ id: PROJECT_1, name: 'Dự án Sao Mai' }],
    };

    const trackerWeek: TrackerWeek = {
      weekStart: '2026-12-21',
      weekEnd: '2026-12-27',
      tracked: 1,
      meetings: 2,
      cut: false,
      terms: [{ id: '77777777-7777-4777-8777-777777777001', term: 'báo giá', count: 4, meetings: [], moreMeetings: 0 }],
    };

    const loadWeek: LoadWeek = {
      weeksBack: 0,
      weekStart: '2026-12-21',
      weekEnd: '2026-12-27',
      meetings: 2,
      personMinutes: 150,
      members: [],
      series: [],
      seriesCut: false,
      readCut: false,
    };

    const reelItems: HighlightReelItem[] = [
      {
        highlightId: HL_1,
        meetingId: M_THIS_1,
        meetingTitle: `Họp chốt báo giá (${M_THIS_1})`,
        meetingStartedAt: '2026-12-22T03:00:00.000Z',
        startSeconds: 95,
        endSeconds: 112,
        clipEndSeconds: 112,
        quote: 'Khách đồng ý chốt nếu gọi số 0912345678 trước thứ Sáu.',
        speakerLabel: 'Chị Lan',
        captionSegments: [],
        mine: true,
        markedBy: 'Chị Lan',
        hasAudio: true,
        hasVideo: false,
        durationSeconds: 2700,
      },
      {
        highlightId: HL_OLD,
        meetingId: M_LAST_1,
        meetingTitle: 'Họp tuần trước',
        meetingStartedAt: '2026-12-16T03:00:00.000Z',
        startSeconds: 30,
        endSeconds: 45,
        clipEndSeconds: 45,
        quote: 'Điểm nhấn tuần trước phải bị lọc bỏ.',
        speakerLabel: 'Anh Tuấn',
        captionSegments: [],
        mine: false,
        markedBy: null,
        hasAudio: true,
        hasVideo: false,
        durationSeconds: 1800,
      },
    ];

    const digest = computeWeeklyExecutiveDigest({
      meetings,
      decisions,
      openActions,
      trackerWeek,
      loadWeek,
      highlights: reelItems,
      nowMs,
      locale: 'vi',
    });

    expect(digest.meetingsCount).toEqual({ thisWeek: 2, lastWeek: 1, delta: 1, deltaPct: 100 });
    expect(digest.durationMinutes).toEqual({ thisWeek: 75, lastWeek: 30, delta: 45, deltaPct: 150 });
    expect(digest.decisionsCount).toEqual({ thisWeek: 1, lastWeek: 1, delta: 0, deltaPct: 0 });
    expect(digest.actions.openCount).toBe(2);
    expect(digest.actions.overdueCount).toBe(1);
    expect(digest.actions.dueThisWeekCount).toBe(1);
    expect(digest.actions.unassignedCount).toBe(1);
    expect(digest.crmProjectLinkage.thisWeekPct).toBe(100);
    expect(digest.crmProjectLinkage.lastWeekPct).toBe(0);
    expect(digest.crmProjectLinkage.deltaPoints).toBe(100);
    expect(digest.transcriptCoverage.thisWeekPct).toBe(50);
    expect(digest.transcriptCoverage.lastWeekPct).toBe(100);
    expect(digest.transcriptCoverage.deltaPoints).toBe(-50);

    // Entity highlights rollup uses human display names ONLY, zero raw UUIDs.
    expect(digest.entityHighlights).toHaveLength(3);
    const dealRow = digest.entityHighlights.find((e) => e.kind === 'deal');
    expect(dealRow?.displayName).toBe('Gói CRM 50 ghế');
    expect(dealRow?.displayName).not.toContain(DEAL_1);
    expect(dealRow?.overdueActionsCount).toBe(1);
    expect(dealRow?.latestDecisionText).not.toContain('lan@example.com');

    // Only this week's 5+1 highlight survives filtering, with phone number scrubbed.
    expect(digest.highlights).toHaveLength(1);
    expect(digest.highlights[0]?.timestampLabel).toBe('1:35');
    expect(digest.highlights[0]?.quote).not.toContain('0912345678');
    expect(digest.highlights[0]?.meetingTitle).not.toContain(M_THIS_1);

    // Direct helper test on filterHighlightsToVietnamWeek.
    const onlyThisWeek = filterHighlightsToVietnamWeek(reelItems, digest.bounds, 'vi');
    expect(onlyThisWeek).toHaveLength(1);

    // 3-format scrubbed exports: Zalo/Email, Markdown, and CSP-safe XSS-escaped A4 PDF HTML.
    const zalo = formatWeeklyDigestZaloText(digest);
    expect(zalo).toContain('BÁO CÁO ĐIỀU HÀNH CUỘC HỌP TUẦN');
    expect(zalo).toContain('Gói CRM 50 ghế');
    expect(zalo).toContain('[1:35]');
    expect(zalo).not.toContain(DEAL_1);
    expect(zalo).not.toContain(M_THIS_1);
    expect(zalo).not.toContain('lan@example.com');
    expect(zalo).not.toContain('0912345678');
    expect(zalo).not.toContain('\u2014');

    const md = formatWeeklyDigestMarkdown(digest);
    expect(md).toContain('# Báo cáo điều hành cuộc họp tuần');
    expect(md).toContain('| Chỉ số | Tuần này | Tuần trước | Chênh lệch |');
    expect(md).toContain('Gói CRM 50 ghế');
    expect(md).toContain('  - Quyết định:');
    expect(md).not.toContain(DEAL_1);
    expect(md).not.toContain('0912345678');
    expect(md).not.toContain('\u2014');

    // Inject XSS payloads into entity display name & quote to verify CSP-safe HTML escaping.
    const xssDigest = computeWeeklyExecutiveDigest({
      meetings: [
        makeMeeting({
          id: M_THIS_1,
          title: '<script>alert(1)</script> Cuộc họp',
          startedAt: '2026-12-22T03:00:00.000Z',
          links: [{ kind: 'deal', id: DEAL_1, name: '<img src=x onerror=alert(1)> Deal A' }],
        }),
      ],
      nowMs,
      locale: 'vi',
    });
    const html = buildWeeklyDigestPrintHtml(xssDigest);
    expect(html).toContain('Content-Security-Policy');
    expect(html).toContain("default-src 'none'");
    expect(html).toContain('name="referrer" content="no-referrer"');
    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; Deal A');
    expect(html).not.toContain(DEAL_1);
    expect(html).not.toContain('\u2014');
  });

  it('auto-detects rubric mode, scores 0-100 with grades, supports manual overrides, enforces ADR-0047, and scrubs coaching exports', () => {
    const dealLinks: MeetingLink[] = [
      {
        id: '88888888-8888-4888-8888-888888888001',
        meetingId: M_THIS_1,
        kind: 'deal',
        targetId: DEAL_1,
        label: `Cơ hội Minh Phát (${DEAL_1})`,
        createdBy: U_LAN,
        createdAt: '2026-12-22T03:00:00.000Z',
      },
    ];
    const partyLinks: MeetingLink[] = [
      {
        id: '88888888-8888-4888-8888-888888888002',
        meetingId: M_THIS_1,
        kind: 'party',
        targetId: PARTY_1,
        label: 'Công ty Minh Phát',
        createdBy: U_LAN,
        createdAt: '2026-12-22T03:00:00.000Z',
      },
    ];

    expect(detectDefaultRubricMode({ links: dealLinks, meetingTitle: 'Họp định kỳ' })).toBe('sales_bant_vn');
    expect(detectDefaultRubricMode({ links: [], meetingTitle: 'CSKH & Gia hạn hợp đồng Q1' })).toBe('cs_renewal');
    expect(detectDefaultRubricMode({ links: partyLinks, meetingTitle: 'Họp đồng hành' })).toBe('cs_renewal');
    expect(detectDefaultRubricMode({ links: [], meetingTitle: 'Họp giao ban nội bộ' })).toBe('general');

    const segments: TranscriptSegment[] = [
      {
        id: 'seg-1',
        startSeconds: 10,
        endSeconds: 45,
        speakerLabel: 'Chị Lan',
        text: 'Anh chia sẻ thêm nhu cầu và khó khăn hiện tại của đội bán hàng được không?',
        stage: 'published',
        corrected: false,
        source: 'ludy',
      },
      {
        id: 'seg-2',
        startSeconds: 45,
        endSeconds: 85,
        speakerLabel: 'Anh Minh',
        text: 'Bên anh cần báo giá gói 50 người và đang băn khoăn rủi ro chuyển dữ liệu.',
        stage: 'published',
        corrected: false,
        source: 'ludy',
      },
      {
        id: 'seg-3',
        startSeconds: 85,
        endSeconds: 115,
        speakerLabel: 'Chị Lan',
        text: 'Anh có muốn bên em gửi báo giá chi tiết và chốt tiến độ triển khai tuần sau không?',
        stage: 'published',
        corrected: false,
        source: 'ludy',
      },
      {
        id: 'seg-draft',
        startSeconds: 115,
        endSeconds: 150,
        speakerLabel: 'Bản Nháp',
        text: 'Băn khoăn ẩn trong bản nháp về giá cao quá.',
        stage: 'draft',
        corrected: false,
        source: 'ludy',
      },
    ];

    const results: MeetingResults = {
      meetingId: M_THIS_1,
      isRecorder: false,
      published: {
        id: 'res-1',
        feature: 'manual',
        stage: 'published',
        summary: 'Trao đổi nhu cầu, báo giá gói 50 người và xử lý băn khoăn chuyển dữ liệu.',
        decisions: ['Thống nhất gửi báo giá chuẩn trước thứ Sáu.'],
        tainted: false,
      },
      draft: null,
      items: [
        {
          id: 'act-1',
          stage: 'published',
          status: 'suggested',
          title: 'Gửi báo giá chuẩn',
          who: 'Chị Lan',
          whoUserId: U_LAN,
          when: 'Thứ Sáu',
          whenDate: '2026-12-25',
          transcriptSeconds: 90,
          flags: [],
          tainted: false,
          taskId: null,
          positions: [],
          clean: true,
          suggestion: null,
        },
      ],
      transcriptDraft: 1,
      transcriptUnread: 0,
      transcriptUnreadKey: '',
    };

    const baseModel = buildMeetingCoachingScorecard({
      meetingTitle: 'Tư vấn gói CRM 50 ghế',
      segments,
      isRecorder: false,
      results,
      links: dealLinks,
    });
    expect(baseModel).not.toBeNull();

    const rubric = buildCallScorecardRubric({
      baseModel: baseModel!,
      segments,
      isRecorder: false,
      results,
      links: dealLinks,
      locale: 'vi',
    });

    expect(rubric.mode).toBe('sales_bant_vn');
    expect(rubric.maxScore).toBe(100);
    expect(rubric.score).toBe(100);
    expect(rubric.grade).toBe('good');
    expect(rubric.linkedCrmContext).toHaveLength(1);
    expect(rubric.linkedCrmContext[0]?.displayName).toBe('Cơ hội Minh Phát');
    expect(rubric.linkedCrmContext[0]?.displayName).not.toContain(DEAL_1);

    // Grade bands verification.
    expect(gradeForRubricScore(80)).toBe('good');
    expect(gradeForRubricScore(79)).toBe('fair');
    expect(gradeForRubricScore(60)).toBe('fair');
    expect(gradeForRubricScore(59)).toBe('needs_improvement');

    // Manual overrides recalculate score and grade deterministically.
    const overridden = buildCallScorecardRubric({
      baseModel: baseModel!,
      segments,
      isRecorder: false,
      results,
      links: dealLinks,
      overrides: {
        pricing_scope: 'needs_work',
        objections_risk: 'needs_work',
        decisions_next_steps: 'needs_work',
      },
      locale: 'vi',
    });
    expect(overridden.score).toBe(40);
    expect(overridden.grade).toBe('needs_improvement');
    expect(overridden.manualOverrideCount).toBe(3);

    // Scrubbed copy & Markdown exports remove PII, UUIDs, tokens from user-typed coaching note.
    const note = `Nhắc gọi khách minh@example.com số 0912345678 mã ${DEAL_1} \u2014 link https://secret.example.com/clip?ticket=xyz`;
    const copyText = formatCallScorecardCopyText(overridden, note, 'vi');
    expect(copyText).toContain('PHIẾU CHẤM ĐIỂM CUỘC GỌI');
    expect(copyText).toContain('40/100');
    expect(copyText).toContain('Cần cải thiện');
    expect(copyText).not.toContain('minh@example.com');
    expect(copyText).not.toContain('0912345678');
    expect(copyText).not.toContain(DEAL_1);
    expect(copyText).not.toContain('secret.example.com');
    expect(copyText).not.toContain('\u2014');

    const mdText = formatCallScorecardMarkdown(overridden, note, 'vi');
    expect(mdText).toContain('# Phiếu chấm điểm cuộc gọi');
    expect(mdText).toContain('40/100');
    expect(mdText).not.toContain('minh@example.com');
    expect(mdText).not.toContain(DEAL_1);
    expect(mdText).not.toContain('\u2014');
  });
});
