// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive tests for Mobile Meetings Slice 3j (#9527, Refs #4889):
// upcoming calendar meetings list (meetings.agenda.list), recorded-meeting detail navigation,
// one-tap record prefill ({ title, agendaId }), active-recording overwrite guard,
// queue/upload propagation with meetings.agenda.link + AI-off parity, viewer gating,
// calendar-disabled/empty/error hiding, lock/org-switch cleanup, a11y, and vi/en i18n parity.
import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import type { ReceiptBlobPort } from '../src/platform/media.ts';
import { clearCaptureConfigCache } from '../src/screens/capture/uploader.ts';
import { loadUpcomingAgenda } from '../src/screens/meetings/actions.ts';
import {
  createActiveRecordingStore,
  createHeldRecordingStore,
} from '../src/screens/meetings/active-recording.ts';
import {
  AGENDA_LIST_MAX,
  agendaJoinUrlPlatformLabel,
  buildRecordPrefillFromAgendaEvent,
  clearRevokedMeetingsQueries,
  evictNotFoundMeetingQueries,
  filterActiveUpcomingAgendaEvents,
  formatUpcomingEventTimeWindow,
  MEETING_TITLE_MAX,
  nextUpcomingExpiryDelayMs,
  resolveUpcomingMeetingsCardState,
  sanitizeUpcomingAgendaList,
  UPCOMING_AGENDA_PREVIEW_LIMIT,
  type UpcomingAgendaEvent,
} from '../src/screens/meetings/model.ts';
import {
  CONSENT_NOTICE_VERSION,
  normalizePrefillTitle,
  resolveRecordPrefillDraft,
} from '../src/screens/meetings/recording-model.ts';
import {
  createMeetingRecordingQueueStore,
  type MeetingRecordingScope,
} from '../src/screens/meetings/recording-queue.ts';
import { createMeetingRecordingController } from '../src/screens/meetings/recording-uploader.ts';
import { jsonResponse, memoryStore, nodeCrypto, scriptedFetch, SERVER } from './helpers.ts';

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const OTHER_SERVER = 'https://other.example.test';
const USER_1 = 'user-1';
const AGENDA_1 = '00000000-0000-4000-8000-000000000a01';
const AGENDA_2 = '00000000-0000-4000-8000-000000000a02';
const AGENDA_3 = '00000000-0000-4000-8000-000000000a03';
const MEETING_1 = '00000000-0000-4000-8000-000000000b01';
const FILE_1 = '00000000-0000-4000-8000-000000000c01';
const AUDIO_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]);

const SCOPE: MeetingRecordingScope = {
  serverUrl: SERVER,
  orgId: '11111111-1111-4111-8111-111111111111',
  orgSlug: ORG_A,
  userId: USER_1,
};

function makeAgendaEvent(over: Partial<UpcomingAgendaEvent> = {}): UpcomingAgendaEvent {
  return {
    id: AGENDA_1,
    title: 'Họp giao ban tuần',
    startsAt: '2026-12-18T09:00:00+07:00',
    endsAt: '2026-12-18T10:00:00+07:00',
    timeZone: 'Asia/Ho_Chi_Minh',
    joinUrl: 'https://meet.google.com/abc-defg-hij',
    invitees: 4,
    meetingId: null,
    ...over,
  };
}

function fakeBlobPort(files: Record<string, Uint8Array>): ReceiptBlobPort {
  return {
    async readBytes(uri) {
      const data = files[uri];
      if (!data) throw new Error('missing');
      return data;
    },
  };
}

afterEach(() => {
  clearCaptureConfigCache();
});

describe('Mobile Meetings Slice 3j upcoming calendar model normalization & formatting', () => {
  it('sanitizes, deduplicates, sorts chronologically, and bounds upcoming events', () => {
    expect(sanitizeUpcomingAgendaList(null)).toBeNull();
    expect(sanitizeUpcomingAgendaList({ enabled: true })).toBeNull();
    expect(sanitizeUpcomingAgendaList({ enabled: false, events: [makeAgendaEvent()] })).toEqual({
      enabled: false,
      events: [],
      more: false,
    });

    const parsed = sanitizeUpcomingAgendaList({
      enabled: true,
      events: [
        // Later event first -> should sort chronologically.
        makeAgendaEvent({
          id: AGENDA_2.toUpperCase(),
          title: 'Họp\u0007 khách hàng\n Q4',
          startsAt: '2026-12-18T14:00:00+07:00',
          endsAt: '2026-12-18T15:00:00+07:00',
          meetingId: MEETING_1.toUpperCase(),
          invitees: 3,
        }),
        // Earlier event with empty title (allowed by zAgendaTitle).
        makeAgendaEvent({
          id: AGENDA_1,
          title: '   ',
          startsAt: '2026-12-18T09:00:00+07:00',
          endsAt: '2026-12-18T10:00:00+07:00',
          joinUrl: 'https://us06web.zoom.us/j/123456789',
          invitees: -2,
          meetingId: 'not-a-uuid',
        }),
        // Duplicate ID -> skipped.
        makeAgendaEvent({
          id: AGENDA_2,
          title: 'Duplicate ignored',
          startsAt: '2026-12-18T08:00:00+07:00',
          endsAt: '2026-12-18T09:00:00+07:00',
        }),
        // Malformed ID / timestamps / inverted interval -> skipped.
        { ...makeAgendaEvent({ id: 'bad-id' }) },
        { ...makeAgendaEvent({ id: AGENDA_3, startsAt: 'not-a-date' }) },
        {
          ...makeAgendaEvent({
            id: AGENDA_3,
            startsAt: '2026-12-18T11:00:00+07:00',
            endsAt: '2026-12-18T10:00:00+07:00',
          }),
        },
      ],
    });

    expect(parsed).toEqual({
      enabled: true,
      more: false,
      events: [
        {
          id: AGENDA_1,
          title: '',
          startsAt: '2026-12-18T09:00:00+07:00',
          endsAt: '2026-12-18T10:00:00+07:00',
          timeZone: 'Asia/Ho_Chi_Minh',
          joinUrl: 'https://us06web.zoom.us/j/123456789',
          invitees: 0,
          meetingId: null,
        },
        {
          id: AGENDA_2,
          title: 'Họp khách hàng Q4',
          startsAt: '2026-12-18T14:00:00+07:00',
          endsAt: '2026-12-18T15:00:00+07:00',
          timeZone: 'Asia/Ho_Chi_Minh',
          joinUrl: 'https://meet.google.com/abc-defg-hij',
          invitees: 3,
          meetingId: MEETING_1,
        },
      ],
    });

    // Capping beyond AGENDA_LIST_MAX sets `more: true`.
    const overflowEvents = Array.from({ length: AGENDA_LIST_MAX + 5 }, (_, idx) => {
      const hex = idx.toString(16).padStart(4, '0');
      return makeAgendaEvent({
        id: `00000000-0000-4000-8000-00000000${hex}`,
        title: `Meeting ${idx}`,
      });
    });
    const capped = sanitizeUpcomingAgendaList({ enabled: true, events: overflowEvents });
    expect(capped?.events).toHaveLength(AGENDA_LIST_MAX);
    expect(capped?.more).toBe(true);
  });

  it('filters active/in-progress events and formats platform labels and localized time windows safely', () => {
    const ended = makeAgendaEvent({
      id: AGENDA_1,
      startsAt: '2026-12-18T08:00:00.000Z',
      endsAt: '2026-12-18T09:00:00.000Z',
    });
    const ongoing = makeAgendaEvent({
      id: AGENDA_2,
      startsAt: '2026-12-18T09:30:00.000Z',
      endsAt: '2026-12-18T10:30:00.000Z',
    });
    const upcoming = makeAgendaEvent({
      id: AGENDA_3,
      startsAt: '2026-12-18T11:00:00.000Z',
      endsAt: '2026-12-18T12:00:00.000Z',
    });

    const nowMs = Date.parse('2026-12-18T09:45:00.000Z');
    expect(filterActiveUpcomingAgendaEvents([ended, ongoing, upcoming], nowMs).map((e) => e.id)).toEqual([
      AGENDA_2,
      AGENDA_3,
    ]);
    expect(filterActiveUpcomingAgendaEvents([ended, ongoing, upcoming])).toHaveLength(3);
    expect(nextUpcomingExpiryDelayMs([ended, ongoing, upcoming], nowMs)).toBe(45 * 60_000 + 250);
    expect(nextUpcomingExpiryDelayMs([ended], nowMs)).toBeNull();

    expect(agendaJoinUrlPlatformLabel('https://meet.google.com/abc-defg-hij')).toBe('Google Meet');
    expect(agendaJoinUrlPlatformLabel('https://zoom.us/j/123456789')).toBe('Zoom');
    expect(agendaJoinUrlPlatformLabel('https://teams.microsoft.com/l/meetup-join/1')).toBe('Microsoft Teams');
    expect(agendaJoinUrlPlatformLabel('http://meet.google.com/abc-defg-hij')).toBeNull();
    expect(agendaJoinUrlPlatformLabel('https://user:pass@meet.google.com/abc')).toBeNull();
    expect(agendaJoinUrlPlatformLabel('https://meet.google.com:8443/abc')).toBeNull();
    expect(agendaJoinUrlPlatformLabel('https://evil.example/call')).toBeNull();

    const viWin = formatUpcomingEventTimeWindow(ongoing.startsAt, ongoing.endsAt, 'vi');
    const enWin = formatUpcomingEventTimeWindow(ongoing.startsAt, ongoing.endsAt, 'en');
    expect(viWin).not.toBe('');
    expect(enWin).not.toBe('');
    expect(viWin).not.toMatch(/[—–]/);
    expect(enWin).not.toMatch(/[—–]/);
  });

  it('computes resolveUpcomingMeetingsCardState for ended-event filtering, preview expansion, viewer gating, and recording-active hint', () => {
    const ended = makeAgendaEvent({
      id: AGENDA_1,
      startsAt: '2026-12-18T08:00:00.000Z',
      endsAt: '2026-12-18T09:00:00.000Z',
    });
    const activeEvents = Array.from({ length: 5 }, (_, idx) =>
      makeAgendaEvent({
        id: `00000000-0000-4000-8000-000000000b0${idx + 1}`,
        title: `Event ${idx + 1}`,
        startsAt: `2026-12-18T1${idx}:00:00.000Z`,
        endsAt: `2026-12-18T1${idx}:30:00.000Z`,
        meetingId: idx === 0 ? MEETING_1 : null,
      }),
    );

    const collapsed = resolveUpcomingMeetingsCardState({
      events: [ended, ...activeEvents],
      more: false,
      role: 'member',
      isRecordingActive: true,
      expanded: false,
      nowMs: Date.parse('2026-12-18T09:30:00.000Z'),
    });
    expect(collapsed.activeEvents).toHaveLength(5);
    expect(collapsed.visibleEvents).toHaveLength(UPCOMING_AGENDA_PREVIEW_LIMIT);
    expect(collapsed.hasMorePreview).toBe(true);
    expect(collapsed.hiddenCount).toBe(5 - UPCOMING_AGENDA_PREVIEW_LIMIT);
    expect(collapsed.countLabel).toBe('5');
    expect(collapsed.showRecordingActiveHint).toBe(true);

    const expandedMore = resolveUpcomingMeetingsCardState({
      events: [ended, ...activeEvents],
      more: true,
      role: 'member',
      isRecordingActive: true,
      expanded: true,
      nowMs: Date.parse('2026-12-18T09:30:00.000Z'),
    });
    expect(expandedMore.visibleEvents).toHaveLength(5);
    expect(expandedMore.hiddenCount).toBe(0);
    expect(expandedMore.countLabel).toBe('5+');

    const viewerState = resolveUpcomingMeetingsCardState({
      events: activeEvents,
      more: false,
      role: 'viewer',
      isRecordingActive: true,
      expanded: false,
    });
    expect(viewerState.showRecordingActiveHint).toBe(false);

    const allHandledState = resolveUpcomingMeetingsCardState({
      events: [
        makeAgendaEvent({ id: AGENDA_1, meetingId: MEETING_1 }),
        makeAgendaEvent({ id: AGENDA_2, meetingId: null }),
      ],
      more: false,
      role: 'member',
      isRecordingActive: true,
      expanded: false,
      pendingAgendaIds: new Set([AGENDA_2]),
    });
    expect(allHandledState.showRecordingActiveHint).toBe(false);
  });
});

describe('Mobile Meetings Slice 3j loadUpcomingAgenda action executor', () => {
  it('calls meetings.agenda.list({ range: upcoming }), handles disabled/empty/errors, and notifies auth errors', async () => {
    const calls: unknown[] = [];
    const sample = makeAgendaEvent({ meetingId: MEETING_1 });
    const client = {
      meetings: {
        agenda: {
          list: async (input: unknown) => {
            calls.push(input);
            return { enabled: true, events: [sample] };
          },
        },
      },
    } as unknown as LudyClient;

    expect(await loadUpcomingAgenda({ client, isOffline: true })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(calls).toHaveLength(0);

    const okRes = await loadUpcomingAgenda({ client });
    expect(calls).toEqual([{ range: 'upcoming' }]);
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.value.enabled).toBe(true);
      expect(okRes.value.events).toHaveLength(1);
      expect(okRes.value.events[0]?.meetingId).toBe(MEETING_1);
    }

    // Calendar sync disabled -> enabled: false, empty events.
    const disabledClient = {
      meetings: {
        agenda: {
          list: async () => ({ enabled: false, events: [] }),
        },
      },
    } as unknown as LudyClient;
    expect(await loadUpcomingAgenda({ client: disabledClient })).toEqual({
      ok: true,
      value: { enabled: false, events: [], more: false },
    });

    // Missing agenda.list on older server -> degrades cleanly.
    const legacyClient = { meetings: {} } as unknown as LudyClient;
    expect(await loadUpcomingAgenda({ client: legacyClient })).toEqual({
      ok: true,
      value: { enabled: false, events: [], more: false },
    });

    // Module-disabled, not-found, network, and auth mapping.
    const moduleOffClient = {
      meetings: {
        agenda: {
          list: async () => {
            throw Object.assign(new Error('module off'), { code: 'MODULE_DISABLED', status: 404 });
          },
        },
      },
    } as unknown as LudyClient;
    expect(await loadUpcomingAgenda({ client: moduleOffClient })).toEqual({
      ok: false,
      reason: 'module-disabled',
      code: 'MODULE_DISABLED',
    });

    const notFoundClient = {
      meetings: {
        agenda: {
          list: async () => {
            throw Object.assign(new Error('Not found'), { code: 'NOT_FOUND', status: 404 });
          },
        },
      },
    } as unknown as LudyClient;
    expect(await loadUpcomingAgenda({ client: notFoundClient })).toEqual({
      ok: false,
      reason: 'not-found',
      code: 'NOT_FOUND',
    });

    const networkClient = {
      meetings: {
        agenda: {
          list: async () => {
            throw new TypeError('Network request failed');
          },
        },
      },
    } as unknown as LudyClient;
    expect(await loadUpcomingAgenda({ client: networkClient })).toEqual({
      ok: false,
      reason: 'offline',
    });

    let authReported = false;
    const authClient = {
      meetings: {
        agenda: {
          list: async () => {
            throw Object.assign(new Error('Unauthorized'), { code: 'UNAUTHORIZED', status: 401 });
          },
        },
      },
    } as unknown as LudyClient;
    expect(
      await loadUpcomingAgenda({
        client: authClient,
        onKernelError: () => {
          authReported = true;
        },
      }),
    ).toEqual({
      ok: false,
      reason: 'auth',
    });
    expect(authReported).toBe(true);
  });

  it('handles viewer 403 FORBIDDEN safely without triggering auth lockout, while preserving 401/module-disabled/member-403 semantics', async () => {
    let kernelErrCount = 0;
    const forbiddenClient = {
      meetings: {
        agenda: {
          list: async () => {
            throw Object.assign(new Error('Forbidden'), { code: 'FORBIDDEN', status: 403 });
          },
        },
      },
    } as unknown as LudyClient;

    // Viewer 403 -> non-blocking 'viewer' outcome, zero onKernelError escalation.
    expect(
      await loadUpcomingAgenda(
        {
          client: forbiddenClient,
          onKernelError: () => {
            kernelErrCount += 1;
          },
        },
        { role: 'viewer' },
      ),
    ).toEqual({
      ok: false,
      reason: 'viewer',
      code: 'FORBIDDEN',
    });
    expect(kernelErrCount).toBe(0);

    // Member 403 -> still maps to 'auth' revocation.
    expect(
      await loadUpcomingAgenda({ client: forbiddenClient }, { role: 'member' }),
    ).toEqual({
      ok: false,
      reason: 'auth',
      code: 'FORBIDDEN',
    });

    // Viewer 401 -> genuine auth expiration still reports to onKernelError and returns 'auth'.
    const unauthClient = {
      meetings: {
        agenda: {
          list: async () => {
            throw Object.assign(new Error('Unauthorized'), { code: 'UNAUTHORIZED', status: 401 });
          },
        },
      },
    } as unknown as LudyClient;
    expect(
      await loadUpcomingAgenda(
        {
          client: unauthClient,
          onKernelError: () => {
            kernelErrCount += 1;
          },
        },
        { role: 'viewer' },
      ),
    ).toEqual({
      ok: false,
      reason: 'auth',
    });
    expect(kernelErrCount).toBe(1);

    // Viewer module-disabled -> preserves 'module-disabled'.
    const moduleOffClient = {
      meetings: {
        agenda: {
          list: async () => {
            throw Object.assign(new Error('Module disabled'), { code: 'MODULE_DISABLED', status: 403 });
          },
        },
      },
    } as unknown as LudyClient;
    expect(
      await loadUpcomingAgenda({ client: moduleOffClient }, { role: 'viewer' }),
    ).toEqual({
      ok: false,
      reason: 'module-disabled',
      code: 'MODULE_DISABLED',
    });

    // Viewer 200 -> returns parsed events cleanly.
    const allowedViewerClient = {
      meetings: {
        agenda: {
          list: async () => ({
            enabled: true,
            events: [makeAgendaEvent({ meetingId: MEETING_1 })],
          }),
        },
      },
    } as unknown as LudyClient;
    const viewerOk = await loadUpcomingAgenda({ client: allowedViewerClient }, { role: 'viewer' });
    expect(viewerOk.ok).toBe(true);
  });
});

describe('Mobile Meetings Slice 3j one-tap record prefill & active-recording overwrite guard', () => {
  it('builds sanitized { title, agendaId } prefill safely and protects UTF-16 surrogates', () => {
    const prefill = buildRecordPrefillFromAgendaEvent({
      id: AGENDA_1.toUpperCase(),
      title: '  Họp\u200b triển\u0007 khai   Q4  ',
    });
    expect(prefill).toEqual({
      title: 'Họp triển khai Q4',
      agendaId: AGENDA_1,
    });

    // Emoji at boundary 200 does not leave a trailing lone high surrogate.
    const emojiEdge = `${'a'.repeat(199)}😀`;
    const sliced = normalizePrefillTitle(emojiEdge);
    expect(sliced.length).toBe(199);
    expect(sliced.length).toBeLessThanOrEqual(MEETING_TITLE_MAX);

    expect(
      buildRecordPrefillFromAgendaEvent({
        id: 'invalid-uuid',
        title: '   ',
      }),
    ).toEqual({
      title: '',
      agendaId: null,
    });
  });

  it('guards active or busy recording sessions from being overwritten by one-tap prefill', () => {
    // Normal idle start -> applies prefill.
    expect(
      resolveRecordPrefillDraft({
        hasActiveRecording: false,
        isRecorderBusy: false,
        currentTitle: '',
        currentAgendaId: null,
        prefill: { title: 'Họp sản phẩm', agendaId: AGENDA_1 },
      }),
    ).toEqual({
      applied: true,
      title: 'Họp sản phẩm',
      agendaId: AGENDA_1,
    });

    // Active recording in activeRecordingStore -> refuses overwrite completely.
    expect(
      resolveRecordPrefillDraft({
        hasActiveRecording: true,
        isRecorderBusy: false,
        currentTitle: 'Cuộc họp đang ghi',
        currentAgendaId: AGENDA_2,
        prefill: { title: 'Cuộc họp mới bị bấm nhầm', agendaId: AGENDA_1 },
      }),
    ).toEqual({
      applied: false,
      title: 'Cuộc họp đang ghi',
      agendaId: AGENDA_2,
    });

    // Recorder currently starting/recording/paused/stopping -> refuses overwrite.
    expect(
      resolveRecordPrefillDraft({
        hasActiveRecording: false,
        isRecorderBusy: true,
        currentTitle: 'Đang chuẩn bị dừng',
        currentAgendaId: null,
        prefill: { title: 'Ghi đè', agendaId: AGENDA_1 },
      }),
    ).toEqual({
      applied: false,
      title: 'Đang chuẩn bị dừng',
      agendaId: null,
    });

    // User already typed a custom title or selected an agenda -> refuses overwrite even with empty prefill title.
    expect(
      resolveRecordPrefillDraft({
        hasActiveRecording: false,
        isRecorderBusy: false,
        currentTitle: 'Cuộc họp tự đặt tên',
        currentAgendaId: null,
        prefill: { title: '', agendaId: AGENDA_1 },
      }),
    ).toEqual({
      applied: false,
      title: 'Cuộc họp tự đặt tên',
      agendaId: null,
    });
  });

  it('preserves agendaId in active/held stores, queue persistence, and links meeting via meetings.agenda.link on upload (AI off)', async () => {
    clearCaptureConfigCache();
    const activeStore = createActiveRecordingStore();
    const heldStore = createHeldRecordingStore();

    activeStore.set({
      serverUrl: SERVER,
      orgId: SCOPE.orgId,
      orgSlug: ORG_A,
      userId: USER_1,
      title: 'Họp khách hàng A',
      language: 'vi',
      visibility: 'attendees',
      consentMethod: 'told_at_start',
      consentPolicy: 'standard',
      agendaId: AGENDA_1,
      pendingNotes: [],
    });
    expect(activeStore.get()?.agendaId).toBe(AGENDA_1);

    heldStore.set({
      meta: activeStore.get()!,
      asset: {
        uri: 'file:///var/mobile/held-agenda.m4a',
        filename: 'held-agenda.m4a',
        mimeType: 'audio/mp4',
        sizeBytes: AUDIO_BYTES.byteLength,
        durationMs: 30_000,
      },
      reason: 'queue_full',
    });
    expect(heldStore.get()?.meta.agendaId).toBe(AGENDA_1);

    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    const createdPayloads: unknown[] = [];
    const linkedCalls: unknown[] = [];

    const { fn: fetchFn } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: false })],
      [`${SERVER}/api/meetings/${MEETING_1}/media`]: [jsonResponse(200, { fileId: FILE_1 })],
    });

    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async (payload: unknown) => {
              createdPayloads.push(payload);
              return { meetingId: MEETING_1 };
            },
            agenda: {
              link: async (payload: unknown) => {
                linkedCalls.push(payload);
                return payload;
              },
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/agenda-1.m4a': AUDIO_BYTES }),
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_765_000_000_000,
    });

    const enq = await controller.enqueue(
      SCOPE,
      {
        title: 'Họp khách hàng A',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
        agendaId: AGENDA_1.toUpperCase(),
        asset: {
          uri: 'file:///var/mobile/agenda-1.m4a',
          filename: 'agenda-1.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: AUDIO_BYTES.byteLength,
          durationMs: 30_000,
        },
      },
      { isOffline: true },
    );
    expect(enq.ok).toBe(true);
    if (enq.ok) {
      expect(enq.item.agendaId).toBe(AGENDA_1);
    }

    // Reload from persisted secure store to confirm agendaId round-trips safely.
    const reloaded = await store.load(SCOPE);
    expect(reloaded[0]?.agendaId).toBe(AGENDA_1);

    const drainRes = await controller.drain(SCOPE);
    expect(drainRes.uploadedCount).toBe(1);
    expect(drainRes.items[0]?.status).toBe('uploaded');
    expect(drainRes.items[0]?.serverMeetingId).toBe(MEETING_1);
    // Once linked, agendaId is cleared from the queue item.
    expect(drainRes.items[0]?.agendaId).toBeUndefined();

    // meetings.create strictly matches zMeetingCreate (no unrecognized top-level agendaId key).
    expect(createdPayloads).toHaveLength(1);
    expect(createdPayloads[0]).toMatchObject({
      title: 'Họp khách hàng A',
      language: 'vi',
      visibility: 'attendees',
      consentMethod: 'told_at_start',
      consentNoticeVersion: CONSENT_NOTICE_VERSION,
    });
    expect(createdPayloads[0]).not.toHaveProperty('agendaId');
    expect(linkedCalls).toEqual([{ agendaId: AGENDA_1, meetingId: MEETING_1 }]);
  });

  it('does not block audio upload when agenda.link hits permanent conflict, and preserves agendaId on MEETING_NOT_FOUND retry', async () => {
    clearCaptureConfigCache();
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);

    // Case 1: agenda.link throws AGENDA_EVENT_LINKED (409) -> clears agendaId, audio still uploads!
    const { fn: fetchFn1 } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: false })],
      [`${SERVER}/api/meetings/${MEETING_1}/media`]: [jsonResponse(200, { fileId: FILE_1 })],
    });
    const controller1 = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => ({ meetingId: MEETING_1 }),
            agenda: {
              link: async () => {
                throw Object.assign(new Error('already linked'), {
                  code: 'AGENDA_EVENT_LINKED',
                  status: 409,
                });
              },
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/agenda-conflict.m4a': AUDIO_BYTES }),
      fetchFn: fetchFn1,
      getAccessToken: async () => 'token-valid',
      now: () => 1_765_000_000_000,
    });

    await controller1.enqueue(
      SCOPE,
      {
        title: 'Họp xung đột lịch',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
        agendaId: AGENDA_1,
        asset: {
          uri: 'file:///var/mobile/agenda-conflict.m4a',
          filename: 'agenda-conflict.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: AUDIO_BYTES.byteLength,
          durationMs: 20_000,
        },
      },
      { isOffline: true },
    );

    const drain1 = await controller1.drain(SCOPE);
    expect(drain1.uploadedCount).toBe(1);
    expect(drain1.items[0]?.status).toBe('uploaded');
    expect(drain1.items[0]?.agendaId).toBeUndefined();
    expect(drain1.items[0]?.agendaLinkFailed).toBe(true);

    // Case 2: existing serverMeetingId deleted on server (MEETING_NOT_FOUND during media upload) -> never links agenda prematurely, preserves agendaId for retry.
    clearCaptureConfigCache();
    const kv2 = memoryStore();
    const store2 = createMeetingRecordingQueueStore(kv2);
    const linkedOnRetry: unknown[] = [];
    const { fn: fetchFn2 } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: false })],
      [`${SERVER}/api/meetings/${MEETING_1}/media`]: [
        jsonResponse(404, { code: 'MEETING_NOT_FOUND', message: 'Meeting gone' }),
        jsonResponse(200, { fileId: FILE_1 }),
      ],
    });
    const controller2 = createMeetingRecordingController({
      store: store2,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => ({ meetingId: MEETING_1 }),
            agenda: {
              link: async (payload: unknown) => {
                linkedOnRetry.push(payload);
                return payload;
              },
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/agenda-retry.m4a': AUDIO_BYTES }),
      fetchFn: fetchFn2,
      getAccessToken: async () => 'token-valid',
      now: () => 1_765_000_000_000,
    });

    await controller2.enqueue(
      SCOPE,
      {
        title: 'Họp thử lại',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
        agendaId: AGENDA_2,
        asset: {
          uri: 'file:///var/mobile/agenda-retry.m4a',
          filename: 'agenda-retry.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: AUDIO_BYTES.byteLength,
          durationMs: 25_000,
        },
      },
      { isOffline: true },
    );
    // Simulate pre-existing serverMeetingId that was deleted on server before media upload.
    await store2.update(SCOPE, (cur) => ({
      items: cur.map((i) => ({ ...i, serverMeetingId: MEETING_1 })),
      write: true,
      result: undefined,
    }));

    const firstFail = await controller2.drain(SCOPE);
    expect(linkedOnRetry).toHaveLength(0);
    expect(firstFail.items[0]?.status).toBe('failed');
    expect(firstFail.items[0]?.retryable).toBe(true);
    expect(firstFail.items[0]?.agendaId).toBe(AGENDA_2);

    const retried = await controller2.retryItem(SCOPE, firstFail.items[0]!.id, { isOffline: true });
    expect(retried[0]?.status).toBe('queued');
    expect(retried[0]?.serverMeetingId).toBeNull();
    expect(retried[0]?.serverFileId).toBeNull();
    const afterRetry = await controller2.drain(SCOPE, { force: true });
    expect(afterRetry.items[0]?.status).toBe('uploaded');
    expect(afterRetry.items[0]?.agendaId).toBeUndefined();
    expect(linkedOnRetry).toEqual([{ agendaId: AGENDA_2, meetingId: MEETING_1 }]);
  });

  it('links agenda for pre-existing serverMeetingId, halts drain on link auth/MFA/module-disabled, clears AGENDA_NOT_FOUND, and strips stale agendaId on upload', async () => {
    clearCaptureConfigCache();

    // (a) Pre-existing serverMeetingId with empty pendingNotes skips meetings.create and links agendaId.
    const kvA = memoryStore();
    const storeA = createMeetingRecordingQueueStore(kvA);
    let createCallsA = 0;
    const linkCallsA: unknown[] = [];
    const { fn: fetchFnA } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: false })],
      [`${SERVER}/api/meetings/${MEETING_1}/media`]: [jsonResponse(200, { fileId: FILE_1 })],
    });
    const controllerA = createMeetingRecordingController({
      store: storeA,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => {
              createCallsA += 1;
              return { meetingId: MEETING_1 };
            },
            agenda: {
              link: async (payload: unknown) => {
                linkCallsA.push(payload);
                return payload;
              },
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/existing-meeting.m4a': AUDIO_BYTES }),
      fetchFn: fetchFnA,
      getAccessToken: async () => 'token-valid',
      now: () => 1_765_000_000_000,
    });

    await controllerA.enqueue(
      SCOPE,
      {
        title: 'Họp đã có meetingId',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
        agendaId: AGENDA_1,
        asset: {
          uri: 'file:///var/mobile/existing-meeting.m4a',
          filename: 'existing-meeting.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: AUDIO_BYTES.byteLength,
          durationMs: 15_000,
        },
      },
      { isOffline: true },
    );
    await storeA.update(SCOPE, (cur) => ({
      items: cur.map((i) => ({ ...i, serverMeetingId: MEETING_1, pendingNotes: undefined })),
      write: true,
      result: undefined,
    }));

    const drainA = await controllerA.drain(SCOPE);
    expect(drainA.uploadedCount).toBe(1);
    expect(createCallsA).toBe(0);
    expect(linkCallsA).toEqual([{ agendaId: AGENDA_1, meetingId: MEETING_1 }]);
    expect(drainA.items[0]?.status).toBe('uploaded');
    expect(drainA.items[0]?.agendaId).toBeUndefined();

    // (b) agenda.link 401 UNAUTHORIZED halts drain AFTER audio upload and preserves serverFileId + agendaId cleanly.
    clearCaptureConfigCache();
    const kvB = memoryStore();
    const storeB = createMeetingRecordingQueueStore(kvB);
    let authKernelNotified = 0;
    const { fn: fetchFnB } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: false })],
      [`${SERVER}/api/meetings/${MEETING_1}/media`]: [jsonResponse(200, { fileId: FILE_1 })],
    });
    const controllerB = createMeetingRecordingController({
      store: storeB,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => ({ meetingId: MEETING_1 }),
            agenda: {
              link: async () => {
                throw Object.assign(new Error('Unauthorized'), { code: 'UNAUTHORIZED', status: 401 });
              },
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/link-auth.m4a': AUDIO_BYTES }),
      fetchFn: fetchFnB,
      getAccessToken: async () => 'token-valid',
      onKernelError: () => {
        authKernelNotified += 1;
      },
      now: () => 1_765_000_000_000,
    });
    await controllerB.enqueue(
      SCOPE,
      {
        title: 'Họp lỗi auth link',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
        agendaId: AGENDA_2,
        asset: {
          uri: 'file:///var/mobile/link-auth.m4a',
          filename: 'link-auth.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: AUDIO_BYTES.byteLength,
          durationMs: 12_000,
        },
      },
      { isOffline: true },
    );
    const drainB = await controllerB.drain(SCOPE);
    expect(drainB.stoppedReason).toBe('auth');
    expect(authKernelNotified).toBe(1);
    expect(drainB.items[0]?.status).toBe('queued');
    expect(drainB.items[0]?.serverFileId).toBe(FILE_1);
    expect(drainB.items[0]?.agendaId).toBe(AGENDA_2);

    // (c) AGENDA_NOT_FOUND clears agendaId and still uploads audio cleanly.
    clearCaptureConfigCache();
    const kvC = memoryStore();
    const storeC = createMeetingRecordingQueueStore(kvC);
    const { fn: fetchFnC } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: false })],
      [`${SERVER}/api/meetings/${MEETING_1}/media`]: [jsonResponse(200, { fileId: FILE_1 })],
    });
    const controllerC = createMeetingRecordingController({
      store: storeC,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => ({ meetingId: MEETING_1 }),
            agenda: {
              link: async () => {
                throw Object.assign(new Error('Agenda gone'), { code: 'AGENDA_NOT_FOUND', status: 404 });
              },
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/link-missing.m4a': AUDIO_BYTES }),
      fetchFn: fetchFnC,
      getAccessToken: async () => 'token-valid',
      now: () => 1_765_000_000_000,
    });
    await controllerC.enqueue(
      SCOPE,
      {
        title: 'Họp lịch đã xóa',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
        agendaId: AGENDA_3,
        asset: {
          uri: 'file:///var/mobile/link-missing.m4a',
          filename: 'link-missing.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: AUDIO_BYTES.byteLength,
          durationMs: 12_000,
        },
      },
      { isOffline: true },
    );
    const drainC = await controllerC.drain(SCOPE);
    expect(drainC.uploadedCount).toBe(1);
    expect(drainC.items[0]?.status).toBe('uploaded');
    expect(drainC.items[0]?.agendaId).toBeUndefined();

    // (d) Transient 503 on agenda.link after audio upload preserves serverMeetingId, serverFileId, and agendaId; retry skips BOTH meetings.create and /media upload and links agendaId cleanly.
    clearCaptureConfigCache();
    const kvD = memoryStore();
    const storeD = createMeetingRecordingQueueStore(kvD);
    let linkAttemptD = 0;
    const linkCallsD: unknown[] = [];
    let createCallsD = 0;
    const { fn: fetchFnD, calls: fetchCallsD } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: false })],
      [`${SERVER}/api/meetings/${MEETING_1}/media`]: [jsonResponse(200, { fileId: FILE_1 })],
    });
    const controllerD = createMeetingRecordingController({
      store: storeD,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => {
              createCallsD += 1;
              return { meetingId: MEETING_1 };
            },
            agenda: {
              link: async (payload: unknown) => {
                linkAttemptD += 1;
                if (linkAttemptD === 1) {
                  throw Object.assign(new Error('Service unavailable'), { code: 'SERVICE_UNAVAILABLE', status: 503 });
                }
                linkCallsD.push(payload);
                return payload;
              },
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/link-transient.m4a': AUDIO_BYTES }),
      fetchFn: fetchFnD,
      getAccessToken: async () => 'token-valid',
      now: () => 1_765_000_000_000,
    });
    await controllerD.enqueue(
      SCOPE,
      {
        title: 'Họp link lỗi tạm thời',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
        agendaId: AGENDA_1,
        asset: {
          uri: 'file:///var/mobile/link-transient.m4a',
          filename: 'link-transient.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: AUDIO_BYTES.byteLength,
          durationMs: 12_000,
        },
      },
      { isOffline: true },
    );

    const failTransientLink = await controllerD.drain(SCOPE);
    expect(failTransientLink.items[0]?.status).toBe('queued');
    expect(failTransientLink.items[0]?.serverMeetingId).toBe(MEETING_1);
    expect(failTransientLink.items[0]?.serverFileId).toBe(FILE_1);
    expect(failTransientLink.items[0]?.agendaId).toBe(AGENDA_1);

    const finishRetry = await controllerD.drain(SCOPE, { force: true });
    expect(createCallsD).toBe(1);
    expect(fetchCallsD.filter((c) => c.url.endsWith('/media'))).toHaveLength(1);
    expect(linkCallsD).toEqual([{ agendaId: AGENDA_1, meetingId: MEETING_1 }]);
    expect(finishRetry.uploadedCount).toBe(1);
    expect(finishRetry.items[0]?.status).toBe('uploaded');
    expect(finishRetry.items[0]?.agendaId).toBeUndefined();
    expect(finishRetry.items[0]?.agendaLinkFailed).toBeUndefined();

    // (e) Audio upload hits transient 503 BEFORE agenda.link -> calendar event is NEVER prematurely linked; retry completes media upload, links agendaId once, and clears agendaId on uploaded.
    clearCaptureConfigCache();
    const kvE = memoryStore();
    const storeE = createMeetingRecordingQueueStore(kvE);
    const linkCallsE: unknown[] = [];
    const { fn: fetchFnE } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: false })],
      [`${SERVER}/api/meetings/${MEETING_1}/media`]: [
        jsonResponse(503, { message: 'Temporary upload error' }),
        jsonResponse(200, { fileId: FILE_1 }),
      ],
    });
    const controllerE = createMeetingRecordingController({
      store: storeE,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => ({ meetingId: MEETING_1 }),
            agenda: {
              link: async (payload: unknown) => {
                linkCallsE.push(payload);
                return payload;
              },
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/linked-media-retry.m4a': AUDIO_BYTES }),
      fetchFn: fetchFnE,
      getAccessToken: async () => 'token-valid',
      now: () => 1_765_000_000_000,
    });
    await controllerE.enqueue(
      SCOPE,
      {
        title: 'Họp chờ tải audio trước khi gắn lịch',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
        agendaId: AGENDA_2,
        asset: {
          uri: 'file:///var/mobile/linked-media-retry.m4a',
          filename: 'linked-media-retry.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: AUDIO_BYTES.byteLength,
          durationMs: 12_000,
        },
      },
      { isOffline: true },
    );

    const mediaFailFirst = await controllerE.drain(SCOPE);
    expect(linkCallsE).toHaveLength(0);
    expect(mediaFailFirst.items[0]?.status).toBe('queued');
    expect(mediaFailFirst.items[0]?.serverFileId).toBeNull();
    expect(mediaFailFirst.items[0]?.agendaId).toBe(AGENDA_2);

    const finishMediaRetry = await controllerE.drain(SCOPE, { force: true });
    expect(linkCallsE).toEqual([{ agendaId: AGENDA_2, meetingId: MEETING_1 }]);
    expect(finishMediaRetry.uploadedCount).toBe(1);
    expect(finishMediaRetry.items[0]?.status).toBe('uploaded');
    expect(finishMediaRetry.items[0]?.serverFileId).toBe(FILE_1);
    expect(finishMediaRetry.items[0]?.agendaId).toBeUndefined();
  });
});

describe('Mobile Meetings Slice 3j React Query cleanup, component wiring, accessibility, and i18n', () => {
  it('evicts meetings.agenda cache on revocation and meeting not-found without leaking across tenants', () => {
    const qc = new QueryClient();
    const agendaAKey = ['meetings', 'agenda', SERVER, ORG_A, USER_1] as const;
    const agendaBKey = ['meetings', 'agenda', SERVER, ORG_B, USER_1] as const;
    const agendaOtherServerKey = ['meetings', 'agenda', OTHER_SERVER, ORG_A, USER_1] as const;
    const listAKey = ['meetings', 'list', SERVER, ORG_A, USER_1, ''] as const;

    qc.setQueryData(agendaAKey, { enabled: true, events: [makeAgendaEvent()] });
    qc.setQueryData(agendaBKey, { enabled: true, events: [makeAgendaEvent()] });
    qc.setQueryData(agendaOtherServerKey, { enabled: true, events: [makeAgendaEvent()] });
    qc.setQueryData(listAKey, []);

    evictNotFoundMeetingQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      meetingId: MEETING_1,
      preserveQueryKey: listAKey,
    });
    expect(qc.getQueryData(agendaAKey)).toBeUndefined();
    expect(qc.getQueryData(agendaBKey)).toBeDefined();
    expect(qc.getQueryData(agendaOtherServerKey)).toBeDefined();
    expect(qc.getQueryData(listAKey)).toBeDefined();

    qc.setQueryData(agendaAKey, { enabled: true, events: [makeAgendaEvent()] });
    clearRevokedMeetingsQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      preserveQueryKey: listAKey,
    });
    expect(qc.getQueryData(agendaAKey)).toBeUndefined();
    expect(qc.getQueryData(agendaBKey)).toBeDefined();
    expect(qc.getQueryData(agendaOtherServerKey)).toBeDefined();
  });

  it('enforces staleTime/no-polling, lock/org cleanup, active-recording guard, viewer gating, and VoiceOver separation', () => {
    const mobileRoot = join(import.meta.dirname, '..');
    const meetingsDir = join(mobileRoot, 'src', 'screens', 'meetings');
    const cardSource = readFileSync(join(meetingsDir, 'UpcomingMeetingsCard.tsx'), 'utf8');
    const listSource = readFileSync(join(meetingsDir, 'MeetingsListScreen.tsx'), 'utf8');
    const recordSource = readFileSync(join(meetingsDir, 'RecordMeetingScreen.tsx'), 'utf8');

    // UpcomingMeetingsCard: >= 48px touch targets, separate Pressables, viewer gating, active guard.
    expect(cardSource).toContain('resolveUpcomingMeetingsCardState');
    expect(cardSource).toContain('cardState.visibleEvents.length === 0');
    expect(cardSource).toContain('minHeight: 48');
    expect(cardSource).toContain('<PrimaryButton');
    expect(cardSource).toContain('<SecondaryButton');
    expect(cardSource).toContain("role !== 'viewer'");
    expect(cardSource).toContain('disabled={isRecordingActive}');
    expect(cardSource).toContain('onOpenMeeting(recordedMeetingId)');
    expect(cardSource).not.toContain('accessible={true}');
    expect(cardSource).not.toContain('@ludy/kernel-contract');
    expect(cardSource).not.toMatch(/\bconsole\.(?:log|warn|error|info|debug)\b/);
    expect(cardSource).not.toMatch(/\b(?:Hỏi|Ask)\s+(?:Ly|Uy|Dy|My|Ty|Vy)\b/u);

    // MeetingsListScreen: staleTime: 60_000, refetchOnWindowFocus: false, retry: false, zero polling, cleanup.
    expect(listSource).toContain("['meetings', 'agenda', serverUrl, orgSlug, userId ?? '']");
    expect(listSource).toContain('loadUpcomingAgenda');
    expect(listSource).toContain('{ role }');
    expect(listSource).toContain('filterActiveUpcomingAgendaEvents');
    expect(listSource).toContain('staleTime: 60_000');
    expect(listSource).toContain('refetchOnWindowFocus: false');
    expect(listSource).toContain('retry: false');
    expect(listSource).not.toContain('refetchInterval');
    expect(listSource).toContain('qc.removeQueries({ queryKey: upcomingAgendaQueryKey, exact: true })');
    expect(listSource).toContain('if (activeRecordingStore.get() !== null) return;');
    expect(listSource).toContain("if (role === 'viewer' || isReadOnly || isBlocked) return;");
    expect(listSource).toContain('upcomingAgendaQuery.isSuccess');
    expect(listSource).toContain('upcomingAgendaQuery.data.enabled');
    expect(listSource).toContain('upcomingAgendaQuery.data.events.length > 0');
    expect(listSource).toContain("qc.invalidateQueries({ queryKey: ['meetings', 'agenda', serverUrl, orgSlug, userId ?? ''] })");
    expect(listSource).toContain('nextUpcomingExpiryDelayMs(upcomingEventsForExpiry, Date.now())');
    expect(listSource).toContain('agendaClockMs');

    // RecordMeetingScreen: prefill uses resolveRecordPrefillDraft, consumedPrefillRef + titleDirtyRef guards, hides unlink when active, and propagates agendaId cleanly.
    expect(recordSource).toContain('resolveRecordPrefillDraft');
    expect(recordSource).toContain('resetFormAfterSave');
    expect(recordSource).toContain('titleRef.current');
    expect(recordSource).toContain('titleDirtyRef');
    expect(recordSource).toContain('pendingAgendaIdRef.current');
    expect(recordSource).toContain('consumedPrefillRef');
    expect(recordSource).toContain('activeMetaHere === null && busyAction === null');
    expect(recordSource).toContain('item.agendaLinkFailed');
    expect(recordSource).toContain('agendaId: pendingAgendaId');
    expect(recordSource).toContain('agendaId: meta.agendaId ?? null');
    expect(recordSource).not.toContain('accessible={true}');
    expect(recordSource).not.toMatch(/\b(?:Hỏi|Ask)\s+(?:Ly|Uy|Dy|My|Ty|Vy)\b/u);
  });

  it('maintains complete vi/en i18n parity with <= 140 chars, zero em/en dashes, and zero SQL-like strings', () => {
    const newKeys = [
      'meetings.record.linkedAgendaBanner',
      'meetings.record.unlinkAgendaButton',
      'meetings.record.agendaLinkSkipped',
      'meetings.upcoming.heading',
      'meetings.upcoming.count',
      'meetings.upcoming.untitled',
      'meetings.upcoming.invitees',
      'meetings.upcoming.recordedOpenLabel',
      'meetings.upcoming.openMeetingA11y',
      'meetings.upcoming.uploadingBadge',
      'meetings.upcoming.recordButton',
      'meetings.upcoming.recordA11y',
      'meetings.upcoming.recordingActiveHint',
      'meetings.upcoming.showMore',
      'meetings.upcoming.showLess',
    ] as const;

    const sqlDmlPattern = /\b(?:INSERT\s+INTO|DELETE\s+FROM|MERGE\s+INTO|TRUNCATE\s+TABLE)\b/i;

    for (const locale of ['vi', 'en'] as const) {
      for (const key of newKeys) {
        const value = MESSAGES[locale][key];
        expect(value, `${locale}.${key}`).toBeTypeOf('string');
        expect(value.trim().length, `${locale}.${key}`).toBeGreaterThan(0);
        expect(value.length, `${locale}.${key}`).toBeLessThanOrEqual(140);
        expect(value, `${locale}.${key}`).not.toMatch(/[—–]/);
        expect(value, `${locale}.${key}`).not.toMatch(sqlDmlPattern);
      }
    }
  });
});
