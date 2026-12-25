// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the session-only FIFO live-note retry queue (#12817):
// sequential delivery, chrome.storage.session-only persistence, 50-item cap, network/429/5xx backoff retries,
// terminal 409 MEETING_CAPTURE_ENDED & 422 NOTES_TOO_LONG handling, bounded pre-stop flush (~4s), and wipe on lifecycle changes.
import { describe, expect, it, vi } from 'vitest';
import { LudyError, type NotesAppendInput, type NotesAppended } from '../src/api.ts';
import {
  classifyLiveNoteSendError,
  createLiveNoteQueue,
  LIVE_NOTE_QUEUE_MAX,
  LIVE_NOTE_QUEUE_SESSION_KEY,
  readPersistedLiveNoteQueue,
  type PersistedLiveNoteQueue,
} from '../src/live-note-queue.ts';
import type { SessionStorageLike } from '../src/live-notes-session.ts';
import type { RecordingScope } from '../src/messages.ts';

const MEETING_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_MEETING_ID = '22222222-2222-4222-8222-222222222222';
const SCOPE: Required<RecordingScope> = {
  orgId: 'org-1',
  address: 'https://api.ludy.vn',
  tokenId: 'tok-1',
};

function makeSessionArea(initial: Record<string, unknown> = {}): SessionStorageLike & {
  data: Record<string, unknown>;
  setCalls: number;
  removeCalls: number;
} {
  const data: Record<string, unknown> = { ...initial };
  const area = {
    data,
    setCalls: 0,
    removeCalls: 0,
    async get(key: string) {
      return key in data ? { [key]: structuredClone(data[key]) } : {};
    },
    async set(items: Record<string, unknown>) {
      area.setCalls += 1;
      for (const [k, v] of Object.entries(items)) {
        data[k] = structuredClone(v);
      }
    },
    async remove(key: string) {
      area.removeCalls += 1;
      delete data[key];
    },
  };
  return area;
}

describe('live-note-queue error classification (#12817)', () => {
  it('classifies network, 429, and 5xx as retryable while 409 MEETING_CAPTURE_ENDED and 422 NOTES_TOO_LONG are terminal', () => {
    expect(classifyLiveNoteSendError(new TypeError('Failed to fetch'))).toEqual({ kind: 'retryable' });
    expect(classifyLiveNoteSendError(new LudyError('RATE_LIMITED', 429, 'Slow down', undefined, 1_500))).toEqual({
      kind: 'retryable',
      retryAfterMs: 1_500,
    });
    expect(classifyLiveNoteSendError(new LudyError('UNAVAILABLE', 503, 'Busy'))).toEqual({ kind: 'retryable' });
    expect(classifyLiveNoteSendError(new LudyError('INTERNAL', 500, 'Boom'))).toEqual({ kind: 'retryable' });
    expect(classifyLiveNoteSendError(new LudyError('MEETING_CAPTURE_ENDED', 409, 'Ended'))).toEqual({
      kind: 'terminal_meeting_ended',
      code: 'MEETING_CAPTURE_ENDED',
    });
    expect(classifyLiveNoteSendError(new LudyError('NOTES_TOO_LONG', 422, 'Too long'))).toEqual({
      kind: 'terminal_item',
      code: 'NOTES_TOO_LONG',
    });
    expect(classifyLiveNoteSendError(new LudyError('UNAUTHORIZED', 401, 'Expired'))).toEqual({
      kind: 'terminal_auth',
      code: 'FAILED',
    });
  });
});

describe('live-note-queue FIFO retry, cap, flush, and session persistence (#12817)', () => {
  it('delivers notes sequentially in FIFO order, persists ONLY in chrome.storage.session, and retries network/429/5xx with backoff', async () => {
    vi.useFakeTimers();
    try {
      const session = makeSessionArea();
      const sent: NotesAppendInput[] = [];
      const deliveredTexts: string[] = [];
      let attempt = 0;

      const queue = createLiveNoteQueue({
        getSessionArea: () => session,
        retryDelaysMs: [200, 400, 800],
        sendNote: async (_scope, input): Promise<NotesAppended> => {
          attempt += 1;
          sent.push(input);
          if (attempt === 1) throw new TypeError('offline');
          if (attempt === 2) throw new LudyError('RATE_LIMITED', 429, 'Busy', undefined, 300);
          if (attempt === 3) throw new LudyError('UNAVAILABLE', 503, 'Temp');
          return { meetingId: input.meetingId, saved: true, updatedAt: '2026-12-25T08:00:00.000Z' };
        },
        onDelivered: (event) => {
          deliveredTexts.push(event.item.text ?? '★');
        },
      });

      // 1st note hits network failure -> queued in chrome.storage.session.
      const first = await queue.enqueue({
        meetingId: MEETING_ID,
        scope: SCOPE,
        elapsedSeconds: 10,
        text: '[Quyết định] Chốt gói năm',
        isBookmark: false,
      });
      expect(first).toMatchObject({ ok: true, status: 'queued', pendingCount: 1 });
      const persistedAfterFirst = readPersistedLiveNoteQueue(session.data[LIVE_NOTE_QUEUE_SESSION_KEY]);
      expect(persistedAfterFirst?.items).toHaveLength(1);

      // 2nd note enqueued while 1st is awaiting backoff -> appended at tail (FIFO).
      const second = await queue.enqueue({
        meetingId: MEETING_ID,
        scope: SCOPE,
        elapsedSeconds: 20,
        text: '[Rủi ro] Thiếu nhân sự',
        isBookmark: false,
      });
      expect(second).toMatchObject({ ok: true, status: 'queued', pendingCount: 2 });

      // Advance past 1st retry (200ms -> 429 with retryAfter 300ms), 2nd retry (400ms -> 503), and 3rd retry (800ms -> 200 OK for both).
      await vi.advanceTimersByTimeAsync(2_500);

      expect(deliveredTexts).toEqual(['[Quyết định] Chốt gói năm', '[Rủi ro] Thiếu nhân sự']);
      expect(sent.at(-2)?.text).toBe('[Quyết định] Chốt gói năm');
      expect(sent.at(-1)?.text).toBe('[Rủi ro] Thiếu nhân sự');
      expect(await queue.peekPendingCount(MEETING_ID)).toBe(0);
      expect(session.data[LIVE_NOTE_QUEUE_SESSION_KEY]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps queued items at 50 and rejects the 51st with QUEUE_FULL without dropping earlier notes', async () => {
    vi.useFakeTimers();
    try {
      const session = makeSessionArea();
      const queue = createLiveNoteQueue({
        getSessionArea: () => session,
        retryDelaysMs: [10_000],
        sendNote: async () => {
          throw new TypeError('offline');
        },
      });

      for (let i = 0; i < LIVE_NOTE_QUEUE_MAX; i += 1) {
        const res = await queue.enqueue({
          meetingId: MEETING_ID,
          scope: SCOPE,
          elapsedSeconds: i,
          text: `[Câu hỏi] Item ${i}`,
          isBookmark: false,
        });
        expect(res).toMatchObject({ ok: true, status: 'queued', pendingCount: i + 1 });
      }

      const overflow = await queue.enqueue({
        meetingId: MEETING_ID,
        scope: SCOPE,
        elapsedSeconds: 99,
        text: '[Câu hỏi] Overflow',
        isBookmark: false,
      });
      expect(overflow).toEqual({ ok: false, code: 'QUEUE_FULL', pendingCount: LIVE_NOTE_QUEUE_MAX });
      const stored = readPersistedLiveNoteQueue(session.data[LIVE_NOTE_QUEUE_SESSION_KEY]);
      expect(stored?.items).toHaveLength(LIVE_NOTE_QUEUE_MAX);
      expect(stored?.items[0]?.text).toBe('[Câu hỏi] Item 0');
      expect(stored?.items.at(-1)?.text).toBe(`[Câu hỏi] Item ${LIVE_NOTE_QUEUE_MAX - 1}`);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats 409 MEETING_CAPTURE_ENDED as terminal (wipes queue) and 422 NOTES_TOO_LONG as terminal (drops item without retrying)', async () => {
    const sessionEnded = makeSessionArea({
      [LIVE_NOTE_QUEUE_SESSION_KEY]: {
        meetingId: MEETING_ID,
        ...SCOPE,
        items: [
          {
            id: 'pre-1',
            elapsedSeconds: 5,
            text: '[Quyết định] A',
            isBookmark: false,
            enqueuedAt: '2026-12-25T08:00:00.000Z',
            attempts: 0,
          },
          {
            id: 'pre-2',
            elapsedSeconds: 10,
            text: '[Giá/Chốt] B',
            isBookmark: false,
            enqueuedAt: '2026-12-25T08:00:05.000Z',
            attempts: 0,
          },
        ],
      } satisfies PersistedLiveNoteQueue,
    });
    let endedAttempts = 0;
    const endedQueue = createLiveNoteQueue({
      getSessionArea: () => sessionEnded,
      sendNote: async () => {
        endedAttempts += 1;
        throw new LudyError('MEETING_CAPTURE_ENDED', 409, 'Ended');
      },
    });
    const flushEnded = await endedQueue.flushBeforeStop(MEETING_ID, { timeoutMs: 2_000 });
    expect(flushEnded).toEqual({ flushed: 0, remaining: 0, timedOut: false });
    expect(endedAttempts).toBe(1);
    expect(sessionEnded.data[LIVE_NOTE_QUEUE_SESSION_KEY]).toBeUndefined();

    // 422 NOTES_TOO_LONG drops only the offending item and never retries it.
    const sessionTooLong = makeSessionArea();
    let tooLongAttempts = 0;
    const tooLongQueue = createLiveNoteQueue({
      getSessionArea: () => sessionTooLong,
      sendNote: async () => {
        tooLongAttempts += 1;
        throw new LudyError('NOTES_TOO_LONG', 422, 'Max length');
      },
    });
    const tooLongRes = await tooLongQueue.enqueue({
      meetingId: MEETING_ID,
      scope: SCOPE,
      elapsedSeconds: 12,
      text: '[Việc cần làm] Quá dài',
      isBookmark: false,
    });
    expect(tooLongRes).toEqual({ ok: false, code: 'NOTES_TOO_LONG', pendingCount: 0 });
    expect(tooLongAttempts).toBe(1);
    expect(sessionTooLong.data[LIVE_NOTE_QUEUE_SESSION_KEY]).toBeUndefined();
  });

  it('flushes queued items before stop within a bounded timeout and stops cleanly when offline', async () => {
    vi.useFakeTimers();
    try {
      // Case 1: server recovers right before stop -> flushBeforeStop drains everything in order.
      const sessionRecover = makeSessionArea();
      let offline = true;
      const delivered: string[] = [];
      const queueRecover = createLiveNoteQueue({
        getSessionArea: () => sessionRecover,
        retryDelaysMs: [30_000],
        sendNote: async (_scope, input) => {
          if (offline) throw new TypeError('offline');
          return { meetingId: input.meetingId, saved: true, updatedAt: '2026-12-25T08:05:00.000Z' };
        },
        onDelivered: (ev) => {
          delivered.push(ev.item.text ?? '★');
        },
      });
      await queueRecover.enqueue({
        meetingId: MEETING_ID,
        scope: SCOPE,
        elapsedSeconds: 30,
        text: '[Quyết định] Chốt',
        isBookmark: false,
      });
      await queueRecover.enqueue({
        meetingId: MEETING_ID,
        scope: SCOPE,
        elapsedSeconds: 45,
        text: '[Rủi ro] Trễ lịch',
        isBookmark: false,
      });
      expect(await queueRecover.peekPendingCount(MEETING_ID)).toBe(2);

      offline = false;
      const flushResult = await queueRecover.flushBeforeStop(MEETING_ID, { timeoutMs: 4_000 });
      expect(flushResult).toEqual({ flushed: 2, remaining: 0, timedOut: false });
      expect(delivered).toEqual(['[Quyết định] Chốt', '[Rủi ro] Trễ lịch']);

      // Case 2: server hangs -> flushBeforeStop respects ~4s timeout and does not hang Stop.
      const sessionHung = makeSessionArea();
      const queueHung = createLiveNoteQueue({
        getSessionArea: () => sessionHung,
        retryDelaysMs: [30_000],
        sendNote: async (_scope, _input, options) => {
          if (!offline) {
            return new Promise<NotesAppended>((_resolve, reject) => {
              options?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
                once: true,
              });
            });
          }
          throw new TypeError('offline');
        },
      });
      offline = true;
      await queueHung.enqueue({
        meetingId: MEETING_ID,
        scope: SCOPE,
        elapsedSeconds: 50,
        text: '[Câu hỏi] Treo mạng',
        isBookmark: false,
      });
      offline = false;
      const hungFlushPromise = queueHung.flushBeforeStop(MEETING_ID, { timeoutMs: 1_500 });
      await vi.advanceTimersByTimeAsync(1_600);
      const hungResult = await hungFlushPromise;
      expect(hungResult.timedOut).toBe(true);
      expect(hungResult.remaining).toBe(1);

      // Wipe clears session storage immediately and cancels pending retries.
      await queueHung.wipe();
      expect(await queueHung.peekPendingCount(MEETING_ID)).toBe(0);
      expect(sessionHung.data[LIVE_NOTE_QUEUE_SESSION_KEY]).toBeUndefined();
      expect(await queueHung.peekPendingCount(OTHER_MEETING_ID)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
