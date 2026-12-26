// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Desktop live quick notes and [mm:ss] timestamp bookmarks (#8827):
// server API, in-memory sequential retry queue + stop flush, controller pill resizing, pill UI Enter/Esc/bookmark, and IPC sender guard.
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  createCaptureController,
  pillWindowBounds,
  pillWindowHeight,
  type CaptureDraft,
  type CaptureSessionInfo,
  type PillViewState,
} from '../src/capture/controller.ts';
import { createLiveNoteQueue } from '../src/capture/live-note-queue.ts';
import { createDiskRecordingStore } from '../src/capture/live-sender.ts';
import {
  PILL_NOTE_SAVE_LABEL,
  PILL_NOTE_SAVING_LABEL,
  bootPillUi,
  type PillNoteResponse,
  type PillViewPayload,
} from '../src/capture/ui/pill-ui.ts';
import type { FetchLike } from '../src/exchange.ts';
import { DesktopApiError, appendMeetingNote } from '../src/server-api.ts';
import { testBox } from './support/recording-box.ts';

const TOKEN = `crx_${'a'.repeat(43)}`;
const URL_BASE = 'https://api.ludy.example.vn';
const MEETING_ID = '11111111-1111-4111-8111-111111111111';

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function makeSession(): CaptureSessionInfo {
  return { ludyUrl: URL_BASE, token: TOKEN, orgId: 'org-1', userId: 'usr-1', uploads: 'direct', meetingsEnabled: true, agendaEnabled: false };
}

function makeDraft(): CaptureDraft {
  return {
    title: 'Họp chốt giá',
    consentMethod: 'in_call_chat',
    consentAgreed: true,
    noticeLanguage: 'vi',
    liveNotes: false,
    source: 'microphone',
  };
}

describe('desktop appendMeetingNote server API (#8827)', () => {
  it('posts to /api/rpc/meetings/notesAppend with bearer auth, redirect error, and validates minimal write-only response', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined; body: unknown }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url: String(url), init, body: JSON.parse(String(init?.body ?? '{}')) });
      return json(200, { json: { meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-14T16:30:00.000Z' } });
    };

    const bookmark = await appendMeetingNote(fetchImpl, URL_BASE, TOKEN, { meetingId: MEETING_ID, elapsedSeconds: 65.9 });
    expect(bookmark).toEqual({ meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-14T16:30:00.000Z' });
    expect(calls[0]?.url).toBe(`${URL_BASE}/api/rpc/meetings/notesAppend`);
    expect(calls[0]?.init?.redirect).toBe('error');
    expect(new Headers(calls[0]?.init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]?.body).toEqual({ json: { meetingId: MEETING_ID, elapsedSeconds: 65 } });

    await appendMeetingNote(fetchImpl, URL_BASE, TOKEN, { meetingId: MEETING_ID, elapsedSeconds: 120, text: 'Chốt giá 15tr' });
    expect(calls[1]?.body).toEqual({ json: { meetingId: MEETING_ID, elapsedSeconds: 120, text: 'Chốt giá 15tr' } });
  });

  it('throws DesktopApiError on non-2xx or malformed response', async () => {
    const fail409: FetchLike = async () => json(409, { json: { code: 'MEETING_CAPTURE_ENDED', message: 'Ended' } });
    await expect(appendMeetingNote(fail409, URL_BASE, TOKEN, { meetingId: MEETING_ID, elapsedSeconds: 10 })).rejects.toMatchObject({
      code: 'MEETING_CAPTURE_ENDED',
      status: 409,
    });

    const badBody: FetchLike = async () => json(200, { json: { meetingId: MEETING_ID, saved: false } });
    await expect(appendMeetingNote(badBody, URL_BASE, TOKEN, { meetingId: MEETING_ID, elapsedSeconds: 10 })).rejects.toMatchObject({
      code: 'BAD_RESPONSE',
      status: 502,
    });
  });
});

describe('in-memory live note retry queue (#8827)', () => {
  it('retries transient 429/503/network errors in order, defers persistent blips until flush, and clears cleanly', async () => {
    const delivered: Array<{ elapsedSeconds: number; text?: string }> = [];
    const errors: Array<{ code: string; status: number | null }> = [];
    let attempt = 0;

    const queue = createLiveNoteQueue({
      maxRetries: 2,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async (entry) => {
        attempt += 1;
        if (attempt === 1) throw new DesktopApiError('RATE_LIMITED', 429, 'Too fast');
        if (attempt === 2) throw new DesktopApiError('UNAVAILABLE', 503, 'Busy');
        if (entry.text === 'deferred-note' && attempt <= 6) {
          throw new TypeError('offline');
        }
        delivered.push({ elapsedSeconds: entry.elapsedSeconds, ...(entry.text ? { text: entry.text } : {}) });
        return { updatedAt: '2026-12-14T16:31:00.000Z' };
      },
      onError: (code, status) => errors.push({ code, status }),
    });

    const first = await queue.enqueue({ elapsedSeconds: 10, isBookmark: true });
    expect(first).toMatchObject({ ok: true, elapsedSeconds: 10, saved: true });
    expect(delivered).toEqual([{ elapsedSeconds: 10 }]);

    const deferredRes = await queue.enqueue({ elapsedSeconds: 20, text: 'deferred-note', isBookmark: false });
    expect(deferredRes).toMatchObject({ ok: false, transient: true, code: 'NETWORK_ERROR' });
    expect(queue.pendingCount()).toBe(1);

    const flushed = await queue.flush();
    expect(flushed).toEqual({ flushed: 1, dropped: 0 });
    expect(delivered).toEqual([{ elapsedSeconds: 10 }, { elapsedSeconds: 20, text: 'deferred-note' }]);

    // Permanent 422 NOTES_TOO_LONG is never retried or deferred.
    const permanentQueue = createLiveNoteQueue({
      maxRetries: 3,
      sleep: async () => undefined,
      send: async () => {
        throw new DesktopApiError('NOTES_TOO_LONG', 422, 'Too long');
      },
    });
    const permRes = await permanentQueue.enqueue({ elapsedSeconds: 30, text: 'too long', isBookmark: false });
    expect(permRes).toEqual({ ok: false, elapsedSeconds: 30, code: 'NOTES_TOO_LONG', transient: false });
    expect(permanentQueue.pendingCount()).toBe(0);

    queue.clear();
    expect(queue.pendingCount()).toBe(0);
    expect(errors.length).toBeGreaterThanOrEqual(1);
  });

  it('aborts in-flight sends on clear() and bounds flush() by the caller AbortSignal', async () => {
    let observedAbort = false;
    const queue = createLiveNoteQueue({
      maxRetries: 2,
      baseBackoffMs: 1,
      send: (_entry, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              observedAbort = true;
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        }),
    });

    const pending = queue.enqueue({ elapsedSeconds: 5, text: 'slow', isBookmark: false });
    const flushCtrl = new AbortController();
    const flushPromise = queue.flush(flushCtrl.signal);
    flushCtrl.abort();
    expect(await flushPromise).toEqual({ flushed: 0, dropped: 0 });

    queue.clear();
    expect(await pending).toEqual({ ok: false, elapsedSeconds: 5, code: 'CANCELLED', transient: false });
    expect(observedAbort).toBe(true);
  });

  it('preserves strict FIFO chronological order when an older deferred note still fails transiently', async () => {
    const delivered: number[] = [];
    let offline = true;
    const queue = createLiveNoteQueue({
      maxRetries: 1,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async (entry) => {
        if (offline) throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
        delivered.push(entry.elapsedSeconds);
        return { updatedAt: '2026-12-14T16:35:00.000Z' };
      },
    });

    const first = await queue.enqueue({ elapsedSeconds: 20, text: 'first', isBookmark: false });
    expect(first).toEqual({ ok: false, elapsedSeconds: 20, code: 'UNAVAILABLE', transient: true });

    // Still offline when second note arrives: second note must queue behind first (never sent ahead of it).
    const second = await queue.enqueue({ elapsedSeconds: 30, text: 'second', isBookmark: false });
    expect(second).toEqual({ ok: false, elapsedSeconds: 30, code: 'UNAVAILABLE', transient: true });
    expect(delivered).toEqual([]);
    expect(queue.pendingCount()).toBe(2);

    // Network recovers: third note drains [20], [30], then sends [40] in exact chronological order.
    offline = false;
    const third = await queue.enqueue({ elapsedSeconds: 40, text: 'third', isBookmark: false });
    expect(third).toMatchObject({ ok: true, elapsedSeconds: 40, saved: true });
    expect(delivered).toEqual([20, 30, 40]);
    expect(queue.pendingCount()).toBe(0);
  });
});

describe('capture controller live quick notes, pill height, and stop flush (#8827)', () => {
  it('resizes pill height when expanded/status shown, flushes deferred notes before final upload, and never logs note text', async () => {
    expect(pillWindowHeight({ warning: null, eventTitle: null })).toBe(68);
    expect(pillWindowHeight({ warning: null, eventTitle: null, notesExpanded: true })).toBe(68 + 64);
    expect(pillWindowHeight({ warning: null, eventTitle: null, notesExpanded: true, noteStatus: 'Đã lưu' })).toBe(68 + 64 + 24);
    expect(pillWindowHeight({ warning: null, eventTitle: null, noteStatus: 'Đã đánh dấu 00:10' })).toBe(68 + 24);
    expect(
      pillWindowHeight({
        warning: null,
        eventTitle: null,
        audioHealth: { app: 'active', mic: 'active' },
        notesExpanded: true,
        noteStatus: 'Đã lưu',
      }),
    ).toBe(68 + 28 + 64 + 24);
    // Expanded pill with 5 recent markers fits comfortably inside both 720p (680px) and 1080p (1040px) work areas.
    const fiveMarkers = Array.from({ length: 5 }, (_, idx) => ({
      id: `m-${idx + 1}`,
      elapsedSeconds: idx * 30,
      tagId: 'decision' as const,
      label: 'Quyết định',
      preview: 'Chốt tiến độ',
      status: 'saved' as const,
    }));
    const expandedState = {
      warning: null,
      eventTitle: 'Họp giao ban',
      audioHealth: { app: 'active' as const, mic: 'active' as const },
      notesExpanded: true,
      noteStatus: 'Đã lưu',
      recentMarkers: fiveMarkers,
    };
    const expandedWithMarkers = pillWindowHeight(expandedState);
    expect(expandedWithMarkers).toBe(68 + 28 + 64 + 22 + 3 * 20 + 24 + 56);
    expect(pillWindowBounds({ x: 0, y: 0, width: 1280, height: 680 }, expandedState).height).toBeLessThanOrEqual(680 - 32);
    expect(pillWindowBounds({ x: 0, y: 0, width: 1920, height: 1040 }, expandedState).height).toBe(expandedWithMarkers);

    const root = await mkdtemp(join(tmpdir(), 'ludy-live-notes-'));
    try {
      let currentNow = 1_000_000;
      const pillUpdates: PillViewState[] = [];
      const requestOrder: string[] = [];
      const logs: string[] = [];
      let noteCalls = 0;

      const fetchImpl: FetchLike = async (url, init) => {
        const u = String(url);
        if (u.endsWith('/api/rpc/meetings/create')) {
          return json(200, { json: { meetingId: MEETING_ID } });
        }
        if (u.endsWith('/api/rpc/meetings/notesAppend')) {
          noteCalls += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { json: { elapsedSeconds: number; text?: string } };
          requestOrder.push(`notesAppend:${body.json.elapsedSeconds}:${body.json.text ?? 'bookmark'}`);
          // Fail the quick note's initial attempts (1 bookmark + 1 pricing marker + 4 attempts = 6 calls) so it stays deferred until stopCapture's pre-upload flush.
          if (body.json.text === 'SECRET_PRICE_NOTE' && noteCalls <= 6) {
            return json(503, { code: 'UNAVAILABLE', message: 'Temporary outage' });
          }
          return json(200, { json: { meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-14T16:32:00.000Z' } });
        }
        if (u.includes('/api/meetings/') && u.includes('/media')) {
          requestOrder.push('uploadMedia');
          return json(200, { fileId: 'file-1' });
        }
        if (u.endsWith('/api/rpc/meetings/recordingStopped')) {
          requestOrder.push('recordingStopped');
          return json(200, { json: { meetingId: MEETING_ID, ended: true } });
        }
        return json(200, { json: { open: true } });
      };

      let stopped = false;
      let stopStream: (() => void) | null = null;
      const pieceStream = (async function* () {
        yield { sequence: 0, data: new Uint8Array([1, 2, 3, 4]), mimeType: 'audio/webm', offsetMs: 0, durationMs: 1000 };
        if (!stopped) {
          await new Promise<void>((resolve) => {
            stopStream = resolve;
          });
        }
      })();

      const controller = createCaptureController({
        capture: {
          async start() {},
          async stop() {
            stopped = true;
            stopStream?.();
          },
          pieces: pieceStream,
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: fetchImpl,
        listWindows: async () => [],
        getSession: () => makeSession(),
        onTrayState: () => undefined,
        now: () => currentNow,
        noteSleep: async () => undefined,
        setInterval: () => 0,
        clearInterval: () => undefined,
        log: (msg) => logs.push(msg),
        ui: {
          updateConsentState: () => undefined,
          showPill: (s) => pillUpdates.push(s),
          updatePill: (s) => pillUpdates.push(s),
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const started = await controller.startCapture(makeDraft());
      expect(started).toEqual({ ok: true, meetingId: MEETING_ID });

      // Toggle Quick Note bar open -> pill height expands cleanly.
      expect(controller.setPillNotesExpanded(true)).toEqual({ ok: true, expanded: true });
      expect(pillUpdates.at(-1)?.notesExpanded).toBe(true);

      // 1-click bookmark at 01:05 updates in-memory recentMarkers cleanly.
      currentNow += 65_000;
      const bm = await controller.appendBookmark();
      expect(bm).toEqual({
        ok: true,
        elapsedSeconds: 65,
        notesCount: 1,
        statusText: 'Đã đánh dấu 01:05',
        recentMarkers: [
          {
            id: 'm-1',
            elapsedSeconds: 65,
            tagId: 'bookmark',
            label: 'Đánh dấu',
            preview: '',
            status: 'saved',
          },
        ],
      });

      // 1-click canonical pricing marker parses tagId + preview cleanly and never flashes pendingNotesCount > 0 on immediate save.
      const priced = await controller.appendQuickNote('[Giá/Chốt] Chốt gói 15tr', 68);
      expect(priced.ok).toBe(true);
      expect(pillUpdates.at(-1)?.pendingNotesCount).toBeUndefined();
      expect(priced.recentMarkers?.at(-1)).toMatchObject({
        elapsedSeconds: 68,
        tagId: 'pricing',
        label: 'Giá/Chốt',
        preview: 'Chốt gói 15tr',
        status: 'saved',
      });

      // Quick note hits transient 503s and is queued for stop-time flush with pendingNotesCount === 1.
      currentNow += 15_000;
      const deferred = await controller.appendQuickNote('SECRET_PRICE_NOTE', 70);
      expect(deferred).toMatchObject({ ok: false, queued: true, elapsedSeconds: 70, pendingNotesCount: 1 });
      expect(deferred.recentMarkers?.at(-1)).toMatchObject({
        elapsedSeconds: 70,
        tagId: 'note',
        preview: 'SECRET_PRICE_NOTE',
        status: 'queued',
      });

      // Stop capture: flush runs BEFORE uploadMedia so meeting.ended_at is still NULL on the server.
      await controller.stopCapture('user');
      const lastAppendIdx = requestOrder.lastIndexOf('notesAppend:70:SECRET_PRICE_NOTE');
      const uploadIdx = requestOrder.indexOf('uploadMedia');
      expect(lastAppendIdx).toBeGreaterThan(-1);
      expect(uploadIdx).toBeGreaterThan(lastAppendIdx);

      // Logs NEVER contain private note text or marker preview text.
      expect(logs.join('\n')).not.toContain('SECRET_PRICE_NOTE');
      expect(logs.join('\n')).not.toContain('Chốt gói 15tr');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('pill-ui quick notes DOM interactions and IPC sender guard (#8827)', () => {
  it('supports 1-click bookmark, collapsible Quick Note with Enter/Esc, captured elapsed timestamp, count badge, and feedback', async () => {
    interface FakeKeyEvent {
      key?: string;
      preventDefault(): void;
    }
    const focusState: { active: string | null } = { active: null };
    const makeEl = (id: string) => {
      const listeners = new Map<string, Array<(ev: FakeKeyEvent) => void>>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      return {
        id,
        textContent: '',
        value: '',
        disabled: false,
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          contains: (c: string) => classes.has(c),
        },
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        focus: () => {
          focusState.active = id;
        },
        addEventListener(type: string, cb: (ev: FakeKeyEvent) => void) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string, key?: string) {
          for (const cb of listeners.get(type) ?? []) cb({ ...(key !== undefined ? { key } : {}), preventDefault() {} });
        },
      };
    };

    const ids = [
      'pill-title',
      'pill-clock',
      'pill-warning',
      'pill-stop',
      'pill-event',
      'pill-event-title',
      'pill-detach',
      'pill-detach-status',
      'pill-bookmark',
      'pill-note-toggle',
      'pill-notes-count',
      'pill-note-bar',
      'pill-note-input',
      'pill-note-save',
      'pill-note-status',
    ];
    const byId = new Map(ids.map((id) => [id, makeEl(id)]));
    byId.get('pill-note-bar')!.classList.add('hidden');
    byId.get('pill-notes-count')!.classList.add('hidden');
    byId.get('pill-note-status')!.classList.add('hidden');

    let pushUpdate: (state: PillViewPayload) => void = () => {};
    let bookmarkCalls = 0;
    const expandedCalls: boolean[] = [];
    const quickNoteCalls: Array<{ text: string; elapsedSeconds?: number }> = [];
    let resolveNote!: (res: PillNoteResponse) => void;

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          pillInit: async (): Promise<PillViewPayload> => ({
            meetingId: MEETING_ID,
            title: 'Họp khách hàng',
            elapsedMs: 65_000,
            warning: null,
          }),
          pillStop: async () => undefined,
          pillDetachEvent: async () => ({ ok: true }),
          pillBookmark: async (): Promise<PillNoteResponse> => {
            bookmarkCalls += 1;
            return { ok: true, elapsedSeconds: 65, notesCount: 1, statusText: 'Đã đánh dấu 01:05' };
          },
          pillQuickNote: (text: string, elapsedSeconds?: number) => {
            quickNoteCalls.push({ text, ...(elapsedSeconds !== undefined ? { elapsedSeconds } : {}) });
            return new Promise<PillNoteResponse>((resolve) => {
              resolveNote = resolve;
            });
          },
          pillSetExpanded: async (expanded: boolean) => {
            expandedCalls.push(expanded);
            return { ok: true, expanded };
          },
          onPillUpdate: (cb: (state: PillViewPayload) => void) => {
            pushUpdate = cb;
            return () => undefined;
          },
        },
      };

      bootPillUi();
      await new Promise((resolve) => setTimeout(resolve, 10));

      // 1-click bookmark
      byId.get('pill-bookmark')!.dispatch('click');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(bookmarkCalls).toBe(1);
      expect(byId.get('pill-notes-count')!.textContent).toBe('1');
      expect(byId.get('pill-notes-count')!.classList.contains('hidden')).toBe(false);
      expect(byId.get('pill-note-status')!.textContent).toBe('Đã đánh dấu 01:05');

      // Expand Quick Note bar at 01:05 -> auto-focuses input and captures 65s even if clock advances while typing.
      byId.get('pill-note-toggle')!.dispatch('click');
      expect(expandedCalls).toEqual([true]);
      expect(byId.get('pill-note-bar')!.classList.contains('hidden')).toBe(false);
      expect(byId.get('pill-note-toggle')!.getAttribute('aria-expanded')).toBe('true');
      expect(focusState.active).toBe('pill-note-input');

      pushUpdate({ meetingId: MEETING_ID, title: 'Họp khách hàng', elapsedMs: 90_000, warning: null, notesExpanded: true, notesCount: 1 });
      const input = byId.get('pill-note-input')!;
      input.value = 'Gửi báo giá thứ 6';
      input.dispatch('input');
      input.dispatch('keydown', 'Enter');

      expect(quickNoteCalls).toEqual([{ text: 'Gửi báo giá thứ 6', elapsedSeconds: 65 }]);
      expect(byId.get('pill-note-save')!.textContent).toBe(PILL_NOTE_SAVING_LABEL);
      expect(input.disabled).toBe(true);

      resolveNote({ ok: true, elapsedSeconds: 65, notesCount: 2, statusText: 'Đã lưu ghi chú 01:05' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(byId.get('pill-note-save')!.textContent).toBe(PILL_NOTE_SAVE_LABEL);
      expect(input.disabled).toBe(false);
      expect(input.value).toBe('');
      expect(byId.get('pill-notes-count')!.textContent).toBe('2');
      expect(byId.get('pill-note-status')!.textContent).toBe('Đã lưu ghi chú 01:05');

      // Esc collapses Quick Note bar and returns focus to toggle button.
      input.dispatch('keydown', 'Escape');
      expect(expandedCalls).toEqual([true, false]);
      expect(byId.get('pill-note-bar')!.classList.contains('hidden')).toBe(true);
      expect(byId.get('pill-note-toggle')!.getAttribute('aria-expanded')).toBe('false');
      expect(focusState.active).toBe('pill-note-toggle');
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('wires preload bridge, CSS no-drag input rule, and main.ts IPC handlers behind isPillSender', () => {
    const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    const preloadSrc = read('../src/capture/preload.cjs');
    const mainSrc = read('../src/main.ts');
    const cssSrc = read('../src/capture/ui/styles.css');

    expect(preloadSrc).toContain("pillBookmark: () => ipcRenderer.invoke('desktop-capture:pill-bookmark')");
    expect(preloadSrc).toContain("pillQuickNote: (text, elapsedSeconds) => ipcRenderer.invoke('desktop-capture:pill-quick-note', text, elapsedSeconds)");
    expect(preloadSrc).toContain("pillSetExpanded: (expanded) => ipcRenderer.invoke('desktop-capture:pill-set-expanded', expanded)");

    for (const channel of ['desktop-capture:pill-bookmark', 'desktop-capture:pill-quick-note', 'desktop-capture:pill-set-expanded']) {
      const idx = mainSrc.indexOf(`ipcMain.handle('${channel}'`);
      expect(idx, channel).toBeGreaterThan(-1);
      const snippet = mainSrc.slice(idx, idx + 220);
      expect(snippet, channel).toContain('isPillSender(ev)');
    }

    expect(cssSrc).toMatch(/\.pill-shell input\s*\{[^}]*-webkit-app-region:\s*no-drag;/s);
  });
});
