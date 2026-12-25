// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the pure cross-meeting synthesis engine (#12686).
import { describe, expect, it } from 'vitest';
import type {
  DecisionRegister,
  MeetingContextHistory,
  MeetingResults,
  OpenActionItemRow,
  OpenActionItemsResponse,
} from '@ludy/kernel-contract';
import {
  CROSS_MEETING_PROJECT_CAP,
  CROSS_MEETING_RECORD_TITLE_MAX,
  CROSS_MEETING_ROLLUP_COPY,
  CROSS_MEETING_STALLED_DAYS,
  CROSS_MEETING_TARGET_CAP,
  CROSS_MEETING_VISIBLE_LIMIT,
  buildFollowUpRecordSearch,
  canReadCrossMeetingRollup,
  canRecordFollowUpMeeting,
  getCrossMeetingRollupCopy,
  pickNewestLinkedMeeting,
  resolveCrossMeetingRollupLocale,
  resolveRollupActionOwner,
  sanitizeRollupText,
  selectRollupTabEntries,
  synthesizeCrossMeetingRollup,
  toVietnamCalendarDay,
  validateIsoCalendarDay,
  vietnamDaysBetween,
  type CrossMeetingLinkedSummary,
} from '../src/lib/cross-meeting-rollup.ts';

const PARTY_1 = '01900000-0000-7000-8000-000000012601';
const PARTY_2 = '01900000-0000-7000-8000-000000012602';
const DEAL_1 = '01900000-0000-7000-8000-000000012611';
const PROJECT_1 = '01900000-0000-7000-8000-000000012621';
const MEETING_NEW = '01900000-0000-7000-8000-000000012631';
const MEETING_OLD = '01900000-0000-7000-8000-000000012632';
const MEETING_UNRELATED = '01900000-0000-7000-8000-000000012633';
const RES_PUB = '01900000-0000-7000-8000-000000012641';
const RES_DRAFT = '01900000-0000-7000-8000-000000012642';

function makeActionRow(over: Partial<OpenActionItemRow> = {}): OpenActionItemRow {
  return {
    id: '01900000-0000-7000-8000-000000012651',
    meetingId: MEETING_NEW,
    meetingTitle: 'Họp chốt báo giá Q4',
    heldAt: '2026-12-20T03:00:00.000Z',
    title: 'Gửi hợp đồng bản cuối cho khách',
    who: 'Nguyễn Minh',
    whoUserId: null,
    assigneeSeat: 'Kinh doanh',
    when: 'Thứ Sáu',
    whenDate: '2026-12-26',
    overdue: false,
    assigned: true,
    taskStatus: 'in_progress',
    flags: [],
    clean: false,
    links: [],
    isRecorder: true,
    ...over,
  };
}

function makeOpenActions(
  rows: OpenActionItemRow[],
  over: Partial<OpenActionItemsResponse> = {},
): OpenActionItemsResponse {
  return {
    rows,
    hasMore: false,
    totalOpen: rows.length,
    overdueCount: rows.filter((r) => r.overdue).length,
    partyOptions: [],
    dealOptions: [],
    projectOptions: [],
    ...over,
  };
}

function makeRegister(
  rows: DecisionRegister['rows'],
  hasMore = false,
): DecisionRegister {
  return {
    rows,
    hasMore,
    series: [],
    deals: [],
    projects: [],
    dealOptions: [],
    projectOptions: [],
  };
}

describe('cross-meeting-rollup pure helpers (#12686)', () => {
  it('enforces explicit writable role allowlist and archived-project CTA gating', () => {
    for (const role of ['owner', 'admin', 'member', ' member ']) {
      expect(canReadCrossMeetingRollup(role)).toBe(true);
      expect(canRecordFollowUpMeeting(role, true)).toBe(true);
      expect(canRecordFollowUpMeeting(role, undefined)).toBe(true);
      expect(canRecordFollowUpMeeting(role, false)).toBe(false);
    }
    for (const blocked of ['viewer', 'guest', '', '   ', null, undefined]) {
      expect(canReadCrossMeetingRollup(blocked)).toBe(false);
      expect(canRecordFollowUpMeeting(blocked, true)).toBe(false);
    }
  });

  it('builds exact /$slug/meetings/record prefill search params for party, deal, and project', () => {
    expect(buildFollowUpRecordSearch({ kind: 'party', targetId: PARTY_1 })).toEqual({
      partyId: PARTY_1,
    });
    expect(buildFollowUpRecordSearch({ kind: 'deal', targetId: DEAL_1, partyId: PARTY_1 })).toEqual({
      dealId: DEAL_1,
      partyId: PARTY_1,
    });
    expect(buildFollowUpRecordSearch({ kind: 'deal', targetId: DEAL_1, partyId: '   ' })).toEqual({
      dealId: DEAL_1,
    });
    expect(
      buildFollowUpRecordSearch({
        kind: 'project',
        targetId: PROJECT_1,
        projectName: '  Triển khai\u202E ERP\tQ1  ',
      }),
    ).toEqual({
      projectId: PROJECT_1,
      title: 'Triển khai ERP Q1',
    });
    expect(buildFollowUpRecordSearch({ kind: 'project', targetId: PROJECT_1, projectName: '' })).toEqual({
      projectId: PROJECT_1,
    });

    const overlong = 'Đ'.repeat(CROSS_MEETING_RECORD_TITLE_MAX + 30);
    expect(
      buildFollowUpRecordSearch({ kind: 'project', targetId: PROJECT_1, projectName: overlong })?.title,
    ).toHaveLength(CROSS_MEETING_RECORD_TITLE_MAX);

    for (const badId of ['', '  ', '.', '..', '../escape', 'a/b', 'a?b', 'a#b']) {
      expect(buildFollowUpRecordSearch({ kind: 'party', targetId: badId })).toBeNull();
    }
  });

  it('sanitizes BiDi/control characters while preserving Vietnamese text and clamping code points safely', () => {
    expect(sanitizeRollupText('Chốt \u202Egiá\u200F\n\t 120 triệu\u0007')).toBe('Chốt giá 120 triệu');
    expect(sanitizeRollupText('\u200B\u202E\u0000   ')).toBe('');
    expect(sanitizeRollupText(null)).toBe('');
    expect(sanitizeRollupText('A😀B', 2)).toBe('A');
    expect(sanitizeRollupText('A😀B', 3)).toBe('A😀');
  });

  it('evaluates Vietnam UTC+7 day boundaries and exact >14-day stalled follow-up risk', () => {
    expect(CROSS_MEETING_STALLED_DAYS).toBe(14);
    expect(validateIsoCalendarDay('2026-12-25')).toBe('2026-12-25');
    expect(validateIsoCalendarDay('2026-02-30')).toBeNull();
    // 2026-12-10T17:30:00Z is 2026-12-11 00:30 in Vietnam (UTC+7).
    expect(toVietnamCalendarDay('2026-12-10T17:30:00.000Z')).toBe('2026-12-11');
    expect(vietnamDaysBetween('2026-12-10', '2026-12-24')).toBe(14);
    expect(vietnamDaysBetween('2026-12-10', '2026-12-25')).toBe(15);

    const meetings: CrossMeetingLinkedSummary[] = [
      { meetingId: MEETING_NEW, title: 'Họp gần nhất', startedAt: '2026-12-09T18:00:00.000Z', decisions: 1, openItems: 1 },
    ];
    const openOne = makeOpenActions([makeActionRow({ overdue: false })]);

    // 2026-12-09T18:00Z = 2026-12-10 VN; 2026-12-24T16:30Z = 2026-12-24 VN -> exactly 14 days -> NOT stalled.
    const day14 = synthesizeCrossMeetingRollup({
      kind: 'deal',
      targetId: DEAL_1,
      meetings,
      openActions: openOne,
      now: new Date('2026-12-24T16:30:00.000Z'),
    });
    expect(day14.metrics.newestMeetingDay).toBe('2026-12-10');
    expect(day14.metrics.daysSinceNewestMeeting).toBe(14);
    expect(day14.metrics.isStalled).toBe(false);
    expect(day14.metrics.stalledReason).toBeNull();

    // 1 hour later: 2026-12-24T17:30Z = 2026-12-25 VN -> 15 days -> STALLED (stale_open).
    const day15 = synthesizeCrossMeetingRollup({
      kind: 'deal',
      targetId: DEAL_1,
      meetings,
      openActions: openOne,
      now: new Date('2026-12-24T17:30:00.000Z'),
    });
    expect(day15.metrics.daysSinceNewestMeeting).toBe(15);
    expect(day15.metrics.isStalled).toBe(true);
    expect(day15.metrics.stalledReason).toBe('stale_open');

    // No open items even after 20 days -> NOT stalled.
    const noOpen = synthesizeCrossMeetingRollup({
      kind: 'deal',
      targetId: DEAL_1,
      meetings: [{ meetingId: MEETING_NEW, title: 'Họp cũ', startedAt: '2026-12-01T02:00:00.000Z', decisions: 1, openItems: 0 }],
      openActions: makeOpenActions([]),
      now: new Date('2026-12-25T02:00:00.000Z'),
    });
    expect(noOpen.metrics.isStalled).toBe(false);

    // Overdue item on a 1-day-old meeting -> STALLED (overdue).
    const overdueOnly = synthesizeCrossMeetingRollup({
      kind: 'project',
      targetId: PROJECT_1,
      meetings: [{ meetingId: MEETING_NEW, title: 'Họp hôm qua', startedAt: '2026-12-24T02:00:00.000Z', decisions: 0, openItems: 1 }],
      openActions: makeOpenActions([makeActionRow({ overdue: true })]),
      now: new Date('2026-12-25T02:00:00.000Z'),
    });
    expect(overdueOnly.metrics.isStalled).toBe(true);
    expect(overdueOnly.metrics.stalledReason).toBe('overdue');

    // Overdue + >14 days -> STALLED (both).
    const both = synthesizeCrossMeetingRollup({
      kind: 'project',
      targetId: PROJECT_1,
      meetings,
      openActions: makeOpenActions([makeActionRow({ overdue: true })]),
      now: new Date('2026-12-25T02:00:00.000Z'),
    });
    expect(both.metrics.isStalled).toBe(true);
    expect(both.metrics.stalledReason).toBe('both');
  });

  it('enforces ADR-0047 published-only boundary and strict party matchedScopes filtering with newest-first dedup', () => {
    const meetings: CrossMeetingLinkedSummary[] = [
      { meetingId: MEETING_OLD, title: 'Họp tháng 11', startedAt: '2026-11-15T02:00:00.000Z', decisions: 1, openItems: 0 },
      { meetingId: MEETING_NEW, title: 'Họp tháng 12', startedAt: '2026-12-20T02:00:00.000Z', decisions: 2, openItems: 1 },
    ];
    expect(pickNewestLinkedMeeting(meetings)?.meetingId).toBe(MEETING_NEW);

    const newestResults: MeetingResults = {
      meetingId: MEETING_NEW,
      isRecorder: true,
      draft: {
        id: RES_DRAFT,
        feature: 'manual',
        stage: 'draft',
        summary: 'Nháp nội bộ không được lộ',
        decisions: ['BÍ MẬT NHÁP: giảm 40% nếu khách ép giá'],
        tainted: false,
      },
      published: {
        id: RES_PUB,
        feature: 'manual',
        stage: 'published',
        summary: 'Biên bản đã công bố',
        decisions: ['Chốt chiết khấu 10% cho đơn Q4', 'Chốt chiết khấu 10% cho đơn Q4'],
        tainted: false,
      },
      items: [],
      transcriptDraft: 0,
      transcriptUnread: 0,
      transcriptUnreadKey: '',
    };

    const history: MeetingContextHistory = {
      meetingId: MEETING_NEW,
      scopes: [{ kind: 'party', targetId: PARTY_1, label: 'Công ty Minh Anh' }],
      meetings: [
        {
          meetingId: MEETING_UNRELATED,
          title: 'Họp dự án khác',
          startedAt: '2026-12-18T02:00:00.000Z',
          matchedScopes: [{ kind: 'project', targetId: PROJECT_1, label: 'Dự án A' }],
          decisions: ['Quyết định từ dự án khác không thuộc party này'],
          openItems: [],
        },
        {
          meetingId: '01900000-0000-7000-8000-000000012699',
          title: 'Họp khách hàng khác',
          startedAt: '2026-12-17T02:00:00.000Z',
          matchedScopes: [{ kind: 'party', targetId: PARTY_2, label: 'Khách khác' }],
          decisions: ['Quyết định của party 2 không được lộ'],
          openItems: [],
        },
        {
          meetingId: MEETING_OLD,
          title: 'Họp tháng 11',
          startedAt: '2026-11-15T02:00:00.000Z',
          matchedScopes: [{ kind: 'party', targetId: PARTY_1.toUpperCase(), label: 'Công ty Minh Anh' }],
          decisions: ['Thống nhất thanh toán 2 đợt'],
          openItems: [],
        },
      ],
      hasMore: false,
      totalDecisions: 3,
      totalOpenItems: 0,
    };

    // Include a structurally injected draft action item to confirm defensive ADR-0047 guard.
    const rawOpenActions = makeOpenActions([
      makeActionRow({ id: 'a-pub', title: 'Gửi hợp đồng chính thức' }),
      { ...makeActionRow({ id: 'a-draft', title: 'Nháp đầu việc chưa công bố' }), stage: 'draft' } as unknown as OpenActionItemRow,
    ]);

    const res = synthesizeCrossMeetingRollup({
      kind: 'party',
      targetId: PARTY_1,
      meetings,
      openActions: rawOpenActions,
      partyContextHistory: history,
      newestMeetingResults: newestResults,
      now: new Date('2026-12-22T02:00:00.000Z'),
    });

    expect(res.decisions.map((d) => ({ meetingId: d.meetingId, text: d.text }))).toEqual([
      { meetingId: MEETING_NEW, text: 'Chốt chiết khấu 10% cho đơn Q4' },
      { meetingId: MEETING_OLD, text: 'Thống nhất thanh toán 2 đợt' },
    ]);
    // Duplicate decisions within MEETING_NEW do not inflate publishedDecisionsCount when complete.
    expect(res.metrics.publishedDecisionsCount).toBe(2);
    expect(res.decisions.some((d) => d.text.includes('BÍ MẬT NHÁP'))).toBe(false);
    expect(res.decisions.some((d) => d.text.includes('dự án khác'))).toBe(false);
    expect(res.decisions.some((d) => d.text.includes('party 2'))).toBe(false);

    expect(res.actions.map((a) => a.text)).toEqual(['Gửi hợp đồng chính thức']);
    expect(res.actions.some((a) => a.text.includes('Nháp đầu việc'))).toBe(false);
  });

  it('merges deal/project decision register + open actions and caps tabs at 10 items', () => {
    const manyActions = Array.from({ length: 12 }, (_, idx) =>
      makeActionRow({
        id: `act-${idx + 1}`,
        title: `Đầu việc ${idx + 1}`,
        overdue: idx === 11,
        heldAt: `2026-12-${String(10 + idx).padStart(2, '0')}T03:00:00.000Z`,
      }),
    );
    const register = makeRegister([
      {
        meetingId: MEETING_NEW,
        meetingTitle: 'Họp chốt phạm vi',
        heldAt: '2026-12-22T03:00:00.000Z',
        heldOn: '2026-12-22',
        seriesId: null,
        position: 1,
        text: 'Duyệt ngân sách giai đoạn 1',
      },
    ]);

    const rollup = synthesizeCrossMeetingRollup({
      kind: 'project',
      targetId: PROJECT_1,
      meetings: [{ meetingId: MEETING_NEW, title: 'Họp chốt phạm vi', startedAt: '2026-12-22T03:00:00.000Z', decisions: 1, openItems: 12 }],
      openActions: makeOpenActions(manyActions),
      decisionsRegister: register,
      now: new Date('2026-12-23T03:00:00.000Z'),
    });

    // Overdue action is sorted first in the actions tab.
    expect(rollup.actions[0]?.id).toBe('act-12');
    expect(rollup.actions[0]?.overdue).toBe(true);

    const actionsTab = selectRollupTabEntries(rollup, 'actions');
    expect(actionsTab.visible).toHaveLength(CROSS_MEETING_VISIBLE_LIMIT);
    expect(actionsTab.totalCount).toBe(12);
    expect(actionsTab.hasMore).toBe(true);

    const decisionsTab = selectRollupTabEntries(rollup, 'decisions');
    expect(decisionsTab.visible).toHaveLength(1);
    expect(decisionsTab.hasMore).toBe(false);

    const allTab = selectRollupTabEntries(rollup, 'all');
    expect(allTab.visible).toHaveLength(CROSS_MEETING_VISIBLE_LIMIT);
    expect(allTab.totalCount).toBe(13);
    expect(allTab.hasMore).toBe(true);
  });

  it('preserves server newest-first order for null-dated leading meetings and marks page-capped meeting counts', () => {
    // Leading row has null startedAt (server ordered by coalesce(started_at, created_at)):
    // keep it as newest and treat age as unknown so >14d stale warning never fires falsely.
    const meetings: CrossMeetingLinkedSummary[] = [
      { meetingId: MEETING_NEW, title: 'Họp mới chưa đặt giờ', startedAt: null, decisions: 1, openItems: 1 },
      { meetingId: MEETING_OLD, title: 'Họp cũ tháng 11', startedAt: '2026-11-01T02:00:00.000Z', decisions: 0, openItems: 0 },
    ];
    expect(pickNewestLinkedMeeting(meetings)?.meetingId).toBe(MEETING_NEW);
    const nullLead = synthesizeCrossMeetingRollup({
      kind: 'deal',
      targetId: DEAL_1,
      meetings,
      openActions: makeOpenActions([makeActionRow({ overdue: false })]),
      now: new Date('2026-12-25T02:00:00.000Z'),
    });
    expect(nullLead.metrics.newestMeetingDay).toBeNull();
    expect(nullLead.metrics.daysSinceNewestMeeting).toBeNull();
    expect(nullLead.metrics.isStalled).toBe(false);

    // Duplicate decisions on deal/project register do not inflate count when hasMore=false.
    const dupReg = makeRegister([
      {
        meetingId: MEETING_NEW,
        meetingTitle: 'Họp chốt',
        heldAt: '2026-12-20T03:00:00.000Z',
        heldOn: '2026-12-20',
        seriesId: null,
        position: 1,
        text: 'Duyệt báo giá',
      },
      {
        meetingId: MEETING_NEW,
        meetingTitle: 'Họp chốt',
        heldAt: '2026-12-20T03:00:00.000Z',
        heldOn: '2026-12-20',
        seriesId: null,
        position: 2,
        text: 'Duyệt báo giá',
      },
    ]);
    const dupRes = synthesizeCrossMeetingRollup({
      kind: 'deal',
      targetId: DEAL_1,
      meetings: [{ meetingId: MEETING_NEW, title: 'Họp chốt', startedAt: '2026-12-20T03:00:00.000Z', decisions: 2, openItems: 0 }],
      decisionsRegister: dupReg,
    });
    expect(dupRes.decisions).toHaveLength(1);
    expect(dupRes.metrics.publishedDecisionsCount).toBe(1);

    // Page-cap detection: 20 for project, 50 for party/deal.
    const twentyProjectMeetings = Array.from({ length: CROSS_MEETING_PROJECT_CAP }, (_, i) => ({
      meetingId: `m-proj-${i}`,
      title: `Họp ${i}`,
      startedAt: '2026-12-20T03:00:00.000Z',
    }));
    const projCapped = synthesizeCrossMeetingRollup({
      kind: 'project',
      targetId: PROJECT_1,
      meetings: twentyProjectMeetings,
    });
    expect(projCapped.metrics.linkedMeetingsCount).toBe(CROSS_MEETING_PROJECT_CAP);
    expect(projCapped.metrics.linkedMeetingsCapped).toBe(true);
    expect(CROSS_MEETING_ROLLUP_COPY.vi.kpiMeetings(CROSS_MEETING_PROJECT_CAP, true)).toBe('20 cuộc họp gần nhất');
    expect(CROSS_MEETING_ROLLUP_COPY.en.kpiMeetings(CROSS_MEETING_TARGET_CAP, true)).toBe('Latest 50 meetings');
  });

  it('resolves live owner after task reassignment via org members instead of stale spoken who', () => {
    const userB = '01900000-0000-7000-8000-000000012692';
    const userC = '01900000-0000-7000-8000-000000012693';
    const members = [
      { userId: userB, displayName: 'Chị Bích', email: 'bich@example.com' },
      { userId: userC, displayName: null, email: 'cuong@example.com' },
    ];

    expect(
      resolveRollupActionOwner(
        { who: 'Anh An', whoUserId: userB.toUpperCase(), assigneeSeat: 'Kinh doanh' },
        members,
      ),
    ).toBe('Chị Bích');
    expect(
      resolveRollupActionOwner(
        { who: 'Anh An', whoUserId: userC, assigneeSeat: 'Kinh doanh' },
        members,
      ),
    ).toBe('cuong@example.com');
    expect(
      resolveRollupActionOwner(
        { who: 'Anh An', whoUserId: null, assigneeSeat: 'Trưởng phòng KD' },
        members,
      ),
    ).toBe('Trưởng phòng KD');
    expect(
      resolveRollupActionOwner(
        { who: 'Anh An', whoUserId: null, assigneeSeat: null },
        members,
      ),
    ).toBe('Anh An');

    const rollup = synthesizeCrossMeetingRollup({
      kind: 'deal',
      targetId: DEAL_1,
      meetings: [{ meetingId: MEETING_NEW, title: 'Họp chốt', startedAt: '2026-12-20T03:00:00.000Z', openItems: 1 }],
      members,
      openActions: makeOpenActions([
        makeActionRow({
          id: 'reassigned-1',
          who: 'Anh An',
          whoUserId: userB,
          assigneeSeat: 'Kinh doanh',
        }),
      ]),
    });
    expect(rollup.actions[0]?.whoUserId).toBe(userB);
    expect(rollup.actions[0]?.assigneeSeat).toBe('Kinh doanh');
    expect(rollup.actions[0]?.owner).toBe('Chị Bích');
  });

  it('keeps full VI/EN copy dictionary clean with zero em dashes and zero coworker chat labels', () => {
    expect(resolveCrossMeetingRollupLocale('vi-VN')).toBe('vi');
    expect(resolveCrossMeetingRollupLocale('en-US')).toBe('en');
    expect(resolveCrossMeetingRollupLocale(undefined)).toBe('vi');

    for (const locale of ['vi', 'en'] as const) {
      const copy = getCrossMeetingRollupCopy(locale);
      expect(copy).toBe(CROSS_MEETING_ROLLUP_COPY[locale]);
      const samples = [
        copy.heading,
        copy.recordFollowUp,
        copy.kpiMeetings(2),
        copy.kpiDecisions(3),
        copy.kpiOpenActions(4),
        copy.kpiOverdue(1),
        copy.stalledBadge,
        copy.stalledReasonOverdue(2),
        copy.stalledReasonStale(15, 3),
        copy.stalledReasonBoth(2, 16),
        copy.tabListLabel,
        copy.tabs.actions,
        copy.tabs.decisions,
        copy.tabs.all,
        copy.itemKindAction,
        copy.itemKindDecision,
        copy.overdueBadge,
        copy.unassignedBadge,
        copy.taskHiddenBadge,
        copy.taskStatus.todo,
        copy.taskStatus.in_progress,
        copy.taskStatus.waiting,
        copy.taskStatus.in_review,
        copy.ownerPrefix,
        copy.duePrefix,
        copy.sourceMeetingPrefix,
        copy.openMeetingAriaPrefix,
        copy.viewAllLink,
        copy.showingCount(10, 12),
        copy.loading,
        copy.emptyTab.actions,
        copy.emptyTab.decisions,
        copy.emptyTab.all,
        copy.decisionsOutsideWindowNotice(5),
        copy.partialNotice,
      ];
      for (const text of samples) {
        expect(text.trim().length).toBeGreaterThan(0);
        expect(text).not.toMatch(/[\u2013\u2014]/);
        expect(text).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
      }
    }
  });
});
