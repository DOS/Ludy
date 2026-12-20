// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for hardening meeting-integrations-workbench helpers (#10823):
// fail-closed platform health and sanitized/deduped active IDs, case-insensitive UUID dedup
// and throwing-isMounted isolation in sequential batch refresh, strict Gregorian ISO-8601 date
// and finite bounds in isNoticeWaitPollLapsed, prototype-safe canonical failure maps and
// deduplicated retry/summary counts, BCP-47 locale matching, URL scrubbing, and safe clipboard
// fallback with iOS setSelectionRange and non-throwing focus restoration.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  meetingHookEvent,
  type BotStatus,
  type MeetingHookView,
  type MeetingPlatformConnectionView,
  type MeetingPlatformRecordingView,
} from '@ludy/kernel-contract';
import {
  BOT_NOTICE_WAIT_POLL_MS,
  buildWebhookSamplePayload,
  clearRecordingClaimFailure,
  copyIntegrationText,
  formatWebhookSampleJson,
  isNoticeWaitPollLapsed,
  planImportClaimRetry,
  pruneRecordingClaimFailures,
  refreshActiveConnectionsSequentially,
  resolveWebhookPausePayload,
  setRecordingClaimFailure,
  summarizeImportClaimState,
  summarizePlatformConnections,
} from '../src/lib/meeting-integrations-workbench.ts';

const UUID_1_LOWER = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a01';
const UUID_1_UPPER = '0198A0B4-3C5D-7E6F-8A9B-0C1D2E3F4A01';
const UUID_2_LOWER = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a02';
const UUID_2_MIXED = '0198A0b4-3C5d-7E6f-8A9b-0C1d2E3f4A02';
const MEETING_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4b99';

function makeConnection(
  over: Partial<Pick<MeetingPlatformConnectionView, 'id' | 'status' | 'statusReason'>> = {},
): Pick<MeetingPlatformConnectionView, 'id' | 'status' | 'statusReason'> {
  return {
    id: UUID_1_LOWER,
    status: 'active',
    statusReason: null,
    ...over,
  };
}

function makeRecording(
  over: Partial<Pick<MeetingPlatformRecordingView, 'id' | 'status' | 'meetingId'>> = {},
): Pick<MeetingPlatformRecordingView, 'id' | 'status' | 'meetingId'> {
  return {
    id: UUID_1_LOWER,
    status: 'staged',
    meetingId: MEETING_ID,
    ...over,
  };
}

function makeBotStatus(
  overSession: Partial<NonNullable<BotStatus['session']>> = {},
  enabled = true,
): BotStatus {
  return {
    enabled,
    session: {
      sessionId: '01900000-0000-7000-8000-000000000010',
      status: 'claimed',
      createdAt: '2026-12-04T10:00:00.000Z',
      expiresAt: '2026-12-04T10:10:00.000Z',
      claimedAt: '2026-12-04T10:01:00.000Z',
      noticeConfirmedAt: null,
      endedAt: null,
      captureOpen: false,
      captureLost: false,
      chunkCount: 0,
      ...overSession,
    },
  };
}

describe('meeting-integrations-workbench hardening (#10823)', () => {
  describe('1. Fail-closed platform health and sanitized/deduped active IDs', () => {
    it('counts unknown/revoked statuses as non-active issues instead of active connections', () => {
      const health = summarizePlatformConnections([
        makeConnection({ id: 'conn-ok', status: 'active', statusReason: null }),
        makeConnection({
          id: 'conn-revoked',
          status: 'revoked' as unknown as MeetingPlatformConnectionView['status'],
          statusReason: null,
        }),
        makeConnection({
          id: 'conn-unknown',
          status: 'pending' as unknown as MeetingPlatformConnectionView['status'],
          statusReason: null,
        }),
      ]);

      expect(health).toEqual({
        total: 3,
        active: 1,
        expired: 0,
        activeConnectionIds: ['conn-ok'],
        hasIssues: true,
      });
    });

    it('scrubs invisible/control/lone-surrogate chars from IDs, deduplicates mixed-case UUIDs, and skips blank IDs', () => {
      const health = summarizePlatformConnections([
        makeConnection({ id: ` \u200B${UUID_1_UPPER}\u0007\uD800 `, status: 'active', statusReason: null }),
        makeConnection({ id: `${UUID_1_LOWER}\uFEFF`, status: 'active', statusReason: null }),
        makeConnection({ id: '  \u200B\u200C\uDC00  ', status: 'active', statusReason: null }),
        makeConnection({ id: ' conn-a\u0000 ', status: 'active', statusReason: null }),
        makeConnection({ id: 'conn-a', status: 'active', statusReason: null }),
      ]);

      expect(health.total).toBe(5);
      expect(health.active).toBe(5);
      expect(health.expired).toBe(0);
      expect(health.activeConnectionIds).toEqual([UUID_1_LOWER, 'conn-a']);
      expect(health.hasIssues).toBe(false);
    });

    it('treats statusReason as an issue only when non-empty after scrubbing whitespace and invisible chars', () => {
      const clean = summarizePlatformConnections([
        makeConnection({ id: 'c1', status: 'active', statusReason: null }),
        makeConnection({ id: 'c2', status: 'active', statusReason: undefined as unknown as null }),
        makeConnection({ id: 'c3', status: 'active', statusReason: '' }),
        makeConnection({ id: 'c4', status: 'active', statusReason: '   \t\n  ' }),
        makeConnection({ id: 'c5', status: 'active', statusReason: '\u200B\uFEFF\u0007\uD800' }),
      ]);
      expect(clean.hasIssues).toBe(false);

      const withReason = summarizePlatformConnections([
        makeConnection({ id: 'c1', status: 'active', statusReason: ' \u200Brate_limited\u0000 ' }),
      ]);
      expect(withReason.hasIssues).toBe(true);
    });
  });

  describe('2. Case-insensitive UUID dedup and throwing-isMounted isolation in sequential refresh', () => {
    it('scrubs, deduplicates mixed-case UUIDs and trimmed IDs, and skips invisible-only IDs before calling refreshOne', async () => {
      const seen: string[] = [];
      const summary = await refreshActiveConnectionsSequentially(
        [
          '  \u200B\uFEFF\uD800  ',
          ` ${UUID_1_UPPER}\u200B `,
          UUID_1_LOWER,
          ' conn-1\u0000 ',
          'conn-1',
          `\u0007${UUID_2_MIXED}\uDC00`,
          UUID_2_LOWER,
        ],
        async (id) => {
          seen.push(id);
        },
        () => true,
      );

      expect(seen).toEqual([UUID_1_LOWER, 'conn-1', UUID_2_LOWER]);
      expect(summary).toEqual({
        attempted: 3,
        succeeded: 3,
        failed: 0,
        firstError: null,
        aborted: false,
      });
    });

    it('fails closed without rejecting when isMounted() throws before or after an RPC', async () => {
      const calledBefore: string[] = [];
      const beforeSummary = await refreshActiveConnectionsSequentially(
        [UUID_1_LOWER, UUID_2_LOWER],
        async (id) => {
          calledBefore.push(id);
        },
        () => {
          throw new Error('mount probe exploded');
        },
      );
      expect(calledBefore).toEqual([]);
      expect(beforeSummary).toEqual({
        attempted: 0,
        succeeded: 0,
        failed: 0,
        firstError: null,
        aborted: true,
      });

      const calledAfter: string[] = [];
      let checks = 0;
      const afterSummary = await refreshActiveConnectionsSequentially(
        [UUID_1_LOWER, UUID_2_LOWER],
        async (id) => {
          calledAfter.push(id);
        },
        () => {
          checks += 1;
          if (checks === 1) return true;
          throw new Error('probe failed after refresh');
        },
      );
      expect(calledAfter).toEqual([UUID_1_LOWER]);
      expect(afterSummary).toEqual({
        attempted: 1,
        succeeded: 1,
        failed: 0,
        firstError: null,
        aborted: true,
      });
    });
  });

  describe('3. Strict Gregorian ISO date and finite bounds in isNoticeWaitPollLapsed', () => {
    const baseMs = Date.UTC(2026, 11, 4, 10, 1, 0, 0);

    it('accepts strict UTC and offset ISO-8601 dates including leap day and rejects impossible rollovers or offsetless dates', () => {
      // Valid UTC and +07:00 offset (17:01+07:00 === 10:01Z)
      expect(
        isNoticeWaitPollLapsed(
          makeBotStatus({ claimedAt: '2026-12-04T17:01:00+07:00' }),
          baseMs + BOT_NOTICE_WAIT_POLL_MS,
        ),
      ).toBe(true);
      expect(
        isNoticeWaitPollLapsed(
          makeBotStatus({ claimedAt: '2026-12-04T17:01:00.500+07:00' }),
          baseMs + BOT_NOTICE_WAIT_POLL_MS,
        ),
      ).toBe(false);

      // Valid leap day (2024 is a leap year)
      const leap2024 = Date.UTC(2024, 1, 29, 0, 0, 0, 0);
      expect(
        isNoticeWaitPollLapsed(
          makeBotStatus({ claimedAt: '2024-02-29T00:00:00Z' }),
          leap2024 + BOT_NOTICE_WAIT_POLL_MS,
        ),
      ).toBe(true);

      // Rolled-over impossible Gregorian dates and offsetless local-TZ strings must return false
      const invalidClaimedAts = [
        '2026-02-31T00:00:00Z',
        '2026-02-29T00:00:00Z',
        '1900-02-29T00:00:00Z',
        '2026-04-31T00:00:00Z',
        '2026-13-01T00:00:00Z',
        '2026-12-04T24:00:00Z',
        '2026-12-04T10:60:00Z',
        '2026-12-04T10:01:60Z',
        '2026-12-04T10:01:00+24:00',
        '2026-12-04T10:01:00',
        '2026-12-04',
        'Dec 4, 2026 10:01:00 GMT',
        '',
        '   ',
      ];
      for (const badDate of invalidClaimedAts) {
        expect(
          isNoticeWaitPollLapsed(makeBotStatus({ claimedAt: badDate }), baseMs + 60 * 60_000),
          `expected false for ${JSON.stringify(badDate)}`,
        ).toBe(false);
      }
    });

    it('requires finite now, finite non-negative noticeWaitPollMs, and handles undefined/whitespace noticeConfirmedAt', () => {
      const lapsedStatus = makeBotStatus({ claimedAt: '2026-12-04T10:01:00.000Z' });
      expect(isNoticeWaitPollLapsed(lapsedStatus, Number.NaN)).toBe(false);
      expect(isNoticeWaitPollLapsed(lapsedStatus, Number.POSITIVE_INFINITY)).toBe(false);
      expect(isNoticeWaitPollLapsed(lapsedStatus, Number.NEGATIVE_INFINITY)).toBe(false);
      expect(isNoticeWaitPollLapsed(lapsedStatus, baseMs + BOT_NOTICE_WAIT_POLL_MS, Number.NaN)).toBe(false);
      expect(isNoticeWaitPollLapsed(lapsedStatus, baseMs + BOT_NOTICE_WAIT_POLL_MS, Number.POSITIVE_INFINITY)).toBe(
        false,
      );
      expect(isNoticeWaitPollLapsed(lapsedStatus, baseMs + BOT_NOTICE_WAIT_POLL_MS, -1)).toBe(false);
      expect(isNoticeWaitPollLapsed(lapsedStatus, baseMs, 0)).toBe(true);
      expect(isNoticeWaitPollLapsed(lapsedStatus, baseMs - 1, 0)).toBe(false);

      // Undefined, empty, whitespace, or invisible-only noticeConfirmedAt counts as unconfirmed
      for (const blank of [null, undefined as unknown as null, '', '   ', '\u200B\uFEFF']) {
        expect(
          isNoticeWaitPollLapsed(
            makeBotStatus({ noticeConfirmedAt: blank }),
            baseMs + BOT_NOTICE_WAIT_POLL_MS,
          ),
        ).toBe(true);
      }
      // Non-empty trimmed noticeConfirmedAt counts as confirmed -> not lapsed
      expect(
        isNoticeWaitPollLapsed(
          makeBotStatus({ noticeConfirmedAt: '  2026-12-04T10:02:00Z  ' }),
          baseMs + BOT_NOTICE_WAIT_POLL_MS,
        ),
      ).toBe(false);
    });
  });

  describe('4. Prototype-safe failure maps, canonical UUID matching, and deduplicated retry/summary counts', () => {
    it('blocks prototype-polluting keys and blank IDs while preserving plain-object equality', () => {
      const poisoned = JSON.parse(
        `{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","  ":"blank","\\u200B":"inv","${UUID_1_UPPER}":"err1"}`,
      ) as Record<string, unknown>;

      let map = setRecordingClaimFailure(poisoned, '__proto__', new Error('proto'));
      map = setRecordingClaimFailure(map, 'constructor', new Error('ctor'));
      map = setRecordingClaimFailure(map, 'prototype', new Error('prototype'));
      map = setRecordingClaimFailure(map, '  \u200B\uD800  ', new Error('blank'));

      expect(Object.getPrototypeOf(map)).toBe(Object.prototype);
      expect(Object.keys(map)).toEqual([UUID_1_LOWER]);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();

      const cleared = clearRecordingClaimFailure(map, ` ${UUID_1_UPPER}\u200B `);
      expect(Object.getPrototypeOf(cleared)).toBe(Object.prototype);
      expect(cleared).toEqual({});

      const prunedLoading = pruneRecordingClaimFailures(poisoned, undefined);
      expect(Object.keys(prunedLoading)).toEqual([UUID_1_LOWER]);
      expect(Object.getPrototypeOf(prunedLoading)).toBe(Object.prototype);
    });

    it('deduplicates rows and matches UUIDs case-insensitively across prune, planImportClaimRetry, and summarizeImportClaimState', () => {
      const rows = [
        makeRecording({ id: ` ${UUID_1_UPPER}\u200B `, status: 'staged', meetingId: MEETING_ID }),
        makeRecording({ id: UUID_1_LOWER, status: 'staged', meetingId: MEETING_ID }),
        makeRecording({ id: UUID_2_MIXED, status: 'staged', meetingId: MEETING_ID }),
        makeRecording({ id: 'rec-waiting', status: 'staged', meetingId: MEETING_ID }),
        makeRecording({ id: ' rec-waiting\u0000 ', status: 'staged', meetingId: MEETING_ID }),
        makeRecording({ id: 'rec-done', status: 'imported', meetingId: MEETING_ID }),
        makeRecording({ id: '  \u200B  ', status: 'staged', meetingId: MEETING_ID }),
        makeRecording({ id: '__proto__', status: 'staged', meetingId: MEETING_ID }),
      ];

      const rawFailures = setRecordingClaimFailure(
        setRecordingClaimFailure({}, UUID_1_UPPER, new Error('fail 1')),
        'rec-done',
        new Error('stale done'),
      );
      const pruned = pruneRecordingClaimFailures(rawFailures, rows);
      expect(Object.keys(pruned)).toEqual([UUID_1_LOWER]);

      const tried = new Set([UUID_1_LOWER, UUID_2_LOWER]);
      const claiming = [` ${UUID_2_LOWER} `, UUID_2_MIXED, 'rec-done', '  \u200B  '];
      const plan = planImportClaimRetry(rows, tried, claiming, pruned, new Set());
      expect(plan.retryIds).toEqual([UUID_1_LOWER]);
      expect(plan.nextFailures).toEqual({});
      expect(Object.getPrototypeOf(plan.nextFailures)).toBe(Object.prototype);

      // Succeeded UUID (mixed case) is not re-queued even if in tried
      const planSucceeded = planImportClaimRetry(
        [makeRecording({ id: UUID_1_UPPER, status: 'staged', meetingId: MEETING_ID })],
        new Set([UUID_1_LOWER]),
        [],
        {},
        new Set([UUID_1_UPPER]),
      );
      expect(planSucceeded.retryIds).toEqual([]);
      expect(planSucceeded.nextFailures).toEqual({});

      // Summary deduplicates rows and ignores blank, duplicate, prototype, and stale entries
      const summary = summarizeImportClaimState(
        rows,
        claiming,
        {
          [UUID_1_UPPER]: new Error('fail 1'),
          'rec-done': new Error('stale'),
          'ghost-id': new Error('ghost'),
          '   ': new Error('blank'),
        },
      );
      expect(summary).toEqual({
        claimingCount: 1,
        waitingCount: 1,
        failedCount: 1,
      });

      // When rows is undefined (still loading), summary still strips blank/duplicate/prototype/overlap entries
      const loadingSummary = summarizeImportClaimState(
        undefined,
        [` ${UUID_2_MIXED} `, UUID_2_LOWER, '  ', '__proto__'],
        {
          [UUID_1_UPPER]: new Error('f1'),
          [UUID_2_LOWER]: new Error('overlap with claiming'),
          ' \u200B ': new Error('blank'),
        },
      );
      expect(loadingSummary).toEqual({
        claimingCount: 1,
        waitingCount: 0,
        failedCount: 1,
      });
    });
  });

  describe('5. BCP-47 locale matching, URL scrubbing, and safe clipboard focus restore', () => {
    it('matches Vietnamese strictly via BCP-47 and guards non-string locales in buildWebhookSamplePayload', () => {
      for (const viLocale of ['vi', 'VI', 'vi-VN', 'vi_VN', '  vi-VN\u200B ']) {
        const payload = buildWebhookSamplePayload(['title', 'summary'], viLocale);
        expect(() => meetingHookEvent(payload)).not.toThrow();
        expect(payload.data.title).toBe('Họp giao ban tuần');
      }

      for (const nonViLocale of [
        'vis',
        'vi1',
        'vietnamese',
        'en',
        'en-US',
        '',
        null as unknown as string,
        123 as unknown as string,
      ]) {
        const payload = buildWebhookSamplePayload(['title'], nonViLocale);
        expect(payload.data.title).toBe('Weekly team sync');
        expect(formatWebhookSampleJson(['title'], nonViLocale)).toContain('Weekly team sync');
      }
    });

    it('scrubs control, invisible format, and lone surrogate characters from view.url in resolveWebhookPausePayload', () => {
      const view: Pick<MeetingHookView, 'url' | 'fields'> = {
        url: ' \u200B\u0007https://hooks.example.com/\u202Eminutes\uFEFF\uD800\n ',
        fields: ['decisions', 'title'],
      };
      expect(resolveWebhookPausePayload(view)).toEqual({
        url: 'https://hooks.example.com/minutes',
        fields: ['title', 'decisions'],
        enabled: false,
      });
    });

    describe('copyIntegrationText DOM fallback resilience', () => {
      let savedNavigator: PropertyDescriptor | undefined;
      let savedDocument: PropertyDescriptor | undefined;
      let patchedGlobals = false;

      afterEach(() => {
        if (!patchedGlobals) return;
        patchedGlobals = false;
        if (savedNavigator) {
          Object.defineProperty(globalThis, 'navigator', savedNavigator);
        } else {
          delete (globalThis as Record<string, unknown>).navigator;
        }
        if (savedDocument) {
          Object.defineProperty(globalThis, 'document', savedDocument);
        } else {
          delete (globalThis as Record<string, unknown>).document;
        }
        savedNavigator = undefined;
        savedDocument = undefined;
      });

      it('rejects non-string and invisible-only text while allowing valid surrogate pairs', async () => {
        const writeText = vi.fn(async () => undefined);
        for (const bad of [
          null as unknown as string,
          undefined as unknown as string,
          42 as unknown as string,
          '',
          '   \t\n ',
          '\uD800',
          '\uDC00',
          '\uDC00\uD800',
          '\u200B\u200C\uFEFF\u0000\u0007\uD800',
        ]) {
          expect(await copyIntegrationText(bad, { clipboard: { writeText } })).toBe(false);
        }
        expect(writeText).not.toHaveBeenCalled();

        // Valid emoji surrogate pair is preserved and copied
        expect(await copyIntegrationText('\uD83D\uDE80', { clipboard: { writeText } })).toBe(true);
        expect(writeText).toHaveBeenCalledWith('\uD83D\uDE80');
      });

      it('calls setSelectionRange, cleans up textarea via parentNode, tolerates detached textarea, and wraps prevActive.focus({ preventScroll: true }) in try/catch', async () => {
        savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
        savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
        patchedGlobals = true;

        Object.defineProperty(globalThis, 'navigator', {
          configurable: true,
          writable: true,
          value: {},
        });

        const attrs = new Map<string, string>();
        const setSelectionRange = vi.fn();
        const select = vi.fn();
        const areaFocus = vi.fn();
        const prevFocus = vi.fn(() => {
          throw new Error('detached element cannot focus');
        });
        const removeChild = vi.fn();

        const fakeArea: {
          value: string;
          tabIndex: number;
          style: Record<string, string>;
          parentNode: { removeChild: typeof removeChild } | null;
          setAttribute: (k: string, v: string) => void;
          focus: typeof areaFocus;
          select: typeof select;
          setSelectionRange: typeof setSelectionRange;
        } = {
          value: '',
          tabIndex: 0,
          style: {},
          parentNode: null,
          setAttribute: (k, v) => {
            attrs.set(k, v);
          },
          focus: areaFocus,
          select,
          setSelectionRange,
        };

        const fakeBody = {
          appendChild: vi.fn(() => {
            fakeArea.parentNode = fakeBody;
          }),
          removeChild,
        };

        let detachDuringCopy = false;
        Object.defineProperty(globalThis, 'document', {
          configurable: true,
          writable: true,
          value: {
            activeElement: { focus: prevFocus },
            body: fakeBody,
            createElement: vi.fn(() => fakeArea),
            execCommand: vi.fn(() => {
              if (detachDuringCopy) {
                fakeArea.parentNode = null;
              }
              return true;
            }),
          },
        });

        // Normal fallback: removes textarea via parentNode and swallows throwing prevActive.focus
        const copiedNormal = await copyIntegrationText('sample-webhook-json');
        expect(copiedNormal).toBe(true);
        expect(attrs.get('readonly')).toBe('');
        expect(attrs.get('aria-hidden')).toBe('true');
        expect(fakeArea.tabIndex).toBe(-1);
        expect(areaFocus).toHaveBeenCalledWith({ preventScroll: true });
        expect(select).toHaveBeenCalledTimes(1);
        expect(setSelectionRange).toHaveBeenCalledWith(0, 'sample-webhook-json'.length);
        expect(removeChild).toHaveBeenCalledWith(fakeArea);
        expect(prevFocus).toHaveBeenCalledWith({ preventScroll: true });

        // Detached during execCommand: parentNode is null so removeChild is skipped without throwing
        removeChild.mockClear();
        detachDuringCopy = true;
        const copiedDetached = await copyIntegrationText('sample-webhook-json-2');
        expect(copiedDetached).toBe(true);
        expect(removeChild).not.toHaveBeenCalled();
      });
    });
  });
});
