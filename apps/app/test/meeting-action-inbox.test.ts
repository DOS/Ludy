// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Post-Meeting Action Inbox pure helpers (#12887):
// Vietnam timezone urgency buckets & counters, assignee/meeting option builders & filtering,
// caller-readable taskId extraction, Projects & CRM dispatch payload builders, quick task update
// payload builder, URL sync for oaUrgency/oaAssignee/oaMeeting, and bilingual copy hygiene.
import { describe, expect, it } from 'vitest';
import type { OpenActionItemRow } from '@ludy/kernel-contract';
import {
  ACTION_INBOX_PROJECTS_LOOKUP_MAX,
  ACTION_URGENCY_BUCKETS,
  addIsoCalendarDays,
  buildAssigneeFilterOptions,
  buildCrmActivityCreatePayload,
  buildCrmFollowUpDefaults,
  buildMeetingFilterOptions,
  buildProjectAddTaskPayload,
  buildTaskQuickUpdatePayload,
  classifyActionUrgency,
  countActionUrgencyBuckets,
  extractVisibleAcceptedTaskIds,
  filterInboxActionRows,
  findDefaultLinkedCrmTargets,
  findDefaultLinkedProjectId,
  getActionInboxCopy,
  isValidIsoCalendarDay,
  matchesActionUrgencyBucket,
  normalizeIsoCalendarDay,
  normalizeUuid,
  vnTodayDay,
} from '../src/lib/meeting-action-inbox.ts';
import {
  EMPTY_OPEN_ACTIONS_FILTERS,
  buildOpenActionsFilterUrl,
  clearOrgScopedOpenActionsFilters,
  hasActiveOpenActionsFilter,
  parseOpenActionsFilterUrl,
} from '../src/lib/open-actions-filters.ts';

const USER_LAN = '11111111-1111-4111-8111-111111111111';
const USER_NAM = '22222222-2222-4222-8222-222222222222';
const SEAT_A = '33333333-3333-4333-8333-333333333333';
const MEETING_1 = '00000000-0000-4000-8000-0000000000c1';
const MEETING_2 = '00000000-0000-4000-8000-0000000000c2';
const TASK_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const TASK_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const PROJECT_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const PARTY_1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const DEAL_1 = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
const IDEM_KEY = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';

function makeRow(over: Partial<OpenActionItemRow> = {}): OpenActionItemRow {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    meetingId: MEETING_1,
    meetingTitle: 'Họp giao ban tuần',
    heldAt: '2026-12-15T02:00:00.000Z',
    title: 'Gửi báo giá gói kế toán',
    who: 'Nam',
    whoUserId: USER_NAM,
    assigneeSeat: 'Trưởng nhóm Kinh doanh',
    when: '15/12/2026',
    whenDate: '2026-12-15',
    overdue: false,
    assigned: true,
    taskStatus: 'todo',
    taskId: TASK_1,
    flags: [],
    clean: false,
    links: [],
    isRecorder: true,
    ...over,
  };
}

describe('Vietnam timezone urgency classification and counters (#12887)', () => {
  it('computes vnTodayDay across UTC+7 midnight boundary accurately', () => {
    // 2026-12-15T16:59:59Z is 2026-12-15 23:59:59 in Asia/Ho_Chi_Minh.
    expect(vnTodayDay(new Date('2026-12-15T16:59:59.000Z'))).toBe('2026-12-15');
    // 2026-12-15T17:00:00Z is 2026-12-16 00:00:00 in Asia/Ho_Chi_Minh.
    expect(vnTodayDay(new Date('2026-12-15T17:00:00.000Z'))).toBe('2026-12-16');
  });

  it('validates and shifts ISO calendar days without silent calendar rollover', () => {
    expect(isValidIsoCalendarDay('2026-02-28')).toBe(true);
    expect(isValidIsoCalendarDay('2026-02-29')).toBe(false);
    expect(normalizeIsoCalendarDay(' 2026-12-31 ')).toBe('2026-12-31');
    expect(normalizeIsoCalendarDay('2026-13-01')).toBeNull();
    expect(addIsoCalendarDays('2026-12-28', 6)).toBe('2027-01-03');
  });

  it('classifies overdue, today, this_week (today..today+6), later, and undated rows', () => {
    const today = '2026-12-15';
    expect(classifyActionUrgency({ whenDate: '2026-12-14', overdue: false }, today)).toBe('overdue');
    expect(classifyActionUrgency({ whenDate: '2026-12-20', overdue: true }, today)).toBe('overdue');
    expect(classifyActionUrgency({ whenDate: '2026-12-15', overdue: false }, today)).toBe('today');
    expect(classifyActionUrgency({ whenDate: '2026-12-16', overdue: false }, today)).toBe('this_week');
    expect(classifyActionUrgency({ whenDate: '2026-12-21', overdue: false }, today)).toBe('this_week');
    expect(classifyActionUrgency({ whenDate: '2026-12-22', overdue: false }, today)).toBe('later');
    expect(classifyActionUrgency({ whenDate: null, overdue: false }, today)).toBe('none');

    // `this_week` filter pill matches both today and next 6 days, matching meeting-open-focus.ts.
    expect(matchesActionUrgencyBucket({ whenDate: '2026-12-15', overdue: false }, 'today', today)).toBe(true);
    expect(matchesActionUrgencyBucket({ whenDate: '2026-12-15', overdue: false }, 'this_week', today)).toBe(true);
    expect(matchesActionUrgencyBucket({ whenDate: '2026-12-21', overdue: false }, 'this_week', today)).toBe(true);
    expect(matchesActionUrgencyBucket({ whenDate: '2026-12-22', overdue: false }, 'this_week', today)).toBe(false);
    expect(matchesActionUrgencyBucket({ whenDate: '2026-12-14', overdue: true }, 'this_week', today)).toBe(false);
    expect(matchesActionUrgencyBucket({ whenDate: null, overdue: false }, 'all', today)).toBe(true);
    expect(ACTION_URGENCY_BUCKETS).toEqual(['all', 'overdue', 'today', 'this_week']);
  });

  it('counts urgency buckets consistently over loaded rows', () => {
    const today = '2026-12-15';
    const rows = [
      makeRow({ whenDate: '2026-12-10', overdue: true }),
      makeRow({ whenDate: '2026-12-15', overdue: false }),
      makeRow({ whenDate: '2026-12-18', overdue: false }),
      makeRow({ whenDate: '2026-12-21', overdue: false }),
      makeRow({ whenDate: '2026-12-25', overdue: false }),
      makeRow({ whenDate: null, overdue: false }),
    ];
    expect(countActionUrgencyBuckets(rows, today)).toEqual({
      all: 6,
      overdue: 1,
      today: 1,
      this_week: 3,
    });
  });
});

describe('Assignee and meeting filter options and row filtering (#12887)', () => {
  const members = [
    { userId: USER_LAN, displayName: 'Chị Lan', email: 'lan@example.com' },
    { userId: USER_NAM, displayName: 'Anh Nam', email: 'nam@example.com' },
  ];
  const rows = [
    makeRow({
      id: '00000000-0000-4000-8000-000000000101',
      meetingId: MEETING_1,
      meetingTitle: 'Họp giao ban tuần',
      heldAt: '2026-12-15T02:00:00.000Z',
      whoUserId: USER_NAM,
      whenDate: '2026-12-14',
      overdue: true,
    }),
    makeRow({
      id: '00000000-0000-4000-8000-000000000102',
      meetingId: MEETING_2,
      meetingTitle: 'Họp khách Á Châu',
      heldAt: '2026-12-16T02:00:00.000Z',
      whoUserId: USER_LAN,
      whenDate: '2026-12-15',
      overdue: false,
    }),
    makeRow({
      id: '00000000-0000-4000-8000-000000000103',
      meetingId: MEETING_2,
      meetingTitle: 'Họp khách Á Châu',
      heldAt: '2026-12-16T02:00:00.000Z',
      whoUserId: USER_NAM,
      whenDate: '2026-12-19',
      overdue: false,
    }),
  ];

  it('builds deduplicated member and meeting options sorted by count/recency', () => {
    expect(buildAssigneeFilterOptions(rows, members)).toEqual([
      { id: USER_NAM, label: 'Anh Nam', count: 2 },
      { id: USER_LAN, label: 'Chị Lan', count: 1 },
    ]);
    expect(buildMeetingFilterOptions(rows)).toEqual([
      { id: MEETING_2, label: 'Họp khách Á Châu', count: 2 },
      { id: MEETING_1, label: 'Họp giao ban tuần', count: 1 },
    ]);
  });

  it('filters rows by urgency, specific assignee, and specific meeting simultaneously', () => {
    const today = '2026-12-15';
    expect(filterInboxActionRows(rows, { urgency: 'today' }, today).map((r) => r.id)).toEqual([
      '00000000-0000-4000-8000-000000000102',
    ]);
    expect(
      filterInboxActionRows(rows, { urgency: 'this_week', assigneeUserId: USER_NAM, meetingId: MEETING_2 }, today).map(
        (r) => r.id,
      ),
    ).toEqual(['00000000-0000-4000-8000-000000000103']);
    expect(filterInboxActionRows(rows, { urgency: 'all' }, today)).toHaveLength(3);
  });
});

describe('RLS-safe taskId extraction and Projects/CRM/Task payload builders (#12887)', () => {
  it('extracts only unique caller-readable accepted taskIds and omits taskHidden/unassigned items', () => {
    const ids = extractVisibleAcceptedTaskIds([
      makeRow({ assigned: true, taskHidden: false, taskId: TASK_1.toUpperCase() }),
      makeRow({ assigned: true, taskHidden: false, taskId: TASK_1 }),
      makeRow({ assigned: true, taskHidden: true, taskId: TASK_2 }),
      makeRow({ assigned: false, taskHidden: false, taskId: TASK_2 }),
      makeRow({ assigned: true, taskHidden: false, taskId: 'not-a-uuid' }),
      makeRow({ assigned: true, taskHidden: false, taskId: TASK_2 }),
    ]);
    expect(ids).toEqual([TASK_1, TASK_2]);
    expect(ACTION_INBOX_PROJECTS_LOOKUP_MAX).toBe(100);
  });

  it('resolves linked project/CRM targets and builds validated Projects addTask payload', () => {
    const row = makeRow({
      links: [
        { kind: 'project', id: PROJECT_1.toUpperCase(), name: 'Triển khai Q4' },
        { kind: 'party', id: PARTY_1.toUpperCase(), name: 'Công ty Hoa Sen' },
        { kind: 'deal', id: DEAL_1.toUpperCase(), name: 'Gói kế toán năm' },
      ],
    });
    expect(findDefaultLinkedProjectId(row)).toBe(PROJECT_1);
    expect(findDefaultLinkedCrmTargets(row)).toEqual({
      partyId: PARTY_1,
      partyName: 'Công ty Hoa Sen',
      dealId: DEAL_1,
      dealName: 'Gói kế toán năm',
    });

    expect(
      buildProjectAddTaskPayload({
        projectId: PROJECT_1.toUpperCase(),
        taskId: TASK_1.toUpperCase(),
        idempotencyKey: IDEM_KEY.toUpperCase(),
      }),
    ).toEqual({
      projectId: PROJECT_1,
      taskId: TASK_1,
      idempotencyKey: IDEM_KEY,
    });
    expect(buildProjectAddTaskPayload({ projectId: 'bad', taskId: TASK_1, idempotencyKey: IDEM_KEY })).toBeNull();
  });

  it('builds CRM Follow-Up defaults preventing duplicate tasks when row.assigned is true', () => {
    const assignedRow = makeRow({
      assigned: true,
      title: 'Gửi hợp đồng bản mềm',
      whenDate: '2026-12-18',
      links: [{ kind: 'party', id: PARTY_1, name: 'Công ty Hoa Sen' }],
    });
    const unassignedRow = makeRow({
      assigned: false,
      title: 'Gọi xác nhận lịch demo',
      whenDate: '2026-12-19',
      links: [
        { kind: 'party', id: PARTY_1, name: 'Công ty Hoa Sen' },
        { kind: 'deal', id: DEAL_1, name: 'Hợp đồng Q1' },
      ],
    });

    const dAssigned = buildCrmFollowUpDefaults(assignedRow, 'vi');
    expect(dAssigned.createNextStepTask).toBe(false);
    expect(dAssigned.partyId).toBe(PARTY_1);
    expect(dAssigned.nextStepDueOn).toBe('2026-12-18');
    expect(dAssigned.summary).toContain('Từ cuộc họp: Họp giao ban tuần');

    const dUnassigned = buildCrmFollowUpDefaults(unassignedRow, 'en');
    expect(dUnassigned.createNextStepTask).toBe(true);
    expect(dUnassigned.dealId).toBe(DEAL_1);
    expect(dUnassigned.summary).toContain('From meeting: Họp giao ban tuần');
  });

  it('builds validated CRM activity payload with follow_up_needed outcome and enforces nextStepText when creating task', () => {
    const payload = buildCrmActivityCreatePayload({
      partyId: PARTY_1.toUpperCase(),
      dealId: DEAL_1.toUpperCase(),
      kind: 'call',
      title: '  Gọi chốt hợp đồng  ',
      summary: 'Từ cuộc họp',
      nextStepText: 'Gửi phụ lục giá',
      nextStepDueOn: '2026-12-20',
      createNextStepTask: true,
    });
    expect(payload).toEqual({
      partyId: PARTY_1,
      dealId: DEAL_1,
      kind: 'call',
      outcome: 'follow_up_needed',
      title: 'Gọi chốt hợp đồng',
      summary: 'Từ cuộc họp',
      nextStepText: 'Gửi phụ lục giá',
      nextStepDueOn: '2026-12-20',
      createNextStepTask: true,
    });

    // Never sends createNextStepTask: true when nextStepText is empty (would fail zCrmActivityCreate refinement).
    const noNextStep = buildCrmActivityCreatePayload({
      partyId: PARTY_1,
      kind: 'note',
      title: 'Ghi chú sau họp',
      nextStepText: '   ',
      createNextStepTask: true,
    });
    expect(noNextStep?.kind).toBe('note');
    expect(noNextStep?.createNextStepTask).toBe(false);
    expect(noNextStep?.outcome).toBe('follow_up_needed');

    expect(buildCrmActivityCreatePayload({ partyId: '', kind: 'call', title: 'Valid', createNextStepTask: false })).toBeNull();
    expect(buildCrmActivityCreatePayload({ partyId: PARTY_1, kind: 'call', title: '   ', createNextStepTask: false })).toBeNull();
  });

  it('builds validated quick task update payloads converting VN day to ISO UTC timestamp or null', () => {
    const withDueAndSeat = buildTaskQuickUpdatePayload({
      taskId: TASK_1,
      includeDue: true,
      dueOn: '2026-12-20',
      includeAssignee: true,
      assigneePositionId: SEAT_A,
      idempotencyKey: IDEM_KEY,
    });
    expect(withDueAndSeat).toEqual({
      id: TASK_1,
      due: '2026-12-20T16:59:00.000Z',
      assigneePositionId: SEAT_A,
      idempotencyKey: IDEM_KEY,
    });

    const clearDueAndUnassign = buildTaskQuickUpdatePayload({
      taskId: TASK_1,
      includeDue: true,
      dueOn: null,
      includeAssignee: true,
      assigneePositionId: null,
      idempotencyKey: IDEM_KEY,
    });
    expect(clearDueAndUnassign).toEqual({
      id: TASK_1,
      due: null,
      assigneePositionId: null,
      idempotencyKey: IDEM_KEY,
    });

    expect(
      buildTaskQuickUpdatePayload({
        taskId: TASK_1,
        includeDue: false,
        includeAssignee: false,
        idempotencyKey: IDEM_KEY,
      }),
    ).toBeNull();
    expect(normalizeUuid('bad')).toBe('');
  });
});

describe('URL params extension for urgency, assigneeUserId, and meetingId (#12887)', () => {
  it('round-trips oaUrgency, oaAssignee, and oaMeeting while keeping default 6-key shape intact', () => {
    const state = {
      filters: {
        ...EMPTY_OPEN_ACTIONS_FILTERS,
        urgency: 'this_week' as const,
        assigneeUserId: USER_NAM,
        meetingId: MEETING_2,
      },
      groupBy: 'none' as const,
    };
    expect(hasActiveOpenActionsFilter(state.filters)).toBe(true);
    const url = buildOpenActionsFilterUrl({ pathname: '/org-a/meetings', search: '?meetingsTab=actions' }, state);
    expect(url).toContain('meetingsTab=actions');
    expect(url).toContain('oaUrgency=this_week');
    expect(url).toContain(`oaAssignee=${USER_NAM}`);
    expect(url).toContain(`oaMeeting=${MEETING_2}`);

    const parsed = parseOpenActionsFilterUrl(url.slice(url.indexOf('?')));
    expect(parsed).toEqual(state);

    // Org switch clears assigneeUserId and meetingId while keeping non-org-scoped urgency.
    const afterSwitch = clearOrgScopedOpenActionsFilters(state.filters);
    expect(afterSwitch).toEqual({
      ...EMPTY_OPEN_ACTIONS_FILTERS,
      urgency: 'this_week',
    });

    // Rejects invalid urgency or malformed UUIDs, and ignores oaUrgency when oaOverdue=1 is active.
    const bad = parseOpenActionsFilterUrl('?oaUrgency=urgent_now&oaAssignee=not-uuid&oaMeeting=123');
    expect(bad).toEqual({ filters: EMPTY_OPEN_ACTIONS_FILTERS, groupBy: 'none' });
    const conflict = parseOpenActionsFilterUrl('?oaOverdue=1&oaUrgency=today');
    expect(conflict).toEqual({
      filters: { ...EMPTY_OPEN_ACTIONS_FILTERS, overdueOnly: true },
      groupBy: 'none',
    });
  });

  it('provides clean bilingual vi/en copy with zero em dashes', () => {
    const viCopy = getActionInboxCopy('vi');
    const enCopy = getActionInboxCopy('en');
    for (const val of [...Object.values(viCopy), ...Object.values(enCopy)]) {
      expect(typeof val).toBe('string');
      expect(val.trim().length).toBeGreaterThan(0);
      expect(val).not.toContain('\u2014');
    }
    expect(viCopy.urgencyOverdue).toBe('Quá hạn');
    expect(viCopy.urgencyToday).toBe('Hôm nay');
    expect(viCopy.urgencyThisWeek).toBe('Tuần này');
    expect(viCopy.completeButton).toBe('Hoàn thành');
    expect(viCopy.pushProjectButton).toBe('Đẩy sang Dự án');
    expect(viCopy.pushCrmButton).toBe('Theo dõi CRM');
  });
});
