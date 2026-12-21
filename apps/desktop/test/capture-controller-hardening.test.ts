// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for #10969 (apps/desktop/src/capture/controller.ts):
// 1. Finite, workArea-clamped pillWindowBounds() on compact, fractional, negative, and non-finite displays.
// 2. Unicode NFC/bidi/surrogate-safe appendQuickNote() & finite formatNoteClock().
// 3. Non-finite clock/timeout guards (elapsedMsOf, pauseCapture, resumeCapture, stopCapture, quitCleanupTimeoutMs,
//    endHeartbeatTimeoutMs) and normalized optionalUuid().
// 4. Immediate cross-org linkTargets wipe in refreshLinkTargets() and try/catch isolation on all deps.onTrayState / deps.ui.* host calls.
// 5. Stop-in-flight fencing (run.stopPromise !== null) for detachEvent(), appendBookmark(), appendQuickNote(), and setPillNotesExpanded().
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createCaptureController,
  formatNoteClock,
  optionalUuid,
  PILL_SCREEN_MARGIN,
  PILL_WINDOW_WIDTH,
  pillWindowBounds,
  pillWindowHeight,
  sanitizeQuickNoteText,
  type CaptureDraft,
  type CaptureSessionInfo,
  type ConsentWindowViewState,
  type PillViewState,
} from '../src/capture/controller.ts';
import type { CaptureModule, CaptureStartOptions } from '../src/capture/interface.ts';
import { createDiskRecordingStore } from '../src/capture/live-sender.ts';
import type { FetchLike } from '../src/exchange.ts';
import type { CaptureTrayState } from '../src/tray-model.ts';
import { testBox } from './support/recording-box.ts';

const TOKEN = `crx_${'h'.repeat(43)}`;
const BASE_URL = 'https://api.ludy.example.vn';
const MEETING_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PARTY_ORG_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROJECT_ORG_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const UPPER_UUID = 'AABBCCDD-1111-4111-8111-111111111111';
const LOWER_UUID = 'aabbccdd-1111-4111-8111-111111111111';

const jsonRes = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function makeSession(overrides: Partial<CaptureSessionInfo> = {}): CaptureSessionInfo {
  return {
    ludyUrl: BASE_URL,
    token: TOKEN,
    orgId: 'org-a',
    userId: 'user-1',
    uploads: 'direct',
    meetingsEnabled: true,
    agendaEnabled: false,
    ...overrides,
  };
}

function makeDraft(overrides: Partial<CaptureDraft> = {}): CaptureDraft {
  return {
    title: 'Họp tuần sản phẩm',
    consentMethod: 'in_call_chat',
    consentAgreed: true,
    noticeLanguage: 'vi',
    liveNotes: false,
    source: 'microphone',
    ...overrides,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('pillWindowBounds() finite and workArea-clamped bounds (#10969)', () => {
  it('clamps width, height, x, and y strictly inside compact displays smaller than pill dimensions', () => {
    const state = {
      warning: 'warn',
      eventTitle: 'Họp chốt kế hoạch',
      macAudioSettingsAvailable: true,
      notesExpanded: true,
      noteStatus: 'Đã lưu',
      audioHealth: { app: 'active' as const, mic: 'active' as const },
    };
    expect(pillWindowHeight(state)).toBeGreaterThan(200);

    const workArea = { x: 100, y: 50, width: 280, height: 110 };
    const bounds = pillWindowBounds(workArea, state);
    expect(bounds).toEqual({ x: 100, y: 50, width: 280, height: 110 });
    expect(bounds.x).toBeGreaterThanOrEqual(workArea.x);
    expect(bounds.y).toBeGreaterThanOrEqual(workArea.y);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(workArea.x + workArea.width);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(workArea.y + workArea.height);
  });

  it('produces finite integers strictly inside fractional and negative multi-monitor workAreas', () => {
    const fractional = { x: 10.4, y: 20.6, width: 350.7, height: 120.3 };
    const fracBounds = pillWindowBounds(fractional, { warning: null, eventTitle: null });
    expect(Number.isInteger(fracBounds.x)).toBe(true);
    expect(Number.isInteger(fracBounds.y)).toBe(true);
    expect(Number.isInteger(fracBounds.width)).toBe(true);
    expect(Number.isInteger(fracBounds.height)).toBe(true);
    expect(fracBounds.x).toBeGreaterThanOrEqual(fractional.x);
    expect(fracBounds.y).toBeGreaterThanOrEqual(fractional.y);
    expect(fracBounds.x + fracBounds.width).toBeLessThanOrEqual(fractional.x + fractional.width);
    expect(fracBounds.y + fracBounds.height).toBeLessThanOrEqual(fractional.y + fractional.height);

    const negativeMonitor = { x: -1920, y: -200, width: 1920, height: 1080 };
    const negBounds = pillWindowBounds(negativeMonitor, { warning: null, eventTitle: null });
    expect(negBounds).toEqual({
      x: -PILL_WINDOW_WIDTH - PILL_SCREEN_MARGIN,
      y: -200 + PILL_SCREEN_MARGIN,
      width: PILL_WINDOW_WIDTH,
      height: 68,
    });

    const compactNegative = { x: -300, y: -120, width: 240, height: 60 };
    expect(pillWindowBounds(compactNegative, { warning: 'w', eventTitle: null })).toEqual({
      x: -300,
      y: -120,
      width: 240,
      height: 60,
    });
  });

  it('guards NaN, Infinity, negative, zero, and overflow workArea inputs without emitting NaN or -0', () => {
    const badInputs = [
      { x: Number.NaN, y: Number.POSITIVE_INFINITY, width: Number.NEGATIVE_INFINITY, height: Number.NaN },
      { x: -0, y: -0, width: 0, height: 0 },
      { x: 50, y: 60, width: -400, height: -200 },
      { x: 1e308, y: -1e308, width: 1e308, height: 1e308 },
    ];
    for (const workArea of badInputs) {
      const bounds = pillWindowBounds(workArea, { warning: null, eventTitle: null });
      expect(Number.isInteger(bounds.x)).toBe(true);
      expect(Number.isInteger(bounds.y)).toBe(true);
      expect(Number.isInteger(bounds.width)).toBe(true);
      expect(Number.isInteger(bounds.height)).toBe(true);
      expect(Object.is(bounds.x, -0)).toBe(false);
      expect(Object.is(bounds.y, -0)).toBe(false);
      expect(Math.abs(bounds.x)).toBeLessThanOrEqual(0x7fffffff);
      expect(Math.abs(bounds.y)).toBeLessThanOrEqual(0x7fffffff);
      expect(bounds.width).toBeGreaterThanOrEqual(1);
      expect(bounds.height).toBeGreaterThanOrEqual(1);
    }

    // One valid compact axis + one non-finite axis clamps the valid axis and falls back safely on the bad axis.
    const partial = pillWindowBounds(
      { x: Number.NaN, y: 25, width: 300, height: Number.POSITIVE_INFINITY },
      { warning: null, eventTitle: null },
    );
    expect(partial).toEqual({ x: 0, y: 25, width: 300, height: 68 });
  });
});

describe('formatNoteClock(), sanitizeQuickNoteText(), and optionalUuid() (#10969)', () => {
  it('guards formatNoteClock against NaN, Infinity, and negative values', () => {
    expect(formatNoteClock(Number.NaN)).toBe('00:00');
    expect(formatNoteClock(Number.POSITIVE_INFINITY)).toBe('00:00');
    expect(formatNoteClock(Number.NEGATIVE_INFINITY)).toBe('00:00');
    expect(formatNoteClock(-15)).toBe('00:00');
    expect(formatNoteClock(0)).toBe('00:00');
    expect(formatNoteClock(65.9)).toBe('01:05');
    expect(formatNoteClock(3661)).toBe('1:01:01');
  });

  it('strips Cc/Cf/bidi/lone surrogates, NFC-normalizes Vietnamese, and truncates without splitting surrogate pairs', () => {
    // Invisible/bidi/control/lone-surrogate-only input becomes empty.
    expect(sanitizeQuickNoteText('\u202E\u200B\uFEFF\x00\x07\u034F\uD800\uDC00')).not.toBe(''); // U+D800 U+DC00 is a valid pair
    expect(sanitizeQuickNoteText('\u202E\u200B\uFEFF\x00\x07\u034F\uD800 \uDC00 \uDC00\uD800 \t\r\n')).toBe('');

    // NFD Vietnamese normalizes to NFC, mid-word BOM is stripped without inserting spaces, and full 500-char budget is preserved.
    const nfdVietnamese = 'Ch\u00F4\u0301t\uFEFF gi\u0061\u0301\u202E \u200B15tr\uFEFF\uD800';
    expect(sanitizeQuickNoteText(nfdVietnamese)).toBe('Chốt giá 15tr');
    expect(sanitizeQuickNoteText('Chốt\uFEFFgiá')).toBe('Chốtgiá');

    const fullNfd = 'ệ'.repeat(500).normalize('NFD');
    expect(fullNfd.length).toBeGreaterThan(500);
    const cleanedFull = sanitizeQuickNoteText(fullNfd);
    expect(cleanedFull).toBe('ệ'.repeat(500));
    expect(cleanedFull.length).toBe(500);

    // Truncation right on an astral surrogate pair (499 BMP + 2-unit emoji) must not leave a dangling high surrogate.
    const bisectCase = `${'a'.repeat(499)}😀b`;
    const truncated = sanitizeQuickNoteText(bisectCase);
    expect(truncated).toBe('a'.repeat(499));
    expect(truncated.length).toBe(499);
    expect(/\p{Cs}/u.test(truncated)).toBe(false);

    // Astral pair that fits completely inside 500 UTF-16 code units is preserved intact.
    const fitCase = `${'a'.repeat(498)}😀b`;
    const fitted = sanitizeQuickNoteText(fitCase);
    expect(fitted).toBe(`${'a'.repeat(498)}😀`);
    expect(fitted.length).toBe(500);
    expect(/\p{Cs}/u.test(fitted)).toBe(false);
  });

  it('scrubs whitespace/invisible padding and lowercases uppercase UUIDs in optionalUuid()', () => {
    expect(optionalUuid(`  \uFEFF\u200B${UPPER_UUID}\u202E\n\t `)).toBe(LOWER_UUID);
    expect(optionalUuid(UPPER_UUID)).toBe(LOWER_UUID);
    expect(optionalUuid(LOWER_UUID)).toBe(LOWER_UUID);
    // Reject interior zero-width/control injection, non-strings, and invalid UUIDs.
    expect(optionalUuid('aabbccdd-1111-\u200B4111-8111-111111111111')).toBeUndefined();
    expect(optionalUuid('not-a-uuid')).toBeUndefined();
    expect(optionalUuid(null)).toBeUndefined();
    expect(optionalUuid(12345)).toBeUndefined();
  });
});

describe('capture controller hardening: quick-note hygiene, UUID normalization, clock/timeout guards, cross-org reset, UI isolation, stop fencing (#10969)', () => {
  it('normalizes uppercase/padded link target UUIDs, sanitizes quick notes end-to-end, and rejects invisible-only notes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-ctrl-harden-1-'));
    try {
      const createBodies: Array<Record<string, unknown>> = [];
      const notePayloads: Array<{ elapsedSeconds: number; text?: string }> = [];

      const fetchImpl: FetchLike = async (url, init) => {
        const u = String(url);
        if (u.endsWith('/api/rpc/meetings/create')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { json: Record<string, unknown> };
          createBodies.push(body.json);
          return jsonRes(200, { json: { meetingId: MEETING_ID } });
        }
        if (u.endsWith('/api/rpc/meetings/notesAppend')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { json: { elapsedSeconds: number; text?: string } };
          notePayloads.push(body.json);
          return jsonRes(200, { json: { meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-21T05:00:00.000Z' } });
        }
        return jsonRes(200, { json: { open: true } });
      };

      const controller = createCaptureController({
        capture: {
          async start() {},
          async stop() {},
          pieces: (async function* () {})(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: fetchImpl,
        listWindows: async () => [],
        getSession: () => makeSession(),
        onTrayState: () => undefined,
        now: () => 100_000,
        noteSleep: async () => undefined,
        setInterval: () => 0,
        clearInterval: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const started = await controller.startCapture(
        makeDraft({
          projectId: ` \uFEFF\u200B${UPPER_UUID}\u202E `,
          partyId: ` ${PARTY_ORG_A.toUpperCase()} `,
        }),
      );
      expect(started).toEqual({ ok: true, meetingId: MEETING_ID });
      expect(createBodies[0]?.projectId).toBe(LOWER_UUID);
      expect(createBodies[0]?.partyId).toBe(PARTY_ORG_A);

      // Invisible/bidi/lone-surrogate-only note rejected without RPC.
      const emptyRes = await controller.appendQuickNote('\u202E\u200B\uFEFF\x00\uD800 \uDC00\n');
      expect(emptyRes).toEqual({ ok: false, code: 'EMPTY_NOTE' });
      expect(notePayloads).toHaveLength(0);

      // NFD Vietnamese + bidi + surrogate-boundary note is normalized and truncated safely.
      const nfdNote = `Ch\u00F4\u0301t \u202E${'a'.repeat(494)}😀tail`;
      const saved = await controller.appendQuickNote(nfdNote, 65);
      expect(saved).toMatchObject({ ok: true, elapsedSeconds: 65, statusText: 'Đã lưu ghi chú 01:05' });
      expect(notePayloads).toHaveLength(1);
      const sentText = notePayloads[0]?.text ?? '';
      expect(sentText.startsWith('Chốt ')).toBe(true);
      expect(sentText.length).toBeLessThanOrEqual(500);
      expect(/\p{Cs}/u.test(sentText)).toBe(false);
      expect(/[\p{Cc}\p{Cf}]/u.test(sentText)).toBe(false);

      await controller.stopCapture('user');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('guards elapsedMsOf, pauseCapture, resumeCapture, and stopCapture against non-finite clock readings', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-ctrl-harden-2-'));
    try {
      let currentNow = 10_000;
      const trayPatches: Array<Partial<CaptureTrayState>> = [];
      const pillUpdates: PillViewState[] = [];
      const uploadLengths: number[] = [];
      const timers: { elapsedTick: (() => void) | null } = { elapsedTick: null };
      let stopped = false;
      let releaseStream: (() => void) | null = null;

      const fetchImpl: FetchLike = async (url, init) => {
        const u = String(url);
        if (u.endsWith('/api/rpc/meetings/create')) {
          return jsonRes(200, { json: { meetingId: MEETING_ID } });
        }
        if (u.includes('/api/meetings/') && u.includes('/media')) {
          const parsedUrl = new URL(u);
          const lenParam = parsedUrl.searchParams.get('lengthSeconds');
          const headerLen = new Headers(init?.headers).get('x-length-seconds');
          uploadLengths.push(Number(lenParam ?? headerLen ?? 0));
          return jsonRes(200, { fileId: 'file-clock' });
        }
        return jsonRes(200, { json: { open: true } });
      };

      const controller = createCaptureController({
        capture: {
          async start() {},
          async pause() {},
          async resume() {},
          async stop() {
            stopped = true;
            releaseStream?.();
          },
          pieces: (async function* () {
            yield { sequence: 0, data: new Uint8Array([1, 2, 3]), mimeType: 'audio/webm', offsetMs: 0 };
            if (!stopped) {
              await new Promise<void>((resolve) => {
                releaseStream = resolve;
              });
            }
          })(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: fetchImpl,
        listWindows: async () => [],
        getSession: () => makeSession(),
        onTrayState: (patch) => trayPatches.push(patch),
        now: () => currentNow,
        setInterval: (cb, ms) => {
          if (ms === 1000) timers.elapsedTick = cb;
          return ms;
        },
        clearInterval: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          showPill: (s) => pillUpdates.push(s),
          updatePill: (s) => pillUpdates.push(s),
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      expect((await controller.startCapture(makeDraft())).ok).toBe(true);

      // Bank 5s cleanly.
      currentNow = 15_000;
      expect(await controller.pauseCapture()).toEqual({ ok: true });
      expect(pillUpdates.at(-1)?.elapsedMs).toBe(5_000);

      // Resume at 20_000, then inject NaN during elapsed tick AND pauseCapture: bankedMs must remain 5_000, never NaN.
      currentNow = 20_000;
      expect(await controller.resumeCapture()).toEqual({ ok: true });

      currentNow = Number.NaN;
      expect(timers.elapsedTick).toBeTypeOf('function');
      timers.elapsedTick!();
      expect(pillUpdates.at(-1)?.elapsedMs).toBe(5_000);
      expect(trayPatches.at(-1)?.elapsedMs).toBe(5_000);

      expect(await controller.pauseCapture()).toEqual({ ok: true });
      expect(pillUpdates.at(-1)?.elapsedMs).toBe(5_000);

      // Resume with Infinity clock, then recover to finite clock: elapsedMs stays finite throughout.
      currentNow = Number.POSITIVE_INFINITY;
      expect(await controller.resumeCapture()).toEqual({ ok: true });
      expect(pillUpdates.at(-1)?.elapsedMs).toBe(5_000);

      currentNow = 30_000;
      timers.elapsedTick!();
      currentNow = 33_000;
      timers.elapsedTick!();
      expect(pillUpdates.at(-1)?.elapsedMs).toBe(8_000);

      // Stop with NaN clock: bankedMs stays finite (5_000 banked before last pause; at stop with NaN, delta=0 -> 5s).
      currentNow = Number.NaN;
      await controller.stopCapture('user');
      expect(uploadLengths).toHaveLength(1);
      expect(Number.isFinite(uploadLengths[0])).toBe(true);
      expect(uploadLengths[0]).toBeGreaterThanOrEqual(5);
      for (const view of pillUpdates) {
        expect(Number.isFinite(view.elapsedMs)).toBe(true);
      }
      for (const patch of trayPatches) {
        if (patch.elapsedMs !== undefined) {
          expect(Number.isFinite(patch.elapsedMs)).toBe(true);
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('guards NaN/non-finite quitCleanupTimeoutMs and endHeartbeatTimeoutMs so cleanups are not skipped', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-ctrl-harden-3-'));
    try {
      const endHeartbeatGate = deferred<Response>();
      let endHeartbeatCompleted = false;

      const fetchImpl: FetchLike = async (url, init) => {
        const u = String(url);
        if (u.endsWith('/api/rpc/meetings/create')) {
          return jsonRes(200, { json: { meetingId: MEETING_ID } });
        }
        if (u.endsWith('/api/rpc/meetings/captureHeartbeat')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { json?: { end?: boolean } };
          if (body.json?.end === true) {
            const res = await endHeartbeatGate.promise;
            endHeartbeatCompleted = true;
            return res;
          }
        }
        return jsonRes(200, { json: { open: true } });
      };

      const controller = createCaptureController({
        capture: {
          async start() {},
          async stop() {},
          pieces: (async function* () {})(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: fetchImpl,
        listWindows: async () => [],
        getSession: () => makeSession(),
        onTrayState: () => undefined,
        setInterval: () => 0,
        clearInterval: () => undefined,
        quitCleanupTimeoutMs: Number.NaN,
        endHeartbeatTimeoutMs: Number.NaN,
        ui: {
          updateConsentState: () => undefined,
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      expect((await controller.startCapture(makeDraft())).ok).toBe(true);

      // Start stopCapture with a slow endHeartbeat (~30ms). If endHeartbeatTimeoutMs fell back to 0/1ms, stopCapture would resolve immediately before endHeartbeat completes.
      let stopResolved = false;
      const stopPromise = controller.stopCapture('user').then(() => {
        stopResolved = true;
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(stopResolved).toBe(false);
      expect(endHeartbeatCompleted).toBe(false);

      endHeartbeatGate.resolve(jsonRes(200, { json: { open: false } }));
      await stopPromise;
      expect(endHeartbeatCompleted).toBe(true);

      // Verify quitCleanupTimeoutMs: Infinity/NaN still waits for an in-flight orphan cleanup during prepareForQuit().
      const orphanCreateGate = deferred<Response>();
      const orphanCleanupGate = deferred<Response>();
      let orphanCleanupCompleted = false;

      const quitFetch: FetchLike = async (url, init) => {
        const u = String(url);
        if (u.endsWith('/api/rpc/meetings/create')) {
          return await orphanCreateGate.promise;
        }
        if (u.endsWith('/api/rpc/meetings/captureHeartbeat')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { json?: { end?: boolean } };
          if (body.json?.end === true) {
            const res = await orphanCleanupGate.promise;
            orphanCleanupCompleted = true;
            return res;
          }
        }
        return jsonRes(200, { json: { open: true } });
      };

      const quitController = createCaptureController({
        capture: {
          async start() {},
          async stop() {},
          pieces: (async function* () {})(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: quitFetch,
        listWindows: async () => [],
        getSession: () => makeSession(),
        onTrayState: () => undefined,
        setInterval: () => 0,
        clearInterval: () => undefined,
        quitCleanupTimeoutMs: Number.POSITIVE_INFINITY,
        endHeartbeatTimeoutMs: Number.NEGATIVE_INFINITY,
        ui: {
          updateConsentState: () => undefined,
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const startP = quitController.startCapture(makeDraft());
      await new Promise((r) => setTimeout(r, 10));
      let quitResolved = false;
      const quitP = quitController.prepareForQuit().then(() => {
        quitResolved = true;
      });
      orphanCreateGate.resolve(jsonRes(200, { json: { meetingId: MEETING_ID } }));
      await new Promise((r) => setTimeout(r, 30));
      expect(quitResolved).toBe(false);
      expect(orphanCleanupCompleted).toBe(false);

      orphanCleanupGate.resolve(jsonRes(200, { json: { open: false } }));
      await Promise.all([startP, quitP]);
      expect(orphanCleanupCompleted).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('clears stale org linkTargets immediately on org switch in refreshLinkTargets() before awaiting fetch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-ctrl-harden-4-'));
    try {
      let currentSession: CaptureSessionInfo = makeSession({ orgId: 'org-a' });
      const orgBFetchGate = deferred<Response>();
      const consentViews: ConsentWindowViewState[] = [];

      const fetchImpl: FetchLike = async (url) => {
        const u = String(url);
        if (u.endsWith('/api/rpc/meetings/linkTargets')) {
          if (currentSession.orgId === 'org-a') {
            return jsonRes(200, {
              json: {
                projects: [{ id: PROJECT_ORG_A, name: 'Dự án Org A' }],
                parties: [{ id: PARTY_ORG_A, name: 'Khách Org A' }],
              },
            });
          }
          return await orgBFetchGate.promise;
        }
        return jsonRes(200, { json: { open: true } });
      };

      const controller = createCaptureController({
        capture: {
          async start() {},
          async stop() {},
          pieces: (async function* () {})(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: fetchImpl,
        listWindows: async () => [],
        getSession: () => currentSession,
        onTrayState: () => undefined,
        setInterval: () => 0,
        clearInterval: () => undefined,
        ui: {
          updateConsentState: (v) => consentViews.push(v),
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const orgATargets = await controller.refreshLinkTargets();
      expect(orgATargets.projects).toEqual([{ id: PROJECT_ORG_A, name: 'Dự án Org A' }]);

      // Switch to Org B and start refreshLinkTargets (Org B fetch stays pending).
      currentSession = makeSession({ orgId: 'org-b' });
      const orgBRefreshPromise = controller.refreshLinkTargets();

      // Immediately verify Org A's cache was wiped synchronously (even if inspected under Org A's session key!).
      currentSession = makeSession({ orgId: 'org-a' });
      controller.reportConsentError('check-org-a-wiped');
      expect(consentViews.at(-1)?.linkTargets).toEqual({ projects: [], parties: [] });

      // Restore Org B before resolving Org B's fetch and verify Org B targets populate cleanly.
      currentSession = makeSession({ orgId: 'org-b' });
      controller.reportConsentError('check-org-b');
      expect(consentViews.at(-1)?.linkTargets).toEqual({ projects: [], parties: [] });

      // Even if Org B fetch rejects or if another check occurs while pending, Org A never flashes back.
      orgBFetchGate.resolve(
        jsonRes(200, {
          json: {
            projects: [{ id: PROJECT_ORG_B, name: 'Dự án Org B' }],
            parties: [],
          },
        }),
      );
      const orgBTargets = await orgBRefreshPromise;
      expect(orgBTargets).toEqual({
        projects: [{ id: PROJECT_ORG_B, name: 'Dự án Org B' }],
        parties: [],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('catches throwing deps.onTrayState and deps.ui.* host calls across all lifecycle actions without derailing recording state', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-ctrl-harden-5-'));
    try {
      const callbacks: { current: CaptureStartOptions | undefined } = { current: undefined };
      let throwHost = true;
      const logs: string[] = [];
      const timers: { elapsedTick: (() => void) | null } = { elapsedTick: null };
      let failNoteOnce = true;

      const fetchImpl: FetchLike = async (url) => {
        const u = String(url);
        if (u.endsWith('/api/rpc/meetings/captureSuggest')) {
          return jsonRes(200, {
            json: {
              enabled: true,
              events: [
                {
                  id: 'ev-1',
                  title: 'Họp giao ban',
                  startsAt: '2026-12-21T05:00:00Z',
                  endsAt: '2026-12-21T06:00:00Z',
                  joinHost: null,
                },
              ],
              suggestedId: 'ev-1',
            },
          });
        }
        if (u.endsWith('/api/rpc/meetings/create')) {
          return jsonRes(200, { json: { meetingId: MEETING_ID } });
        }
        if (u.endsWith('/api/rpc/meetings/captureDetachEvent')) {
          return jsonRes(200, { json: { detached: true } });
        }
        if (u.endsWith('/api/rpc/meetings/notesAppend')) {
          if (failNoteOnce) {
            failNoteOnce = false;
            return jsonRes(422, { code: 'NOTES_TOO_LONG', message: 'Full' });
          }
          return jsonRes(200, { json: { meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-21T05:05:00.000Z' } });
        }
        return jsonRes(200, { json: { open: true } });
      };

      const capture: CaptureModule = {
        async start(_source, _hint, opts) {
          callbacks.current = opts;
        },
        async pause() {},
        async resume() {},
        async stop() {},
        pieces: (async function* () {})(),
      };

      const controller = createCaptureController({
        capture,
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: fetchImpl,
        listWindows: async () => [{ hwnd: '0x1', pid: 42, client: 'zoom', appName: 'Zoom', title: 'Zoom Meeting' }],
        getSession: () => makeSession({ agendaEnabled: true }),
        onTrayState: () => {
          if (throwHost) throw new Error('Tray destroyed');
        },
        now: () => 50_000,
        noteSleep: async () => undefined,
        setInterval: (cb, ms) => {
          if (ms === 1000) timers.elapsedTick = cb;
          return ms;
        },
        clearInterval: () => undefined,
        log: (msg) => logs.push(msg),
        ui: {
          updateConsentState: () => {
            if (throwHost) throw new Error('Consent BrowserWindow destroyed');
          },
          showPill: () => {
            if (throwHost) throw new Error('Pill BrowserWindow destroyed');
          },
          updatePill: () => {
            if (throwHost) throw new Error('Pill BrowserWindow destroyed');
          },
          hidePill: () => {
            if (throwHost) throw new Error('Pill BrowserWindow destroyed');
          },
          closeConsent: () => {
            if (throwHost) throw new Error('Consent BrowserWindow destroyed');
          },
        },
      });

      // Every single host-touching method must resolve/return cleanly even when tray & UI throw.
      expect(await controller.refreshWindows()).toHaveLength(1);
      const opened = await controller.openConsent();
      expect(opened.agendaEvents).toHaveLength(1);
      expect(controller.reportConsentError('test error')).toEqual({ ok: false, error: 'test error' });
      expect(() => controller.cancelConsent()).not.toThrow();
      expect(controller.phase()).toBe('idle');

      await controller.openConsent();
      const started = await controller.startCapture(makeDraft({ source: 'system-audio-and-microphone', agendaId: 'ev-1' }));
      expect(started).toEqual({ ok: true, meetingId: MEETING_ID });
      expect(controller.phase()).toBe('recording');

      // Live callbacks: silent alert, recovery, audio health, mic missing, elapsed tick.
      expect(callbacks.current).toBeDefined();
      expect(timers.elapsedTick).toBeTypeOf('function');
      expect(() => callbacks.current?.onSilentAlert?.('silent-loopback')).not.toThrow();
      expect(() => callbacks.current?.onSilentRecovered?.('silent-loopback')).not.toThrow();
      expect(() => callbacks.current?.onAudioHealth?.({ app: 'silent', mic: 'active' })).not.toThrow();
      expect(() => callbacks.current?.onMicMissing?.()).not.toThrow();
      expect(() => timers.elapsedTick!()).not.toThrow();

      // Pause / resume / expand / bookmark (fail + success) / quick note / detach / stop.
      expect(await controller.pauseCapture()).toEqual({ ok: true });
      expect(controller.phase()).toBe('paused');
      expect(await controller.resumeCapture()).toEqual({ ok: true });
      expect(controller.phase()).toBe('recording');

      expect(controller.setPillNotesExpanded(true)).toEqual({ ok: true, expanded: true });
      const failedBookmark = await controller.appendBookmark();
      expect(failedBookmark).toMatchObject({ ok: false, code: 'NOTES_TOO_LONG' });
      const okQuickNote = await controller.appendQuickNote('Ghi chú thử nghiệm');
      expect(okQuickNote).toMatchObject({ ok: true });
      expect(await controller.detachEvent()).toEqual({ ok: true });

      await controller.stopCapture('user');
      expect(controller.phase()).toBe('idle');
      expect(logs.some((m) => m.includes('onTrayState'))).toBe(true);
      expect(logs.some((m) => m.includes('updatePill failed'))).toBe(true);
      expect(logs.some((m) => m.includes('updateConsentState failed'))).toBe(true);
      expect(logs.some((m) => m.includes('closeConsent failed'))).toBe(true);
      throwHost = false;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('fences detachEvent(), appendBookmark(), appendQuickNote(), and setPillNotesExpanded() while stopCapture() is in flight', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-ctrl-harden-6-'));
    try {
      const stopGate = deferred<void>();
      const lateRpcs: string[] = [];

      const fetchImpl: FetchLike = async (url) => {
        const u = String(url);
        if (u.endsWith('/api/rpc/meetings/captureSuggest')) {
          return jsonRes(200, {
            json: {
              enabled: true,
              events: [
                {
                  id: 'ev-stop',
                  title: 'Họp tổng kết',
                  startsAt: '2026-12-21T05:00:00Z',
                  endsAt: '2026-12-21T06:00:00Z',
                  joinHost: null,
                },
              ],
              suggestedId: 'ev-stop',
            },
          });
        }
        if (u.endsWith('/api/rpc/meetings/create')) {
          return jsonRes(200, { json: { meetingId: MEETING_ID } });
        }
        if (u.endsWith('/api/rpc/meetings/captureDetachEvent')) {
          lateRpcs.push('captureDetachEvent');
          return jsonRes(200, { json: { detached: true } });
        }
        if (u.endsWith('/api/rpc/meetings/notesAppend')) {
          lateRpcs.push('notesAppend');
          return jsonRes(200, { json: { meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-21T05:10:00.000Z' } });
        }
        return jsonRes(200, { json: { open: true } });
      };

      const controller = createCaptureController({
        capture: {
          async start() {},
          async stop() {
            await stopGate.promise;
          },
          pieces: (async function* () {})(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: fetchImpl,
        listWindows: async () => [],
        getSession: () => makeSession({ agendaEnabled: true }),
        onTrayState: () => undefined,
        now: () => 200_000,
        noteSleep: async () => undefined,
        setInterval: () => 0,
        clearInterval: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      await controller.openConsent();
      expect((await controller.startCapture(makeDraft({ agendaId: 'ev-stop' }))).ok).toBe(true);

      // Begin stopping capture; capture.stop() stays pending so run.stopPromise !== null.
      const stopPromise = controller.stopCapture('user');

      expect(await controller.detachEvent()).toEqual({ ok: false });
      expect(await controller.appendBookmark()).toEqual({ ok: false, code: 'NOT_RECORDING' });
      expect(await controller.appendQuickNote('Late note during stop')).toEqual({ ok: false, code: 'NOT_RECORDING' });
      expect(controller.setPillNotesExpanded(true)).toEqual({ ok: false, expanded: false });
      expect(lateRpcs).toEqual([]);

      stopGate.resolve();
      await stopPromise;
      expect(controller.phase()).toBe('idle');
      expect(lateRpcs).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
