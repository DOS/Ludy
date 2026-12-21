// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive unit tests for Mobile Meetings Slice 3r (#9709, Refs #4889):
// Recurring Series Follow-Through (`meetings.series.openItems`, `meetings.list({ limit: 100 })`
// client-side picker, `meetings.series.set`), Draft Bulk Exact-Word Replace (`wordMatches`,
// `replaceWord`, offline `meetingsCache` eviction), Optional Vy Look-Alikes (`wordLookalikesStatus`,
// `wordLookalikes`, tainted human-confirmed guards), permission/draft boundaries, and VI/EN i18n parity.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import {
  fetchWordLookalikeSuggestions,
  loadEligibleSeriesPreviousMeetings,
  loadMeetingSeriesOpenItems,
  loadWordLookalikesStatus,
  previewDraftWordMatches,
  replaceDraftTranscriptWord,
  setMeetingSeries,
} from '../src/screens/meetings/actions.ts';
import { createMeetingsCache } from '../src/screens/meetings/cache.ts';
import {
  buildSeriesSetPayload,
  buildTranscriptReplaceWordPayload,
  buildTranscriptWordLookalikesInput,
  buildTranscriptWordMatchesInput,
  canBulkReplaceDraftTranscript,
  canManageMeetingSeries,
  canViewMeetingSeries,
  evictNotFoundMeetingQueries,
  filterEligibleSeriesPreviousMeetings,
  formatSeriesOpenItemDueLabel,
  hasDisallowedTranscriptWordChars,
  invalidateMeetingQueriesAfterSeriesSet,
  invalidateMeetingQueriesAfterWordReplace,
  lookalikeErrorCodeMessageKey,
  safeMeetingErrorKey,
  sanitizeSeriesOpenItemsResponse,
  sanitizeTranscriptWordLookalikesAnswer,
  sanitizeTranscriptWordLookalikesStatus,
  sanitizeTranscriptWordMatches,
  selectedMatchesAtSameVersion,
  SERIES_ITEMS_MAX,
  SERIES_PICKER_LIST_LIMIT,
  summarizeWordMatches,
  TRANSCRIPT_LOOKALIKES_MAX,
  TRANSCRIPT_REPLACE_MAX,
  TRANSCRIPT_WORD_MAX,
  WORD_LOOKALIKES_TRANSCRIPT_BYTES_MAX,
  type MeetingDetail,
  type MeetingListItem,
  type MeetingResults,
  type MeetingTranscriptWordMatch,
} from '../src/screens/meetings/model.ts';
import { memoryStore, SERVER } from './helpers.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const MEETING_3 = '00000000-0000-4000-8000-000000000203';
const MEETING_4 = '00000000-0000-4000-8000-000000000204';
const SEG_1 = '00000000-0000-4000-8000-000000000301';
const SEG_2 = '00000000-0000-4000-8000-000000000302';
const SEG_3 = '00000000-0000-4000-8000-000000000303';
const ITEM_1 = '00000000-0000-4000-8000-000000000401';
const IDEMPOTENCY_1 = '00000000-0000-4000-8000-000000000901';

function makeListItem(overrides: Partial<MeetingListItem> = {}): MeetingListItem {
  return {
    id: MEETING_1,
    title: 'Họp giao ban tuần 49',
    language: 'vi',
    visibility: 'attendees',
    status: 'ready',
    recorderUserId: USER_1,
    startedAt: '2026-12-10T02:00:00.000Z',
    endedAt: '2026-12-10T03:00:00.000Z',
    lengthSeconds: 3600,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2027-01-10',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: null,
    readersCount: 3,
    createdAt: '2026-12-10T02:00:00.000Z',
    updatedAt: '2026-12-10T03:00:00.000Z',
    labels: [],
    ...overrides,
  };
}

function makeMeetingDetail(overrides: Partial<MeetingDetail> = {}): MeetingDetail {
  return {
    id: MEETING_2,
    title: 'Họp giao ban tuần 50',
    language: 'vi',
    visibility: 'attendees',
    status: 'ready',
    recorderUserId: USER_1,
    startedAt: '2026-12-17T02:00:00.000Z',
    endedAt: '2026-12-17T03:00:00.000Z',
    lengthSeconds: 3600,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2027-01-17',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: null,
    readersCount: 2,
    createdAt: '2026-12-17T02:00:00.000Z',
    updatedAt: '2026-12-17T03:00:00.000Z',
    consentMethod: 'told_at_start',
    consentConfirmedBy: USER_1,
    consentConfirmedAt: '2026-12-17T02:00:00.000Z',
    consentNoticeVersion: 'v1',
    recordingStopReason: null,
    platformTranscriptCut: false,
    readers: [USER_1, USER_2],
    videoRetentionDate: null,
    isRecorder: true,
    minutesTemplate: null,
    ...overrides,
  };
}

function makeEmptyResults(meetingId: string): MeetingResults {
  return {
    meetingId,
    published: null,
    draft: null,
    items: [],
    transcriptDraft: 2,
    transcriptPublished: 0,
  } as unknown as MeetingResults;
}

function makeDomainError(code: string, status = 422, retryAfterSeconds?: number): Error {
  return Object.assign(new Error(code), {
    code,
    status,
    ...(retryAfterSeconds !== undefined ? { data: { retryAfterSeconds } } : {}),
  });
}

describe('Slice 3r - Recurring Series Follow-Through models & permissions', () => {
  it('enforces viewer and recorder boundaries for series viewing and management', () => {
    expect(canViewMeetingSeries({ role: 'owner' })).toBe(true);
    expect(canViewMeetingSeries({ role: 'admin' })).toBe(true);
    expect(canViewMeetingSeries({ role: 'member' })).toBe(true);
    expect(canViewMeetingSeries({ role: 'viewer' })).toBe(false);

    expect(
      canManageMeetingSeries({ role: 'member', isRecorder: true, isReadOnly: false }),
    ).toBe(true);
    expect(
      canManageMeetingSeries({ role: 'owner', isRecorder: false, isReadOnly: false }),
    ).toBe(false);
    expect(
      canManageMeetingSeries({ role: 'viewer', isRecorder: true, isReadOnly: false }),
    ).toBe(false);
    expect(
      canManageMeetingSeries({ role: 'member', isRecorder: true, isReadOnly: true }),
    ).toBe(false);
    expect(
      canManageMeetingSeries({
        role: 'member',
        isRecorder: true,
        isReadOnly: false,
        accessRevoked: true,
      }),
    ).toBe(false);
  });

  it('validates series.set payloads and refuses self-link or invalid UUIDs', () => {
    expect(buildSeriesSetPayload({ meetingId: MEETING_2, previousMeetingId: MEETING_1 })).toEqual({
      ok: true,
      payload: { meetingId: MEETING_2, previousMeetingId: MEETING_1 },
    });
    expect(buildSeriesSetPayload({ meetingId: MEETING_2, previousMeetingId: null })).toEqual({
      ok: true,
      payload: { meetingId: MEETING_2, previousMeetingId: null },
    });
    expect(buildSeriesSetPayload({ meetingId: MEETING_2, previousMeetingId: MEETING_2 })).toEqual({
      ok: false,
      reason: 'series-self',
    });
    expect(buildSeriesSetPayload({ meetingId: 'bad-id', previousMeetingId: MEETING_1 })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(buildSeriesSetPayload({ meetingId: MEETING_2, previousMeetingId: 'bad-id' })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
  });

  it('filters eligible earlier meetings recorded by the same user, handles search & newest-first order', () => {
    const meetings: MeetingListItem[] = [
      // Self (excluded)
      makeListItem({
        id: MEETING_2,
        title: 'Họp giao ban tuần 50',
        startedAt: '2026-12-17T02:00:00.000Z',
        recorderUserId: USER_1,
      }),
      // Earlier, same recorder (included)
      makeListItem({
        id: MEETING_1,
        title: 'Họp giao ban tuần 48',
        startedAt: '2026-12-03T02:00:00.000Z',
        recorderUserId: USER_1,
      }),
      // More recent earlier meeting using createdAt fallback (included, should sort first)
      makeListItem({
        id: MEETING_3,
        title: 'Họp Đánh Giá Quý 4',
        startedAt: null,
        createdAt: '2026-12-12T08:00:00+07:00',
        recorderUserId: USER_1,
      }),
      // Duplicate ID (deduped)
      makeListItem({
        id: MEETING_3,
        title: 'Họp Đánh Giá Quý 4',
        startedAt: null,
        createdAt: '2026-12-12T08:00:00+07:00',
        recorderUserId: USER_1,
      }),
      // Recorded by another member (excluded)
      makeListItem({
        id: MEETING_4,
        title: 'Họp giao ban của người khác',
        startedAt: '2026-12-10T02:00:00.000Z',
        recorderUserId: USER_2,
      }),
      // Later than current meeting (excluded)
      makeListItem({
        id: '00000000-0000-4000-8000-000000000205',
        title: 'Họp giao ban tuần 51',
        startedAt: '2026-12-24T02:00:00.000Z',
        recorderUserId: USER_1,
      }),
      // Equal timestamp to current meeting (excluded)
      makeListItem({
        id: '00000000-0000-4000-8000-000000000206',
        title: 'Họp cùng giờ',
        startedAt: '2026-12-17T09:00:00+07:00',
        recorderUserId: USER_1,
      }),
    ];

    const allEligible = filterEligibleSeriesPreviousMeetings({
      meetings,
      currentMeetingId: MEETING_2,
      currentStartedAt: '2026-12-17T02:00:00.000Z',
      recorderUserId: USER_1,
    });
    expect(allEligible.map((m) => m.id)).toEqual([MEETING_3, MEETING_1]);

    // Vietnamese diacritic-insensitive search
    const searched = filterEligibleSeriesPreviousMeetings({
      meetings,
      currentMeetingId: MEETING_2,
      currentStartedAt: '2026-12-17T02:00:00.000Z',
      recorderUserId: USER_1,
      searchQuery: 'danh gia',
    });
    expect(searched.map((m) => m.id)).toEqual([MEETING_3]);
  });

  it('formats carried-over due dates and sanitizes series.openItems responses', () => {
    expect(
      formatSeriesOpenItemDueLabel(
        { due: '2026-12-18T10:00:00.000Z', whenDate: '2026-12-19', when: 'Thứ 7' },
        'vi',
      ),
    ).toBeTruthy();
    expect(
      formatSeriesOpenItemDueLabel({ due: null, whenDate: '2026-12-19', when: 'Thứ 7' }, 'vi'),
    ).toContain('19/12');
    expect(
      formatSeriesOpenItemDueLabel({ due: null, whenDate: null, when: '  Cuối tuần  ' }, 'vi'),
    ).toBe('Cuối tuần');
    expect(formatSeriesOpenItemDueLabel({ due: null, whenDate: null, when: '' }, 'en')).toBe('');

    const sanitized = sanitizeSeriesOpenItemsResponse(
      {
        meetingId: MEETING_2,
        inSeries: true,
        previous: {
          meetingId: MEETING_1,
          title: 'Họp tuần trước',
          startedAt: '2026-12-10T02:00:00.000Z',
        },
        items: [
          {
            id: ITEM_1,
            title: 'Gửi hợp đồng',
            who: 'Minh',
            whoUserId: USER_1,
            assigneeSeat: 'Kinh doanh',
            when: 'Thứ 6',
            whenDate: null,
            assigned: true,
            taskStatus: 'in_progress',
            due: '2026-12-18T00:00:00.000Z',
            taskHidden: true,
          },
          { id: 'bad-uuid', title: 'Ignored' },
        ],
        cut: true,
      },
      MEETING_2,
    );
    expect(sanitized.inSeries).toBe(true);
    expect(sanitized.previous?.meetingId).toBe(MEETING_1);
    expect(sanitized.items).toHaveLength(1);
    expect(sanitized.items[0]?.taskHidden).toBe(true);
    expect(sanitized.cut).toBe(true);
  });
});

describe('Slice 3r - Recurring Series Follow-Through actions', () => {
  it('loads series openItems and guards viewer/offline/invalid meetingId', async () => {
    let calls = 0;
    const client = {
      meetings: {
        series: {
          openItems: async (input: { meetingId: string }) => {
            calls += 1;
            return {
              meetingId: input.meetingId,
              inSeries: true,
              previous: {
                meetingId: MEETING_1,
                title: 'Tuần 49',
                startedAt: '2026-12-10T02:00:00.000Z',
              },
              items: [],
            };
          },
        },
      },
    } as unknown as LudyClient;

    expect(
      await loadMeetingSeriesOpenItems({ client, isOffline: true }, { meetingId: MEETING_2, role: 'member' }),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await loadMeetingSeriesOpenItems({ client }, { meetingId: MEETING_2, role: 'viewer' }),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await loadMeetingSeriesOpenItems({ client }, { meetingId: 'not-a-uuid', role: 'member' }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(calls).toBe(0);

    const res = await loadMeetingSeriesOpenItems({ client }, { meetingId: MEETING_2, role: 'member' });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.inSeries).toBe(true);
      expect(res.value.previous?.meetingId).toBe(MEETING_1);
    }
    expect(calls).toBe(1);
  });

  it('loads series picker candidates via meetings.list({ limit: 100 }) only (never meetings.series.list)', async () => {
    const listInputs: Array<{ limit?: number }> = [];
    const client = {
      meetings: {
        list: async (input: { limit?: number }) => {
          listInputs.push(input);
          return [
            makeListItem({
              id: MEETING_1,
              title: 'Họp tuần 49',
              startedAt: '2026-12-10T02:00:00.000Z',
              recorderUserId: USER_1,
            }),
            makeListItem({
              id: MEETING_2,
              title: 'Họp tuần 50',
              startedAt: '2026-12-17T02:00:00.000Z',
              recorderUserId: USER_1,
            }),
            makeListItem({
              id: MEETING_4,
              title: 'Họp người khác',
              startedAt: '2026-12-11T02:00:00.000Z',
              recorderUserId: USER_2,
            }),
          ];
        },
      },
    } as unknown as LudyClient;

    const denied = await loadEligibleSeriesPreviousMeetings(
      { client },
      {
        currentMeetingId: MEETING_2,
        currentStartedAt: '2026-12-17T02:00:00.000Z',
        recorderUserId: USER_1,
        role: 'member',
        isRecorder: false,
      },
    );
    expect(denied).toEqual({ ok: false, reason: 'auth' });
    expect(listInputs).toHaveLength(0);

    const loaded = await loadEligibleSeriesPreviousMeetings(
      { client },
      {
        currentMeetingId: MEETING_2,
        currentStartedAt: '2026-12-17T02:00:00.000Z',
        recorderUserId: USER_1,
        role: 'member',
        isRecorder: true,
      },
    );
    expect(listInputs).toEqual([{ limit: SERIES_PICKER_LIST_LIMIT }]);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value.items.map((m) => m.id)).toEqual([MEETING_1]);
      expect(loaded.value.truncated).toBe(false);
    }
  });

  it('links, unlinks, and cleanly switches series (unlink before re-link) and maps server errors', async () => {
    const setCalls: Array<{ meetingId: string; previousMeetingId: string | null }> = [];
    const client = {
      meetings: {
        series: {
          set: async (input: { meetingId: string; previousMeetingId: string | null }) => {
            setCalls.push(input);
            return { meetingId: input.meetingId, inSeries: input.previousMeetingId !== null };
          },
        },
      },
    } as unknown as LudyClient;

    // Link standalone -> single call
    const linked = await setMeetingSeries(
      { client },
      {
        meetingId: MEETING_2,
        previousMeetingId: MEETING_1,
        currentInSeries: false,
        role: 'member',
        isRecorder: true,
      },
    );
    expect(linked).toEqual({ ok: true, value: { meetingId: MEETING_2, inSeries: true } });
    expect(setCalls).toEqual([{ meetingId: MEETING_2, previousMeetingId: MEETING_1 }]);

    // Switch from existing series to different prior meeting -> unlinks null first, then links new prior
    setCalls.length = 0;
    const switched = await setMeetingSeries(
      { client },
      {
        meetingId: MEETING_2,
        previousMeetingId: MEETING_3,
        currentInSeries: true,
        currentPreviousMeetingId: MEETING_1,
        role: 'member',
        isRecorder: true,
      },
    );
    expect(switched).toEqual({ ok: true, value: { meetingId: MEETING_2, inSeries: true } });
    expect(setCalls).toEqual([
      { meetingId: MEETING_2, previousMeetingId: null },
      { meetingId: MEETING_2, previousMeetingId: MEETING_3 },
    ]);

    // No-op if already linked to the exact same prior meeting
    setCalls.length = 0;
    const noop = await setMeetingSeries(
      { client },
      {
        meetingId: MEETING_2,
        previousMeetingId: MEETING_3,
        currentInSeries: true,
        currentPreviousMeetingId: MEETING_3,
        role: 'member',
        isRecorder: true,
      },
    );
    expect(noop).toEqual({ ok: true, value: { meetingId: MEETING_2, inSeries: true } });
    expect(setCalls).toHaveLength(0);

    // Best-effort rollback when switching fails after unlink
    const rollbackCalls: Array<{ meetingId: string; previousMeetingId: string | null }> = [];
    const rollbackClient = {
      meetings: {
        series: {
          set: async (input: { meetingId: string; previousMeetingId: string | null }) => {
            rollbackCalls.push(input);
            if (input.previousMeetingId === MEETING_3) {
              throw makeDomainError('SERIES_ORDER', 422);
            }
            return { meetingId: input.meetingId, inSeries: input.previousMeetingId !== null };
          },
        },
      },
    } as unknown as LudyClient;
    const failedSwitch = await setMeetingSeries(
      { client: rollbackClient },
      {
        meetingId: MEETING_2,
        previousMeetingId: MEETING_3,
        currentInSeries: true,
        currentPreviousMeetingId: MEETING_1,
        role: 'member',
        isRecorder: true,
      },
    );
    expect(failedSwitch).toEqual({
      ok: false,
      reason: 'series-order',
      code: 'SERIES_ORDER',
    });
    expect(rollbackCalls).toEqual([
      { meetingId: MEETING_2, previousMeetingId: null },
      { meetingId: MEETING_2, previousMeetingId: MEETING_3 },
      { meetingId: MEETING_2, previousMeetingId: MEETING_1 },
    ]);

    // Server error mapping
    for (const [code, expectedReason] of [
      ['SERIES_SELF', 'series-self'],
      ['SERIES_ORDER', 'series-order'],
      ['SERIES_CONFLICT', 'series-conflict'],
    ] as const) {
      const errClient = {
        meetings: {
          series: {
            set: async () => {
              throw makeDomainError(code, code === 'SERIES_CONFLICT' ? 409 : 422);
            },
          },
        },
      } as unknown as LudyClient;
      const failed = await setMeetingSeries(
        { client: errClient },
        {
          meetingId: MEETING_2,
          previousMeetingId: MEETING_1,
          role: 'member',
          isRecorder: true,
        },
      );
      expect(failed.ok).toBe(false);
      if (!failed.ok) {
        expect(failed.reason).toBe(expectedReason);
        expect(MESSAGES.vi[safeMeetingErrorKey(failed.reason)]).toBeTruthy();
      }
    }
  });
});

describe('Slice 3r - Draft Bulk Exact-Word Replace & Optional Vy Look-Alikes models', () => {
  it('enforces draft-only, recorder-only, non-viewer, online guards', () => {
    expect(
      canBulkReplaceDraftTranscript({
        role: 'member',
        isRecorder: true,
        transcriptStage: 'draft',
        isReadOnly: false,
        accessRevoked: false,
        hasDraftSegments: true,
      }),
    ).toBe(true);

    expect(
      canBulkReplaceDraftTranscript({
        role: 'member',
        isRecorder: true,
        transcriptStage: 'published',
        hasDraftSegments: true,
      }),
    ).toBe(false);
    expect(
      canBulkReplaceDraftTranscript({
        role: 'owner',
        isRecorder: false,
        transcriptStage: 'draft',
        hasDraftSegments: true,
      }),
    ).toBe(false);
    expect(
      canBulkReplaceDraftTranscript({
        role: 'viewer',
        isRecorder: true,
        transcriptStage: 'draft',
        hasDraftSegments: true,
      }),
    ).toBe(false);
    expect(
      canBulkReplaceDraftTranscript({
        role: 'member',
        isRecorder: true,
        transcriptStage: 'draft',
        isReadOnly: true,
        hasDraftSegments: true,
      }),
    ).toBe(false);
    expect(
      canBulkReplaceDraftTranscript({
        role: 'member',
        isRecorder: true,
        transcriptStage: 'draft',
        hasDraftSegments: false,
      }),
    ).toBe(false);
  });

  it('validates word replace inputs, rejects brackets/NFC unchanged, and binds exact segment versions', () => {
    expect(hasDisallowedTranscriptWordChars('Crôp')).toBe(false);
    expect(hasDisallowedTranscriptWordChars('[đã ẩn: email]')).toBe(true);
    expect(hasDisallowedTranscriptWordChars('【Crove】')).toBe(true);
    expect(hasDisallowedTranscriptWordChars('Crove\u200b')).toBe(true);

    expect(buildTranscriptWordMatchesInput({ meetingId: MEETING_2, rawFrom: '  ' })).toEqual({
      ok: false,
      reason: 'from-empty',
    });
    expect(
      buildTranscriptWordMatchesInput({
        meetingId: MEETING_2,
        rawFrom: 'x'.repeat(TRANSCRIPT_WORD_MAX + 1),
      }),
    ).toEqual({ ok: false, reason: 'word-too-long' });
    expect(buildTranscriptWordMatchesInput({ meetingId: MEETING_2, rawFrom: 'A[B]' })).toEqual({
      ok: false,
      reason: 'word-invalid',
    });

    const matches: MeetingTranscriptWordMatch[] = [
      { segmentId: SEG_1, version: 'v1', occurrences: 2 },
      { segmentId: SEG_2, version: 'v2', occurrences: 1 },
    ];

    // NFC identical rejected
    expect(
      buildTranscriptReplaceWordPayload({
        meetingId: MEETING_2,
        rawFrom: 'Thành',
        rawTo: 'Tha\u0300nh',
        matches,
        selectedVersions: new Map([[SEG_1, 'v1']]),
      }),
    ).toEqual({ ok: false, reason: 'unchanged' });

    // Stale/mismatched version excluded -> no-selection
    expect(
      buildTranscriptReplaceWordPayload({
        meetingId: MEETING_2,
        rawFrom: 'Crôp',
        rawTo: 'Crove',
        matches,
        selectedVersions: new Map([[SEG_1, 'v0-old']]),
      }),
    ).toEqual({ ok: false, reason: 'no-selection' });

    // Valid build
    const built = buildTranscriptReplaceWordPayload({
      meetingId: MEETING_2,
      rawFrom: ' Crôp ',
      rawTo: ' Crove ',
      matches,
      selectedVersions: new Map([[SEG_1, 'v1']]),
      idempotencyKey: IDEMPOTENCY_1,
    });
    expect(built).toEqual({
      ok: true,
      payload: {
        meetingId: MEETING_2,
        from: 'Crôp',
        to: 'Crove',
        segments: [{ segmentId: SEG_1, version: 'v1' }],
        idempotencyKey: IDEMPOTENCY_1,
      },
      totalOccurrences: 2,
    });

    // Version drift unticking helper
    const kept = selectedMatchesAtSameVersion(
      new Map([
        [SEG_1, 'v1'],
        [SEG_2, 'v2'],
      ]),
      [
        { segmentId: SEG_1, version: 'v1', occurrences: 2 },
        { segmentId: SEG_2, version: 'v3-drifted', occurrences: 1 },
      ],
    );
    expect([...kept.entries()]).toEqual([[SEG_1, 'v1']]);

    expect(summarizeWordMatches(matches, new Map([[SEG_1, 'v1']]))).toEqual({
      totalLines: 2,
      totalOccurrences: 3,
      selectedLines: 1,
      selectedOccurrences: 2,
    });

    // Look-alikes input & sanitization
    expect(
      buildTranscriptWordLookalikesInput({ meetingId: MEETING_2, rawFrom: 'Crôp', rawTo: 'Crove' }),
    ).toEqual({
      ok: true,
      payload: { meetingId: MEETING_2, from: 'Crôp', to: 'Crove' },
    });

    const sanitizedMatches = sanitizeTranscriptWordMatches({
      matches: [
        { segmentId: SEG_1, version: 'v1', occurrences: 2 },
        { segmentId: SEG_1, version: 'v1', occurrences: 2 }, // duplicate
        { segmentId: 'bad', version: 'v1', occurrences: 1 },
      ],
      capped: true,
    });
    expect(sanitizedMatches).toEqual({
      matches: [{ segmentId: SEG_1, version: 'v1', occurrences: 2 }],
      capped: true,
    });

    const sanitizedStatus = sanitizeTranscriptWordLookalikesStatus(
      {
        meetingId: MEETING_2,
        available: true,
        reason: null,
        estimate: { inputTokens: 900, outputTokens: 150, cost: '12.5' },
      },
      MEETING_2,
    );
    expect(sanitizedStatus.available).toBe(true);
    expect(sanitizedStatus.estimate).toEqual({ inputTokens: 900, outputTokens: 150, cost: '12.5' });

    const sanitizedAnswer = sanitizeTranscriptWordLookalikesAnswer({
      state: 'ready',
      errorCode: null,
      suggestions: [
        { token: 'Crốp', matches: [{ segmentId: SEG_3, version: 'v1', occurrences: 1 }], capped: false },
        { token: '[forged]', matches: [{ segmentId: SEG_2, version: 'v1', occurrences: 1 }], capped: false },
      ],
      dropped: 1,
    });
    expect(sanitizedAnswer.state).toBe('ready');
    expect(sanitizedAnswer.suggestions.map((s) => s.token)).toEqual(['Crốp']);
    expect(lookalikeErrorCodeMessageKey('WORD_LOOKALIKES_BUSY')).toBe(
      'meetings.detail.wordReplace.error.lookalikesBusy',
    );
    expect(lookalikeErrorCodeMessageKey('AI_BUDGET_EXHAUSTED')).toBe(
      'meetings.detail.vy.codes.AI_BUDGET_EXHAUSTED',
    );
    expect(lookalikeErrorCodeMessageKey('UNKNOWN')).toBe(
      'meetings.detail.wordReplace.error.lookalikesFailed',
    );

    expect(TRANSCRIPT_REPLACE_MAX).toBe(500);
    expect(TRANSCRIPT_LOOKALIKES_MAX).toBe(5);
    expect(WORD_LOOKALIKES_TRANSCRIPT_BYTES_MAX).toBe(60_000);
    expect(SERIES_ITEMS_MAX).toBe(100);
  });
});

describe('Slice 3r - Draft Bulk Word Replace & Vy Look-Alikes actions', () => {
  it('runs deterministic preview & confirmed replace with AI off, and rejects unconfirmed or published calls', async () => {
    const calls: string[] = [];
    const client = {
      meetings: {
        transcript: {
          wordMatches: async (input: { meetingId: string; from: string }) => {
            calls.push(`wordMatches:${input.from}`);
            return {
              matches: [{ segmentId: SEG_1, version: 'v1', occurrences: 3 }],
              capped: false,
            };
          },
          replaceWord: async (input: {
            meetingId: string;
            from: string;
            to: string;
            segments: Array<{ segmentId: string; version: string }>;
            idempotencyKey?: string;
          }) => {
            calls.push(`replaceWord:${input.from}->${input.to}:${input.segments.length}`);
            return { meetingId: input.meetingId, segments: input.segments.length, occurrences: 3 };
          },
        },
      },
    } as unknown as LudyClient;

    // Published meeting rejected before RPC
    expect(
      await previewDraftWordMatches(
        { client },
        {
          meetingId: MEETING_2,
          rawFrom: 'Crôp',
          role: 'member',
          isRecorder: true,
          transcriptStage: 'published',
        },
      ),
    ).toEqual({ ok: false, reason: 'transcript-not-draft' });

    // Non-recorder rejected before RPC
    expect(
      await previewDraftWordMatches(
        { client },
        {
          meetingId: MEETING_2,
          rawFrom: 'Crôp',
          role: 'owner',
          isRecorder: false,
          transcriptStage: 'draft',
        },
      ),
    ).toEqual({ ok: false, reason: 'auth' });

    const preview = await previewDraftWordMatches(
      { client },
      {
        meetingId: MEETING_2,
        rawFrom: 'Crôp',
        role: 'member',
        isRecorder: true,
        transcriptStage: 'draft',
        hasDraftSegments: true,
      },
    );
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;

    // Unconfirmed replaceWord MUST fail without calling RPC
    const unconfirmed = await replaceDraftTranscriptWord(
      { client },
      {
        meetingId: MEETING_2,
        rawFrom: 'Crôp',
        rawTo: 'Crove',
        matches: preview.value.matches,
        selectedVersions: new Map([[SEG_1, 'v1']]),
        confirmed: false,
        role: 'member',
        isRecorder: true,
        transcriptStage: 'draft',
        hasDraftSegments: true,
      },
    );
    expect(unconfirmed).toEqual({ ok: false, reason: 'invalid-input' });

    // Confirmed replaceWord succeeds
    const replaced = await replaceDraftTranscriptWord(
      { client },
      {
        meetingId: MEETING_2,
        rawFrom: 'Crôp',
        rawTo: 'Crove',
        matches: preview.value.matches,
        selectedVersions: new Map([[SEG_1, 'v1']]),
        confirmed: true,
        idempotencyKey: IDEMPOTENCY_1,
        role: 'member',
        isRecorder: true,
        transcriptStage: 'draft',
        hasDraftSegments: true,
      },
    );
    expect(replaced).toEqual({
      ok: true,
      value: { meetingId: MEETING_2, segments: 1, occurrences: 3 },
    });
    expect(calls).toEqual(['wordMatches:Crôp', 'replaceWord:Crôp->Crove:1']);
  });

  it('skips Vy RPCs completely when AI is off and maps Vy look-alike errors when AI is on', async () => {
    let statusCalls = 0;
    let runCalls = 0;
    const client = {
      meetings: {
        transcript: {
          wordLookalikesStatus: async () => {
            statusCalls += 1;
            return {
              meetingId: MEETING_2,
              available: true,
              reason: null,
              estimate: { inputTokens: 800, outputTokens: 120, cost: null },
            };
          },
          wordLookalikes: async () => {
            runCalls += 1;
            return {
              state: 'ready',
              errorCode: null,
              suggestions: [
                {
                  token: 'Crốp',
                  matches: [{ segmentId: SEG_2, version: 'v2', occurrences: 1 }],
                  capped: false,
                },
              ],
              dropped: 0,
            };
          },
        },
      },
    } as unknown as LudyClient;

    // AI off -> ZERO network calls
    const offStatus = await loadWordLookalikesStatus(
      { client },
      {
        meetingId: MEETING_2,
        role: 'member',
        isRecorder: true,
        transcriptStage: 'draft',
        hasDraftSegments: true,
        aiEnabled: false,
      },
    );
    expect(offStatus).toEqual({
      ok: true,
      value: { meetingId: MEETING_2, available: false, reason: 'off', estimate: null },
    });

    const offRun = await fetchWordLookalikeSuggestions(
      { client },
      {
        meetingId: MEETING_2,
        rawFrom: 'Crôp',
        rawTo: 'Crove',
        role: 'member',
        isRecorder: true,
        transcriptStage: 'draft',
        hasDraftSegments: true,
        aiEnabled: false,
      },
    );
    expect(offRun).toEqual({ ok: false, reason: 'summary-off' });
    expect(statusCalls).toBe(0);
    expect(runCalls).toBe(0);

    // AI on -> explicit status + opt-in suggestions
    const onStatus = await loadWordLookalikesStatus(
      { client },
      {
        meetingId: MEETING_2,
        role: 'member',
        isRecorder: true,
        transcriptStage: 'draft',
        hasDraftSegments: true,
        aiEnabled: true,
      },
    );
    expect(onStatus.ok).toBe(true);
    const onRun = await fetchWordLookalikeSuggestions(
      { client },
      {
        meetingId: MEETING_2,
        rawFrom: 'Crôp',
        rawTo: 'Crove',
        role: 'member',
        isRecorder: true,
        transcriptStage: 'draft',
        hasDraftSegments: true,
        aiEnabled: true,
      },
    );
    expect(onRun.ok).toBe(true);
    expect(statusCalls).toBe(1);
    expect(runCalls).toBe(1);

    // Busy error preserves retryAfterSeconds
    const busyClient = {
      meetings: {
        transcript: {
          wordLookalikes: async () => {
            throw makeDomainError('WORD_LOOKALIKES_BUSY', 429, 45);
          },
        },
      },
    } as unknown as LudyClient;
    const busyRes = await fetchWordLookalikeSuggestions(
      { client: busyClient },
      {
        meetingId: MEETING_2,
        rawFrom: 'Crôp',
        rawTo: 'Crove',
        role: 'member',
        isRecorder: true,
        transcriptStage: 'draft',
        hasDraftSegments: true,
        aiEnabled: true,
      },
    );
    expect(busyRes).toEqual({
      ok: false,
      reason: 'word-lookalikes-busy',
      code: 'WORD_LOOKALIKES_BUSY',
      retryAfterSeconds: 45,
    });
  });

  it('maps replaceWord domain errors to safe localized reasons', async () => {
    const cases: Array<[string, string]> = [
      ['TRANSCRIPT_SEGMENT_STALE', 'transcript-segment-stale'],
      ['TRANSCRIPT_WORD_NOT_FOUND', 'transcript-word-not-found'],
      ['TRANSCRIPT_TEXT_TOO_LONG', 'transcript-text-too-long'],
      ['TRANSCRIPT_REPLACEMENT_HAS_PERSONAL_DATA', 'transcript-replacement-personal-data'],
      ['TRANSCRIPT_REDACTION_MARK_FORGED', 'speaker-redaction-forged'],
      ['TRANSCRIPT_NOT_DRAFT', 'transcript-not-draft'],
    ];

    for (const [code, expectedReason] of cases) {
      const client = {
        meetings: {
          transcript: {
            replaceWord: async () => {
              throw makeDomainError(code, 422);
            },
          },
        },
      } as unknown as LudyClient;

      const res = await replaceDraftTranscriptWord(
        { client },
        {
          meetingId: MEETING_2,
          rawFrom: 'Crôp',
          rawTo: 'Crove',
          matches: [{ segmentId: SEG_1, version: 'v1', occurrences: 1 }],
          selectedVersions: new Map([[SEG_1, 'v1']]),
          confirmed: true,
          role: 'member',
          isRecorder: true,
          transcriptStage: 'draft',
          hasDraftSegments: true,
        },
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe(expectedReason);
        expect(MESSAGES.vi[safeMeetingErrorKey(res.reason)]).toBeTruthy();
        expect(MESSAGES.en[safeMeetingErrorKey(res.reason)]).toBeTruthy();
      }
    }
  });
});

describe('Slice 3r - Offline meetingsCache eviction & React Query invalidation', () => {
  it('evicts stale pre-edit draft snapshot from meetingsCache without touching sibling meetings or other orgs', async () => {
    const NOW = 1_760_000_000_000;
    const store = memoryStore();
    const cache = createMeetingsCache(store, { now: () => NOW });
    const epoch = cache.epoch();

    await cache.upsertDetail({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      savedAt: NOW,
      meeting: makeMeetingDetail({ id: MEETING_1 }),
      results: makeEmptyResults(MEETING_1),
      expectedEpoch: epoch,
    });
    await cache.upsertDetail({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      savedAt: NOW,
      meeting: makeMeetingDetail({ id: MEETING_2 }),
      results: makeEmptyResults(MEETING_2),
      expectedEpoch: epoch,
    });

    await cache.evictMeeting({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      meetingId: MEETING_2,
      expectedEpoch: epoch,
    });

    const orgA = await cache.load(SERVER, ORG_A, USER_1);
    expect(orgA?.details?.[MEETING_2]).toBeUndefined();
    expect(orgA?.details?.[MEETING_1]).toBeDefined();

    // Cross-org eviction call must not evict another org's cached meeting
    await cache.upsertDetail({
      serverUrl: SERVER,
      orgSlug: ORG_B,
      userId: USER_1,
      savedAt: NOW,
      meeting: makeMeetingDetail({ id: MEETING_2 }),
      results: makeEmptyResults(MEETING_2),
      expectedEpoch: epoch,
    });
    await cache.evictMeeting({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      meetingId: MEETING_2,
      expectedEpoch: epoch,
    });
    const orgB = await cache.load(SERVER, ORG_B, USER_1);
    expect(orgB?.details?.[MEETING_2]).toBeDefined();
  });

  it('invalidates and removes affected React Query caches after word replace, series set, and not-found', async () => {
    const qc = new QueryClient();
    const transcriptKey = ['meetings', 'transcript', SERVER, ORG_A, USER_1, MEETING_2];
    const detailKey = ['meetings', 'detail', SERVER, ORG_A, USER_1, MEETING_2];
    const redactKey = ['meetings', 'redact-candidates', SERVER, ORG_A, USER_1, MEETING_2];
    const seriesKey = ['meetings', 'series-open-items', SERVER, ORG_A, USER_1, MEETING_2];
    const lookalikeStatusKey = ['meetings', 'word-lookalikes-status', SERVER, ORG_A, USER_1, MEETING_2];
    const otherOrgSeriesKey = ['meetings', 'series-open-items', SERVER, ORG_B, USER_1, MEETING_2];

    qc.setQueryData(transcriptKey, { stage: 'draft', segments: [] });
    qc.setQueryData(detailKey, { id: MEETING_2 });
    qc.setQueryData(redactKey, { candidates: [] });
    qc.setQueryData(seriesKey, { inSeries: false, items: [] });
    qc.setQueryData(lookalikeStatusKey, { available: true });
    qc.setQueryData(otherOrgSeriesKey, { inSeries: true, items: [] });

    await invalidateMeetingQueriesAfterWordReplace(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      meetingId: MEETING_2,
    });
    expect(qc.getQueryData(redactKey)).toBeUndefined();
    expect(qc.getQueryState(transcriptKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(detailKey)?.isInvalidated).toBe(true);

    // Offline flip removal removes draft text cache immediately
    await invalidateMeetingQueriesAfterWordReplace(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      meetingId: MEETING_2,
      removeCachedMeetingData: true,
    });
    expect(qc.getQueryData(transcriptKey)).toBeUndefined();
    expect(qc.getQueryData(detailKey)).toBeUndefined();

    // Series set invalidation
    await invalidateMeetingQueriesAfterSeriesSet(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      meetingId: MEETING_2,
    });
    expect(qc.getQueryState(seriesKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(otherOrgSeriesKey)?.isInvalidated).toBe(false);

    // Not-found eviction clears series-open-items and word-lookalikes-status in same org only
    evictNotFoundMeetingQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      meetingId: MEETING_2,
    });
    expect(qc.getQueryData(seriesKey)).toBeUndefined();
    expect(qc.getQueryData(lookalikeStatusKey)).toBeUndefined();
    expect(qc.getQueryData(otherOrgSeriesKey)).toBeDefined();
  });
});

describe('Slice 3r - i18n parity, AI-first discipline, and static hygiene', () => {
  it('maintains bilingual VI/EN parity with zero em/en dashes for all Slice 3r keys', () => {
    const slice3rKeys = Object.keys(MESSAGES.vi).filter(
      (k) => k.startsWith('meetings.detail.series.') || k.startsWith('meetings.detail.wordReplace.'),
    );
    expect(slice3rKeys.length).toBeGreaterThan(50);

    for (const key of slice3rKeys) {
      const viText = (MESSAGES.vi as Record<string, string>)[key];
      const enText = (MESSAGES.en as Record<string, string>)[key];
      expect(viText, `vi:${key}`).toBeTruthy();
      expect(enText, `en:${key}`).toBeTruthy();
      expect(viText, `vi dash:${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(enText, `en dash:${key}`).not.toMatch(/[\u2014\u2013]/);
      const viVars = viText?.match(/\{\w+\}/g)?.sort() ?? [];
      const enVars = enText?.match(/\{\w+\}/g)?.sort() ?? [];
      expect(enVars, `placeholders:${key}`).toEqual(viVars);
    }
  });

  it('enforces SPDX headers, no meetings.series.list, offline cache eviction, and human-confirmed Vy look-alikes', () => {
    const seriesSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/SeriesFollowThroughCard.tsx'),
      'utf8',
    );
    const wordReplaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/DraftWordReplaceModal.tsx'),
      'utf8',
    );
    const actionsSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/actions.ts'),
      'utf8',
    );

    const codeOnly = (src: string): string =>
      src
        .split('\n')
        .filter((line) => {
          const trimmed = line.trim();
          return !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*');
        })
        .join('\n');

    expect(seriesSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(wordReplaceSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);

    // Never calls non-existent meetings.series.list in executable code
    expect(codeOnly(seriesSrc)).not.toContain('series.list');
    expect(codeOnly(actionsSrc)).not.toContain('series.list');

    // No coworker chat buttons
    expect(seriesSrc).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/);
    expect(wordReplaceSrc).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/);

    // Evicts offline meetingsCache after replaceWord
    expect(wordReplaceSrc).toContain('meetingsCache');
    expect(wordReplaceSrc).toContain('.evictMeeting(');

    // Selecting a Vy look-alike candidate starts unticked (setSelectedVersions(new Map())) and never calls replaceWord
    const selectHandlerStart = wordReplaceSrc.indexOf('function handleSelectVyCandidate(');
    const selectHandlerEnd = wordReplaceSrc.indexOf('function handleToggleSegment(');
    const selectHandlerBody = codeOnly(wordReplaceSrc.slice(selectHandlerStart, selectHandlerEnd));
    expect(selectHandlerBody).toContain('setSelectedVersions(new Map())');
    expect(selectHandlerBody).not.toContain('replaceDraftTranscriptWord');
    expect(selectHandlerBody).not.toContain('replaceWord');
  });
});
