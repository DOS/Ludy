// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Mobile Today Meetings carryover summary, Post-Meeting Action Checklist,
// 1-tap Complete/Reopen helper, and tenant-scoped offline cache (Initiative 4J-3, issue #12888).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import type { KeyValue } from '../src/auth/vault.ts';
import type {
  MeetingsTodayFacts,
  MeetingsTodayItem,
  OpenActionItemRow,
  UpcomingAgendaEvent,
} from '../src/screens/meetings/model.ts';
import { toggleMobileActionTaskStatus } from '../src/screens/meetings/today-checklist-actions.ts';
import {
  bindTodayChecklistCacheSessionWipe,
  createTodayChecklistCache,
  getRegisteredTodayChecklistCache,
  registerTodayChecklistCache,
  TODAY_CHECKLIST_CACHE_TTL_MS,
  TODAY_CHECKLIST_MAX_ACTIONS,
  TODAY_CHECKLIST_MAX_EVENTS,
} from '../src/screens/meetings/today-checklist-cache.ts';
import {
  applyOptimisticTaskStatus,
  buildTodayChecklistMeetings,
  buildTodayMeetingCarryoverSummary,
  computeLiveOpenActionsOverdueCount,
  countTodayChecklistBadges,
  extractRowTaskId,
  filterTodayChecklistRows,
  formatChecklistDueLabel,
  getTodayChecklistCopy,
  isActionRowMine,
  isActionRowOptimisticallyDone,
  mergeRetainedCompletedRows,
  nextOptimisticTaskStatusMap,
  reconcileOptimisticCompletedAfterFetch,
  resolveChecklistMinePreviewRows,
  revertOptimisticTaskStatusMap,
} from '../src/screens/meetings/today-checklist-model.ts';

const MOBILE_ROOT = fileURLToPath(new URL('..', import.meta.url));
// 2026-12-25 10:00:00 Vietnam time (UTC+7)
const NOW_MS = Date.parse('2026-12-25T03:00:00.000Z');

const USER_A = '00000000-0000-4000-8000-000000000901';
const USER_B = '00000000-0000-4000-8000-000000000902';
const MEETING_1 = '00000000-0000-4000-8000-000000000101';
const ITEM_1 = '00000000-0000-4000-8000-00000000b001';
const ITEM_2 = '00000000-0000-4000-8000-00000000b002';
const ITEM_3 = '00000000-0000-4000-8000-00000000b003';
const ITEM_4 = '00000000-0000-4000-8000-00000000b004';
const TASK_1 = '00000000-0000-4000-8000-00000000c001';
const TASK_2 = '00000000-0000-4000-8000-00000000c002';
const AGENDA_1 = '00000000-0000-4000-8000-00000000a001';
const AGENDA_2 = '00000000-0000-4000-8000-00000000a002';
const AGENDA_3 = '00000000-0000-4000-8000-00000000a003';
const AGENDA_4 = '00000000-0000-4000-8000-00000000a004';

function createMemoryKv(): KeyValue & { dump: () => Map<string, string> } {
  const store = new Map<string, string>();
  return {
    async get(key) {
      return store.get(key) ?? null;
    },
    async set(key, value) {
      store.set(key, value);
    },
    async remove(key) {
      store.delete(key);
    },
    dump() {
      return new Map(store);
    },
  };
}

function makeEvent(over: Partial<UpcomingAgendaEvent> = {}): UpcomingAgendaEvent {
  return {
    id: AGENDA_1,
    title: 'Họp giao ban tuần',
    startsAt: '2026-12-25T03:10:00.000Z',
    endsAt: '2026-12-25T03:45:00.000Z',
    timeZone: 'Asia/Ho_Chi_Minh',
    joinUrl: 'https://meet.google.com/abc-defg-hij',
    invitees: 4,
    meetingId: null,
    ...over,
  };
}

function makeTodayItem(over: {
  event?: Partial<UpcomingAgendaEvent>;
  brief?: Partial<MeetingsTodayItem['brief']>;
} = {}): MeetingsTodayItem {
  return {
    event: makeEvent(over.event),
    brief: {
      previous: {
        meetingId: MEETING_1,
        title: 'Buổi họp tuần trước',
        startedAt: '2026-12-18T03:00:00.000Z',
      },
      decisions: [],
      items: [],
      customer: null,
      deals: [],
      supplier: null,
      receivable: null,
      sign: null,
      empty: false,
      ...over.brief,
    },
  };
}

const POSITION_1 = '00000000-0000-4000-8000-00000000d001';

function makeActionRow(
  over: Partial<OpenActionItemRow> & { taskId?: string | null } = {},
): OpenActionItemRow & { taskId?: string | null } {
  return {
    id: ITEM_1,
    meetingId: MEETING_1,
    meetingTitle: 'Họp chốt kế hoạch Q1',
    heldAt: '2026-12-24T03:00:00.000Z',
    links: [],
    title: 'Gửi báo giá cho khách hàng ABC',
    who: 'Minh Anh',
    whoUserId: USER_A,
    positions: [{ id: POSITION_1, title: 'Kinh doanh' }],
    assigneeSeat: null,
    when: '24/12/2026',
    whenDate: '2026-12-24',
    overdue: true,
    assigned: true,
    taskStatus: 'todo',
    flags: [],
    clean: false,
    isRecorder: false,
    ...over,
  };
}

describe('4J-3 static Hermes hygiene, SPDX, touch targets, and Vy-only guardrails', () => {
  const newAndTouchedFiles = [
    'src/screens/meetings/today-checklist-model.ts',
    'src/screens/meetings/today-checklist-cache.ts',
    'src/screens/meetings/today-checklist-actions.ts',
    'src/screens/meetings/TodayActionChecklistCard.tsx',
    'src/runtime.ts',
    'src/screens/meetings/MeetingsListScreen.tsx',
    'src/screens/meetings/OpenActionsView.tsx',
  ];

  it('has SPDX header, zero Hermes-unsafe regexes, zero em/en dashes, and zero contract imports', () => {
    for (const rel of newAndTouchedFiles) {
      const source = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(source.split('\n').slice(0, 5).join('\n'), `${rel} SPDX`).toContain(
        '// SPDX-License-Identifier: AGPL-3.0-only',
      );
      expect(source, `${rel} no \\p{`).not.toMatch(/\\[pP]\{/);
      expect(source, `${rel} no lookbehind`).not.toMatch(/\(\?<[=!]/);
      expect(source, `${rel} no em dash`).not.toContain('\u2014');
      expect(source, `${rel} no en dash`).not.toContain('\u2013');
      expect(source, `${rel} no @ludy/kernel-contract`).not.toContain('@ludy/kernel-contract');
      expect(source, `${rel} no non-Vy coworker chat`).not.toMatch(
        /Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i,
      );
    }
  });

  it('enforces >= 44px touch targets and wires TodayActionChecklistCard + offline cache cleanly', () => {
    const cardSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/TodayActionChecklistCard.tsx'),
      'utf8',
    );
    expect(cardSrc).toContain('minHeight: 48');
    expect(cardSrc).toContain('testID="mobile-meetings-today-checklist"');

    const runtimeSrc = readFileSync(join(MOBILE_ROOT, 'src/runtime.ts'), 'utf8');
    expect(runtimeSrc).toContain('createTodayChecklistCache');
    expect(runtimeSrc).toContain('registerTodayChecklistCache');
    expect(runtimeSrc).toContain('bindTodayChecklistCacheSessionWipe');

    const listSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingsListScreen.tsx'),
      'utf8',
    );
    expect(listSrc).toContain('<TodayActionChecklistCard');
    expect(listSrc).toContain('getRegisteredTodayChecklistCache');
    expect(listSrc).toContain('itemId: row.id');
    expect(listSrc).toContain('savedAt: Date.now()');
    expect(listSrc).not.toContain('actionItemId: row.id');

    const openActionsSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/OpenActionsView.tsx'),
      'utf8',
    );
    expect(openActionsSrc).toContain('toggleMobileActionTaskStatus');
    expect(openActionsSrc).toContain('getRegisteredTodayChecklistCache');
  });
});

describe('buildTodayMeetingCarryoverSummary & buildTodayChecklistMeetings', () => {
  it('counts overdue items, open items (skipping hidden tasks), decisions, and picks top 2 previews', () => {
    const item = makeTodayItem({
      brief: {
        decisions: ['Chốt giá gói Pro', 'Ký hợp đồng trong tuần'],
        items: [
          {
            id: ITEM_1,
            title: 'Hoàn tất biên bản nghiệm thu',
            who: 'Lan',
            whoUserId: USER_A,
            assigneeSeat: null,
            when: '26/12/2026',
            whenDate: '2026-12-26',
            assigned: true,
            taskStatus: 'todo',
            due: '2026-12-26',
          },
          {
            id: ITEM_2,
            title: '  \u202eGửi hợp đồng\u0007 bản cuối  ',
            who: 'Nam',
            whoUserId: USER_B,
            assigneeSeat: null,
            when: '23/12/2026',
            whenDate: '2026-12-23',
            assigned: true,
            taskStatus: 'todo',
            // Server sends timestamptz ISO string for SeriesOpenItem.due
            due: '2026-12-23T10:00:00.000Z',
          },
          {
            id: ITEM_3,
            title: 'Việc bị ẩn quyền truy cập',
            who: 'An',
            whoUserId: USER_B,
            assigneeSeat: null,
            when: '20/12/2026',
            whenDate: '2026-12-20',
            assigned: true,
            taskStatus: 'todo',
            due: '2026-12-20',
            taskHidden: true,
          },
        ],
      },
    });

    const summary = buildTodayMeetingCarryoverSummary(item, { nowMs: NOW_MS });
    expect(summary.overdueCount).toBe(1);
    expect(summary.openItemsCount).toBe(2);
    expect(summary.decisionsCount).toBe(2);
    expect(summary.hasCarryover).toBe(true);
    // Overdue item comes first, then next open item (bidi/control chars stripped).
    expect(summary.previewLines).toEqual([
      'Gửi hợp đồng bản cuối',
      'Hoàn tất biên bản nghiệm thu',
    ]);
  });

  it('falls back to decisions for preview lines when there are no open items', () => {
    const item = makeTodayItem({
      brief: {
        decisions: ['Chốt ngân sách Q1', 'Không tăng giá trước Tết', 'Mở rộng nhóm bán hàng'],
        items: [],
      },
    });
    const summary = buildTodayMeetingCarryoverSummary(item, { nowMs: NOW_MS });
    expect(summary.overdueCount).toBe(0);
    expect(summary.openItemsCount).toBe(0);
    expect(summary.decisionsCount).toBe(3);
    expect(summary.previewLines).toEqual(['Chốt ngân sách Q1', 'Không tăng giá trước Tết']);
  });

  it('caps today meetings at 3, ranks live/starting-soon/upcoming/ended, and respects offline/viewer', () => {
    const today: MeetingsTodayFacts = {
      enabled: true,
      totalMinutes: 180,
      moreEvents: false,
      briefsFor: null,
      items: [
        makeTodayItem({
          event: {
            id: AGENDA_1,
            title: 'Cuộc họp đã xong',
            startsAt: '2026-12-25T01:00:00.000Z',
            endsAt: '2026-12-25T01:30:00.000Z',
          },
        }),
        makeTodayItem({
          event: {
            id: AGENDA_2,
            title: 'Cuộc họp chiều',
            startsAt: '2026-12-25T07:00:00.000Z',
            endsAt: '2026-12-25T08:00:00.000Z',
          },
        }),
        makeTodayItem({
          event: {
            id: AGENDA_3,
            title: 'Cuộc họp đang diễn ra',
            startsAt: '2026-12-25T02:45:00.000Z',
            endsAt: '2026-12-25T03:30:00.000Z',
          },
        }),
        makeTodayItem({
          event: {
            id: AGENDA_4,
            title: 'Cuộc họp sắp bắt đầu',
            startsAt: '2026-12-25T03:10:00.000Z',
            endsAt: '2026-12-25T03:45:00.000Z',
          },
        }),
      ],
    };

    const online = buildTodayChecklistMeetings({
      today,
      isOffline: false,
      isBlocked: false,
      isRecordingActive: false,
      role: 'member',
      nowMs: NOW_MS,
    });
    expect(online.totalCount).toBe(4);
    expect(online.extraCount).toBe(1);
    expect(online.rows.map((r) => [r.agendaId, r.status])).toEqual([
      [AGENDA_3, 'in_progress'],
      [AGENDA_4, 'starting_soon'],
      [AGENDA_2, 'upcoming'],
    ]);
    expect(online.rows[0]?.canRecordNow).toBe(true);
    expect(online.rows[0]?.canOpenBrief).toBe(true);
    expect(online.rows[0]?.joinUrl).toBe('https://meet.google.com/abc-defg-hij');
    expect(online.rows[0]?.canJoinMeeting).toBe(true);

    // Expanding past 3 meetings (limit: null) returns all 4 today meetings.
    const expanded = buildTodayChecklistMeetings({
      today,
      isOffline: false,
      isBlocked: false,
      isRecordingActive: false,
      role: 'member',
      nowMs: NOW_MS,
      limit: null,
    });
    expect(expanded.rows).toHaveLength(4);
    expect(expanded.extraCount).toBe(0);

    const offline = buildTodayChecklistMeetings({
      today,
      isOffline: true,
      isBlocked: false,
      isRecordingActive: false,
      role: 'member',
      nowMs: NOW_MS,
    });
    expect(offline.rows[0]?.canRecordNow).toBe(false);
    expect(offline.rows[0]?.canOpenBrief).toBe(false);
    expect(offline.rows[0]?.canJoinMeeting).toBe(false);

    const viewer = buildTodayChecklistMeetings({
      today,
      isOffline: false,
      isBlocked: false,
      isRecordingActive: false,
      role: 'viewer',
      nowMs: NOW_MS,
    });
    expect(viewer.rows[0]?.canRecordNow).toBe(false);
    expect(viewer.rows[0]?.canOpenBrief).toBe(true);

    // Midnight rollover: cached yesterday meetings are excluded from Today on the next day.
    const nextDay = buildTodayChecklistMeetings({
      today,
      isOffline: true,
      isBlocked: false,
      isRecordingActive: false,
      role: 'member',
      nowMs: NOW_MS + 24 * 60 * 60 * 1000,
    });
    expect(nextDay.rows).toHaveLength(0);
    expect(nextDay.totalCount).toBe(0);
  });
});

describe('Quick filters, live badge counters, and optimistic Complete/Reopen transitions', () => {
  const rows: OpenActionItemRow[] = [
    makeActionRow({
      id: ITEM_1,
      whoUserId: USER_A,
      overdue: true,
      assigned: true,
      whenDate: '2026-12-22',
    }),
    makeActionRow({
      id: ITEM_2,
      whoUserId: USER_B,
      overdue: false,
      assigned: true,
      whenDate: '2026-12-27',
    }),
    makeActionRow({
      id: ITEM_3,
      whoUserId: USER_A,
      overdue: false,
      assigned: false,
      clean: true,
      taskStatus: null,
      whenDate: '2026-12-28',
    }),
    makeActionRow({
      id: ITEM_4,
      whoUserId: USER_B,
      overdue: true,
      assigned: true,
      taskHidden: true,
      whenDate: '2026-12-21',
    }),
  ];

  it('computes badges, filters mine/overdue/all, and handles optimistic Complete/Reopen & rollback', () => {
    const initial = applyOptimisticTaskStatus(rows);
    expect(countTodayChecklistBadges(initial, USER_A)).toEqual({
      all: 4,
      mine: 2,
      overdue: 2,
      completed: 0,
    });

    expect(filterTodayChecklistRows(initial, 'mine', USER_A).map((r) => r.row.id)).toEqual([
      ITEM_1,
      ITEM_3,
    ]);
    expect(filterTodayChecklistRows(initial, 'overdue', USER_A).map((r) => r.row.id)).toEqual([
      ITEM_4,
      ITEM_1,
    ]);
    expect(initial.find((r) => r.row.id === ITEM_3)?.canAcceptClean).toBe(true);
    expect(initial.find((r) => r.row.id === ITEM_4)?.canToggleComplete).toBe(false);

    // Optimistic complete ITEM_1
    const optDone = nextOptimisticTaskStatusMap({}, ITEM_1, 'done');
    expect(isActionRowOptimisticallyDone(rows[0]!, optDone)).toBe(true);
    const afterDone = applyOptimisticTaskStatus(rows, { optimisticMap: optDone });
    expect(countTodayChecklistBadges(afterDone, USER_A)).toEqual({
      all: 3,
      mine: 1,
      overdue: 1,
      completed: 1,
    });
    // Completed item stays visible in Overdue tab (ordered after open overdue items) so user can Reopen.
    expect(filterTodayChecklistRows(afterDone, 'overdue', USER_A).map((r) => r.row.id)).toEqual([
      ITEM_4,
      ITEM_1,
    ]);

    // Rollback on failure
    const rolledBack = revertOptimisticTaskStatusMap(optDone, ITEM_1, undefined);
    expect(rolledBack).toEqual({});
    expect(isActionRowOptimisticallyDone(rows[0]!, rolledBack)).toBe(false);

    // Local accept upgrades clean row to accepted + toggleable with cached taskId
    const afterAccept = applyOptimisticTaskStatus(rows, {
      acceptedMap: { [ITEM_3]: { taskId: TASK_2 } },
    });
    const acceptedRow = afterAccept.find((r) => r.row.id === ITEM_3);
    expect(acceptedRow?.isAccepted).toBe(true);
    expect(acceptedRow?.canToggleComplete).toBe(true);
    expect(acceptedRow?.resolvedTaskId).toBe(TASK_2);

    // Clean row without a single valid seat cannot be 1-tap accepted from checklist
    const noSeatClean = applyOptimisticTaskStatus([
      makeActionRow({ id: ITEM_3, assigned: false, clean: true, positions: [] }),
    ]);
    expect(noSeatClean[0]?.canAcceptClean).toBe(false);
  });

  it('retains completed rows across openList refetch for 1-tap Reopen and clears stale done if reopened elsewhere', () => {
    const completedRow = makeActionRow({ id: ITEM_1, taskId: TASK_1, overdue: true });
    const remainingRow = makeActionRow({ id: ITEM_2, whoUserId: USER_B, overdue: false });
    const optimisticMap = nextOptimisticTaskStatusMap({}, ITEM_1, 'done');
    const retainedMap = { [ITEM_1]: completedRow };

    // 1. Server refetches openList and omits completed ITEM_1.
    const refetchedWithoutItem1 = [remainingRow];
    const step1 = reconcileOptimisticCompletedAfterFetch({
      optimisticMap,
      retainedMap,
      confirmedDroppedIds: new Set(),
      fetchedRows: refetchedWithoutItem1,
    });
    expect(step1.confirmedDroppedIds.has(ITEM_1)).toBe(true);
    expect(step1.optimisticMap[ITEM_1]).toBe('done');

    // Merged list still includes completed ITEM_1 with taskId so 1-tap Reopen stays available.
    const mergedAfterDrop = mergeRetainedCompletedRows(
      refetchedWithoutItem1,
      step1.retainedMap,
      step1.optimisticMap,
    );
    expect(mergedAfterDrop.map((r) => r.id)).toEqual([ITEM_2, ITEM_1]);
    const checklistRows = applyOptimisticTaskStatus(mergedAfterDrop, {
      optimisticMap: step1.optimisticMap,
    });
    const retainedEntry = checklistRows.find((r) => r.row.id === ITEM_1);
    expect(retainedEntry?.isCompleted).toBe(true);
    expect(retainedEntry?.canToggleComplete).toBe(true);
    expect(retainedEntry?.resolvedTaskId).toBe(TASK_1);

    // 2. While Reopening (`todo`), retained row stays visible until server refetch returns it.
    const reopeningOpt = nextOptimisticTaskStatusMap(step1.optimisticMap, ITEM_1, 'todo');
    const mergedDuringReopen = mergeRetainedCompletedRows(
      refetchedWithoutItem1,
      step1.retainedMap,
      reopeningOpt,
    );
    expect(mergedDuringReopen.map((r) => r.id)).toEqual([ITEM_2, ITEM_1]);

    // 3. When >= 5 open rows exist and limit = 5, completing a row keeps it visible for 1-tap Reopen!
    const sevenRows = Array.from({ length: 7 }, (_, idx) =>
      makeActionRow({
        id: `00000000-0000-4000-8000-00000000e00${idx + 1}`,
        overdue: false,
        whenDate: `2026-12-2${idx + 1}`,
      }),
    );
    const doneFirst = nextOptimisticTaskStatusMap({}, sevenRows[0]!.id, 'done');
    const limited = filterTodayChecklistRows(
      applyOptimisticTaskStatus(sevenRows, { optimisticMap: doneFirst }),
      'all',
      USER_A,
      5,
    );
    expect(limited).toHaveLength(6); // 5 open + 1 completed retained
    expect(limited.some((item) => item.row.id === sevenRows[0]!.id && item.isCompleted)).toBe(true);

    // 4. Overdue badge count does NOT double-subtract after server refetch drops completed row.
    expect(
      computeLiveOpenActionsOverdueCount({
        serverOverdueCount: 2,
        fetchedRows: [remainingRow], // completedRow already excluded by server
        optimisticMap: step1.optimisticMap,
      }),
    ).toBe(2);

    // 5. Later, task is reopened on another device and reappears in openList -> stale done cleared!
    const step2 = reconcileOptimisticCompletedAfterFetch({
      optimisticMap: step1.optimisticMap,
      retainedMap: step1.retainedMap,
      confirmedDroppedIds: step1.confirmedDroppedIds,
      fetchedRows: [completedRow, remainingRow],
    });
    expect(step2.changed).toBe(true);
    expect(step2.optimisticMap[ITEM_1]).toBeUndefined();
    expect(step2.retainedMap[ITEM_1]).toBeUndefined();
    expect(step2.confirmedDroppedIds.has(ITEM_1)).toBe(false);

    // 6. Orphan retained row (e.g. optimisticMap cleared mid-flight by refresh) is cleaned up on fetch!
    const orphanCleaned = reconcileOptimisticCompletedAfterFetch({
      optimisticMap: {},
      retainedMap: { [ITEM_1]: completedRow },
      confirmedDroppedIds: new Set(),
      fetchedRows: [remainingRow],
    });
    expect(orphanCleaned.changed).toBe(true);
    expect(orphanCleaned.retainedMap[ITEM_1]).toBeUndefined();

    // 7. 31 -> 30 -> 29 transition: once hasMore becomes false, stale Mine query data is ignored.
    const staleMineRows = [completedRow];
    expect(
      resolveChecklistMinePreviewRows({
        hasMore: true,
        mineFetchedRows: staleMineRows,
        retainedCompleted: {},
        optimisticStatus: {},
        userId: USER_A,
      })?.map((r) => r.id),
    ).toEqual([ITEM_1]);
    expect(
      resolveChecklistMinePreviewRows({
        hasMore: false,
        mineFetchedRows: staleMineRows,
        retainedCompleted: {},
        optimisticStatus: {},
        userId: USER_A,
      }),
    ).toBeNull();
  });

  it('extracts optional taskId and formats due labels safely', () => {
    expect(extractRowTaskId(makeActionRow({ taskId: TASK_1 }))).toBe(TASK_1);
    expect(extractRowTaskId(makeActionRow({ taskId: 'not-a-uuid' }), { taskId: TASK_2 })).toBe(
      TASK_2,
    );
    expect(isActionRowMine({ whoUserId: USER_A.toUpperCase() }, USER_A)).toBe(true);
    expect(formatChecklistDueLabel({ whenDate: '2026-12-25', when: 'Hôm nay' }, 'vi')).toBe(
      '25/12/2026',
    );
    expect(formatChecklistDueLabel({ whenDate: null, when: '  Tuần sau  ' }, 'vi')).toBe(
      'Tuần sau',
    );
  });
});

describe('toggleMobileActionTaskStatus', () => {
  function makeClient(opts?: {
    setStatusImpl?: (input: { id: string; status: string; idempotencyKey: string }) => Promise<unknown>;
    resultsGetImpl?: (input: { meetingId: string }) => Promise<{ items: Array<{ id: string; taskId: string | null }> }>;
  }) {
    const setStatus = vi.fn(opts?.setStatusImpl ?? (async () => ({ ok: true })));
    const resultsGet = vi.fn(
      opts?.resultsGetImpl ?? (async () => ({ items: [{ id: ITEM_1, taskId: TASK_1 }] })),
    );
    return {
      client: {
        tasks: { setStatus },
        meetings: { results: { get: resultsGet } },
      } as unknown as Parameters<typeof toggleMobileActionTaskStatus>[0]['client'],
      setStatus,
      resultsGet,
    };
  }

  it('fails closed when offline, viewer, unassigned, or taskHidden', async () => {
    const { client, setStatus } = makeClient();

    expect(
      await toggleMobileActionTaskStatus({
        client,
        isOffline: true,
        role: 'member',
        row: makeActionRow({ taskId: TASK_1 }),
        nextStatus: 'done',
      }),
    ).toEqual({ ok: false, reason: 'offline' });

    expect(
      await toggleMobileActionTaskStatus({
        client,
        isOffline: false,
        role: 'viewer',
        row: makeActionRow({ taskId: TASK_1 }),
        nextStatus: 'done',
      }),
    ).toEqual({ ok: false, reason: 'viewer' });

    expect(
      await toggleMobileActionTaskStatus({
        client,
        isOffline: false,
        role: 'member',
        row: makeActionRow({ assigned: false, taskId: TASK_1 }),
        nextStatus: 'done',
      }),
    ).toEqual({ ok: false, reason: 'unassigned' });

    expect(
      await toggleMobileActionTaskStatus({
        client,
        isOffline: false,
        role: 'member',
        row: makeActionRow({ taskHidden: true, taskId: TASK_1 }),
        nextStatus: 'done',
      }),
    ).toEqual({ ok: false, reason: 'task-hidden' });

    expect(setStatus).not.toHaveBeenCalled();
  });

  it('uses direct row.taskId when present without loading meeting detail', async () => {
    const { client, setStatus } = makeClient();
    const detailLoader = vi.fn();

    const outcome = await toggleMobileActionTaskStatus({
      client,
      isOffline: false,
      role: 'member',
      row: makeActionRow({ taskId: TASK_1 }),
      nextStatus: 'done',
      idempotencyKey: TASK_2,
      loadMeetingDetailFn: detailLoader,
    });

    expect(outcome).toEqual({ ok: true, taskId: TASK_1, status: 'done' });
    expect(detailLoader).not.toHaveBeenCalled();
    expect(setStatus).toHaveBeenCalledWith({
      id: TASK_1,
      status: 'done',
      idempotencyKey: TASK_2,
    });
  });

  it('falls back to loadMeetingDetail when row.taskId is omitted (4J-2 merge independence)', async () => {
    const { client, setStatus } = makeClient();
    const detailLoader = vi.fn(async () => ({
      ok: true as const,
      value: {
        meeting: {} as never,
        resultsRestricted: false,
        results: {
          items: [{ id: ITEM_1, taskId: TASK_2 }],
        } as never,
      },
    }));

    const outcome = await toggleMobileActionTaskStatus({
      client,
      isOffline: false,
      role: 'admin',
      row: makeActionRow({ taskId: undefined }),
      nextStatus: 'todo',
      loadMeetingDetailFn: detailLoader as never,
    });

    expect(outcome).toEqual({ ok: true, taskId: TASK_2, status: 'todo' });
    expect(detailLoader).toHaveBeenCalledTimes(1);
    expect(setStatus).toHaveBeenCalledTimes(1);
    const callArg = setStatus.mock.calls[0]?.[0];
    expect(callArg?.id).toBe(TASK_2);
    expect(callArg?.status).toBe('todo');
    expect(typeof callArg?.idempotencyKey).toBe('string');
  });

  it('returns task-hidden on restricted results and task-not-found when taskId is missing', async () => {
    const { client, setStatus } = makeClient();
    const restrictedLoader = vi.fn(async () => ({
      ok: true as const,
      value: { meeting: {} as never, resultsRestricted: true, results: null },
    }));
    expect(
      await toggleMobileActionTaskStatus({
        client,
        isOffline: false,
        role: 'member',
        row: makeActionRow(),
        nextStatus: 'done',
        loadMeetingDetailFn: restrictedLoader as never,
      }),
    ).toEqual({ ok: false, reason: 'task-hidden' });

    const emptyLoader = vi.fn(async () => ({
      ok: true as const,
      value: { meeting: {} as never, resultsRestricted: false, results: { items: [] } as never },
    }));
    expect(
      await toggleMobileActionTaskStatus({
        client,
        isOffline: false,
        role: 'member',
        row: makeActionRow(),
        nextStatus: 'done',
        loadMeetingDetailFn: emptyLoader as never,
      }),
    ).toEqual({ ok: false, reason: 'task-not-found' });
    expect(setStatus).not.toHaveBeenCalled();
  });

  it('reports auth errors via onKernelError and maps rate-limited errors', async () => {
    const onKernelError = vi.fn();
    const authClient = makeClient({
      setStatusImpl: async () => {
        throw Object.assign(new Error('Unauthorized'), { status: 401, code: 'UNAUTHORIZED' });
      },
    });

    const authOutcome = await toggleMobileActionTaskStatus({
      client: authClient.client,
      isOffline: false,
      role: 'member',
      row: makeActionRow({ taskId: TASK_1 }),
      nextStatus: 'done',
      onKernelError,
    });
    expect(authOutcome).toEqual({ ok: false, reason: 'auth' });
    expect(onKernelError).toHaveBeenCalledTimes(1);

    const rateClient = makeClient({
      setStatusImpl: async () => {
        throw Object.assign(new Error('Too Many Requests'), {
          status: 429,
          code: 'RATE_LIMITED',
          retryAfterSeconds: 12,
        });
      },
    });
    const rateOutcome = await toggleMobileActionTaskStatus({
      client: rateClient.client,
      isOffline: false,
      role: 'member',
      row: makeActionRow({ taskId: TASK_1 }),
      nextStatus: 'done',
    });
    expect(rateOutcome).toEqual({ ok: false, reason: 'rate-limited', retryAfterSeconds: 12 });

    // Status-less MODULE_DISABLED maps to module-disabled (not offline), and step-up calls onKernelError.
    const moduleClient = makeClient({
      setStatusImpl: async () => {
        throw Object.assign(new Error('Module disabled'), { code: 'MODULE_DISABLED' });
      },
    });
    expect(
      await toggleMobileActionTaskStatus({
        client: moduleClient.client,
        isOffline: false,
        role: 'member',
        row: makeActionRow({ taskId: TASK_1 }),
        nextStatus: 'done',
      }),
    ).toEqual({ ok: false, reason: 'module-disabled' });
  });

  it('aborts before calling tasks.setStatus when session becomes invalid mid-flight during detail lookup', async () => {
    let stillValid = true;
    const { client, setStatus } = makeClient();
    const detailLoader = vi.fn(async () => {
      // Simulate account/org switch completing while loadMeetingDetail is in flight.
      stillValid = false;
      return {
        ok: true as const,
        value: {
          resultsRestricted: false,
          results: {
            items: [{ id: ITEM_1, taskId: TASK_2 }],
          },
        },
      };
    });

    const outcome = await toggleMobileActionTaskStatus({
      client,
      isOffline: false,
      role: 'member',
      row: makeActionRow({ id: ITEM_1, assigned: true }),
      nextStatus: 'done',
      isStillValid: () => stillValid,
      loadMeetingDetailFn: detailLoader as never,
    });

    expect(outcome).toEqual({ ok: false, reason: 'auth' });
    expect(detailLoader).toHaveBeenCalledTimes(1);
    expect(setStatus).not.toHaveBeenCalled();
  });
});

describe('createTodayChecklistCache & bindTodayChecklistCacheSessionWipe', () => {
  const SERVER_A = 'https://app.ludy.vn';
  const SERVER_B = 'https://other.ludy.vn';

  it('isolates snapshots by (serverUrl, orgSlug, userId) and enforces 7-day TTL', async () => {
    const kv = createMemoryKv();
    const cache = createTodayChecklistCache(kv);

    await cache.upsertToday({
      serverUrl: SERVER_A,
      orgSlug: 'acme',
      userId: USER_A,
      savedAt: NOW_MS,
      today: {
        enabled: true,
        totalMinutes: 45,
        moreEvents: false,
        briefsFor: null,
        items: [makeTodayItem()],
      },
    });

    await cache.upsertOpenActions({
      serverUrl: SERVER_A,
      orgSlug: 'acme',
      userId: USER_A,
      savedAt: NOW_MS + 1000,
      rows: [makeActionRow()],
      totalOpen: 1,
      overdueCount: 1,
    });

    // Exact tenant match loads both today and openActions.
    const hit = await cache.load(SERVER_A, 'acme', USER_A, { now: NOW_MS + 60_000 });
    expect(hit?.today?.items).toHaveLength(1);
    expect(hit?.openActions).toHaveLength(1);
    expect(hit?.totalOpen).toBe(1);
    expect(hit?.overdueCount).toBe(1);

    // Different org, server, or user returns null.
    expect(await cache.load(SERVER_A, 'beta', USER_A, { now: NOW_MS + 60_000 })).toBeNull();
    expect(await cache.load(SERVER_B, 'acme', USER_A, { now: NOW_MS + 60_000 })).toBeNull();
    expect(await cache.load(SERVER_A, 'acme', USER_B, { now: NOW_MS + 60_000 })).toBeNull();

    // Expired at/after 7 days returns null.
    expect(
      await cache.load(SERVER_A, 'acme', USER_A, {
        now: NOW_MS + 1000 + TODAY_CHECKLIST_CACHE_TTL_MS,
      }),
    ).toBeNull();

    // Independent section TTL: refreshing today on day 6 does NOT renew openActions past day 7.
    const day6 = NOW_MS + 6 * 24 * 60 * 60 * 1000;
    const day8 = NOW_MS + 8 * 24 * 60 * 60 * 1000;
    await cache.upsertOpenActions({
      serverUrl: SERVER_A,
      orgSlug: 'acme',
      userId: USER_A,
      savedAt: NOW_MS,
      rows: [makeActionRow()],
      totalOpen: 1,
      overdueCount: 1,
    });
    await cache.upsertToday({
      serverUrl: SERVER_A,
      orgSlug: 'acme',
      userId: USER_A,
      savedAt: day6,
      today: {
        enabled: true,
        totalMinutes: 30,
        moreEvents: false,
        briefsFor: null,
        items: [makeTodayItem()],
      },
    });
    const onDay8 = await cache.load(SERVER_A, 'acme', USER_A, { now: day8 });
    expect(onDay8?.today?.items).toHaveLength(1);
    expect(onDay8?.openActions).toHaveLength(0);
    expect(onDay8?.totalOpen).toBe(0);

    // removeOpenAction removes completed/dismissed item from cache & decrements totals without renewing todaySavedAt.
    await cache.upsertOpenActions({
      serverUrl: SERVER_A,
      orgSlug: 'acme',
      userId: USER_A,
      savedAt: day6,
      rows: [
        makeActionRow({ id: ITEM_1, whenDate: '2026-12-24', overdue: true }),
        makeActionRow({ id: ITEM_2, whenDate: '2027-01-05', overdue: false }),
      ],
      totalOpen: 2,
      overdueCount: 1,
    });
    const afterRemove = await cache.removeOpenAction({
      serverUrl: SERVER_A,
      orgSlug: 'acme',
      userId: USER_A,
      itemId: ITEM_1,
      savedAt: day6 + 1000,
    });
    expect(afterRemove?.openActions.map((r) => r.id)).toEqual([ITEM_2]);
    expect(afterRemove?.totalOpen).toBe(1);
    expect(afterRemove?.overdueCount).toBe(0);

    // Offline overdue recomputation: item due tomorrow becomes overdue when loaded 2 days later,
    // and re-saving via upsertToday does not double-count overdueCount.
    await cache.upsertOpenActions({
      serverUrl: SERVER_A,
      orgSlug: 'acme',
      userId: USER_A,
      savedAt: NOW_MS,
      rows: [makeActionRow({ id: ITEM_2, whenDate: '2026-12-26', overdue: false })],
      totalOpen: 1,
      overdueCount: 0,
    });
    const twoDaysLater = NOW_MS + 2 * 24 * 60 * 60 * 1000;
    const loadedOfflineLater = await cache.load(SERVER_A, 'acme', USER_A, { now: twoDaysLater });
    expect(loadedOfflineLater?.openActions[0]?.overdue).toBe(true);
    expect(loadedOfflineLater?.overdueCount).toBe(1);

    await cache.upsertToday({
      serverUrl: SERVER_A,
      orgSlug: 'acme',
      userId: USER_A,
      savedAt: twoDaysLater,
      today: {
        enabled: true,
        totalMinutes: 30,
        moreEvents: false,
        briefsFor: null,
        items: [makeTodayItem()],
      },
    });
    const loadedAfterResave = await cache.load(SERVER_A, 'acme', USER_A, {
      now: twoDaysLater + 1000,
    });
    expect(loadedAfterResave?.overdueCount).toBe(1);

    // Future-dated savedAt beyond 5-minute clock skew expires and wipes immediately.
    await cache.upsertOpenActions({
      serverUrl: SERVER_A,
      orgSlug: 'acme',
      userId: USER_A,
      savedAt: NOW_MS + 3 * 24 * 60 * 60 * 1000,
      rows: [makeActionRow()],
      totalOpen: 1,
      overdueCount: 1,
    });
    expect(await cache.load(SERVER_A, 'acme', USER_A, { now: NOW_MS })).toBeNull();
  });

  it('bounds max 20 today events and max 50 open action items', async () => {
    const kv = createMemoryKv();
    const cache = createTodayChecklistCache(kv);

    const manyEvents = Array.from({ length: 30 }, (_, idx) =>
      makeTodayItem({
        event: {
          id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
          title: `Cuộc họp ${idx + 1}`,
        },
      }),
    );
    const manyRows = Array.from({ length: 70 }, (_, idx) =>
      makeActionRow({
        id: `00000000-0000-4000-9000-${String(idx + 1).padStart(12, '0')}`,
        title: `Công việc ${idx + 1}`,
      }),
    );

    const afterToday = await cache.upsertToday({
      serverUrl: SERVER_A,
      orgSlug: 'acme',
      userId: USER_A,
      savedAt: NOW_MS,
      today: {
        enabled: true,
        totalMinutes: 600,
        moreEvents: false,
        briefsFor: null,
        items: manyEvents,
      },
    });
    expect(afterToday?.today?.items).toHaveLength(TODAY_CHECKLIST_MAX_EVENTS);
    expect(afterToday?.today?.moreEvents).toBe(true);

    const afterActions = await cache.upsertOpenActions({
      serverUrl: SERVER_A,
      orgSlug: 'acme',
      userId: USER_A,
      savedAt: NOW_MS + 100,
      rows: manyRows,
      totalOpen: 70,
      overdueCount: 70,
    });
    expect(afterActions?.openActions).toHaveLength(TODAY_CHECKLIST_MAX_ACTIONS);
  });

  it('fences stale async writes via epoch, AbortSignal, and isSessionStillActive', async () => {
    const kv = createMemoryKv();
    const cache = createTodayChecklistCache(kv);

    const oldEpoch = cache.epoch();
    await cache.clear();
    expect(cache.epoch()).toBeGreaterThan(oldEpoch);

    // clearScope increments epoch synchronously so in-flight writes are fenced immediately.
    const preScopeClearEpoch = cache.epoch();
    const clearPromise = cache.clearScope({ serverUrl: SERVER_A, orgSlug: 'acme', userId: USER_A });
    expect(cache.epoch()).toBeGreaterThan(preScopeClearEpoch);
    await clearPromise;

    // Stale expectedEpoch is rejected.
    expect(
      await cache.upsertOpenActions({
        serverUrl: SERVER_A,
        orgSlug: 'acme',
        userId: USER_A,
        savedAt: NOW_MS,
        rows: [makeActionRow()],
        totalOpen: 1,
        overdueCount: 1,
        expectedEpoch: oldEpoch,
      }),
    ).toBeNull();

    // Aborted signal is rejected.
    const ctrl = new AbortController();
    ctrl.abort();
    expect(
      await cache.upsertOpenActions({
        serverUrl: SERVER_A,
        orgSlug: 'acme',
        userId: USER_A,
        savedAt: NOW_MS,
        rows: [makeActionRow()],
        totalOpen: 1,
        overdueCount: 1,
        signal: ctrl.signal,
      }),
    ).toBeNull();

    // Inactive session callback is rejected.
    expect(
      await cache.upsertOpenActions({
        serverUrl: SERVER_A,
        orgSlug: 'acme',
        userId: USER_A,
        savedAt: NOW_MS,
        rows: [makeActionRow()],
        totalOpen: 1,
        overdueCount: 1,
        isSessionStillActive: () => false,
      }),
    ).toBeNull();

    expect(await cache.load(SERVER_A, 'acme', USER_A, { now: NOW_MS })).toBeNull();
  });

  it('wipes on sign-out, org switch, and user switch while preserving same-tenant offline mode', async () => {
    const kv = createMemoryKv();
    const cache = createTodayChecklistCache(kv);
    const listeners = new Set<() => void>();
    let currentState: SessionState = {
      status: 'active',
      serverUrl: SERVER_A,
      orgSlug: 'acme',
    };
    let currentUser: string | null = USER_A;

    const fakeSession = {
      state: () => currentState,
      boundUserId: () => currentUser,
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
    const emit = () => {
      for (const fn of listeners) fn();
    };

    const unbind = bindTodayChecklistCacheSessionWipe(fakeSession, cache);

    await cache.upsertOpenActions({
      serverUrl: SERVER_A,
      orgSlug: 'acme',
      userId: USER_A,
      savedAt: NOW_MS,
      rows: [makeActionRow()],
      totalOpen: 1,
      overdueCount: 1,
    });

    // Transition to offline readOnly for SAME tenant & user preserves cache!
    currentState = { status: 'active', serverUrl: SERVER_A, orgSlug: 'acme', readOnly: true };
    emit();
    expect(await cache.load(SERVER_A, 'acme', USER_A, { now: NOW_MS + 1000 })).not.toBeNull();

    // Switching org wipes cache immediately.
    currentState = { status: 'active', serverUrl: SERVER_A, orgSlug: 'beta' };
    emit();
    await new Promise((r) => setTimeout(r, 0));
    expect(await cache.load(SERVER_A, 'acme', USER_A, { now: NOW_MS + 1000 })).toBeNull();

    // Re-populate for beta, then sign out -> wiped.
    await cache.upsertOpenActions({
      serverUrl: SERVER_A,
      orgSlug: 'beta',
      userId: USER_A,
      savedAt: NOW_MS,
      rows: [makeActionRow()],
      totalOpen: 1,
      overdueCount: 1,
    });
    currentState = { status: 'signed-out', notice: null };
    currentUser = null;
    emit();
    await new Promise((r) => setTimeout(r, 0));
    expect(await cache.load(SERVER_A, 'beta', USER_A, { now: NOW_MS + 1000 })).toBeNull();

    unbind();
  });

  it('registers and retrieves the runtime singleton cache cleanly', () => {
    const kv = createMemoryKv();
    const cache = createTodayChecklistCache(kv);
    const prev = getRegisteredTodayChecklistCache();
    registerTodayChecklistCache(cache);
    expect(getRegisteredTodayChecklistCache()).toBe(cache);
    registerTodayChecklistCache(prev);
  });
});

describe('getTodayChecklistCopy bilingual Vietnamese and English copy', () => {
  it('provides full Vietnamese diacritics, offline labels, and carryover pill variants', () => {
    const viCopy = getTodayChecklistCopy('vi');
    expect(viCopy.cardHeading).toBe('Hôm nay họp gì & Việc cần làm');
    expect(viCopy.offlineBadge).toBe('Chế độ ngoại tuyến (chỉ xem)');
    expect(viCopy.offlineOpenActionsBanner).toBe('Đang ngoại tuyến (hiển thị dữ liệu đã lưu)');
    expect(viCopy.carryoverPill(2, 5, 1)).toBe('2 quá hạn · 5 việc mở từ buổi trước');
    expect(viCopy.carryoverPill(1, 0, 0)).toBe('1 quá hạn từ buổi trước');
    expect(viCopy.carryoverPill(0, 3, 0)).toBe('3 việc mở từ buổi trước');
    expect(viCopy.carryoverPill(0, 0, 2)).toBe('2 quyết định từ buổi trước');
    expect(viCopy.carryoverPill(0, 0, 0)).toBeNull();

    const enCopy = getTodayChecklistCopy('en');
    expect(enCopy.offlineBadge).toContain('Offline');
    expect(enCopy.carryoverPill(2, 4, 0)).toBe('2 overdue · 4 open from prior meeting');
    expect(enCopy.carryoverPill(0, 0, 0)).toBeNull();
  });
});
