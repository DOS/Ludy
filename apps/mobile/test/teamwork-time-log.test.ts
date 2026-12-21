// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 34C Slice 2 (#10649): Mobile Start/Stop Timer & Quick Time Entry
// with encrypted SecureStore offline idempotency queue, pure integer/BigInt duration math,
// 409 TIMER_ALREADY_RUNNING & TIME_ENTRY_NOT_RUNNING conflict handling, weekly grid pulse,
// tenant wipe wiring, and strict VI/EN i18n + mobile hygiene checks.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import { disconnectDeviceAndWipe, wipeLocalMobileData } from '../src/screens/account/model.ts';
import { TEAMWORK_MESSAGES_EN, TEAMWORK_MESSAGES_VI } from '../src/screens/teamwork/i18n-teamwork.ts';
import {
  PROJECT_TIME_DURATION_MAX,
  PROJECT_TIME_DURATION_MIN,
  PROJECT_TIME_NOTE_MAX,
  buildLogTimeStartedAtIso,
  computeElapsedDurationMinutes,
  computeElapsedSeconds,
  computeWeekStartIso,
  extractActiveTimerFromWeeklyGrid,
  extractTimerAlreadyRunningConflict,
  formatDurationClock,
  formatHoursLabel,
  isTimerNotRunningOrNotFoundError,
  isValidIsoCalendarDate,
  loadActiveTimerFromServer,
  loadWeeklyTimesheetFromServer,
  logProjectTimeOnServer,
  minutesToDecimalHours,
  parseDurationInputToMinutes,
  startProjectTimerOnServer,
  stopProjectTimerOnServer,
  summarizeWeeklyTimesheetPulse,
  validateTimeNote,
  type ProjectTimeEntryApiItem,
  type ProjectTimeLogApiResult,
  type ProjectTimeWeeklyGridApiResult,
  type TimeTrackingClient,
} from '../src/screens/teamwork/time-model.ts';
import {
  BASE_TIME_SYNC_BACKOFF_MS,
  MAX_OFFLINE_TIME_OPS,
  MAX_TIME_QUEUE_CHUNK_BYTES,
  MAX_TIME_SYNC_ATTEMPTS,
  MAX_TIME_SYNC_BACKOFF_MS,
  computeTimeSyncBackoffMs,
  createTeamworkTimeQueue,
  flushTeamworkTimeQueue,
  normalizeIsoMillis,
  type PersistedActiveTimer,
  type TeamworkTimeScope,
} from '../src/screens/teamwork/time-queue.ts';
import { SERVER, counterCrypto, memoryStore } from './helpers.ts';

const ORG_A_ID = '01950000-0000-7000-8000-00000000000a';
const ORG_B_ID = '01950000-0000-7000-8000-00000000000b';
const USER_1_ID = '01950000-0000-7000-8000-000000000011';
const USER_2_ID = '01950000-0000-7000-8000-000000000022';
const PROJECT_1_ID = '01950000-0000-7000-8000-000000000501';
const PROJECT_2_ID = '01950000-0000-7000-8000-000000000502';
const TASK_1_ID = '01950000-0000-7000-8000-000000000801';
const ENTRY_1_ID = '01950000-0000-7000-8000-000000000901';
const ENTRY_2_ID = '01950000-0000-7000-8000-000000000902';

const SCOPE_A: TeamworkTimeScope = {
  serverUrl: SERVER,
  orgId: ORG_A_ID,
  orgSlug: 'acme-co',
  userId: USER_1_ID,
};

const SCOPE_B: TeamworkTimeScope = {
  serverUrl: SERVER,
  orgId: ORG_B_ID,
  orgSlug: 'beta-co',
  userId: USER_1_ID,
};

const SCOPE_A_USER_2: TeamworkTimeScope = {
  serverUrl: SERVER,
  orgId: ORG_A_ID,
  orgSlug: 'acme-co',
  userId: USER_2_ID,
};

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const encoder = new TextEncoder();

function makeEntry(overrides: Partial<ProjectTimeEntryApiItem> = {}): ProjectTimeEntryApiItem {
  return {
    id: ENTRY_1_ID,
    projectId: PROJECT_1_ID,
    taskId: TASK_1_ID,
    taskTitle: 'Confirm storefront delivery',
    userId: USER_1_ID,
    userDisplayName: 'An Nguyen',
    startedAt: '2026-12-20T02:00:00.000Z',
    endedAt: '2026-12-20T03:30:00.000Z',
    durationMinutes: 90,
    billable: true,
    hourlyRate: null,
    billableAmount: '1500000',
    note: 'Sprint planning and review',
    billedAt: null,
    invoiceRef: null,
    approvalStatus: 'draft',
    approvedAt: null,
    approvedBy: null,
    running: false,
    canManage: true,
    createdAt: '2026-12-20T02:00:00.000Z',
    updatedAt: '2026-12-20T03:30:00.000Z',
    ...overrides,
  };
}

function makeWeeklyGrid(
  overrides: Partial<ProjectTimeWeeklyGridApiResult> = {},
): ProjectTimeWeeklyGridApiResult {
  const days = [
    '2026-12-14',
    '2026-12-15',
    '2026-12-16',
    '2026-12-17',
    '2026-12-18',
    '2026-12-19',
    '2026-12-20',
  ];
  return {
    weekStartOn: '2026-12-14',
    weekEndOn: '2026-12-20',
    days,
    timeZone: 'Asia/Ho_Chi_Minh',
    userId: USER_1_ID,
    userDisplayName: 'An Nguyen',
    projectId: null,
    financeEnabled: true,
    hrEnabled: false,
    truncated: false,
    rows: [
      {
        projectId: PROJECT_1_ID,
        projectName: 'Q4 Retail Rollout',
        projectCurrency: 'VND',
        taskId: TASK_1_ID,
        taskTitle: 'Confirm storefront delivery',
        canManageProject: true,
        days: days.map((date) => ({
          date,
          totalMinutes: date === '2026-12-20' ? 90 : 0,
          billableMinutes: date === '2026-12-20' ? 60 : 0,
          entryCount: date === '2026-12-20' ? 1 : 0,
          entries:
            date === '2026-12-20'
              ? [
                  {
                    id: ENTRY_1_ID,
                    projectId: PROJECT_1_ID,
                    taskId: TASK_1_ID,
                    taskTitle: 'Confirm storefront delivery',
                    userId: USER_1_ID,
                    userDisplayName: 'An Nguyen',
                    startedAt: '2026-12-20T02:00:00.000Z',
                    endedAt: null,
                    durationMinutes: null,
                    billable: true,
                    hourlyRate: null,
                    billableAmount: null,
                    note: 'Active QA pass',
                    billedAt: null,
                    invoiceRef: null,
                    running: true,
                    canManage: true,
                    createdAt: '2026-12-20T02:00:00.000Z',
                    updatedAt: '2026-12-20T02:00:00.000Z',
                    approvalStatus: 'draft',
                    submittedAt: null,
                    submittedBy: null,
                    approvedAt: null,
                    approvedBy: null,
                    rejectionNote: null,
                    financeDraftId: null,
                    financeHandoffAt: null,
                    hrContractorPayoutId: null,
                    hrPayoutHandoffAt: null,
                    financeLiveStatus: null,
                    hrLiveStatus: null,
                  },
                ]
              : [],
        })),
        totalMinutes: 90,
        billableMinutes: 60,
        totalHours: '1.50',
        billableHours: '1.00',
        billableAmount: '1000000',
        laborCostAmount: null,
      },
    ],
    dayTotals: days.map((date) => ({
      date,
      totalMinutes: date === '2026-12-20' ? 90 : date === '2026-12-18' ? 150 : 0,
      billableMinutes: date === '2026-12-20' ? 60 : date === '2026-12-18' ? 120 : 0,
      totalHours: date === '2026-12-20' ? '1.50' : date === '2026-12-18' ? '2.50' : '0.00',
      billableHours: date === '2026-12-20' ? '1.00' : date === '2026-12-18' ? '2.00' : '0.00',
      entryCount: date === '2026-12-20' || date === '2026-12-18' ? 1 : 0,
    })),
    totals: {
      entryCount: 2,
      draftCount: 2,
      submittedCount: 0,
      approvedCount: 0,
      runningCount: 1,
      billedCount: 0,
      hrHandedOffCount: 0,
      totalMinutes: 240,
      billableMinutes: 180,
      nonBillableMinutes: 60,
      totalHours: '4.00',
      billableHours: '3.00',
      nonBillableHours: '1.00',
      currency: 'VND',
      mixedCurrency: false,
      billableAmount: '3000000',
      laborCostAmount: null,
    },
    ...overrides,
  };
}

function makeClient(overrides?: Partial<TimeTrackingClient['projects']>): TimeTrackingClient {
  return {
    projects: {
      startTime: vi.fn(async () => ({ entry: makeEntry({ running: true, endedAt: null, durationMinutes: null }), stoppedEntry: null })),
      stopTime: vi.fn(async () => ({ entry: makeEntry({ running: false, durationMinutes: 45 }), clampedToMax: false })),
      logTime: vi.fn(async () => ({ entry: makeEntry({ running: false, durationMinutes: 90 }) })),
      updateTimeEntry: vi.fn(async () => ({ entry: makeEntry({ running: false, durationMinutes: 45 }) })),
      timesheet: {
        weeklyGrid: vi.fn(async () => makeWeeklyGrid()),
      },
      ...overrides,
    },
  };
}

function makeActiveTimer(overrides: Partial<PersistedActiveTimer> = {}): PersistedActiveTimer {
  return {
    origin: 'server',
    serverEntryId: ENTRY_1_ID,
    projectId: PROJECT_1_ID,
    projectName: 'Q4 Retail Rollout',
    taskId: TASK_1_ID,
    taskTitle: 'Confirm storefront delivery',
    startedAt: '2026-12-20T02:00:00.000Z',
    billable: true,
    note: 'Active QA pass',
    ...overrides,
  };
}

describe('Pure integer / BigInt time math & parsers (#10649)', () => {
  it('converts integer minutes to exact decimal hours without JS float drift', () => {
    expect(minutesToDecimalHours(0)).toBe('0.00');
    expect(minutesToDecimalHours(15)).toBe('0.25');
    expect(minutesToDecimalHours(30)).toBe('0.50');
    expect(minutesToDecimalHours(45)).toBe('0.75');
    expect(minutesToDecimalHours(60)).toBe('1.00');
    expect(minutesToDecimalHours(90)).toBe('1.50');
    expect(minutesToDecimalHours(20)).toBe('0.33');
    expect(minutesToDecimalHours(40)).toBe('0.67');
    expect(minutesToDecimalHours(14_400)).toBe('240.00');

    expect(formatHoursLabel(90, 'vi')).toBe('1,50 giờ');
    expect(formatHoursLabel(90, 'en')).toBe('1.50h');
    expect(formatHoursLabel(60, 'vi')).toBe('1,00 giờ');
    expect(formatHoursLabel(60, 'en')).toBe('1.00h');
  });

  it('formats elapsed stopwatch seconds and clamps elapsed minutes to [1, 14400]', () => {
    expect(formatDurationClock(0)).toBe('00:00:00');
    expect(formatDurationClock(65)).toBe('00:01:05');
    expect(formatDurationClock(3661)).toBe('01:01:01');
    expect(formatDurationClock(-10)).toBe('00:00:00');

    const start = '2026-12-20T02:00:00.000Z';
    const startMs = Date.parse(start);
    expect(computeElapsedSeconds(start, startMs + 5_900)).toBe(5);
    expect(computeElapsedSeconds(start, startMs - 5_000)).toBe(0);

    // Under 1 minute floors up to 1 min (server minimum).
    expect(computeElapsedDurationMinutes(start, startMs + 10_000)).toEqual({
      durationMinutes: 1,
      clampedToMax: false,
    });
    // Exact half-up rounding: 90s -> 2 min, 89s -> 1 min.
    expect(computeElapsedDurationMinutes(start, startMs + 89_000)).toEqual({
      durationMinutes: 1,
      clampedToMax: false,
    });
    expect(computeElapsedDurationMinutes(start, startMs + 90_000)).toEqual({
      durationMinutes: 2,
      clampedToMax: false,
    });
    // Over 240h (14,400 min) clamps cleanly and sets clampedToMax.
    expect(computeElapsedDurationMinutes(start, startMs + 15_000 * 60_000)).toEqual({
      durationMinutes: PROJECT_TIME_DURATION_MAX,
      clampedToMax: true,
    });
  });

  it('parses all supported duration formats using integer math and rejects invalid inputs', () => {
    expect(parseDurationInputToMinutes('45')).toEqual({ ok: true, minutes: 45 });
    expect(parseDurationInputToMinutes('90p')).toEqual({ ok: true, minutes: 90 });
    expect(parseDurationInputToMinutes('90 phút')).toEqual({ ok: true, minutes: 90 });
    expect(parseDurationInputToMinutes('30m')).toEqual({ ok: true, minutes: 30 });
    expect(parseDurationInputToMinutes('1:30')).toEqual({ ok: true, minutes: 90 });
    expect(parseDurationInputToMinutes('0:15')).toEqual({ ok: true, minutes: 15 });
    expect(parseDurationInputToMinutes('1.5h')).toEqual({ ok: true, minutes: 90 });
    expect(parseDurationInputToMinutes('1,5h')).toEqual({ ok: true, minutes: 90 });
    expect(parseDurationInputToMinutes('2,25 giờ')).toEqual({ ok: true, minutes: 135 });
    expect(parseDurationInputToMinutes('1h 30m')).toEqual({ ok: true, minutes: 90 });
    expect(parseDurationInputToMinutes('2g15p')).toEqual({ ok: true, minutes: 135 });
    expect(parseDurationInputToMinutes('1.25')).toEqual({ ok: true, minutes: 75 });
    expect(parseDurationInputToMinutes('240h')).toEqual({ ok: true, minutes: 14_400 });

    expect(parseDurationInputToMinutes('   ')).toEqual({ ok: false, reason: 'empty' });
    expect(parseDurationInputToMinutes('0')).toEqual({
      ok: false,
      reason: 'out_of_range',
      min: PROJECT_TIME_DURATION_MIN,
      max: PROJECT_TIME_DURATION_MAX,
    });
    expect(parseDurationInputToMinutes('0h')).toEqual({
      ok: false,
      reason: 'out_of_range',
      min: PROJECT_TIME_DURATION_MIN,
      max: PROJECT_TIME_DURATION_MAX,
    });
    expect(parseDurationInputToMinutes('14401')).toEqual({
      ok: false,
      reason: 'out_of_range',
      min: PROJECT_TIME_DURATION_MIN,
      max: PROJECT_TIME_DURATION_MAX,
    });
    expect(parseDurationInputToMinutes('250h')).toEqual({
      ok: false,
      reason: 'out_of_range',
      min: PROJECT_TIME_DURATION_MIN,
      max: PROJECT_TIME_DURATION_MAX,
    });
    expect(parseDurationInputToMinutes('1:60')).toEqual({ ok: false, reason: 'invalid_format' });
    expect(parseDurationInputToMinutes('-30')).toEqual({ ok: false, reason: 'invalid_format' });
    expect(parseDurationInputToMinutes('abc')).toEqual({ ok: false, reason: 'invalid_format' });
  });

  it('validates notes, ISO calendar dates, ISO week start (Monday), and timezone-safe startedAt', () => {
    expect(validateTimeNote('  Shipped fix\r\nverified  ')).toEqual({
      ok: true,
      note: 'Shipped fix\nverified',
    });
    expect(validateTimeNote('a'.repeat(PROJECT_TIME_NOTE_MAX + 1))).toEqual({
      ok: false,
      reason: 'too_long',
      max: PROJECT_TIME_NOTE_MAX,
    });
    expect(validateTimeNote('bad\u0007bell')).toEqual({
      ok: false,
      reason: 'control_chars',
    });

    expect(isValidIsoCalendarDate('2026-12-20')).toBe(true);
    expect(isValidIsoCalendarDate('2024-02-29')).toBe(true);
    expect(isValidIsoCalendarDate('2026-02-29')).toBe(false);
    expect(isValidIsoCalendarDate('2026-13-01')).toBe(false);

    // 2026-12-20 is Sunday -> Monday is 2026-12-14.
    expect(computeWeekStartIso('2026-12-20')).toBe('2026-12-14');
    expect(computeWeekStartIso('2026-12-14')).toBe('2026-12-14');
    expect(computeWeekStartIso('2026-12-16')).toBe('2026-12-14');

    // Verify startedAt falls on the exact requested calendar date in diverse time zones.
    for (const tz of ['Asia/Ho_Chi_Minh', 'America/Los_Angeles', 'Pacific/Kiritimati', 'UTC']) {
      const iso = buildLogTimeStartedAtIso('2026-12-18', tz, Date.parse('2026-12-20T05:00:00.000Z'));
      expect(Number.isFinite(Date.parse(iso))).toBe(true);
      const formattedDate = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date(iso));
      expect(formattedDate).toBe('2026-12-18');
    }
  });
});

describe('Encrypted offline time queue & single-flight FIFO flush (#10649)', () => {
  it('chunks payloads <= 1600 UTF-8 bytes, enforces max 40 ops, isolates tenant scopes, and fences stale epochs', async () => {
    const store = memoryStore();
    const queue = createTeamworkTimeQueue(store);
    const crypto = counterCrypto();

    // Persist active timer + log-time ops with long Vietnamese notes to force multi-chunk storage.
    const setRes = await queue.setActiveTimer(SCOPE_A, makeActiveTimer());
    expect(setRes.saved).toBe(true);
    expect(setRes.state.activeTimer?.serverEntryId).toBe(ENTRY_1_ID);

    for (let i = 0; i < 6; i += 1) {
      const enq = await queue.enqueueLogTime(
        SCOPE_A,
        {
          projectId: PROJECT_1_ID,
          projectName: 'Dự án triển khai cửa hàng quý 4',
          taskId: TASK_1_ID,
          taskTitle: `Hoàn thiện kiểm thử thanh toán số ${i}`,
          startedAt: `2026-12-20T0${i}:00:00.000Z`,
          durationMinutes: 45,
          billable: true,
          note: `Ghi chú chi tiết lượt ${i}: ${'Kiểm thử thực tế ngoài hiện trường. '.repeat(6)}`,
        },
        { crypto, now: () => 1_700_000_000_000 + i * 1000 },
      );
      expect(enq.ok).toBe(true);
      if (enq.ok) {
        expect(enq.item.idempotencyKey).toMatch(UUID_V4_RE);
      }
    }

    // Verify every persisted SecureStore chunk stays within Keychain-safe UTF-8 byte budget.
    const chunkValues = [...store.data.entries()].filter(([k]) => k.startsWith('ludy.teamwork.time.v1.'));
    expect(chunkValues.length).toBeGreaterThan(1);
    for (const [k, v] of chunkValues) {
      expect(encoder.encode(v).byteLength, `chunk ${k}`).toBeLessThanOrEqual(
        MAX_TIME_QUEUE_CHUNK_BYTES,
      );
    }

    // Scope isolation: another org or another user sees empty state.
    expect(await queue.load(SCOPE_B)).toEqual({ activeTimer: null, items: [] });
    expect(await queue.load(SCOPE_A_USER_2)).toEqual({ activeTimer: null, items: [] });

    // Epoch fencing: clear bumps epoch and rejects stale writes.
    const staleEpoch = queue.epoch();
    await queue.clear();
    expect(queue.epoch()).toBeGreaterThan(staleEpoch);
    const staleEnq = await queue.enqueueLogTime(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        projectName: 'Q4 Retail Rollout',
        startedAt: '2026-12-20T01:00:00.000Z',
        durationMinutes: 30,
      },
      { crypto },
      { expectedEpoch: staleEpoch },
    );
    expect(staleEnq).toEqual({ ok: false, reason: 'stale_epoch' });

    // Max 40 ops cap.
    const freshQueue = createTeamworkTimeQueue(memoryStore());
    for (let i = 0; i < MAX_OFFLINE_TIME_OPS; i += 1) {
      const res = await freshQueue.enqueueLogTime(
        SCOPE_A,
        {
          projectId: PROJECT_1_ID,
          projectName: 'P1',
          startedAt: '2026-12-20T01:00:00.000Z',
          durationMinutes: 15,
        },
        { crypto },
      );
      expect(res.ok, `op ${i}`).toBe(true);
    }
    const overflow = await freshQueue.enqueueLogTime(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        projectName: 'P1',
        startedAt: '2026-12-20T01:00:00.000Z',
        durationMinutes: 15,
      },
      { crypto },
    );
    expect(overflow).toEqual({ ok: false, reason: 'queue_full' });
  });

  it('recovers crashed syncing ops to pending on cold start while preserving immutable idempotencyKey', async () => {
    const store = memoryStore();
    const queue = createTeamworkTimeQueue(store);
    const crypto = counterCrypto();

    const enq = await queue.enqueueLogTime(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        projectName: 'Q4 Retail Rollout',
        startedAt: '2026-12-20T02:00:00.000Z',
        durationMinutes: 60,
        billable: true,
        note: 'Field work',
      },
      { crypto, now: () => 1_700_000_000_000 },
    );
    expect(enq.ok).toBe(true);
    if (!enq.ok) return;
    const originalKey = enq.item.idempotencyKey;

    // Simulate crash while item was marked syncing.
    await queue.updateItems(SCOPE_A, (items) => ({
      write: true,
      items: items.map((op) => ({ ...op, status: 'syncing' as const })),
    }));

    // Cold restart with a brand new queue instance backed by the same KeyValue store.
    const restartedQueue = createTeamworkTimeQueue(store);
    const loaded = await restartedQueue.load(SCOPE_A);
    expect(loaded.items).toHaveLength(1);
    expect(loaded.items[0]?.status).toBe('pending');
    expect(loaded.items[0]?.idempotencyKey).toBe(originalKey);
  });

  it('flushes FIFO with single-flight lock, preserves immutable idempotencyKey across retries, and handles backoff & permanent 4xx', async () => {
    const store = memoryStore();
    const queue = createTeamworkTimeQueue(store);
    const crypto = counterCrypto();
    let now = 1_700_000_000_000;

    const first = await queue.enqueueLogTime(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        projectName: 'Project 1',
        startedAt: '2026-12-20T01:00:00.000Z',
        durationMinutes: 30,
        note: 'First op',
      },
      { crypto, now: () => now },
    );
    now += 1000;
    const second = await queue.enqueueLogTime(
      SCOPE_A,
      {
        projectId: PROJECT_2_ID,
        projectName: 'Project 2',
        startedAt: '2026-12-20T02:00:00.000Z',
        durationMinutes: 60,
        note: 'Second op',
      },
      { crypto, now: () => now },
    );
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    // 1. Transient network error on first attempt keeps op pending with exponential backoff and same key.
    const seenKeys: string[] = [];
    let shouldFailTransient = true;
    const client = makeClient({
      logTime: vi.fn(async (input) => {
        seenKeys.push(input.idempotencyKey);
        if (shouldFailTransient) {
          throw new TypeError('Network request failed');
        }
        return { entry: makeEntry({ projectId: input.projectId, durationMinutes: input.durationMinutes ?? 30 }) };
      }),
    });

    const firstFlush = await flushTeamworkTimeQueue({
      queue,
      scope: SCOPE_A,
      client,
      now: () => now,
    });
    expect(firstFlush.stoppedReason).toBe('offline');
    expect(firstFlush.syncedCount).toBe(0);
    expect(firstFlush.remainingCount).toBe(2);
    expect(seenKeys).toEqual([first.item.idempotencyKey]);
    const pendingFirst = firstFlush.state.items.find((i) => i.id === first.item.id);
    expect(pendingFirst?.attempts).toBe(1);
    expect(pendingFirst?.nextRetryAt).toBe(now + computeTimeSyncBackoffMs(1));

    // Backoff schedule check.
    expect(computeTimeSyncBackoffMs(1)).toBe(BASE_TIME_SYNC_BACKOFF_MS);
    expect(computeTimeSyncBackoffMs(2)).toBe(BASE_TIME_SYNC_BACKOFF_MS * 2);
    expect(computeTimeSyncBackoffMs(10)).toBe(MAX_TIME_SYNC_BACKOFF_MS);

    // 2. Retry after backoff advances -> replays exact same idempotencyKey for op 1, then op 2 in FIFO order.
    shouldFailTransient = false;
    now += computeTimeSyncBackoffMs(1) + 1;
    const secondFlush = await flushTeamworkTimeQueue({
      queue,
      scope: SCOPE_A,
      client,
      now: () => now,
    });
    expect(secondFlush.stoppedReason).toBe('done');
    expect(secondFlush.syncedCount).toBe(2);
    expect(secondFlush.syncedLogCount).toBe(2);
    expect(secondFlush.remainingCount).toBe(0);
    expect(seenKeys).toEqual([
      first.item.idempotencyKey,
      first.item.idempotencyKey,
      second.item.idempotencyKey,
    ]);

    // 3. Single-flight lock returns 'busy' for concurrent flush on same queue instance.
    await queue.enqueueLogTime(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        projectName: 'Project 1',
        startedAt: '2026-12-20T04:00:00.000Z',
        durationMinutes: 15,
      },
      { crypto, now: () => now },
    );
    let releaseRpc!: () => void;
    const slowClient = makeClient({
      logTime: vi.fn(
        () =>
          new Promise<ProjectTimeLogApiResult>((resolve) => {
            releaseRpc = () => resolve({ entry: makeEntry() });
          }),
      ),
    });
    const inFlight = flushTeamworkTimeQueue({ queue, scope: SCOPE_A, client: slowClient, now: () => now });
    // Yield microtasks until slowClient.logTime is invoked.
    await new Promise((r) => setTimeout(r, 10));
    const concurrent = await flushTeamworkTimeQueue({
      queue,
      scope: SCOPE_A,
      client: slowClient,
      now: () => now,
    });
    expect(concurrent.stoppedReason).toBe('busy');
    releaseRpc();
    const completed = await inFlight;
    expect(completed.syncedCount).toBe(1);

    // 4. Permanent 4xx (e.g., 400 PROJECT_ARCHIVED) marks op failed (retryable: false) without infinite retry.
    const badOp = await queue.enqueueLogTime(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        projectName: 'Archived Project',
        startedAt: '2026-12-20T05:00:00.000Z',
        durationMinutes: 30,
      },
      { crypto, now: () => now },
    );
    expect(badOp.ok).toBe(true);
    const permanentErrorClient = makeClient({
      logTime: vi.fn(async () => {
        throw Object.assign(new Error('Project archived'), {
          status: 400,
          code: 'PROJECT_ARCHIVED',
        });
      }),
    });
    const badFlush = await flushTeamworkTimeQueue({
      queue,
      scope: SCOPE_A,
      client: permanentErrorClient,
      now: () => now,
    });
    expect(badFlush.syncedCount).toBe(0);
    expect(badFlush.state.items[0]?.status).toBe('failed');
    expect(badFlush.state.items[0]?.retryable).toBe(false);
    expect(badFlush.state.items[0]?.lastErrorCode).toBe('PROJECT_ARCHIVED');

    // Verify MAX_TIME_SYNC_ATTEMPTS constant is bounded.
    expect(MAX_TIME_SYNC_ATTEMPTS).toBe(5);
  });

  it('cleanly resolves queued stop-timer on 409 TIME_ENTRY_NOT_RUNNING or 404 TIME_ENTRY_NOT_FOUND without calling logTime', async () => {
    const store = memoryStore();
    const queue = createTeamworkTimeQueue(store);
    const crypto = counterCrypto();

    await queue.setActiveTimer(SCOPE_A, makeActiveTimer());
    const enq = await queue.enqueueStopTimer(
      SCOPE_A,
      {
        entryId: ENTRY_1_ID,
        projectId: PROJECT_1_ID,
        projectName: 'Q4 Retail Rollout',
        startedAt: '2026-12-20T02:00:00.000Z',
        stoppedAt: '2026-12-20T03:00:00.000Z',
        estimatedMinutes: 60,
        billable: true,
        note: 'Stopped offline',
        clearActiveTimer: true,
      },
      { crypto },
    );
    expect(enq.ok).toBe(true);
    if (!enq.ok) return;
    // Active timer was cleared atomically in the same write!
    expect(enq.state.activeTimer).toBeNull();
    expect(enq.item.idempotencyKey).toMatch(UUID_V4_RE);

    const logTimeSpy = vi.fn(async () => ({ entry: makeEntry() }));
    const stopTimeSpy = vi.fn(async () => {
      throw Object.assign(new Error('Already stopped'), {
        status: 409,
        code: 'TIME_ENTRY_NOT_RUNNING',
      });
    });
    const client = makeClient({ stopTime: stopTimeSpy, logTime: logTimeSpy });

    const flushed = await flushTeamworkTimeQueue({ queue, scope: SCOPE_A, client });
    expect(flushed.stoppedReason).toBe('done');
    expect(flushed.syncedCount).toBe(1);
    expect(flushed.resolvedAlreadyStoppedCount).toBe(1);
    expect(flushed.syncedStopCount).toBe(0);
    expect(flushed.remainingCount).toBe(0);
    expect(stopTimeSpy).toHaveBeenCalledTimes(1);
    expect(logTimeSpy).not.toHaveBeenCalled();

    // Same clean resolution for 404 TIME_ENTRY_NOT_FOUND.
    await queue.enqueueStopTimer(
      SCOPE_A,
      {
        entryId: ENTRY_2_ID,
        projectId: PROJECT_1_ID,
        projectName: 'Q4 Retail Rollout',
        startedAt: '2026-12-20T02:00:00.000Z',
        stoppedAt: '2026-12-20T03:00:00.000Z',
        estimatedMinutes: 60,
        clearActiveTimer: true,
      },
      { crypto },
    );
    const notFoundClient = makeClient({
      stopTime: vi.fn(async () => {
        throw Object.assign(new Error('Not found'), {
          status: 404,
          code: 'TIME_ENTRY_NOT_FOUND',
        });
      }),
      logTime: logTimeSpy,
    });
    const flushed2 = await flushTeamworkTimeQueue({ queue, scope: SCOPE_A, client: notFoundClient });
    expect(flushed2.resolvedAlreadyStoppedCount).toBe(1);
    expect(flushed2.remainingCount).toBe(0);
    expect(logTimeSpy).not.toHaveBeenCalled();
  });

  it('adjusts deferred offline stop-timer back to offline stoppedAt & estimatedMinutes via updateTimeEntry without inflating billable hours', async () => {
    const store = memoryStore();
    const queue = createTeamworkTimeQueue(store);
    const crypto = counterCrypto();

    const enq = await queue.enqueueStopTimer(
      SCOPE_A,
      {
        entryId: ENTRY_1_ID,
        projectId: PROJECT_1_ID,
        projectName: 'Q4 Retail Rollout',
        startedAt: '2026-12-20T02:00:00.000Z',
        stoppedAt: '2026-12-20T02:45:00.000Z',
        estimatedMinutes: 45,
        billable: true,
        note: 'Stopped offline after 45m',
        clearActiveTimer: true,
      },
      { crypto },
    );
    expect(enq.ok).toBe(true);
    if (!enq.ok) return;
    expect(enq.item.adjustIdempotencyKey).toMatch(UUID_V4_RE);
    expect(enq.item.adjustIdempotencyKey).not.toBe(enq.item.idempotencyKey);

    const updateSpy = vi.fn(async () => ({
      entry: makeEntry({
        id: ENTRY_1_ID,
        endedAt: '2026-12-20T02:45:00.000Z',
        durationMinutes: 45,
      }),
    }));
    // Server stops 3 hours later when the phone reconnects -> server duration is inflated to 225 min.
    const deferredClient = makeClient({
      stopTime: vi.fn(async () => ({
        entry: makeEntry({
          id: ENTRY_1_ID,
          startedAt: '2026-12-20T02:00:00.000Z',
          endedAt: '2026-12-20T05:45:00.000Z',
          durationMinutes: 225,
        }),
        clampedToMax: false,
      })),
      updateTimeEntry: updateSpy,
    });

    const flushed = await flushTeamworkTimeQueue({ queue, scope: SCOPE_A, client: deferredClient });
    expect(flushed.stoppedReason).toBe('done');
    expect(flushed.syncedStopCount).toBe(1);
    expect(flushed.clampedCount).toBe(0);
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith({
      projectId: PROJECT_1_ID,
      entryId: ENTRY_1_ID,
      endedAt: '2026-12-20T02:45:00.000Z',
      durationMinutes: 45,
      idempotencyKey: enq.item.adjustIdempotencyKey,
    });
  });

  it('recomputes adjusted duration from server startedAt on lost-response startTime recovery, adjusts sub-60s minute rollovers, and guards removeOp on syncing ops (#10695)', async () => {
    const store = memoryStore();
    const queue = createTeamworkTimeQueue(store);
    const crypto = counterCrypto();

    // 1. Lost-response startTime recovery: server started at 02:00:00Z, local drifted to 02:03:00Z.
    // User stopped offline at 02:15:00Z (local estimatedMinutes=12, server elapsed=15).
    const enqDrift = await queue.enqueueStopTimer(
      SCOPE_A,
      {
        entryId: null,
        projectId: PROJECT_1_ID,
        projectName: 'Q4 Retail Rollout',
        startedAt: '2026-12-20T02:03:00.000Z',
        stoppedAt: '2026-12-20T02:15:00.000Z',
        estimatedMinutes: 12,
        billable: true,
        note: 'Lost-response recovery',
        clearActiveTimer: true,
        fallbackLogOnNotRunning: true,
      },
      { crypto },
    );
    expect(enqDrift.ok).toBe(true);
    if (!enqDrift.ok) return;

    const driftUpdateSpy = vi.fn(async () => ({
      entry: makeEntry({
        id: ENTRY_1_ID,
        startedAt: '2026-12-20T02:00:00.000Z',
        endedAt: '2026-12-20T02:15:00.000Z',
        durationMinutes: 15,
      }),
    }));
    const driftClient = makeClient({
      stopTime: vi.fn(async () => ({
        entry: makeEntry({
          id: ENTRY_1_ID,
          startedAt: '2026-12-20T02:00:00.000Z',
          endedAt: '2026-12-20T02:25:00.000Z',
          durationMinutes: 25,
        }),
        clampedToMax: false,
      })),
      updateTimeEntry: driftUpdateSpy,
    });
    const flushedDrift = await flushTeamworkTimeQueue({
      queue,
      scope: SCOPE_A,
      client: driftClient,
    });
    expect(flushedDrift.stoppedReason).toBe('done');
    expect(flushedDrift.syncedStopCount).toBe(1);
    expect(driftUpdateSpy).toHaveBeenCalledTimes(1);
    expect(driftUpdateSpy).toHaveBeenCalledWith({
      projectId: PROJECT_1_ID,
      entryId: ENTRY_1_ID,
      endedAt: '2026-12-20T02:15:00.000Z',
      durationMinutes: 15,
      idempotencyKey: enqDrift.item.adjustIdempotencyKey,
    });

    // 2. Sub-60s deferred offline stop crossing rounding boundary (10m20s -> 10m50s) still adjusts.
    const enqBoundary = await queue.enqueueStopTimer(
      SCOPE_A,
      {
        entryId: ENTRY_1_ID,
        projectId: PROJECT_1_ID,
        projectName: 'Q4 Retail Rollout',
        startedAt: '2026-12-20T03:00:00.000Z',
        stoppedAt: '2026-12-20T03:10:20.000Z',
        estimatedMinutes: 10,
        billable: true,
        note: 'Boundary rollover',
        clearActiveTimer: true,
      },
      { crypto },
    );
    expect(enqBoundary.ok).toBe(true);
    if (!enqBoundary.ok) return;

    const boundaryUpdateSpy = vi.fn(async () => ({
      entry: makeEntry({
        id: ENTRY_1_ID,
        startedAt: '2026-12-20T03:00:00.000Z',
        endedAt: '2026-12-20T03:10:20.000Z',
        durationMinutes: 10,
      }),
    }));
    const boundaryClient = makeClient({
      stopTime: vi.fn(async () => ({
        entry: makeEntry({
          id: ENTRY_1_ID,
          startedAt: '2026-12-20T03:00:00.000Z',
          endedAt: '2026-12-20T03:10:50.000Z',
          durationMinutes: 11,
        }),
        clampedToMax: false,
      })),
      updateTimeEntry: boundaryUpdateSpy,
    });
    const flushedBoundary = await flushTeamworkTimeQueue({
      queue,
      scope: SCOPE_A,
      client: boundaryClient,
    });
    expect(flushedBoundary.stoppedReason).toBe('done');
    expect(boundaryUpdateSpy).toHaveBeenCalledTimes(1);
    expect(boundaryUpdateSpy).toHaveBeenCalledWith({
      projectId: PROJECT_1_ID,
      entryId: ENTRY_1_ID,
      endedAt: '2026-12-20T03:10:20.000Z',
      durationMinutes: 10,
      idempotencyKey: enqBoundary.item.adjustIdempotencyKey,
    });

    // Sub-60s deferred offline stop within the same rounded minute (10m05s -> 10m20s) skips extra updateTimeEntry.
    const enqSameMin = await queue.enqueueStopTimer(
      SCOPE_A,
      {
        entryId: ENTRY_1_ID,
        projectId: PROJECT_1_ID,
        projectName: 'Q4 Retail Rollout',
        startedAt: '2026-12-20T04:00:00.000Z',
        stoppedAt: '2026-12-20T04:10:05.000Z',
        estimatedMinutes: 10,
        billable: true,
        note: 'Same rounded minute',
        clearActiveTimer: true,
      },
      { crypto },
    );
    expect(enqSameMin.ok).toBe(true);
    const sameMinUpdateSpy = vi.fn(async () => ({ entry: makeEntry() }));
    const sameMinClient = makeClient({
      stopTime: vi.fn(async () => ({
        entry: makeEntry({
          id: ENTRY_1_ID,
          startedAt: '2026-12-20T04:00:00.000Z',
          endedAt: '2026-12-20T04:10:20.000Z',
          durationMinutes: 10,
        }),
        clampedToMax: false,
      })),
      updateTimeEntry: sameMinUpdateSpy,
    });
    const flushedSameMin = await flushTeamworkTimeQueue({
      queue,
      scope: SCOPE_A,
      client: sameMinClient,
    });
    expect(flushedSameMin.stoppedReason).toBe('done');
    expect(sameMinUpdateSpy).not.toHaveBeenCalled();

    // 2b. Microsecond/nanosecond ISO strings truncate cleanly for Hermes Date.parse.
    expect(normalizeIsoMillis('2026-12-20T04:00:00.123456Z')).toBe('2026-12-20T04:00:00.123Z');
    expect(normalizeIsoMillis('2026-12-20T04:00:00.987654321+07:00')).toBe(
      '2026-12-20T04:00:00.987+07:00',
    );
    expect(normalizeIsoMillis('2026-12-20T04:00:00.5Z')).toBe('2026-12-20T04:00:00.5Z');
    expect(normalizeIsoMillis('2026-12-20T04:00:00Z')).toBe('2026-12-20T04:00:00Z');

    const enqMicro = await queue.enqueueStopTimer(
      SCOPE_A,
      {
        entryId: ENTRY_1_ID,
        projectId: PROJECT_1_ID,
        projectName: 'Q4 Retail Rollout',
        startedAt: '2026-12-20T06:00:00.000Z',
        stoppedAt: '2026-12-20T06:10:20.123456Z',
        estimatedMinutes: 10,
        billable: true,
        note: 'Microsecond ISO',
        clearActiveTimer: true,
      },
      { crypto },
    );
    expect(enqMicro.ok).toBe(true);
    if (!enqMicro.ok) return;
    const microUpdateSpy = vi.fn(async () => ({ entry: makeEntry() }));
    const microClient = makeClient({
      stopTime: vi.fn(async () => ({
        entry: makeEntry({
          id: ENTRY_1_ID,
          startedAt: '2026-12-20T06:00:00.123456Z',
          endedAt: '2026-12-20T06:10:50.654321Z',
          durationMinutes: 11,
        }),
        clampedToMax: false,
      })),
      updateTimeEntry: microUpdateSpy,
    });
    const flushedMicro = await flushTeamworkTimeQueue({
      queue,
      scope: SCOPE_A,
      client: microClient,
    });
    expect(flushedMicro.stoppedReason).toBe('done');
    expect(microUpdateSpy).toHaveBeenCalledTimes(1);
    expect(microUpdateSpy).toHaveBeenCalledWith({
      projectId: PROJECT_1_ID,
      entryId: ENTRY_1_ID,
      endedAt: '2026-12-20T06:10:20.123456Z',
      durationMinutes: 10,
      idempotencyKey: enqMicro.item.adjustIdempotencyKey,
    });

    // 3. removeOp guards against discarding an op currently marked syncing.
    const enqLog = await queue.enqueueLogTime(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        projectName: 'Q4 Retail Rollout',
        startedAt: '2026-12-20T05:00:00.000Z',
        durationMinutes: 30,
        billable: true,
        note: 'In-flight op',
      },
      { crypto },
    );
    expect(enqLog.ok).toBe(true);
    if (!enqLog.ok) return;

    await queue.updateItems(SCOPE_A, (items) => ({
      write: true,
      items: items.map((op) =>
        op.id === enqLog.item.id ? { ...op, status: 'syncing' as const } : op,
      ),
    }));
    const afterBlockedRemove = await queue.removeOp(SCOPE_A, enqLog.item.id);
    expect(afterBlockedRemove.items.map((op) => op.id)).toEqual([enqLog.item.id]);

    // Once no longer syncing, removeOp discards it normally.
    await queue.updateItems(SCOPE_A, (items) => ({
      write: true,
      items: items.map((op) =>
        op.id === enqLog.item.id ? { ...op, status: 'pending' as const } : op,
      ),
    }));
    const afterAllowedRemove = await queue.removeOp(SCOPE_A, enqLog.item.id);
    expect(afterAllowedRemove.items).toEqual([]);
  });

  it('handles ambiguous lost-response startTime stop via stopTime first and idempotent logTime fallback only on TIME_ENTRY_NOT_RUNNING, plus drains ops enqueued mid-flush', async () => {
    const store = memoryStore();
    const queue = createTeamworkTimeQueue(store);
    const crypto = counterCrypto();

    // Case 1: ambiguous startTime never reached server -> stopTime returns 409 -> fallback logTime runs once with immutable key.
    const enqFallback = await queue.enqueueStopTimer(
      SCOPE_A,
      {
        entryId: null,
        projectId: PROJECT_1_ID,
        projectName: 'Q4 Retail Rollout',
        startedAt: '2026-12-20T02:00:00.000Z',
        stoppedAt: '2026-12-20T02:30:00.000Z',
        estimatedMinutes: 30,
        billable: true,
        note: 'Ambiguous start',
        clearActiveTimer: true,
        fallbackLogOnNotRunning: true,
      },
      { crypto },
    );
    expect(enqFallback.ok).toBe(true);
    if (!enqFallback.ok) return;
    expect(enqFallback.item.fallbackLogOnNotRunning).toBe(true);
    expect(enqFallback.item.fallbackLogIdempotencyKey).toMatch(UUID_V4_RE);

    const logSpy = vi.fn(async () => ({ entry: makeEntry({ durationMinutes: 30 }) }));
    const stopNotRunningClient = makeClient({
      stopTime: vi.fn(async () => {
        throw Object.assign(new Error('Not running'), {
          status: 409,
          code: 'TIME_ENTRY_NOT_RUNNING',
        });
      }),
      logTime: logSpy,
    });
    const res1 = await flushTeamworkTimeQueue({
      queue,
      scope: SCOPE_A,
      client: stopNotRunningClient,
    });
    expect(res1.syncedCount).toBe(1);
    expect(res1.syncedLogCount).toBe(1);
    expect(res1.remainingCount).toBe(0);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_1_ID,
        durationMinutes: 30,
        idempotencyKey: enqFallback.item.fallbackLogIdempotencyKey,
      }),
    );

    // Case 2: op enqueued while an active flush is in flight is picked up in the next pass without stalling.
    await queue.enqueueLogTime(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        projectName: 'Project 1',
        startedAt: '2026-12-20T04:00:00.000Z',
        durationMinutes: 15,
      },
      { crypto },
    );
    let callNum = 0;
    const midFlushClient = makeClient({
      logTime: vi.fn(async () => {
        callNum += 1;
        if (callNum === 1) {
          await queue.enqueueLogTime(
            SCOPE_A,
            {
              projectId: PROJECT_2_ID,
              projectName: 'Project 2',
              startedAt: '2026-12-20T05:00:00.000Z',
              durationMinutes: 20,
            },
            { crypto },
          );
        }
        return { entry: makeEntry() };
      }),
    });
    const res2 = await flushTeamworkTimeQueue({ queue, scope: SCOPE_A, client: midFlushClient });
    expect(res2.syncedCount).toBe(2);
    expect(res2.remainingCount).toBe(0);

    // Case 3: cross-week active timer discovery via loadActiveTimerFromServer (projects.timeSummary).
    const crossWeekClient = makeClient({
      timeSummary: vi.fn(async () => ({
        projectId: PROJECT_1_ID,
        timeZone: 'Asia/Ho_Chi_Minh',
        canWrite: true,
        canManageProject: true,
        activeTimer: {
          entry: makeEntry({
            id: ENTRY_2_ID,
            projectId: PROJECT_2_ID,
            startedAt: '2026-12-13T23:00:00.000Z',
            endedAt: null,
            durationMinutes: null,
            running: true,
          }),
          projectName: 'Prior Week Project',
        },
        totals: {
          entryCount: 1,
          totalMinutes: 0,
          billableMinutes: 0,
          nonBillableMinutes: 0,
          totalHours: '0.00',
          billableHours: '0.00',
          nonBillableHours: '0.00',
          billableAmount: '0',
          unbilledBillableMinutes: 0,
          unbilledBillableAmount: '0',
        },
        byTask: [],
        byMember: [],
        entries: [],
        totalEntries: 0,
        hasMore: false,
      })),
    });
    const probed = await loadActiveTimerFromServer({
      client: crossWeekClient,
      role: 'member',
      projectId: PROJECT_1_ID,
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(probed).toEqual({
      ok: true,
      value: {
        serverEntryId: ENTRY_2_ID,
        projectId: PROJECT_2_ID,
        projectName: 'Prior Week Project',
        taskId: TASK_1_ID,
        taskTitle: 'Confirm storefront delivery',
        startedAt: '2026-12-13T23:00:00.000Z',
        billable: true,
        note: 'Sprint planning and review',
      },
    });
  });

  it('tracks clampedToMax from server stopTime and stops flush immediately on MFA/auth/module_off', async () => {
    const store = memoryStore();
    const queue = createTeamworkTimeQueue(store);
    const crypto = counterCrypto();

    await queue.enqueueStopTimer(
      SCOPE_A,
      {
        entryId: ENTRY_1_ID,
        projectId: PROJECT_1_ID,
        projectName: 'Q4 Retail Rollout',
        startedAt: '2026-12-01T02:00:00.000Z',
        stoppedAt: '2026-12-20T03:00:00.000Z',
        estimatedMinutes: PROJECT_TIME_DURATION_MAX,
        clearActiveTimer: true,
      },
      { crypto },
    );

    const clampedClient = makeClient({
      stopTime: vi.fn(async () => ({
        entry: makeEntry({
          startedAt: '2026-12-01T02:00:00.000Z',
          endedAt: '2026-12-20T03:30:00.000Z',
          durationMinutes: PROJECT_TIME_DURATION_MAX,
        }),
        clampedToMax: true,
      })),
    });
    const clampedRes = await flushTeamworkTimeQueue({ queue, scope: SCOPE_A, client: clampedClient });
    expect(clampedRes.syncedStopCount).toBe(1);
    expect(clampedRes.clampedCount).toBe(1);
    expect(clampedRes.remainingCount).toBe(0);

    // Module disabled stops flush without dropping the queued item.
    await queue.enqueueLogTime(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        projectName: 'Q4 Retail Rollout',
        startedAt: '2026-12-20T02:00:00.000Z',
        durationMinutes: 30,
      },
      { crypto },
    );
    const moduleOffClient = makeClient({
      logTime: vi.fn(async () => {
        throw Object.assign(new Error('Module disabled'), {
          status: 403,
          code: 'MODULE_OFF',
        });
      }),
    });
    const moduleOffRes = await flushTeamworkTimeQueue({
      queue,
      scope: SCOPE_A,
      client: moduleOffClient,
    });
    expect(moduleOffRes.stoppedReason).toBe('module_off');
    expect(moduleOffRes.remainingCount).toBe(1);
  });
});

describe('Server RPC wrappers, 409 conflict extraction & weekly grid pulse (#10649)', () => {
  it('blocks viewer role before issuing any time RPC', async () => {
    const client = makeClient();
    const crypto = counterCrypto();

    expect(
      await startProjectTimerOnServer({
        client,
        role: 'viewer',
        projectId: PROJECT_1_ID,
        crypto,
      }),
    ).toMatchObject({ ok: false, kind: 'forbidden' });
    expect(
      await stopProjectTimerOnServer({
        client,
        role: 'viewer',
        entryId: ENTRY_1_ID,
        crypto,
      }),
    ).toMatchObject({ ok: false, kind: 'forbidden' });
    expect(
      await logProjectTimeOnServer({
        client,
        role: 'viewer',
        projectId: PROJECT_1_ID,
        startedAt: '2026-12-20T02:00:00.000Z',
        durationMinutes: 30,
        crypto,
      }),
    ).toMatchObject({ ok: false, kind: 'forbidden' });
    expect(
      await loadWeeklyTimesheetFromServer({
        client,
        role: 'viewer',
        weekStartOn: '2026-12-14',
        timeZone: 'Asia/Ho_Chi_Minh',
      }),
    ).toMatchObject({ ok: false, kind: 'forbidden' });

    expect(client.projects.startTime).not.toHaveBeenCalled();
    expect(client.projects.stopTime).not.toHaveBeenCalled();
    expect(client.projects.logTime).not.toHaveBeenCalled();
    expect(client.projects.timesheet.weeklyGrid).not.toHaveBeenCalled();
  });

  it('extracts 409 TIMER_ALREADY_RUNNING conflict metadata and passes stopExisting=true with fresh v4 key on switch', async () => {
    const crypto = counterCrypto();
    const conflictError = Object.assign(new Error('Timer already running'), {
      status: 409,
      code: 'TIMER_ALREADY_RUNNING',
      data: {
        entryId: ENTRY_1_ID,
        projectId: PROJECT_1_ID,
        projectName: 'Q4 Retail Rollout',
        taskId: TASK_1_ID,
        taskTitle: 'Confirm storefront delivery',
        startedAt: '2026-12-20T01:30:00.000Z',
      },
    });
    expect(extractTimerAlreadyRunningConflict(conflictError)).toEqual({
      entryId: ENTRY_1_ID,
      projectId: PROJECT_1_ID,
      projectName: 'Q4 Retail Rollout',
      taskId: TASK_1_ID,
      taskTitle: 'Confirm storefront delivery',
      startedAt: '2026-12-20T01:30:00.000Z',
    });
    expect(
      isTimerNotRunningOrNotFoundError(
        Object.assign(new Error('Not running'), { status: 409, code: 'TIME_ENTRY_NOT_RUNNING' }),
      ),
    ).toBe(true);

    const startCalls: Array<{ stopExisting?: boolean; idempotencyKey: string }> = [];
    const client = makeClient({
      startTime: vi.fn(async (input) => {
        startCalls.push({
          ...(input.stopExisting !== undefined ? { stopExisting: input.stopExisting } : {}),
          idempotencyKey: input.idempotencyKey,
        });
        if (!input.stopExisting) {
          throw conflictError;
        }
        return {
          entry: makeEntry({ id: ENTRY_2_ID, projectId: PROJECT_2_ID, running: true, endedAt: null }),
          stoppedEntry: makeEntry({ id: ENTRY_1_ID, projectId: PROJECT_1_ID, running: false }),
        };
      }),
    });

    const firstAttempt = await startProjectTimerOnServer({
      client,
      role: 'member',
      projectId: PROJECT_2_ID,
      crypto,
    });
    expect(firstAttempt.ok).toBe(false);
    if (!firstAttempt.ok) {
      expect(firstAttempt.kind).toBe('conflict');
      expect(firstAttempt.conflict?.projectName).toBe('Q4 Retail Rollout');
    }

    const switchAttempt = await startProjectTimerOnServer({
      client,
      role: 'member',
      projectId: PROJECT_2_ID,
      stopExisting: true,
      crypto,
    });
    expect(switchAttempt.ok).toBe(true);
    expect(startCalls).toHaveLength(2);
    expect(startCalls[0]?.stopExisting).toBe(false);
    expect(startCalls[1]?.stopExisting).toBe(true);
    expect(startCalls[0]?.idempotencyKey).toMatch(UUID_V4_RE);
    expect(startCalls[1]?.idempotencyKey).toMatch(UUID_V4_RE);
    expect(startCalls[0]?.idempotencyKey).not.toBe(startCalls[1]?.idempotencyKey);

    // Unique-constraint race without data payload still surfaces kind: 'conflict' & code: 'TIMER_ALREADY_RUNNING'.
    const bareRaceClient = makeClient({
      startTime: vi.fn(async () => {
        throw Object.assign(new Error('Timer already running'), {
          status: 409,
          code: 'TIMER_ALREADY_RUNNING',
        });
      }),
    });
    const bareRaceAttempt = await startProjectTimerOnServer({
      client: bareRaceClient,
      role: 'member',
      projectId: PROJECT_2_ID,
      crypto,
    });
    expect(bareRaceAttempt).toMatchObject({
      ok: false,
      kind: 'conflict',
      code: 'TIMER_ALREADY_RUNNING',
    });
  });

  it('extracts active running timer and summarizes weekly timesheet pulse with decimal hours and formatted money', () => {
    const grid = makeWeeklyGrid();
    const active = extractActiveTimerFromWeeklyGrid(grid);
    expect(active).toEqual({
      serverEntryId: ENTRY_1_ID,
      projectId: PROJECT_1_ID,
      projectName: 'Q4 Retail Rollout',
      taskId: TASK_1_ID,
      taskTitle: 'Confirm storefront delivery',
      startedAt: '2026-12-20T02:00:00.000Z',
      billable: true,
      note: 'Active QA pass',
    });

    const pulseVi = summarizeWeeklyTimesheetPulse(grid, '2026-12-20', 'vi');
    expect(pulseVi.todayMinutes).toBe(90);
    expect(pulseVi.todayHoursLabel).toBe('1,50 giờ');
    expect(pulseVi.todayBillableHoursLabel).toBe('1,00 giờ');
    expect(pulseVi.weekMinutes).toBe(240);
    expect(pulseVi.weekHoursLabel).toBe('4,00 giờ');
    expect(pulseVi.weekBillableHoursLabel).toBe('3,00 giờ');
    expect(pulseVi.runningCount).toBe(1);
    expect(pulseVi.billableAmountLabel).toBeTruthy();

    const pulseEn = summarizeWeeklyTimesheetPulse(grid, '2026-12-20', 'en');
    expect(pulseEn.todayHoursLabel).toBe('1.50h');
    expect(pulseEn.weekHoursLabel).toBe('4.00h');
  });

  it('rejects out-of-range duration locally before calling logTime RPC', async () => {
    const client = makeClient();
    const res = await logProjectTimeOnServer({
      client,
      role: 'member',
      projectId: PROJECT_1_ID,
      startedAt: '2026-12-20T02:00:00.000Z',
      durationMinutes: PROJECT_TIME_DURATION_MIN - 1,
      crypto: counterCrypto(),
    });
    expect(res).toMatchObject({ ok: false, code: 'INVALID_DURATION' });
    expect(client.projects.logTime).not.toHaveBeenCalled();
  });
});

describe('Wipe wiring, hygiene invariants, and VI/EN i18n parity (#10649)', () => {
  it('wipes teamworkTimeQueue in wipeLocalMobileData and disconnectDeviceAndWipe', async () => {
    const clearTeamworkTimeQueue = vi.fn(async () => undefined);
    const deps = {
      clearQueryCache: vi.fn(),
      clearApprovalsCache: vi.fn(async () => undefined),
      clearContactsCache: vi.fn(async () => undefined),
      clearConversationsCache: vi.fn(async () => undefined),
      clearMeetingsCache: vi.fn(async () => undefined),
      clearCaptureQueue: vi.fn(async () => undefined),
      clearTeamworkCache: vi.fn(async () => undefined),
      clearTeamworkBriefCache: vi.fn(async () => undefined),
      clearTeamworkProjectsCache: vi.fn(async () => undefined),
      clearTeamworkCaptureQueue: vi.fn(async () => undefined),
      clearTeamworkTimeQueue,
      clearDeploymentAi: vi.fn(),
    };
    await wipeLocalMobileData(deps);
    expect(clearTeamworkTimeQueue).toHaveBeenCalledTimes(1);

    await disconnectDeviceAndWipe({
      ...deps,
      signOut: vi.fn(async () => undefined),
    });
    expect(clearTeamworkTimeQueue).toHaveBeenCalledTimes(2);
  });

  it('wires teamworkTimeQueue into runtime.ts, App.tsx (org switch & sign-out), AccountPrivacyScreen.tsx, and Teamwork views while upholding all hygiene invariants', () => {
    const root = join(import.meta.dirname, '..', 'src');
    const runtimeSource = readFileSync(join(root, 'runtime.ts'), 'utf8');
    const appSource = readFileSync(join(root, 'App.tsx'), 'utf8');
    const privacySource = readFileSync(join(root, 'screens', 'account', 'AccountPrivacyScreen.tsx'), 'utf8');
    const workspaceSource = readFileSync(
      join(root, 'screens', 'teamwork', 'TeamworkWorkspaceScreen.tsx'),
      'utf8',
    );
    const pulseViewSource = readFileSync(
      join(root, 'screens', 'teamwork', 'ProjectsPulseView.tsx'),
      'utf8',
    );
    const myWorkViewSource = readFileSync(
      join(root, 'screens', 'teamwork', 'MyWorkMobileView.tsx'),
      'utf8',
    );
    const sheetSource = readFileSync(
      join(root, 'screens', 'teamwork', 'QuickTimeLogSheet.tsx'),
      'utf8',
    );
    const timeModelSource = readFileSync(
      join(root, 'screens', 'teamwork', 'time-model.ts'),
      'utf8',
    );
    const timeQueueSource = readFileSync(
      join(root, 'screens', 'teamwork', 'time-queue.ts'),
      'utf8',
    );

    expect(runtimeSource).toContain('createTeamworkTimeQueue(secureKeyValue)');
    expect(appSource).toContain('void teamworkTimeQueue.clear()');
    expect(appSource).toContain('clearTeamworkTimeQueue: () => teamworkTimeQueue.clear()');
    expect(privacySource).toContain('clearTeamworkTimeQueue: () => teamworkTimeQueue.clear()');
    expect(workspaceSource).toContain('RunningTimerBanner');
    expect(workspaceSource).toContain('QuickTimeLogSheet');
    expect(workspaceSource).toContain('onOpenTimeLog={handleOpenTimeLog}');
    expect(pulseViewSource).toContain('onOpenTimeLog');
    expect(myWorkViewSource).toContain('onOpenTimeLog');
    expect(sheetSource).toContain('minHeight: 48');
    expect(sheetSource).toContain('disabled={syncingQueue || op.status === \'syncing\'}');
    expect(workspaceSource).toContain('localTimer.billable === serverTimer.billable');
    expect(workspaceSource).toContain('localTimer.note === serverTimer.note');
    expect(workspaceSource).toContain('if (!queueScope || syncingTimeQueue) return;');

    for (const src of [sheetSource, timeModelSource, timeQueueSource]) {
      expect(src).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(src).not.toMatch(/AsyncStorage|async-storage|MMKV|WebView|Linking\.openURL/);
      expect(src).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      expect(src).not.toMatch(/[\u2014\u2013]/);
      expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
    }
  });

  it('maintains strict VI/EN i18n parity with zero em/en dashes, zero literal coworker names, and no English "My ..." in all teamwork.time.* keys', () => {
    const viKeys = Object.keys(TEAMWORK_MESSAGES_VI).filter((k) => k.startsWith('teamwork.time.'));
    const enKeys = Object.keys(TEAMWORK_MESSAGES_EN).filter((k) => k.startsWith('teamwork.time.'));
    expect(viKeys.length).toBeGreaterThanOrEqual(80);
    expect(enKeys).toEqual(viKeys);

    const placeholders = (text: string) =>
      [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();
    for (const key of viKeys) {
      const viText = MESSAGES.vi[key as keyof typeof MESSAGES.vi];
      const enText = MESSAGES.en[key as keyof typeof MESSAGES.en];
      expect(viText.trim().length, `empty vi ${key}`).toBeGreaterThan(0);
      expect(enText.trim().length, `empty en ${key}`).toBeGreaterThan(0);
      expect(placeholders(viText), `placeholders ${key}`).toEqual(placeholders(enText));
      expect(viText, `em/en dash vi ${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(enText, `em/en dash en ${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(viText, `coworker name vi ${key}`).not.toMatch(/\b(Vy|Ly|Uy|Dy|My|Ty)\b/);
      expect(enText, `coworker name en ${key}`).not.toMatch(/\b(Vy|Ly|Uy|Dy|My|Ty)\b/);
      expect(enText, `English My ... ${key}`).not.toMatch(/\bMy\s+/);
    }
  });
});
