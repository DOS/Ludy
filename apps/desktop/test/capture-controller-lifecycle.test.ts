// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for desktop capture controller lifecycle races and queued note status (#9935):
// stale openConsent async overwrites, serialized pause/resume transitions, storage_full during final stop flush,
// and non-destructive PillViewState status for transiently queued offline notes.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createCaptureController,
  type CaptureDraft,
  type CaptureSessionInfo,
  type ConsentWindowViewState,
  type PillViewState,
} from '../src/capture/controller.ts';
import type { CaptureStartOptions } from '../src/capture/interface.ts';
import type { BuiltInSummaryTemplate } from '../src/capture/consent.ts';
import { createDiskRecordingStore } from '../src/capture/live-sender.ts';
import type { FetchLike } from '../src/exchange.ts';
import type { CaptureTrayState } from '../src/tray-model.ts';
import { testBox } from './support/recording-box.ts';

const TOKEN = `crx_${'e'.repeat(43)}`;
const BASE_URL = 'https://api.ludy.example.vn';
const MEETING_ID = '33333333-3333-4333-8333-333333333333';

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function makeSession(overrides: Partial<CaptureSessionInfo> = {}): CaptureSessionInfo {
  return {
    ludyUrl: BASE_URL,
    token: TOKEN,
    orgId: 'org-1',
    userId: 'usr-1',
    uploads: 'direct',
    meetingsEnabled: true,
    agendaEnabled: true,
    ...overrides,
  };
}

function makeDraft(overrides: Partial<CaptureDraft> = {}): CaptureDraft {
  return {
    title: 'Họp giao ban',
    consentMethod: 'in_call_chat',
    consentAgreed: true,
    noticeLanguage: 'vi',
    liveNotes: false,
    source: 'microphone',
    ...overrides,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('capture controller openConsent stale async guards (#9935)', () => {
  it('discards stale openConsent responses after cancelConsent, startCapture (preparing), or a newer openConsent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-consent-race-'));
    try {
      const consentViews: ConsentWindowViewState[] = [];
      const templateGates: Array<ReturnType<typeof deferred<BuiltInSummaryTemplate>>> = [];
      let agendaCall = 0;
      const agendaGates: Array<ReturnType<typeof deferred<Response>>> = [];
      let probeGate: ReturnType<typeof deferred<void>> | null = null;

      const controller = createCaptureController({
        capture: {
          async probe() {
            if (probeGate) await probeGate.promise;
          },
          async start() {},
          async stop() {},
          pieces: (async function* () {})(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/captureSuggest')) {
            agendaCall += 1;
            const gate = deferred<Response>();
            agendaGates.push(gate);
            return gate.promise;
          }
          if (u.endsWith('/api/rpc/meetings/create')) {
            return json(200, { json: { meetingId: MEETING_ID } });
          }
          return json(200, { json: { open: true, projects: [], parties: [] } });
        },
        listWindows: async () => [],
        getSession: () => makeSession(),
        getSummaryTemplate: () => {
          const gate = deferred<BuiltInSummaryTemplate>();
          templateGates.push(gate);
          return gate.promise;
        },
        onTrayState: () => undefined,
        setInterval: () => 0,
        clearInterval: () => undefined,
        ui: {
          updateConsentState: (view) => consentViews.push(view),
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      // Case 1: openConsent #1 is superseded by a newer openConsent #2 that resolves first.
      const open1 = controller.openConsent({ preselectedEventId: 'evt-1' });
      const open2 = controller.openConsent({ preselectedEventId: 'evt-2' });
      expect(agendaCall).toBe(2);

      agendaGates[1]!.resolve(
        json(200, {
          json: {
            enabled: true,
            events: [
              {
                id: 'evt-2',
                title: 'Newer Meeting',
                startsAt: '2026-12-18T10:00:00.000Z',
                endsAt: '2026-12-18T10:30:00.000Z',
                joinHost: 'meet.google.com',
              },
            ],
            suggestedId: 'evt-2',
          },
        }),
      );
      templateGates[1]!.resolve('customer');
      const view2 = await open2;
      expect(view2.preselectedEventId).toBe('evt-2');
      expect(view2.summaryTemplate).toBe('customer');
      expect(consentViews).toHaveLength(1);

      // Now stale openConsent #1 resolves with older agenda & template -> must NOT overwrite UI or rememberedSummaryTemplate.
      agendaGates[0]!.resolve(
        json(200, {
          json: {
            enabled: true,
            events: [
              {
                id: 'evt-1',
                title: 'Stale Meeting',
                startsAt: '2026-12-18T09:00:00.000Z',
                endsAt: '2026-12-18T09:30:00.000Z',
                joinHost: 'meet.google.com',
              },
            ],
            suggestedId: 'evt-1',
          },
        }),
      );
      templateGates[0]!.resolve('briefing');
      await open1;
      expect(consentViews).toHaveLength(1);
      expect(consentViews[0]?.preselectedEventId).toBe('evt-2');
      expect(consentViews[0]?.summaryTemplate).toBe('customer');

      // Case 2: openConsent #3 is in flight when user cancels consent -> stale resolution is ignored.
      const open3 = controller.openConsent({ preselectedEventId: 'evt-3' });
      controller.cancelConsent();
      expect(controller.phase()).toBe('idle');
      agendaGates[2]!.resolve(json(200, { json: { enabled: true, events: [], suggestedId: null } }));
      templateGates[2]!.resolve('one_on_one');
      await open3;
      expect(controller.phase()).toBe('idle');
      expect(consentViews).toHaveLength(1);

      // Case 3: openConsent #4 is in flight when user starts capture (phase = 'preparing') -> stale resolution is ignored.
      const open4 = controller.openConsent({ preselectedEventId: 'evt-4' });
      probeGate = deferred<void>();
      const startPromise = controller.startCapture(makeDraft({ summaryTemplate: 'customer' }));
      expect(controller.phase()).toBe('preparing');
      const viewsBeforeStale = consentViews.length;

      agendaGates[3]!.resolve(json(200, { json: { enabled: true, events: [], suggestedId: null } }));
      templateGates[3]!.resolve('briefing');
      await open4;
      expect(consentViews).toHaveLength(viewsBeforeStale);
      expect(controller.phase()).toBe('preparing');

      // Confirm rememberedSummaryTemplate was NOT overwritten by stale #3 or #4.
      controller.cancelConsent();
      probeGate.resolve();
      await startPromise;
      const errOutcome = controller.reportConsentError('check');
      expect(errOutcome.ok).toBe(false);
      expect(consentViews.at(-1)?.summaryTemplate).toBe('customer');

      // Case 4: openConsent #5 is in flight when prepareForQuit() sets shuttingDown -> stale resolution is discarded.
      const open5 = controller.openConsent({ preselectedEventId: 'evt-5' });
      const viewsBeforeQuit = consentViews.length;
      await controller.prepareForQuit();
      agendaGates[4]!.resolve(json(200, { json: { enabled: true, events: [], suggestedId: null } }));
      templateGates[4]!.resolve('one_on_one');
      await open5;
      expect(consentViews).toHaveLength(viewsBeforeQuit);
      expect(controller.phase()).toBe('idle');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reloads fresh agenda on CAPTURE_EVENT_NOT_NEAR even when an openConsent refresh is in flight', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-consent-event-not-near-'));
    try {
      const consentViews: ConsentWindowViewState[] = [];
      const agendaGates: Array<ReturnType<typeof deferred<Response>>> = [];
      const recoveryAgendaStarted = deferred<void>();
      let createCalls = 0;

      const controller = createCaptureController({
        capture: {
          async probe() {},
          async start() {},
          async stop() {},
          pieces: (async function* () {})(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/captureSuggest')) {
            const gate = deferred<Response>();
            agendaGates.push(gate);
            if (agendaGates.length === 3) recoveryAgendaStarted.resolve();
            return gate.promise;
          }
          if (u.endsWith('/api/rpc/meetings/create')) {
            createCalls += 1;
            return json(422, { code: 'CAPTURE_EVENT_NOT_NEAR', message: 'Not near' });
          }
          return json(200, { json: { open: true, projects: [], parties: [] } });
        },
        listWindows: async () => [],
        getSession: () => makeSession(),
        onTrayState: () => undefined,
        setInterval: () => 0,
        clearInterval: () => undefined,
        ui: {
          updateConsentState: (view) => consentViews.push(view),
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      // Seed initial agenda with evt-old.
      const seedOpen = controller.openConsent();
      agendaGates[0]!.resolve(
        json(200, {
          json: {
            enabled: true,
            events: [
              {
                id: 'evt-old',
                title: 'Old Meeting',
                startsAt: '2026-12-18T08:00:00.000Z',
                endsAt: '2026-12-18T08:30:00.000Z',
                joinHost: 'meet.google.com',
              },
            ],
            suggestedId: 'evt-old',
          },
        }),
      );
      await seedOpen;
      expect(consentViews.at(-1)?.agendaEvents.map((e) => e.id)).toEqual(['evt-old']);

      // Start an openConsent refresh that stays pending, then submit startCapture which fails with CAPTURE_EVENT_NOT_NEAR.
      const staleOpen = controller.openConsent();
      const startPromise = controller.startCapture(makeDraft({ agendaId: 'evt-old' }));
      await recoveryAgendaStarted.promise;
      expect(createCalls).toBe(1);
      // agendaGates[1] is staleOpen; agendaGates[2] is CAPTURE_EVENT_NOT_NEAR recovery refresh.
      expect(agendaGates).toHaveLength(3);

      // Suppose a newer openConsent starts while recovery refresh is in flight (agendaGates[3]).
      const newerOpen = controller.openConsent();
      expect(agendaGates).toHaveLength(4);

      // Recovery refresh (#2) resolves first (superseded by #3), then #3 resolves with evt-fresh (evt-old removed).
      agendaGates[2]!.resolve(
        json(200, {
          json: {
            enabled: true,
            events: [
              {
                id: 'evt-old',
                title: 'Old Meeting',
                startsAt: '2026-12-18T08:00:00.000Z',
                endsAt: '2026-12-18T08:30:00.000Z',
                joinHost: 'meet.google.com',
              },
            ],
            suggestedId: 'evt-old',
          },
        }),
      );
      agendaGates[3]!.resolve(
        json(200, {
          json: {
            enabled: true,
            events: [
              {
                id: 'evt-fresh',
                title: 'Fresh Meeting',
                startsAt: '2026-12-18T11:00:00.000Z',
                endsAt: '2026-12-18T11:30:00.000Z',
                joinHost: 'meet.google.com',
              },
            ],
            suggestedId: 'evt-fresh',
          },
        }),
      );

      const outcome = await startPromise;
      await newerOpen;
      // Stale openConsent (#1) resolves last with evt-old -> must NOT overwrite evt-fresh.
      agendaGates[1]!.resolve(
        json(200, {
          json: {
            enabled: true,
            events: [
              {
                id: 'evt-old',
                title: 'Old Meeting',
                startsAt: '2026-12-18T08:00:00.000Z',
                endsAt: '2026-12-18T08:30:00.000Z',
                joinHost: 'meet.google.com',
              },
            ],
            suggestedId: 'evt-old',
          },
        }),
      );
      await staleOpen;

      expect(outcome.ok).toBe(false);
      expect(consentViews.at(-1)?.agendaEvents.map((e) => e.id)).toEqual(['evt-fresh']);
      expect(consentViews.some((v) => v.clearEventSelection && v.agendaEvents.every((e) => e.id === 'evt-fresh'))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('capture controller serialized pause/resume transitions (#9935)', () => {
  it('serializes overlapping pauseCapture + resumeCapture and coalesces concurrent double resumeCapture calls', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-pause-serial-'));
    try {
      let currentNow = 5_000_000;
      const ipcTrace: string[] = [];
      let pauseGate: ReturnType<typeof deferred<void>> | null = null;
      let resumeGate: ReturnType<typeof deferred<void>> | null = null;
      let onResumeStarted: (() => void) | null = null;
      let resumeCalls = 0;
      let piecesDone = false;
      let releasePieces: (() => void) | null = null;

      const controller = createCaptureController({
        capture: {
          async start() {},
          async pause() {
            ipcTrace.push('pause:start');
            if (pauseGate) await pauseGate.promise;
            ipcTrace.push('pause:end');
          },
          async resume() {
            resumeCalls += 1;
            ipcTrace.push('resume:start');
            onResumeStarted?.();
            onResumeStarted = null;
            if (resumeGate) await resumeGate.promise;
            ipcTrace.push('resume:end');
          },
          async stop() {
            piecesDone = true;
            releasePieces?.();
          },
          pieces: (async function* () {
            yield { sequence: 0, data: new Uint8Array([1, 2]), mimeType: 'audio/webm', offsetMs: 0, durationMs: 1000 };
            if (!piecesDone) {
              await new Promise<void>((resolve) => {
                releasePieces = resolve;
              });
            }
          })(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: MEETING_ID } });
          if (u.includes('/media')) return json(200, { fileId: 'f-1' });
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ agendaEnabled: false }),
        onTrayState: () => undefined,
        now: () => currentNow,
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

      await controller.startCapture(makeDraft());
      currentNow += 10_000;

      // Rapid pause -> resume while pause() IPC is still pending: resume() must wait until pause() finishes.
      pauseGate = deferred<void>();
      resumeGate = deferred<void>();
      const firstResumeStarted = deferred<void>();
      onResumeStarted = () => firstResumeStarted.resolve();
      const p1 = controller.pauseCapture();
      const r1 = controller.resumeCapture();
      await Promise.resolve();
      expect(ipcTrace).toEqual(['pause:start']);

      pauseGate.resolve();
      await expect(p1).resolves.toEqual({ ok: true });
      await firstResumeStarted.promise;
      expect(ipcTrace).toEqual(['pause:start', 'pause:end', 'resume:start']);

      resumeGate.resolve();
      await expect(r1).resolves.toEqual({ ok: true });
      expect(ipcTrace).toEqual(['pause:start', 'pause:end', 'resume:start', 'resume:end']);
      expect(controller.phase()).toBe('recording');
      expect(resumeCalls).toBe(1);

      // Pause cleanly, then trigger two concurrent resumeCapture() calls: only ONE capture.resume() IPC call fires.
      pauseGate = null;
      await expect(controller.pauseCapture()).resolves.toEqual({ ok: true });
      expect(controller.phase()).toBe('paused');

      resumeGate = deferred<void>();
      const secondResumeStarted = deferred<void>();
      onResumeStarted = () => secondResumeStarted.resolve();
      const double1 = controller.resumeCapture();
      const double2 = controller.resumeCapture();
      await secondResumeStarted.promise;
      expect(resumeCalls).toBe(2);

      resumeGate.resolve();
      expect(await Promise.all([double1, double2])).toEqual([{ ok: true }, { ok: true }]);
      expect(resumeCalls).toBe(2);
      expect(controller.phase()).toBe('recording');

      // Pause rejects while a resumeCapture() is queued behind it -> rollback keeps recording and resume() is NOT called.
      pauseGate = deferred<void>();
      const failingPause = controller.pauseCapture();
      const trailingResume = controller.resumeCapture();
      pauseGate.reject(new Error('ipc pause failed'));
      expect(await failingPause).toEqual({ ok: false });
      expect(await trailingResume).toEqual({ ok: true });
      expect(resumeCalls).toBe(2);
      expect(controller.phase()).toBe('recording');

      await controller.stopCapture('user');
      expect(controller.phase()).toBe('idle');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('capture controller storage_full during final stop flush (#9935)', () => {
  it('propagates stopReason=storage_full when appendChunk fails during stopCapture(user) final flush', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-stop-flush-full-'));
    try {
      const innerStore = createDiskRecordingStore(root, testBox());
      const store = {
        ...innerStore,
        async appendChunk(id: string, seq: number, bytes: Uint8Array) {
          if (seq === 1) throw new Error('ENOSPC: no space left on device');
          return innerStore.appendChunk(id, seq, bytes);
        },
      };

      const uploadedUrls: string[] = [];
      const flushGate = deferred<void>();
      const piece0Written = deferred<void>();

      const controller = createCaptureController({
        capture: {
          async start() {},
          async stop() {
            // Release final buffered piece during stop flush.
            flushGate.resolve();
          },
          pieces: (async function* () {
            yield { sequence: 0, offsetMs: 0, mimeType: 'audio/webm', data: new Uint8Array([1, 2, 3, 4]) };
            piece0Written.resolve();
            await flushGate.promise;
            yield { sequence: 1, offsetMs: 5000, mimeType: 'audio/webm', data: new Uint8Array([5, 6, 7, 8]) };
          })(),
        },
        recordingStore: store,
        fetch: async (url) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: MEETING_ID } });
          if (u.includes('/media')) {
            uploadedUrls.push(u);
            return json(200, { fileId: 'file-trunc' });
          }
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ agendaEnabled: false }),
        onTrayState: () => undefined,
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

      await controller.startCapture(makeDraft());
      await piece0Written.promise;
      await controller.stopCapture('user');

      expect(controller.phase()).toBe('idle');
      expect(uploadedUrls).toHaveLength(1);
      expect(new URL(uploadedUrls[0]!).searchParams.get('stopReason')).toBe('storage_full');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reports reason=storage_full on recordingStopped when final stop flush fails with zero stored chunks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-stop-flush-empty-'));
    try {
      const innerStore = createDiskRecordingStore(root, testBox());
      const store = {
        ...innerStore,
        async appendChunk() {
          throw new Error('ENOSPC');
        },
      };

      const stoppedPayloads: Array<Record<string, unknown>> = [];
      const flushGate = deferred<void>();

      const controller = createCaptureController({
        capture: {
          async start() {},
          async stop() {
            flushGate.resolve();
          },
          pieces: (async function* () {
            await flushGate.promise;
            yield { sequence: 0, offsetMs: 0, mimeType: 'audio/webm', data: new Uint8Array([9, 9, 9]) };
          })(),
        },
        recordingStore: store,
        fetch: async (url, init) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: MEETING_ID } });
          if (u.endsWith('/api/rpc/meetings/recordingStopped')) {
            stoppedPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          }
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ agendaEnabled: false }),
        onTrayState: () => undefined,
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

      await controller.startCapture(makeDraft());
      await controller.stopCapture('user');

      expect(stoppedPayloads).toHaveLength(1);
      expect((stoppedPayloads[0]?.json as Record<string, unknown>)?.reason).toBe('storage_full');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('capture controller queued offline note vs permanent failure pill status (#9935)', () => {
  it('omits noteStatusError for transiently queued notes while setting noteStatusError for permanent failures', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-note-queued-'));
    try {
      const pillStates: PillViewState[] = [];
      let mode: 'transient' | 'permanent' = 'transient';
      const fetchImpl: FetchLike = async (url) => {
        const u = String(url);
        if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: MEETING_ID } });
        if (u.endsWith('/api/rpc/meetings/notesAppend')) {
          if (mode === 'transient') return json(503, { code: 'UNAVAILABLE', message: 'Offline' });
          return json(422, { code: 'NOTES_TOO_LONG', message: 'Too long' });
        }
        return json(200, { json: { open: true } });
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
        getSession: () => makeSession({ agendaEnabled: false }),
        onTrayState: () => undefined,
        noteSleep: async () => undefined,
        setInterval: () => 0,
        clearInterval: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          showPill: (s) => pillStates.push(s),
          updatePill: (s) => pillStates.push(s),
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      await controller.startCapture(makeDraft());

      // Transient outage -> queued: true contract preserved, PillViewState has non-error status.
      const queuedNote = await controller.appendQuickNote('Ghi chú offline');
      expect(queuedNote).toMatchObject({ ok: false, queued: true });
      expect(pillStates.at(-1)?.noteStatus).toBe('Đang chờ mạng để gửi lại ghi chú.');
      expect(pillStates.at(-1)?.noteStatusError).toBeUndefined();

      const queuedBookmark = await controller.appendBookmark();
      expect(queuedBookmark).toMatchObject({ ok: false, queued: true });
      expect(pillStates.at(-1)?.noteStatusError).toBeUndefined();

      // Permanent failure -> no queued flag, PillViewState marks noteStatusError: true.
      mode = 'permanent';
      const permNote = await controller.appendQuickNote('Ghi chú quá dài');
      expect(permNote).toMatchObject({ ok: false, code: 'NOTES_TOO_LONG' });
      expect(permNote.queued).toBeUndefined();
      expect(pillStates.at(-1)?.noteStatus).toBe('Ghi chú cuộc họp đã đạt giới hạn độ dài.');
      expect(pillStates.at(-1)?.noteStatusError).toBe(true);

      await controller.stopCapture('user');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('capture controller start/cancel/stop races and saveMeta drop window (#9991)', () => {
  it('isolates cancel during pending capture.start() so a late 1st start never stops a 2nd recording', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-cancel-restart-'));
    try {
      const start1Entered = deferred<void>();
      const start1Gate = deferred<void>();
      let startCalls = 0;
      let stopCalls = 0;
      let createSeq = 0;
      const capturedOpts: Array<CaptureStartOptions | undefined> = [];
      let releasePieces: (() => void) | null = null;
      let piecesEnded = false;

      const makePieces = () => {
        piecesEnded = false;
        releasePieces = null;
        return (async function* () {
          yield { sequence: 0, offsetMs: 0, mimeType: 'audio/webm', data: new Uint8Array([1, 2, 3]) };
          if (!piecesEnded) {
            await new Promise<void>((resolve) => {
              releasePieces = resolve;
            });
          }
        })();
      };
      let currentPieces = makePieces();

      const controller = createCaptureController({
        capture: {
          async probe() {},
          async start(_source, _key, opts) {
            startCalls += 1;
            capturedOpts.push(opts);
            if (startCalls === 1) {
              start1Entered.resolve();
              await start1Gate.promise;
              return;
            }
            currentPieces = makePieces();
          },
          async stop() {
            stopCalls += 1;
            piecesEnded = true;
            releasePieces?.();
          },
          get pieces() {
            return currentPieces;
          },
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/create')) {
            createSeq += 1;
            return json(200, { json: { meetingId: `mtg-race-${createSeq}` } });
          }
          if (u.includes('/media')) return json(200, { fileId: 'file-2' });
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ agendaEnabled: false }),
        onTrayState: () => undefined,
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

      const firstStart = controller.startCapture(makeDraft({ title: 'First Attempt' }));
      await start1Entered.promise;
      expect(controller.phase()).toBe('preparing');

      controller.cancelConsent();
      expect(await firstStart).toEqual({ ok: false, error: 'Đã hủy ghi cuộc họp.' });
      expect(controller.phase()).toBe('idle');

      // Immediately start a 2nd recording before the 1st capture.start() settles.
      const secondStart = await controller.startCapture(makeDraft({ title: 'Second Recording' }));
      expect(secondStart).toEqual({ ok: true, meetingId: 'mtg-race-2' });
      expect(controller.phase()).toBe('recording');
      expect(controller.activeMeetingId()).toBe('mtg-race-2');

      // Now the stale 1st capture.start() resolves and fires stale callbacks -> 2nd recording must remain intact.
      start1Gate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 15));
      capturedOpts[0]?.onUnexpectedEnd?.('device_lost');
      capturedOpts[0]?.onSilentAlert?.('silent-mic');
      await new Promise((resolve) => setTimeout(resolve, 15));

      expect(stopCalls).toBe(0);
      expect(controller.phase()).toBe('recording');
      expect(controller.activeMeetingId()).toBe('mtg-race-2');

      await controller.stopCapture('user');
      expect(stopCalls).toBe(1);
      expect(controller.phase()).toBe('idle');

      // Without a 2nd attempt owning capture, a late-resolving cancelled start DOES clean up via capture.stop().
      const soloEntered = deferred<void>();
      const soloGate = deferred<void>();
      let soloStopCalls = 0;
      const soloCtrl = createCaptureController({
        capture: {
          async probe() {},
          async start() {
            soloEntered.resolve();
            await soloGate.promise;
          },
          async stop() {
            soloStopCalls += 1;
          },
          pieces: (async function* () {})(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url) => {
          if (String(url).endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: 'mtg-solo' } });
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ agendaEnabled: false }),
        onTrayState: () => undefined,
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
      const soloStart = soloCtrl.startCapture(makeDraft({ title: 'Solo Cancelled' }));
      await soloEntered.promise;
      soloCtrl.cancelConsent();
      expect(await soloStart).toEqual({ ok: false, error: 'Đã hủy ghi cuộc họp.' });
      soloGate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(soloStopCalls).toBe(1);

      // If Attempt 1 is cancelled during capture.start() and Attempt 2's capture.start() rejects (clearing ownership),
      // late resolution of Attempt 1 must still call capture.stop() so Attempt 3 is not wedged.
      const rejectRaceEntered = deferred<void>();
      const rejectRaceGate = deferred<void>();
      let rejectRaceStartCalls = 0;
      let rejectRaceStopCalls = 0;
      let rejectRaceMeetingSeq = 0;
      const rejectRaceCtrl = createCaptureController({
        capture: {
          async probe() {},
          async start() {
            rejectRaceStartCalls += 1;
            if (rejectRaceStartCalls === 1) {
              rejectRaceEntered.resolve();
              await rejectRaceGate.promise;
              return;
            }
            if (rejectRaceStartCalls === 2) {
              throw new Error('capture already running');
            }
          },
          async stop() {
            rejectRaceStopCalls += 1;
          },
          pieces: (async function* () {})(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url) => {
          if (String(url).endsWith('/api/rpc/meetings/create')) {
            rejectRaceMeetingSeq += 1;
            return json(200, { json: { meetingId: `mtg-reject-race-${rejectRaceMeetingSeq}` } });
          }
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ agendaEnabled: false }),
        onTrayState: () => undefined,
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
      const r1 = rejectRaceCtrl.startCapture(makeDraft({ title: 'Attempt 1' }));
      await rejectRaceEntered.promise;
      rejectRaceCtrl.cancelConsent();
      expect(await r1).toEqual({ ok: false, error: 'Đã hủy ghi cuộc họp.' });

      const r2 = await rejectRaceCtrl.startCapture(makeDraft({ title: 'Attempt 2 Fails' }));
      expect(r2.ok).toBe(false);
      expect(rejectRaceStopCalls).toBe(0);

      rejectRaceGate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(rejectRaceStopCalls).toBe(1);

      const r3 = await rejectRaceCtrl.startCapture(makeDraft({ title: 'Attempt 3 Succeeds' }));
      expect(r3).toEqual({ ok: true, meetingId: 'mtg-reject-race-3' });
      await rejectRaceCtrl.stopCapture('user');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('waits in prepareForQuit() for late-resolving createDesktopMeeting orphan cleanup before resolving', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-quit-orphan-wait-'));
    try {
      const createEntered = deferred<void>();
      const createGate = deferred<void>();
      const heartbeatStarted = deferred<void>();
      const stoppedStarted = deferred<void>();
      const orphanCleanupGate = deferred<void>();
      let heartbeatDone = false;
      let stoppedDone = false;

      const controller = createCaptureController({
        capture: {
          async probe() {},
          async start() {},
          async stop() {},
          pieces: (async function* () {})(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url, init) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/create')) {
            createEntered.resolve();
            await createGate.promise;
            return json(200, { json: { meetingId: 'mtg-late-cleanup' } });
          }
          if (u.endsWith('/api/rpc/meetings/captureHeartbeat')) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { json?: { meetingId?: string; end?: boolean } };
            if (body.json?.meetingId === 'mtg-late-cleanup' && body.json?.end === true) {
              heartbeatStarted.resolve();
              await orphanCleanupGate.promise;
              heartbeatDone = true;
            }
          }
          if (u.endsWith('/api/rpc/meetings/recordingStopped')) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { json?: { meetingId?: string } };
            if (body.json?.meetingId === 'mtg-late-cleanup') {
              stoppedStarted.resolve();
              await orphanCleanupGate.promise;
              stoppedDone = true;
            }
          }
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ agendaEnabled: false }),
        onTrayState: () => undefined,
        setInterval: () => 0,
        clearInterval: () => undefined,
        quitCleanupTimeoutMs: 1_500,
        ui: {
          updateConsentState: () => undefined,
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const pendingStart = controller.startCapture(makeDraft({ title: 'Quit During Create' }));
      await createEntered.promise;

      let quitSettled = false;
      const quitPromise = controller.prepareForQuit().then(() => {
        quitSettled = true;
      });
      expect(await pendingStart).toEqual({ ok: false, error: 'Đã hủy ghi cuộc họp.' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(quitSettled).toBe(false);

      // Server finishes creating the meeting late -> cleanupOrphanMeeting begins; prepareForQuit must still wait.
      createGate.resolve();
      await Promise.all([heartbeatStarted.promise, stoppedStarted.promise]);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(quitSettled).toBe(false);
      expect(heartbeatDone).toBe(false);
      expect(stoppedDone).toBe(false);

      // Once both orphan cleanup requests finish, prepareForQuit resolves cleanly.
      orphanCleanupGate.resolve();
      await quitPromise;
      expect(quitSettled).toBe(true);
      expect(heartbeatDone).toBe(true);
      expect(stoppedDone).toBe(true);
      expect(controller.phase()).toBe('idle');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('recovers cleanly when onUnexpectedEnd fires while saveMeta is retrying instead of entering a zombie pill', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-savemeta-end-'));
    try {
      const innerStore = createDiskRecordingStore(root, testBox());
      let writeMetaAttempts = 0;
      const metaRetrying = deferred<void>();
      const metaRetryGate = deferred<void>();
      const store = {
        ...innerStore,
        async writeMeta(id: string, meta: Parameters<typeof innerStore.writeMeta>[1]) {
          writeMetaAttempts += 1;
          if (writeMetaAttempts === 1) {
            throw new Error('EBUSY: transient writeMeta failure');
          }
          if (writeMetaAttempts === 2) {
            metaRetrying.resolve();
            await metaRetryGate.promise;
          }
          return innerStore.writeMeta(id, meta);
        },
      };

      let captureOpts: CaptureStartOptions | undefined;
      let stopCalls = 0;
      let showPillCalls = 0;
      let createSeq = 0;
      const consentViews: ConsentWindowViewState[] = [];
      const trayPatches: Array<Partial<CaptureTrayState>> = [];
      const stoppedPayloads: Array<Record<string, unknown>> = [];

      const controller = createCaptureController({
        capture: {
          async probe() {},
          async start(_source, _key, opts) {
            captureOpts = opts;
          },
          async stop() {
            stopCalls += 1;
          },
          get pieces() {
            return (async function* () {})();
          },
        },
        recordingStore: store,
        fetch: async (url, init) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/create')) {
            createSeq += 1;
            return json(200, { json: { meetingId: `mtg-meta-${createSeq}` } });
          }
          if (u.endsWith('/api/rpc/meetings/recordingStopped')) {
            stoppedPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          }
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ agendaEnabled: false }),
        onTrayState: (patch) => trayPatches.push(patch),
        setInterval: () => 0,
        clearInterval: () => undefined,
        ui: {
          updateConsentState: (view) => consentViews.push(view),
          showPill: () => {
            showPillCalls += 1;
          },
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const startPromise = controller.startCapture(makeDraft({ title: 'Early Crash During saveMeta' }));
      await metaRetrying.promise;
      expect(controller.phase()).toBe('preparing');

      // Native helper / audio device drops while saveMeta is retrying (before active is assigned).
      captureOpts?.onUnexpectedEnd?.('device_lost');
      metaRetryGate.resolve();

      const outcome = await startPromise;
      expect(outcome.ok).toBe(false);
      expect(outcome.error).toContain('ngắt kết nối');
      expect(showPillCalls).toBe(0);
      expect(stopCalls).toBe(1);
      expect(controller.phase()).toBe('consent');
      expect(controller.activeMeetingId()).toBeNull();
      expect(consentViews.at(-1)).toMatchObject({ busy: false, error: outcome.error });
      expect(trayPatches.some((p) => p.phase === 'idle')).toBe(true);
      expect(trayPatches.at(-1)?.phase).toBe('consent');
      expect(stoppedPayloads).toHaveLength(1);
      expect((stoppedPayloads[0]?.json as Record<string, unknown>)?.reason).toBe('mic_lost');

      // Controller is completely clean so a fresh recording can start right away from consent.
      const nextStart = await controller.startCapture(makeDraft({ title: 'Recovered Second Meeting' }));
      expect(nextStart).toEqual({ ok: true, meetingId: 'mtg-meta-2' });
      expect(showPillCalls).toBe(1);
      await controller.stopCapture('user');
      expect(controller.phase()).toBe('idle');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('serializes stopCapture() behind an in-flight pauseCapture() so capture.pause() finishes before capture.stop()', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-stop-after-pause-'));
    try {
      const ipcTrace: string[] = [];
      const pauseStarted = deferred<void>();
      const pauseGate = deferred<void>();
      let releasePieces: (() => void) | null = null;
      let piecesEnded = false;

      const controller = createCaptureController({
        capture: {
          async start() {},
          async pause() {
            ipcTrace.push('pause:start');
            pauseStarted.resolve();
            await pauseGate.promise;
            ipcTrace.push('pause:end');
          },
          async stop() {
            ipcTrace.push('stop:start');
            piecesEnded = true;
            releasePieces?.();
            ipcTrace.push('stop:end');
          },
          pieces: (async function* () {
            yield { sequence: 0, offsetMs: 0, mimeType: 'audio/webm', data: new Uint8Array([1, 2, 3, 4]) };
            if (!piecesEnded) {
              await new Promise<void>((resolve) => {
                releasePieces = resolve;
              });
            }
          })(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: MEETING_ID } });
          if (u.includes('/media')) return json(200, { fileId: 'file-pause-stop' });
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ agendaEnabled: false }),
        onTrayState: () => undefined,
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

      await controller.startCapture(makeDraft());

      const pausePromise = controller.pauseCapture();
      await pauseStarted.promise;
      expect(ipcTrace).toEqual(['pause:start']);

      const stopPromise = controller.stopCapture('user');
      await new Promise((resolve) => setTimeout(resolve, 10));
      // capture.stop() must wait until capture.pause() settles.
      expect(ipcTrace).toEqual(['pause:start']);

      pauseGate.resolve();
      const [pauseOutcome] = await Promise.all([pausePromise, stopPromise]);
      expect(pauseOutcome).toEqual({ ok: false });
      expect(ipcTrace).toEqual(['pause:start', 'pause:end', 'stop:start', 'stop:end']);
      expect(controller.phase()).toBe('idle');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('zeroes assembled audio and resets to idle when hidePill or onUploadFailed throws during stopCapture()', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-stop-finally-'));
    try {
      const makeScenario = async (mode: 'hidePill' | 'onUploadFailed') => {
        const innerStore = createDiskRecordingStore(root, testBox());
        let assembledRef: Uint8Array | null = null;
        const store = {
          ...innerStore,
          async assemble(id: string) {
            const buf = await innerStore.assemble(id);
            assembledRef = buf;
            return buf;
          },
        };
        const trayPatches: Array<Partial<CaptureTrayState>> = [];
        const stoppedPayloads: Array<Record<string, unknown>> = [];
        let createSeq = 0;
        let stopCalls = 0;
        let throwOnce = true;

        const makePieces = () => {
          let done = false;
          let release: (() => void) | null = null;
          const iter = (async function* () {
            yield { sequence: 0, offsetMs: 0, mimeType: 'audio/webm', data: new Uint8Array([42, 43, 44, 45]) };
            if (!done) {
              await new Promise<void>((resolve) => {
                release = resolve;
              });
            }
          })();
          return {
            iter,
            finish() {
              done = true;
              release?.();
            },
          };
        };
        let activeStream = makePieces();
        const chunkWritten = deferred<void>();
        const origAppend = store.appendChunk.bind(store);
        store.appendChunk = async (id: string, seq: number, bytes: Uint8Array) => {
          await origAppend(id, seq, bytes);
          if (seq === 0) chunkWritten.resolve();
        };

        const logs: string[] = [];
        const controller = createCaptureController({
          capture: {
            async start() {
              activeStream = makePieces();
            },
            async stop() {
              stopCalls += 1;
              activeStream.finish();
            },
            get pieces() {
              return activeStream.iter;
            },
          },
          recordingStore: store,
          fetch: async (url, init) => {
            const u = String(url);
            if (u.endsWith('/api/rpc/meetings/create')) {
              createSeq += 1;
              return json(200, { json: { meetingId: `mtg-${mode}-${createSeq}` } });
            }
            if (u.includes('/media')) {
              return mode === 'onUploadFailed' ? json(500, { code: 'INTERNAL_ERROR' }) : json(200, { fileId: 'file-ok' });
            }
            if (u.endsWith('/api/rpc/meetings/recordingStopped')) {
              stoppedPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
            }
            return json(200, { json: { open: true } });
          },
          listWindows: async () => [],
          getSession: () => makeSession({ agendaEnabled: false }),
          onTrayState: (patch) => trayPatches.push(patch),
          onUploadFailed: () => {
            if (mode === 'onUploadFailed' && throwOnce) {
              throwOnce = false;
              throw new Error('onUploadFailed callback exploded');
            }
          },
          log: (msg) => logs.push(msg),
          setInterval: () => 0,
          clearInterval: () => undefined,
          ui: {
            updateConsentState: () => undefined,
            showPill: () => undefined,
            updatePill: () => undefined,
            hidePill: () => {
              if (mode === 'hidePill' && throwOnce) {
                throwOnce = false;
                throw new Error('hidePill window destroyed');
              }
            },
            closeConsent: () => undefined,
          },
        });

        await controller.startCapture(makeDraft({ title: `Throw ${mode}` }));
        await chunkWritten.promise;

        await controller.stopCapture('user');
        if (mode === 'onUploadFailed') {
          expect(stoppedPayloads).toHaveLength(1);
          expect(logs.some((m) => m.includes('onUploadFailed callback failed') && m.includes('onUploadFailed callback exploded'))).toBe(true);
        }

        expect(stopCalls).toBe(1);
        expect(assembledRef).not.toBeNull();
        expect(Array.from(assembledRef!)).toEqual([0, 0, 0, 0]);
        expect(controller.phase()).toBe('idle');
        expect(controller.activeMeetingId()).toBeNull();
        expect(trayPatches.at(-1)?.phase).toBe('idle');

        // A new recording can start immediately after the throw recovery.
        const second = await controller.startCapture(makeDraft({ title: `Restart after ${mode}` }));
        expect(second).toEqual({ ok: true, meetingId: `mtg-${mode}-2` });
        await controller.stopCapture('user');
        expect(controller.phase()).toBe('idle');
      };

      await makeScenario('hidePill');
      await makeScenario('onUploadFailed');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('capture controller tenancy fencing, post-activation isolation, cancelConsent races, quit heartbeat, and IPC guards (#10390)', () => {
  it('resets agenda state on org switch and prevents prior org eventTitle from leaking into a new recording pill', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-org-agenda-fence-'));
    try {
      let currentSession: CaptureSessionInfo | null = makeSession({ orgId: 'org-a', userId: 'usr-a', token: 'crx_org_a_token' });
      const consentViews: ConsentWindowViewState[] = [];
      const pills: PillViewState[] = [];
      let orgBAgendaGate: ReturnType<typeof deferred<Response>> | null = null;
      let createSeq = 0;

      const controller = createCaptureController({
        capture: {
          async probe() {},
          async start() {},
          async stop() {},
          get pieces() {
            return (async function* () {})();
          },
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/captureSuggest')) {
            if (currentSession?.orgId === 'org-a') {
              return json(200, {
                json: {
                  enabled: true,
                  events: [
                    {
                      id: 'evt-shared-id',
                      title: 'Confidential Org A Board Review',
                      startsAt: '2026-12-19T10:00:00.000Z',
                      endsAt: '2026-12-19T10:30:00.000Z',
                      joinHost: 'meet.google.com',
                    },
                  ],
                  suggestedId: 'evt-shared-id',
                },
              });
            }
            if (orgBAgendaGate) return orgBAgendaGate.promise;
            return json(200, { json: { enabled: true, events: [], suggestedId: null } });
          }
          if (u.endsWith('/api/rpc/meetings/create')) {
            createSeq += 1;
            return json(200, { json: { meetingId: `mtg-org-${createSeq}` } });
          }
          return json(200, { json: { open: true, projects: [], parties: [] } });
        },
        listWindows: async () => [],
        getSession: () => currentSession,
        onTrayState: () => undefined,
        setInterval: () => 0,
        clearInterval: () => undefined,
        ui: {
          updateConsentState: (view) => consentViews.push(view),
          showPill: (pill) => pills.push(pill),
          updatePill: (pill) => pills.push(pill),
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      // Org A populates agenda cache with a confidential event title.
      const viewA = await controller.openConsent({ preselectedEventId: 'evt-shared-id' });
      expect(viewA.agendaEvents.map((e) => e.title)).toEqual(['Confidential Org A Board Review']);
      expect(viewA.suggestedEventId).toBe('evt-shared-id');
      expect(viewA.preselectedEventId).toBe('evt-shared-id');
      controller.cancelConsent();

      // Switch to Org B without calling openConsent yet -> startCapture with Org A's event id must NOT leak Org A's title.
      currentSession = makeSession({ orgId: 'org-b', userId: 'usr-b', token: 'crx_org_b_token', agendaEnabled: true });
      const startedBDirect = await controller.startCapture(makeDraft({ title: 'Org B Meeting', agendaId: 'evt-shared-id' }));
      expect(startedBDirect).toEqual({ ok: true, meetingId: 'mtg-org-1' });
      expect(pills.at(-1)?.eventTitle).toBe('Sự kiện lịch');
      expect(pills.at(-1)?.eventTitle).not.toContain('Confidential Org A');
      await controller.stopCapture('user');

      // Re-seed Org A, then openConsent on Org B while Org B's agenda fetch is still pending -> stale Org A agenda is cleared immediately.
      currentSession = makeSession({ orgId: 'org-a', userId: 'usr-a', token: 'crx_org_a_token' });
      await controller.openConsent();
      controller.cancelConsent();

      currentSession = makeSession({ orgId: 'org-b', userId: 'usr-b', token: 'crx_org_b_token' });
      orgBAgendaGate = deferred<Response>();
      const openBPromise = controller.openConsent({ preselectedEventId: 'evt-shared-id' });
      // Even before Org B agenda resolves, reportConsentError (which reads currentView) sees zero Org A events.
      controller.reportConsentError('check-org-b');
      expect(consentViews.at(-1)?.agendaEvents).toEqual([]);
      expect(consentViews.at(-1)?.suggestedEventId).toBeNull();

      orgBAgendaGate.resolve(json(500, { code: 'INTERNAL_ERROR' }));
      const viewB = await openBPromise;
      expect(viewB.agendaEvents).toEqual([]);
      expect(viewB.suggestedEventId).toBeNull();
      expect(viewB.preselectedEventId).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('aborts and cleans up cleanly when the user switches org or signs out across startCapture async awaits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-mid-start-session-'));
    try {
      type PauseStep = 'probe' | 'create' | 'prepareDir' | 'captureStart' | 'saveMeta';
      for (const step of ['probe', 'create', 'prepareDir', 'captureStart', 'saveMeta'] as const satisfies readonly PauseStep[]) {
        let currentSession: CaptureSessionInfo | null = makeSession({ orgId: 'org-1', userId: 'usr-1', token: 'crx_org1_token', agendaEnabled: false });
        const entered = deferred<void>();
        const gate = deferred<void>();
        let createCalls = 0;
        let captureStartCalls = 0;
        let captureStopCalls = 0;
        let closeConsentCalls = 0;
        let showPillCalls = 0;
        const removedIds: string[] = [];
        const orphanCalls: Array<{ url: string; auth: string | null }> = [];

        const innerStore = createDiskRecordingStore(root, testBox());
        const store = {
          ...innerStore,
          async prepareDir(id: string) {
            if (step === 'prepareDir') {
              entered.resolve();
              await gate.promise;
            }
            return innerStore.prepareDir(id);
          },
          async writeMeta(id: string, meta: Parameters<typeof innerStore.writeMeta>[1]) {
            if (step === 'saveMeta') {
              entered.resolve();
              await gate.promise;
            }
            return innerStore.writeMeta(id, meta);
          },
          async remove(id: string) {
            removedIds.push(id);
            return innerStore.remove(id);
          },
        };

        const controller = createCaptureController({
          capture: {
            async probe() {
              if (step === 'probe') {
                entered.resolve();
                await gate.promise;
              }
            },
            async start() {
              captureStartCalls += 1;
              if (step === 'captureStart') {
                entered.resolve();
                await gate.promise;
              }
            },
            async stop() {
              captureStopCalls += 1;
            },
            get pieces() {
              return (async function* () {})();
            },
          },
          recordingStore: store,
          fetch: async (url, init) => {
            const u = String(url);
            const headers = new Headers(init?.headers);
            if (u.endsWith('/api/rpc/meetings/create')) {
              createCalls += 1;
              if (step === 'create') {
                entered.resolve();
                await gate.promise;
              }
              return json(200, { json: { meetingId: `mtg-mid-${step}` } });
            }
            if (u.endsWith('/api/rpc/meetings/captureHeartbeat') || u.endsWith('/api/rpc/meetings/recordingStopped')) {
              orphanCalls.push({ url: u, auth: headers.get('authorization') });
            }
            return json(200, { json: { open: true } });
          },
          listWindows: async () => [],
          getSession: () => currentSession,
          onTrayState: () => undefined,
          setInterval: () => 0,
          clearInterval: () => undefined,
          ui: {
            updateConsentState: () => undefined,
            showPill: () => {
              showPillCalls += 1;
            },
            updatePill: () => undefined,
            hidePill: () => undefined,
            closeConsent: () => {
              closeConsentCalls += 1;
            },
          },
        });

        const startPromise = controller.startCapture(makeDraft({ title: `Mid-start ${step}` }));
        await entered.promise;

        // Switch org on odd steps, sign out completely on even steps.
        currentSession = step === 'saveMeta' || step === 'probe'
          ? null
          : makeSession({ orgId: 'org-2', userId: 'usr-2', token: 'crx_org2_token', agendaEnabled: false });
        gate.resolve();

        const outcome = await startPromise;
        expect(outcome.ok).toBe(false);
        expect(showPillCalls).toBe(0);
        expect(closeConsentCalls).toBe(1);
        expect(controller.phase()).toBe('idle');
        expect(controller.activeMeetingId()).toBeNull();
        expect(removedIds.length).toBeGreaterThanOrEqual(1);

        if (step === 'probe') {
          expect(createCalls).toBe(0);
          expect(captureStartCalls).toBe(0);
        } else {
          expect(createCalls).toBe(1);
          expect(orphanCalls.some((c) => c.url.endsWith('/captureHeartbeat') && c.auth === 'Bearer crx_org1_token')).toBe(true);
          expect(orphanCalls.some((c) => c.url.endsWith('/recordingStopped') && c.auth === 'Bearer crx_org1_token')).toBe(true);
        }
        if (step === 'captureStart' || step === 'saveMeta') {
          expect(captureStopCalls).toBe(1);
        } else {
          expect(captureStartCalls).toBe(0);
          expect(captureStopCalls).toBe(0);
        }
      }
      // Also cover session change while awaiting prevCleanup from a prior cancelled start.
      let prevCleanupSession: CaptureSessionInfo | null = makeSession({ orgId: 'org-1', userId: 'usr-1', token: 'crx_org1_token', agendaEnabled: false });
      const prevRemoveEntered = deferred<void>();
      const prevRemoveGate = deferred<void>();
      let prevProbeCalls = 0;
      let prevRemoveCalls = 0;
      const prevInnerStore = createDiskRecordingStore(root, testBox());
      const prevCtrl = createCaptureController({
        capture: {
          async probe() {
            prevProbeCalls += 1;
            if (prevProbeCalls === 1) throw new Error('probe fail 1');
          },
          async start() {},
          async stop() {},
          get pieces() {
            return (async function* () {})();
          },
        },
        recordingStore: {
          ...prevInnerStore,
          async remove(id: string) {
            prevRemoveCalls += 1;
            if (prevRemoveCalls === 1) {
              prevRemoveEntered.resolve();
              await prevRemoveGate.promise;
            }
            return prevInnerStore.remove(id);
          },
        },
        fetch: async () => json(200, { json: { open: true } }),
        listWindows: async () => [],
        getSession: () => prevCleanupSession,
        onTrayState: () => undefined,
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
      const firstFailed = prevCtrl.startCapture(makeDraft({ title: 'First Failing Start' }));
      await prevRemoveEntered.promise;
      prevCtrl.cancelConsent();
      const secondStart = prevCtrl.startCapture(makeDraft({ title: 'Second Waiting PrevCleanup' }));
      prevCleanupSession = makeSession({ orgId: 'org-2', userId: 'usr-2', token: 'crx_org2_token', agendaEnabled: false });
      prevRemoveGate.resolve();
      await firstFailed;
      const secondRes = await secondStart;
      expect(secondRes.ok).toBe(false);
      expect(prevProbeCalls).toBe(1);
      expect(prevCtrl.phase()).toBe('idle');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('isolates synchronous throws in post-activation UI/template callbacks so active recording stays healthy', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-post-activation-iso-'));
    try {
      const logs: string[] = [];
      const called: string[] = [];
      let releasePieces: (() => void) | null = null;
      let piecesEnded = false;

      const controller = createCaptureController({
        capture: {
          async probe() {},
          async start() {
            piecesEnded = false;
            releasePieces = null;
          },
          async stop() {
            piecesEnded = true;
            releasePieces?.();
          },
          get pieces() {
            return (async function* () {
              yield { sequence: 0, offsetMs: 0, mimeType: 'audio/webm', data: new Uint8Array([1, 2, 3, 4]) };
              if (!piecesEnded) {
                await new Promise<void>((resolve) => {
                  releasePieces = resolve;
                });
              }
            })();
          },
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: MEETING_ID } });
          if (u.includes('/media')) return json(200, { fileId: 'file-iso' });
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ agendaEnabled: false }),
        onSummaryTemplateUsed: () => {
          called.push('onSummaryTemplateUsed');
          throw new Error('template store sync boom');
        },
        onTrayState: (patch) => {
          if (patch.phase === 'recording') {
            called.push('onTrayState');
            throw new Error('tray update boom');
          }
        },
        log: (msg) => logs.push(msg),
        setInterval: () => 0,
        clearInterval: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          closeConsent: () => {
            called.push('closeConsent');
            throw new Error('closeConsent boom');
          },
          showPill: () => {
            called.push('showPill');
            throw new Error('showPill boom');
          },
          updatePill: () => undefined,
          hidePill: () => undefined,
        },
      });

      const started = await controller.startCapture(makeDraft({ title: 'Isolated Post-Activation' }));
      expect(started).toEqual({ ok: true, meetingId: MEETING_ID });
      expect(controller.phase()).toBe('recording');
      expect(controller.activeMeetingId()).toBe(MEETING_ID);
      expect(called).toEqual(['onSummaryTemplateUsed', 'onTrayState', 'closeConsent', 'showPill']);
      expect(logs.some((m) => m.includes('onSummaryTemplateUsed failed'))).toBe(true);
      expect(logs.some((m) => m.includes('onTrayState(recording) failed'))).toBe(true);
      expect(logs.some((m) => m.includes('closeConsent failed'))).toBe(true);
      expect(logs.some((m) => m.includes('showPill failed'))).toBe(true);

      await controller.stopCapture('user');
      expect(controller.phase()).toBe('idle');
      expect(controller.activeMeetingId()).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('fences cancelConsent during earlyUnexpectedEnd stop and during CAPTURE_EVENT_NOT_NEAR / LINK_TARGET_NOT_FOUND refresh recovery', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-cancel-fence-'));
    try {
      // Case 1: cancelConsent during earlyUnexpectedEnd stopCapture prevents resurrecting consent phase/window.
      const innerStore = createDiskRecordingStore(root, testBox());
      const metaGate = deferred<void>();
      const metaEntered = deferred<void>();
      const stopEntered = deferred<void>();
      const stopGate = deferred<void>();
      let captureOpts: CaptureStartOptions | undefined;
      const earlyConsentViews: ConsentWindowViewState[] = [];

      const earlyCtrl = createCaptureController({
        capture: {
          async probe() {},
          async start(_source, _key, opts) {
            captureOpts = opts;
          },
          async stop() {
            stopEntered.resolve();
            await stopGate.promise;
          },
          get pieces() {
            return (async function* () {})();
          },
        },
        recordingStore: {
          ...innerStore,
          async writeMeta(id, meta) {
            metaEntered.resolve();
            await metaGate.promise;
            return innerStore.writeMeta(id, meta);
          },
        },
        fetch: async (url) => {
          if (String(url).endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: 'mtg-early-cancel' } });
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ agendaEnabled: false }),
        onTrayState: () => undefined,
        setInterval: () => 0,
        clearInterval: () => undefined,
        ui: {
          updateConsentState: (view) => earlyConsentViews.push(view),
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const earlyStart = earlyCtrl.startCapture(makeDraft({ title: 'Early Cancel' }));
      await metaEntered.promise;
      captureOpts?.onUnexpectedEnd?.('device_lost');
      metaGate.resolve();
      await stopEntered.promise;

      const viewsBeforeCancel = earlyConsentViews.length;
      earlyCtrl.cancelConsent();
      stopGate.resolve();
      const earlyRes = await earlyStart;
      expect(earlyRes).toEqual({ ok: false, error: 'Đã hủy ghi cuộc họp.' });
      expect(earlyCtrl.phase()).toBe('idle');
      expect(earlyConsentViews).toHaveLength(viewsBeforeCancel);

      // Case 2: cancelConsent during CAPTURE_EVENT_NOT_NEAR refreshAgenda and LINK_TARGET_NOT_FOUND refreshLinkTargets
      // (both plain cancel -> idle AND cancel + new openConsent epoch) never pushes stale error to consent UI.
      for (const errCode of ['CAPTURE_EVENT_NOT_NEAR', 'LINK_TARGET_NOT_FOUND'] as const) {
        const refreshEntered = deferred<void>();
        const refreshGate = deferred<Response>();
        const views: ConsentWindowViewState[] = [];
        let refreshCalls = 0;

        const ctrl = createCaptureController({
          capture: {
            async probe() {},
            async start() {},
            async stop() {},
            pieces: (async function* () {})(),
          },
          recordingStore: createDiskRecordingStore(root, testBox()),
          fetch: async (url) => {
            const u = String(url);
            if (u.endsWith('/api/rpc/meetings/create')) {
              return json(422, { code: errCode, message: 'Stale target' });
            }
            if (
              (errCode === 'CAPTURE_EVENT_NOT_NEAR' && u.endsWith('/api/rpc/meetings/captureSuggest')) ||
              (errCode === 'LINK_TARGET_NOT_FOUND' && u.endsWith('/api/rpc/meetings/linkTargets'))
            ) {
              refreshCalls += 1;
              if (refreshCalls === 1) {
                refreshEntered.resolve();
                return refreshGate.promise;
              }
            }
            return json(200, { json: { enabled: true, events: [], suggestedId: null, projects: [], parties: [], open: true } });
          },
          listWindows: async () => [],
          getSession: () => makeSession({ agendaEnabled: true }),
          onTrayState: () => undefined,
          setInterval: () => 0,
          clearInterval: () => undefined,
          ui: {
            updateConsentState: (view) => views.push(view),
            showPill: () => undefined,
            updatePill: () => undefined,
            hidePill: () => undefined,
            closeConsent: () => undefined,
          },
        });

        const startP = ctrl.startCapture(makeDraft({ title: `Recovery ${errCode}` }));
        await refreshEntered.promise;
        const countBeforeCancel = views.length;
        ctrl.cancelConsent();
        expect(ctrl.phase()).toBe('idle');

        refreshGate.resolve(json(200, { json: { enabled: true, events: [], suggestedId: null, projects: [], parties: [] } }));
        const res = await startP;
        expect(res).toEqual({ ok: false, error: 'Đã hủy ghi cuộc họp.' });
        expect(ctrl.phase()).toBe('idle');
        expect(views).toHaveLength(countBeforeCancel);

        // Also test cancelConsent + immediate new openConsent epoch before recovery refresh finishes.
        const epochEntered = deferred<void>();
        const epochGate = deferred<Response>();
        const epochViews: ConsentWindowViewState[] = [];
        let epochCalls = 0;
        const epochCtrl = createCaptureController({
          capture: {
            async probe() {},
            async start() {},
            async stop() {},
            pieces: (async function* () {})(),
          },
          recordingStore: createDiskRecordingStore(root, testBox()),
          fetch: async (url) => {
            const u = String(url);
            if (u.endsWith('/api/rpc/meetings/create')) {
              return json(422, { code: errCode, message: 'Stale target' });
            }
            if (
              (errCode === 'CAPTURE_EVENT_NOT_NEAR' && u.endsWith('/api/rpc/meetings/captureSuggest')) ||
              (errCode === 'LINK_TARGET_NOT_FOUND' && u.endsWith('/api/rpc/meetings/linkTargets'))
            ) {
              epochCalls += 1;
              if (epochCalls === 1) {
                epochEntered.resolve();
                return epochGate.promise;
              }
            }
            return json(200, { json: { enabled: true, events: [], suggestedId: null, projects: [], parties: [], open: true } });
          },
          listWindows: async () => [],
          getSession: () => makeSession({ agendaEnabled: true }),
          onTrayState: () => undefined,
          setInterval: () => 0,
          clearInterval: () => undefined,
          ui: {
            updateConsentState: (view) => epochViews.push(view),
            showPill: () => undefined,
            updatePill: () => undefined,
            hidePill: () => undefined,
            closeConsent: () => undefined,
          },
        });

        const epochStartP = epochCtrl.startCapture(makeDraft({ title: `Epoch ${errCode}` }));
        await epochEntered.promise;
        epochCtrl.cancelConsent();
        const reopened = await epochCtrl.openConsent();
        expect(reopened.error).toBeNull();
        const viewsAfterReopen = epochViews.length;

        epochGate.resolve(json(200, { json: { enabled: true, events: [], suggestedId: null, projects: [], parties: [] } }));
        const epochRes = await epochStartP;
        expect(epochRes).toEqual({ ok: false, error: 'Đã hủy ghi cuộc họp.' });
        expect(epochViews).toHaveLength(viewsAfterReopen);
        expect(epochViews.at(-1)?.error).toBeNull();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('bounds-awaits end heartbeat during prepareForQuit and catches onUploadFailed throws on unreadable recordings', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-quit-heartbeat-'));
    try {
      // Part 1: Fast-enough end heartbeat completes before prepareForQuit resolves.
      const hbStarted = deferred<void>();
      const hbGate = deferred<Response>();
      let hbCompleted = false;

      const ctrl1 = createCaptureController({
        capture: {
          async start() {},
          async stop() {},
          get pieces() {
            return (async function* () {})();
          },
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url, init) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: 'mtg-hb-wait' } });
          if (u.endsWith('/api/rpc/meetings/captureHeartbeat')) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { json?: { end?: boolean } };
            if (body.json?.end === true) {
              hbStarted.resolve();
              const res = await hbGate.promise;
              hbCompleted = true;
              return res;
            }
          }
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ agendaEnabled: false }),
        onTrayState: () => undefined,
        endHeartbeatTimeoutMs: 1_000,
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

      await ctrl1.startCapture(makeDraft({ title: 'Wait End Heartbeat' }));
      let quit1Done = false;
      const quit1 = ctrl1.prepareForQuit().then(() => {
        quit1Done = true;
      });
      await hbStarted.promise;
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(quit1Done).toBe(false);
      expect(hbCompleted).toBe(false);

      hbGate.resolve(json(200, { json: { open: false } }));
      await quit1;
      expect(hbCompleted).toBe(true);
      expect(quit1Done).toBe(true);
      expect(ctrl1.phase()).toBe('idle');

      // Part 2: Hanging end heartbeat is bounded by endHeartbeatTimeoutMs so quit never hangs.
      const hungHb = deferred<Response>();
      const ctrl2 = createCaptureController({
        capture: {
          async start() {},
          async stop() {},
          get pieces() {
            return (async function* () {})();
          },
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url, init) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: 'mtg-hb-timeout' } });
          if (u.endsWith('/api/rpc/meetings/captureHeartbeat')) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { json?: { end?: boolean } };
            if (body.json?.end === true) return hungHb.promise;
          }
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ agendaEnabled: false }),
        onTrayState: () => undefined,
        endHeartbeatTimeoutMs: 25,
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

      await ctrl2.startCapture(makeDraft({ title: 'Bounded Hanging Heartbeat' }));
      await ctrl2.prepareForQuit();
      expect(ctrl2.phase()).toBe('idle');
      hungHb.resolve(json(200, { json: { open: false } }));

      // Part 3: Unreadable recording path catches onUploadFailed throws without rejecting stopCapture.
      const unreadableLogs: string[] = [];
      const innerStore = createDiskRecordingStore(root, testBox());
      const ctrl3 = createCaptureController({
        capture: {
          async start() {},
          async stop() {},
          get pieces() {
            return (async function* () {})();
          },
        },
        recordingStore: {
          ...innerStore,
          async assemble() {
            throw new Error('corrupt sealed chunk');
          },
        },
        fetch: async (url) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: 'mtg-unreadable-cb' } });
          if (u.endsWith('/api/rpc/meetings/captureHeartbeat')) throw new Error('network down');
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ agendaEnabled: false }),
        onTrayState: () => undefined,
        onUploadFailed: () => {
          throw new Error('unreadable callback boom');
        },
        log: (msg) => unreadableLogs.push(msg),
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

      await ctrl3.startCapture(makeDraft({ title: 'Unreadable Callback Throw' }));
      await expect(ctrl3.stopCapture('user')).resolves.toBeUndefined();
      expect(ctrl3.phase()).toBe('idle');
      expect(unreadableLogs.some((m) => m.includes('onUploadFailed callback failed') && m.includes('unreadable callback boom'))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('validates malformed IPC draft/rawText inputs cleanly and serializes concurrent detachEvent clicks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-ipc-guards-'));
    try {
      let createCalls = 0;
      let detachCalls = 0;
      let detachGate: ReturnType<typeof deferred<Response>> | null = null;
      const pillUpdates: PillViewState[] = [];

      const controller = createCaptureController({
        capture: {
          async probe() {},
          async start() {},
          async stop() {},
          get pieces() {
            return (async function* () {})();
          },
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/captureSuggest')) {
            return json(200, {
              json: {
                enabled: true,
                events: [
                  {
                    id: 'evt-detach',
                    title: 'Detachable Event',
                    startsAt: '2026-12-19T10:00:00.000Z',
                    endsAt: '2026-12-19T10:30:00.000Z',
                    joinHost: 'meet.google.com',
                  },
                ],
                suggestedId: 'evt-detach',
              },
            });
          }
          if (u.endsWith('/api/rpc/meetings/create')) {
            createCalls += 1;
            return json(200, { json: { meetingId: `mtg-ipc-${createCalls}` } });
          }
          if (u.endsWith('/api/rpc/meetings/captureDetachEvent')) {
            detachCalls += 1;
            if (detachGate) return detachGate.promise;
            return json(200, { json: { detached: true } });
          }
          return json(200, { json: { open: true, projects: [], parties: [] } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ agendaEnabled: true }),
        onTrayState: () => undefined,
        setInterval: () => 0,
        clearInterval: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          showPill: () => undefined,
          updatePill: (p) => pillUpdates.push(p),
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      // Malformed drafts never throw uncaught TypeError.
      for (const badDraft of [
        null,
        undefined,
        'not-an-object',
        [],
        { title: 123, consentMethod: 'in_call_chat', consentAgreed: true, source: 'microphone' },
        { title: 'Valid', consentMethod: 'in_call_chat', consentAgreed: true, source: 'invalid-source' },
      ]) {
        const res = await controller.startCapture(badDraft as unknown as CaptureDraft);
        expect(res.ok).toBe(false);
        expect(typeof res.error).toBe('string');
      }
      expect(createCalls).toBe(0);
      expect(controller.phase()).toBe('idle');

      // Start with a real event and malformed optional fields -> succeeds without TypeError.
      await controller.openConsent();
      const started = await controller.startCapture({
        ...makeDraft({ title: 'Valid Meeting', agendaId: 'evt-detach' }),
        joinUrl: 12345 as unknown as string,
        targetPid: 'not-a-pid' as unknown as number,
      });
      expect(started).toEqual({ ok: true, meetingId: 'mtg-ipc-1' });

      // Non-string rawText in appendQuickNote returns EMPTY_NOTE cleanly.
      for (const badText of [null, undefined, 42, {}, []]) {
        const noteRes = await controller.appendQuickNote(badText as unknown as string);
        expect(noteRes).toEqual({ ok: false, code: 'EMPTY_NOTE' });
      }

      // Concurrent detachEvent double-click fires ONE RPC; failed RPC clears the lock so retry succeeds.
      detachGate = deferred<Response>();
      const failClick1 = controller.detachEvent();
      const failClick2 = controller.detachEvent();
      expect(detachCalls).toBe(1);
      detachGate.resolve(json(500, { code: 'INTERNAL_ERROR' }));
      expect(await Promise.all([failClick1, failClick2])).toEqual([{ ok: false }, { ok: false }]);
      expect(pillUpdates).toHaveLength(0);

      // Retry with concurrent double-click -> fires ONE fresh RPC and updates pill once.
      detachGate = deferred<Response>();
      const okClick1 = controller.detachEvent();
      const okClick2 = controller.detachEvent();
      expect(detachCalls).toBe(2);
      detachGate.resolve(json(200, { json: { detached: true } }));
      expect(await Promise.all([okClick1, okClick2])).toEqual([{ ok: true }, { ok: true }]);
      expect(pillUpdates).toHaveLength(1);
      expect(pillUpdates[0]?.eventDetached).toBe(true);

      await controller.stopCapture('user');
      expect(controller.phase()).toBe('idle');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
