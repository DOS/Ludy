// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for desktop capture pipeline: meeting window recognition, RMS silence alerts, live chunk queue,
// local disk recovery store, consent-before-audio ordering, Win10 fallback policy, 409 handling, and build skip on non-win32.
import { execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { testBox } from './support/recording-box.ts';
import {
  createCaptureController,
  MAC_SILENT_LOOPBACK_WARNING_TEXT,
  pillWindowHeight,
  STRICT_CONSENT_POLICY_MESSAGE,
  type CaptureDraft,
  type CaptureSessionInfo,
  type ConsentWindowViewState,
  type PillViewState,
} from '../src/capture/controller.ts';
import {
  createDesktopCaptureModule,
  createPcmFrameChunker,
  type ElectronWorkerBridge,
} from '../src/capture/desktop-capture.ts';
import {
  CaptureCancelledError,
  ProcessLoopbackUnsupportedError,
  type CaptureAudioHealth,
  type CaptureModule,
  type CaptureStartOptions,
} from '../src/capture/interface.ts';
import { createSilenceMonitor, rmsFloat32, rmsInt16Interleaved } from '../src/capture/levels.ts';
import { createDesktopLiveSender, createDiskRecordingStore } from '../src/capture/live-sender.ts';
import { PCM_WORKLET_NAME, registerPcmWorklet } from '../src/capture/ui/pcm-worklet.ts';
import { bootCaptureWorker } from '../src/capture/ui/worker.ts';
import {
  classifyMeetingWindow,
  listMeetingWindows,
  sanitizePastedJoinUrl,
  selectOfferedWindows,
} from '../src/capture/windows.ts';
import type { FetchLike } from '../src/exchange.ts';
import type { CaptureTrayState } from '../src/tray-model.ts';

const TOKEN = `crx_${'d'.repeat(43)}`;
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function makeDraft(overrides: Partial<CaptureDraft> = {}): CaptureDraft {
  return {
    title: 'Weekly Team Sync',
    consentMethod: 'told_at_start',
    consentAgreed: true,
    noticeLanguage: 'vi',
    liveNotes: false,
    source: 'system-audio-and-microphone',
    ...overrides,
  };
}

function makeSession(overrides: Partial<CaptureSessionInfo> = {}): CaptureSessionInfo {
  return {
    ludyUrl: 'https://ludy.example.vn',
    token: TOKEN,
    uploads: 'direct',
    meetingsEnabled: true,
    agendaEnabled: true,
    ...overrides,
  };
}

describe('meeting window classification & join URL sanitization', () => {
  it('recognizes Zoom, Microsoft Teams (classic & new), Zalo PC, and Slack by executable basename', () => {
    const raw = [
      { hwnd: '0x1', pid: 101, exe: 'Zoom.exe', title: 'Zoom Meeting' },
      { hwnd: '0x2', pid: 102, exe: 'ms-teams.exe', title: 'Design Review | Microsoft Teams' },
      { hwnd: '0x3', pid: 103, exe: 'Teams.exe', title: 'Classic Teams' },
      { hwnd: '0x4', pid: 104, exe: 'Zalo.exe', title: 'Zalo Call' },
      { hwnd: '0x5', pid: 105, exe: 'Slack.exe', title: 'Huddle - #eng - Slack' },
      { hwnd: '0x6', pid: 106, exe: 'chrome.exe', title: 'Google Meet' },
      { hwnd: '0x7', pid: 107, exe: 'Zoom.exe', title: 'Default IME' },
      { hwnd: '0x8', pid: 101, exe: 'Zoom.exe', title: 'Zoom Toolbar Duplicate PID' },
      { hwnd: '0x9', pid: 108, exe: 'ZOOM.EXE', title: 'Uppercase Zoom' },
      { hwnd: '0xa', pid: 109, exe: 'constructor', title: 'Spoof' },
      { hwnd: '0xb', pid: 110, exe: '__proto__', title: 'Spoof' },
      { hwnd: '0xc', pid: 111, exe: 'toString', title: 'Spoof' },
      { hwnd: '0xd', pid: 112, exe: 'valueOf', title: 'Spoof' },
    ];
    expect(classifyMeetingWindow(raw[5]!)).toBeNull();
    expect(classifyMeetingWindow(raw[6]!)).toBeNull();
    expect(classifyMeetingWindow(raw[9]!)).toBeNull();
    expect(classifyMeetingWindow(raw[10]!)).toBeNull();
    expect(classifyMeetingWindow(raw[11]!)).toBeNull();
    expect(classifyMeetingWindow(raw[12]!)).toBeNull();
    const offered = selectOfferedWindows(raw);
    expect(offered.map((w) => ({ pid: w.pid, client: w.client, appName: w.appName }))).toEqual([
      { pid: 101, client: 'zoom', appName: 'Zoom' },
      { pid: 102, client: 'teams', appName: 'Microsoft Teams' },
      { pid: 103, client: 'teams', appName: 'Microsoft Teams' },
      { pid: 104, client: 'zalo', appName: 'Zalo PC' },
      { pid: 105, client: 'slack', appName: 'Slack' },
      { pid: 108, client: 'zoom', appName: 'Zoom' },
    ]);
  });

  it('keeps only clean https join origin + path and drops query tokens or insecure URLs', () => {
    expect(sanitizePastedJoinUrl('https://meet.google.com/abc-defg-hij?authuser=1#frag')).toBe('https://meet.google.com/abc-defg-hij');
    expect(sanitizePastedJoinUrl('https://zoom.us/j/123456?pwd=secret')).toBe('https://zoom.us/j/123456');
    expect(sanitizePastedJoinUrl('http://zoom.us/j/123')).toBeUndefined();
    expect(sanitizePastedJoinUrl('https://user:pass@zoom.us/j/123')).toBeUndefined();
    expect(sanitizePastedJoinUrl('not a url')).toBeUndefined();
  });

  it('parses helper --list-windows JSON safely and tolerates non-zero exit', async () => {
    const windows = await listMeetingWindows({
      platform: 'win32',
      exePath: 'C:\\fake\\ludy-wasapi-loopback.exe',
      exec: async () => ({
        code: 0,
        stdout: JSON.stringify([{ hwnd: '0x11', pid: 400, exe: 'Zalo.exe', title: 'Cuoc goi' }]),
        stderr: '',
      }),
    });
    expect(windows).toEqual([{ hwnd: '0x11', pid: 400, client: 'zalo', appName: 'Zalo PC', title: 'Cuoc goi' }]);

    const empty = await listMeetingWindows({
      platform: 'win32',
      exePath: 'C:\\fake\\ludy-wasapi-loopback.exe',
      exec: async () => ({ code: 1, stdout: '', stderr: 'fail' }),
    });
    expect(empty).toEqual([]);
  });
});

describe('RMS levels & silence monitor', () => {
  it('computes RMS on Int16 PCM and Float32 samples and alerts once after consecutive silent ticks', () => {
    const silence = new Uint8Array(16);
    expect(rmsInt16Interleaved(silence)).toBe(0);
    expect(rmsFloat32(new Float32Array(16))).toBe(0);

    const loud = new Uint8Array(4);
    const dv = new DataView(loud.buffer);
    dv.setInt16(0, 16384, true);
    dv.setInt16(2, -16384, true);
    expect(rmsInt16Interleaved(loud)).toBeCloseTo(0.5, 4);
    expect(rmsFloat32(new Float32Array([0.5, -0.5]))).toBeCloseTo(0.5, 6);

    const monitor = createSilenceMonitor({ checkLoopback: true, checkMic: true, silenceThreshold: 1e-4, ticksBeforeAlert: 7 });
    for (let i = 0; i < 6; i += 1) {
      const snap = monitor.recordTick(0, 0.05);
      expect(snap.newlyTriggered).toEqual([]);
      expect(snap.newlyRecovered).toEqual([]);
      expect(snap.loopbackActivity).toBe('active');
      expect(snap.micActivity).toBe('active');
    }
    const triggered = monitor.recordTick(0, 0.05);
    expect(triggered.loopbackSilent).toBe(true);
    expect(triggered.micSilent).toBe(false);
    expect(triggered.loopbackActivity).toBe('silent');
    expect(triggered.micActivity).toBe('active');
    expect(triggered.newlyTriggered).toEqual(['silent-loopback']);
    expect(triggered.newlyRecovered).toEqual([]);

    const repeated = monitor.recordTick(Number.NaN, 0);
    expect(repeated.newlyTriggered).toEqual([]);
    expect(repeated.newlyRecovered).toEqual([]);
    expect(repeated.loopbackActivity).toBe('silent');

    // Dual-track silence: 6 more silent mic ticks trigger silent-mic while loopback stays silent.
    for (let i = 0; i < 5; i += 1) {
      const s = monitor.recordTick(0, 0);
      expect(s.newlyTriggered).toEqual([]);
    }
    const bothSilent = monitor.recordTick(0, 0);
    expect(bothSilent.newlyTriggered).toEqual(['silent-mic']);
    expect(bothSilent.loopbackActivity).toBe('silent');
    expect(bothSilent.micActivity).toBe('silent');

    // Independent partial recovery: loopback resumes first while mic stays silent.
    const loopbackBack = monitor.recordTick(0.02, 0);
    expect(loopbackBack.loopbackSilent).toBe(false);
    expect(loopbackBack.micSilent).toBe(true);
    expect(loopbackBack.loopbackActivity).toBe('active');
    expect(loopbackBack.micActivity).toBe('silent');
    expect(loopbackBack.newlyRecovered).toEqual(['silent-loopback']);

    // Mic resumes on next tick -> emits silent-mic recovery once; subsequent active tick emits nothing.
    const micBack = monitor.recordTick(0.02, 0.02);
    expect(micBack.loopbackSilent).toBe(false);
    expect(micBack.micSilent).toBe(false);
    expect(micBack.newlyRecovered).toEqual(['silent-mic']);
    const steady = monitor.recordTick(0.02, 0.02);
    expect(steady.newlyRecovered).toEqual([]);
  });
});

describe('live sender & disk recovery store', () => {
  it('keeps header seq 0 during queue overflow, retries transient 503, and stops permanently on 409', async () => {
    const sentSeqs: number[] = [];
    let attempts = 0;
    let releaseFirstSend: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      releaseFirstSend = resolve;
    });
    const sender = createDesktopLiveSender({
      maxQueue: 2,
      maxRetries: 2,
      baseDelayMs: 1,
      sleep: async () => undefined,
      send: async (piece) => {
        if (piece.seq === 0) await gate;
        attempts += 1;
        if (attempts === 1) throw Object.assign(new Error('busy'), { status: 503 });
        sentSeqs.push(piece.seq);
      },
    });
    sender.push(new Uint8Array([1]), 'audio/webm', 15000);
    sender.push(new Uint8Array([2]), 'audio/webm', 15000);
    sender.push(new Uint8Array([3]), 'audio/webm', 15000);
    sender.push(new Uint8Array([4]), 'audio/webm', 15000);
    releaseFirstSend!();
    await sender.finish({ timeoutMs: 2000 });
    expect(sentSeqs).toEqual([0, 2, 3]);
    expect(sender.status().dropped).toBe(1);

    const permanentSender = createDesktopLiveSender({
      maxRetries: 3,
      sleep: async () => undefined,
      send: async () => {
        throw Object.assign(new Error('conflict'), { status: 409 });
      },
    });
    permanentSender.push(new Uint8Array([9]), 'audio/webm', 15000);
    await permanentSender.finish({ timeoutMs: 1000 });
    expect(permanentSender.status().stopped).toBe(true);
    expect(permanentSender.status().dropped).toBe(1);
  });

  it('writes ordered chunks to disk, assembles identically, and removes recovery directory cleanly', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-store-'));
    try {
      const store = createDiskRecordingStore(root, testBox());
      await store.prepareDir('rec-1');
      await store.appendChunk('rec-1', 1, new Uint8Array([4, 5]));
      await store.appendChunk('rec-1', 0, new Uint8Array([1, 2, 3]));
      const assembled = await store.assemble('rec-1');
      expect(Array.from(assembled)).toEqual([1, 2, 3, 4, 5]);
      await store.remove('rec-1');
      expect(await readdir(join(root, 'recordings'))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('capture controller (consent, Win10 fallback policy, 409 lock, heartbeat, upload)', () => {
  it('blocks missing consent before probing audio or calling the server', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-ctrl-'));
    try {
      let fetchCalls = 0;
      let startCalls = 0;
      const consentViews: ConsentWindowViewState[] = [];
      const controller = createCaptureController({
        capture: {
          async start() {
            startCalls += 1;
          },
          async stop() {},
          pieces: (async function* () {})(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async () => {
          fetchCalls += 1;
          return json(200, {});
        },
        listWindows: async () => [],
        getSession: () => makeSession(),
        onTrayState: () => undefined,
        ui: {
          updateConsentState: (s) => consentViews.push(s),
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });
      const res = await controller.startCapture(makeDraft({ consentAgreed: false }));
      expect(res.ok).toBe(false);
      expect(startCalls).toBe(0);
      expect(fetchCalls).toBe(0);
      expect(consentViews.at(-1)?.error).toContain('xác nhận');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('never falls back silently on Win10 unsupported loopback until user ticks allowSystemFallback', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-win10-'));
    try {
      const seenFallbackFlags: Array<boolean | undefined> = [];
      let createCalls = 0;
      const consentViews: ConsentWindowViewState[] = [];
      const capture: CaptureModule = {
        async probe(_s, _k, options) {
          seenFallbackFlags.push(options?.allowSystemFallback);
          if (!options?.allowSystemFallback) throw new ProcessLoopbackUnsupportedError();
        },
        async start(_s, _k, options) {
          if (!options?.allowSystemFallback) throw new ProcessLoopbackUnsupportedError();
        },
        async stop() {},
        pieces: (async function* () {})(),
      };
      const controller = createCaptureController({
        capture,
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url) => {
          if (String(url).endsWith('/api/rpc/meetings/create')) {
            createCalls += 1;
            return json(200, { json: { meetingId: 'm-win10' } });
          }
          return json(200, {});
        },
        listWindows: async () => [],
        getSession: () => makeSession(),
        onTrayState: () => undefined,
        ui: {
          updateConsentState: (s) => consentViews.push(s),
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const first = await controller.startCapture(makeDraft({ noticeLanguage: 'en' }));
      expect(first.ok).toBe(false);
      expect(first.systemFallbackRequired).toBe(true);
      expect(createCalls).toBe(0);
      expect(consentViews.at(-1)?.systemFallbackRequired).toBe(true);
      expect(consentViews.at(-1)?.error).toContain('Phiên bản Windows này chưa hỗ trợ tách âm thanh riêng từng ứng dụng');

      const second = await controller.startCapture(makeDraft({ noticeLanguage: 'en', allowSystemFallback: true }));
      expect(second).toEqual({ ok: true, meetingId: 'm-win10' });
      expect(seenFallbackFlags).toEqual([undefined, true]);
      await controller.stopCapture('user');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('stops cleanly on 409 CAPTURE_ALREADY_RUNNING with zero audio capture started or stored', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-409-'));
    try {
      let probed = false;
      let started = false;
      const store = createDiskRecordingStore(root, testBox());
      const sentUrls: string[] = [];
      const controller = createCaptureController({
        capture: {
          async probe() {
            probed = true;
          },
          async start() {
            started = true;
          },
          async stop() {},
          pieces: {
            async *[Symbol.asyncIterator]() {
              yield { sequence: 0, offsetMs: 0, mimeType: 'audio/webm', data: new Uint8Array([1, 2, 3]) };
            },
          },
        },
        recordingStore: store,
        fetch: async (url) => {
          sentUrls.push(String(url));
          return json(409, {
            code: 'CAPTURE_ALREADY_RUNNING',
            message: 'Already recording',
            data: { kind: 'extension', since: '2026-11-24T09:00:00.000Z' },
          });
        },
        listWindows: async () => [],
        getSession: () => makeSession(),
        onTrayState: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const res = await controller.startCapture(makeDraft());
      expect(res.ok).toBe(false);
      expect(res.error).toContain('Tiện ích Ludy đang ghi cuộc họp này từ ');
      expect(probed).toBe(true);
      expect(started).toBe(false);
      expect(sentUrls).toEqual(['https://ludy.example.vn/api/rpc/meetings/create']);
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('runs heartbeat, live chunks, silent alerts, presigned upload, and cleanup across a full recording', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-full-'));
    try {
      const requests: Array<{ url: string; method: string; body: unknown }> = [];
      const intervals: Array<{ ms: number; cb: () => void }> = [];
      const trayPatches: Array<Partial<CaptureTrayState>> = [];
      const pillsShown: PillViewState[] = [];
      const pillsUpdated: PillViewState[] = [];
      let captureOpts: CaptureStartOptions | undefined;
      let piecesStopped = false;
      let wakePieces: (() => void) | null = null;
      let clock = 10_000;

      const fetchImpl: FetchLike = async (url, init) => {
        const u = String(url);
        let body: unknown = null;
        if (typeof init?.body === 'string') {
          try {
            body = JSON.parse(init.body);
          } catch {
            body = init.body;
          }
        }
        requests.push({ url: u, method: init?.method ?? 'GET', body });
        if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: 'mtg-123' } });
        if (u.endsWith('/api/rpc/meetings/captureHeartbeat')) return json(200, { json: { open: true } });
        if (u.includes('/live-chunk')) return json(200, { ok: true });
        if (u.endsWith('/api/files/uploads')) {
          return json(200, { uploadId: 'up-1', url: 'https://storage.example.vn/upload', fields: { key: 'k' } });
        }
        if (u === 'https://storage.example.vn/upload') return new Response(null, { status: 204 });
        if (u.endsWith('/api/meetings/mtg-123/media')) return json(200, { fileId: 'file-1' });
        return json(200, {});
      };

      const controller = createCaptureController({
        capture: {
          async start(_s, _k, opts) {
            captureOpts = opts;
          },
          async stop() {
            piecesStopped = true;
            wakePieces?.();
            wakePieces = null;
          },
          pieces: {
            async *[Symbol.asyncIterator]() {
              yield { sequence: 0, offsetMs: 0, mimeType: 'audio/webm;codecs=opus', data: new Uint8Array([10, 20, 30]) };
              if (!piecesStopped) {
                await new Promise<void>((resolve) => {
                  wakePieces = resolve;
                });
              }
            },
          },
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: fetchImpl,
        listWindows: async () => [{ hwnd: '0x1', pid: 42, client: 'zoom', appName: 'Zoom', title: 'Sync' }],
        getSession: () => makeSession({ uploads: 'presigned' }),
        onTrayState: (p) => trayPatches.push(p),
        now: () => clock,
        setInterval: (cb, ms) => {
          const entry = { cb, ms };
          intervals.push(entry);
          return entry;
        },
        clearInterval: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          showPill: (p) => pillsShown.push(p),
          updatePill: (p) => pillsUpdated.push(p),
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const started = await controller.startCapture(
        makeDraft({
          liveNotes: true,
          targetPid: 42,
          agendaId: 'ag-1',
          joinUrl: 'https://zoom.us/j/555?pwd=ignored',
        }),
      );
      expect(started).toEqual({ ok: true, meetingId: 'mtg-123' });
      expect(pillsShown[0]?.meetingId).toBe('mtg-123');
      expect(requests[0]?.url).toBe('https://ludy.example.vn/api/rpc/meetings/create');
      expect(requests[0]?.body).toMatchObject({
        json: {
          title: 'Weekly Team Sync',
          consentMethod: 'told_at_start',
          consentNoticeVersion: '2026-11-v1',
          liveNotes: true,
          capture: { agendaId: 'ag-1', joinUrl: 'https://zoom.us/j/555' },
        },
      });

      // Trigger 30 s heartbeat + silent track warning + live chunk
      expect(intervals.some((t) => t.ms === 30_000)).toBe(true);
      intervals.find((t) => t.ms === 30_000)?.cb();
      captureOpts?.onSilentAlert?.('silent-loopback');
      expect(pillsUpdated.at(-1)?.warning).toContain('Không nghe thấy âm thanh từ ứng dụng họp');
      expect(trayPatches.at(-1)?.warning).toContain('Không nghe thấy âm thanh');

      captureOpts?.onLiveChunk?.({ bytes: new Uint8Array([9, 8, 7]), mimeType: 'audio/webm;codecs=opus', durationMs: 15_000 });
      clock += 25_000;
      await controller.stopCapture('user');

      expect(requests.some((r) => r.url.includes('/api/meetings/mtg-123/live-chunk?seq=0&lengthSeconds=15'))).toBe(true);
      expect(requests.some((r) => r.url.endsWith('/api/rpc/meetings/captureHeartbeat') && JSON.stringify(r.body).includes('"end":true'))).toBe(true);
      expect(requests.some((r) => r.url === 'https://storage.example.vn/upload')).toBe(true);
      expect(requests.some((r) => r.url.endsWith('/api/meetings/mtg-123/media'))).toBe(true);
      expect(await readdir(join(root, 'recordings'))).toEqual([]);
      expect(controller.phase()).toBe('idle');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('calls recordingStopped and preserves local chunks when media upload fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-failup-'));
    try {
      const store = createDiskRecordingStore(root, testBox());
      const urls: string[] = [];
      let piecesStopped = false;
      let wakePieces: (() => void) | null = null;
      const controller = createCaptureController({
        capture: {
          async start() {},
          async stop() {
            piecesStopped = true;
            wakePieces?.();
            wakePieces = null;
          },
          pieces: {
            async *[Symbol.asyncIterator]() {
              yield { sequence: 0, offsetMs: 0, mimeType: 'audio/webm', data: new Uint8Array([77, 88]) };
              if (!piecesStopped) {
                await new Promise<void>((resolve) => {
                  wakePieces = resolve;
                });
              }
            },
          },
        },
        recordingStore: store,
        fetch: async (url) => {
          const u = String(url);
          urls.push(u);
          if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: 'mtg-fail' } });
          if (u.includes('/media')) return json(500, { code: 'INTERNAL_ERROR' });
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ uploads: 'direct' }),
        onTrayState: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      await controller.startCapture(makeDraft());
      await controller.stopCapture('mic_lost');
      expect(urls.some((u) => u.endsWith('/api/rpc/meetings/recordingStopped'))).toBe(true);
      expect(await store.assemble('mtg-fail')).toEqual(new Uint8Array(0));
      const preserved = await readdir(join(root, 'recordings'));
      expect(preserved.length).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('writes the meta beside the pieces once the meeting exists, marks it pending when the upload fails, and tells the tray how many wait (#5860)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-meta-'));
    try {
      const store = createDiskRecordingStore(root, testBox());
      const patches: Array<Partial<CaptureTrayState>> = [];
      let piecesStopped = false;
      let wakePieces: (() => void) | null = null;
      const controller = createCaptureController({
        capture: {
          async start() {},
          async stop() {
            piecesStopped = true;
            wakePieces?.();
            wakePieces = null;
          },
          pieces: {
            async *[Symbol.asyncIterator]() {
              yield { sequence: 0, offsetMs: 0, mimeType: 'audio/webm;codecs=opus', data: new Uint8Array([1, 2, 3]) };
              if (!piecesStopped) {
                await new Promise<void>((resolve) => {
                  wakePieces = resolve;
                });
              }
            },
          },
        },
        recordingStore: store,
        fetch: async (url) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: 'mtg-meta' } });
          if (u.includes('/media')) return json(500, { code: 'INTERNAL_ERROR' });
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ uploads: 'direct', orgId: 'org-1', userId: 'user-1' }),
        onTrayState: (patch) => patches.push(patch),
        ui: {
          updateConsentState: () => undefined,
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
        now: () => 1_800_000_000_000,
      });

      await controller.startCapture(makeDraft());
      const during = await store.list();
      expect(during).toHaveLength(1);
      expect(during[0]?.meta).toMatchObject({ v: 1, meetingId: 'mtg-meta', ludyUrl: 'https://ludy.example.vn', orgId: 'org-1', userId: 'user-1', uploads: 'direct', state: 'recording', lengthSeconds: null, stopReason: null, startedAtMs: 1_800_000_000_000 });

      await controller.stopCapture('mic_lost');
      const after = await store.list();
      expect(after).toHaveLength(1);
      expect(after[0]?.meta).toMatchObject({ meetingId: 'mtg-meta', state: 'pending', stopReason: 'mic_lost', mimeType: 'audio/webm;codecs=opus' });
      expect(after[0]?.meta?.lengthSeconds).toBeGreaterThanOrEqual(1);
      expect(patches.some((p) => p.pendingRecordings === 1)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  for (const failing of [2, 99]) {
    it(`${failing === 2 ? 'writes the meta again when the disk refuses it twice' : 'says so, in the log and in the warning of the tray and the pill, when the meta cannot be saved at all'} (#5863)`, async () => {
      const root = await mkdtemp(join(tmpdir(), 'ludy-metaretry-'));
      try {
        const inner = createDiskRecordingStore(root, testBox());
        let calls = 0;
        const store = {
          ...inner,
          writeMeta: async (id: string, meta: Parameters<typeof inner.writeMeta>[1]) => {
            calls += 1;
            if (calls <= failing) throw new Error('EBUSY');
            return inner.writeMeta(id, meta);
          },
        };
        const patches: Array<Partial<CaptureTrayState>> = [];
        const pills: PillViewState[] = [];
        const lines: string[] = [];
        const controller = createCaptureController({
          capture: { async start() {}, async stop() {}, pieces: (async function* () {})() },
          recordingStore: store,
          fetch: async (url) => {
            const u = String(url);
            if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: 'mtg-retry' } });
            return json(200, { json: { open: true } });
          },
          listWindows: async () => [],
          getSession: () => makeSession({ uploads: 'direct', orgId: 'org-1', userId: 'user-1' }),
          onTrayState: (patch) => patches.push(patch),
          ui: {
            updateConsentState: () => undefined,
            showPill: (state) => pills.push(state),
            updatePill: () => undefined,
            hidePill: () => undefined,
            closeConsent: () => undefined,
          },
          log: (line: string) => lines.push(line),
        });
        await controller.startCapture(makeDraft());
        const warning = 'Không lưu được thông tin khôi phục';
        if (failing === 2) {
          expect(calls).toBe(3);
          expect((await inner.list())[0]).toMatchObject({ metaStatus: 'ok', meta: { meetingId: 'mtg-retry', state: 'recording' } });
          expect(lines).not.toContain('recording meta could not be saved');
          expect(pills[0]?.warning ?? null).toBeNull();
        } else {
          expect(lines).toContain('recording meta could not be saved');
          expect(pills[0]?.warning).toContain(warning);
          expect(patches.some((p) => typeof p.warning === 'string' && p.warning.includes(warning))).toBe(true);
          expect((await inner.list())[0]).toMatchObject({ metaStatus: 'absent' });
        }
        await controller.stopCapture('user');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }

  it('writes an empty org or user id as unknown, so the recording is kept for the sweep and never judged invalid (#5863)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-emptyid-'));
    try {
      const store = createDiskRecordingStore(root, testBox());
      let piecesStopped = false;
      let wakePieces: (() => void) | null = null;
      const controller = createCaptureController({
        capture: {
          async start() {},
          async stop() {
            piecesStopped = true;
            wakePieces?.();
            wakePieces = null;
          },
          pieces: {
            async *[Symbol.asyncIterator]() {
              yield { sequence: 0, offsetMs: 0, mimeType: 'audio/webm', data: new Uint8Array([1]) };
              if (!piecesStopped) {
                await new Promise<void>((resolve) => {
                  wakePieces = resolve;
                });
              }
            },
          },
        },
        recordingStore: store,
        fetch: async (url) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: 'mtg-empty' } });
          if (u.includes('/media')) return json(500, { code: 'INTERNAL_ERROR' });
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ uploads: 'direct', orgId: '', userId: '' }),
        onTrayState: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });
      await controller.startCapture(makeDraft());
      const listed = await store.list();
      expect(listed[0]).toMatchObject({ metaStatus: 'ok' });
      expect(listed[0]?.meta).toMatchObject({ orgId: null, userId: null });
      await controller.stopCapture('user');
      expect((await store.list())[0]).toMatchObject({ metaStatus: 'ok', meta: { state: 'pending', orgId: null, userId: null } });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('releases a recording held in memory only when its upload fails: nothing waits, nothing is counted (#5860)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-memory-'));
    try {
      const store = createDiskRecordingStore(root, testBox(false));
      const patches: Array<Partial<CaptureTrayState>> = [];
      const lines: string[] = [];
      let piecesStopped = false;
      let wakePieces: (() => void) | null = null;
      const controller = createCaptureController({
        capture: {
          async start() {},
          async stop() {
            piecesStopped = true;
            wakePieces?.();
            wakePieces = null;
          },
          pieces: {
            async *[Symbol.asyncIterator]() {
              yield { sequence: 0, offsetMs: 0, mimeType: 'audio/webm', data: new Uint8Array([5, 6, 7]) };
              if (!piecesStopped) {
                await new Promise<void>((resolve) => {
                  wakePieces = resolve;
                });
              }
            },
          },
        },
        recordingStore: store,
        fetch: async (url) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: 'mtg-mem' } });
          if (u.includes('/media')) return json(500, { code: 'INTERNAL_ERROR' });
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ uploads: 'direct' }),
        onTrayState: (patch) => patches.push(patch),
        ui: {
          updateConsentState: () => undefined,
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
        log: (line: string) => lines.push(line),
      });
      await controller.startCapture(makeDraft());
      await controller.stopCapture('user');
      expect(lines.some((l) => l.startsWith('upload failed, recording held in memory only was released'))).toBe(true);
      expect(patches.some((p) => p.pendingRecordings !== undefined)).toBe(false);
      // Released: the store holds nothing of it, and nothing is on the disk.
      expect((await store.assemble('any')).byteLength).toBe(0);
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the local recording and uploads nothing when the sealed copy cannot be read (#5861)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-unreadable-'));
    try {
      const inner = createDiskRecordingStore(root, testBox());
      const store = { ...inner, assemble: async () => Promise.reject(new Error('RECORDING_KEY_UNAVAILABLE')) };
      const urls: string[] = [];
      const lines: string[] = [];
      let piecesStopped = false;
      let wakePieces: (() => void) | null = null;
      const controller = createCaptureController({
        capture: {
          async start() {},
          async stop() {
            piecesStopped = true;
            wakePieces?.();
            wakePieces = null;
          },
          pieces: {
            async *[Symbol.asyncIterator]() {
              yield { sequence: 0, offsetMs: 0, mimeType: 'audio/webm', data: new Uint8Array([77, 88]) };
              if (!piecesStopped) {
                await new Promise<void>((resolve) => {
                  wakePieces = resolve;
                });
              }
            },
          },
        },
        recordingStore: store,
        fetch: async (url) => {
          const u = String(url);
          urls.push(u);
          if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: 'mtg-unreadable' } });
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ uploads: 'direct' }),
        onTrayState: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
        log: (line: string) => lines.push(line),
      });

      await controller.startCapture(makeDraft());
      await controller.stopCapture('user');
      expect(urls.some((u) => u.includes('/media'))).toBe(false);
      expect(urls.some((u) => u.endsWith('/api/rpc/meetings/recordingStopped'))).toBe(true);
      expect(lines).toContain('local recording could not be read, kept');
      // The folder was not removed as if nothing had been recorded.
      expect((await readdir(join(root, 'recordings'))).length).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('surfaces initial micMissing alert on start and omits reason on user recordingStopped (B5, NB5)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-micmiss-'));
    try {
      const trayPatches: Array<Partial<CaptureTrayState>> = [];
      const pillsShown: PillViewState[] = [];
      const stoppedPayloads: Array<Record<string, unknown>> = [];
      const controller = createCaptureController({
        capture: {
          async start(_s, _k, opts) {
            opts?.onMicMissing?.();
          },
          async stop() {},
          pieces: (async function* () {})(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url, init) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: 'mtg-mic' } });
          if (u.endsWith('/api/rpc/meetings/recordingStopped')) {
            stoppedPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          }
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ uploads: 'direct' }),
        onTrayState: (p) => trayPatches.push(p),
        ui: {
          updateConsentState: () => undefined,
          showPill: (p) => pillsShown.push(p),
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      await controller.startCapture(makeDraft());
      expect(pillsShown[0]?.warning).toContain('Micro đang im lặng hoặc chưa bật');
      expect(trayPatches.some((p) => p.warning?.includes('Micro đang im lặng'))).toBe(true);

      await controller.stopCapture('user');
      expect(stoppedPayloads.length).toBe(1);
      const rpcJson = stoppedPayloads[0]?.json as Record<string, unknown>;
      expect('reason' in rpcJson).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('aborts in-flight createDesktopMeeting on cancelConsent so immediate retry does not collide with active capture', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-cancel-rtt-'));
    try {
      let running = false;
      const hooks: {
        releaseStop: (() => void) | null;
        releaseCreateRequest: (() => void) | null;
        createEnteredResolve: (() => void) | null;
      } = {
        releaseStop: null,
        releaseCreateRequest: null,
        createEnteredResolve: null,
      };
      const seenSignals: Array<AbortSignal | undefined> = [];
      const createEntered = new Promise<void>((resolve) => {
        hooks.createEnteredResolve = resolve;
      });
      let createCalls = 0;

      const capture: CaptureModule = {
        async start() {
          if (running) throw new Error('capture already running');
          running = true;
        },
        async stop() {
          await new Promise<void>((resolve) => {
            hooks.releaseStop = () => {
              running = false;
              resolve();
            };
          });
        },
        pieces: (async function* () {})(),
      };

      const fetchImpl: FetchLike = async (url, init) => {
        const u = String(url);
        if (u.endsWith('/api/rpc/meetings/create')) {
          createCalls += 1;
          seenSignals.push(init?.signal ?? undefined);
          if (createCalls === 1) {
            hooks.createEnteredResolve?.();
            return await new Promise<Response>((resolve, reject) => {
              const sig = init?.signal;
              if (sig?.aborted) {
                reject(new DOMException('Aborted', 'AbortError'));
                return;
              }
              const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
              sig?.addEventListener('abort', onAbort, { once: true });
              hooks.releaseCreateRequest = () => {
                sig?.removeEventListener('abort', onAbort);
                resolve(json(200, { json: { meetingId: 'mtg-stale' } }));
              };
            });
          }
          return json(200, { json: { meetingId: 'mtg-retry' } });
        }
        return json(200, { json: { open: true } });
      };

      const controller = createCaptureController({
        capture,
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: fetchImpl,
        listWindows: async () => [],
        getSession: () => makeSession({ uploads: 'direct' }),
        onTrayState: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const firstAttempt = controller.startCapture(makeDraft({ title: 'First Attempt' }));
      await createEntered;

      controller.cancelConsent();
      expect(seenSignals[0]?.aborted).toBe(true);

      // Immediately retry before the first attempt's async capture.stop() finishes.
      const secondAttempt = controller.startCapture(makeDraft({ title: 'Retry Attempt' }));
      await new Promise((resolve) => setTimeout(resolve, 10));
      hooks.releaseStop?.();

      const [firstOutcome, secondOutcome] = await Promise.all([firstAttempt, secondAttempt]);
      expect(firstOutcome).toEqual({ ok: false, error: 'Đã hủy ghi cuộc họp.' });
      expect(secondOutcome).toEqual({ ok: true, meetingId: 'mtg-retry' });
      hooks.releaseCreateRequest?.();

      const stopPromise = controller.stopCapture('user');
      await new Promise((resolve) => setTimeout(resolve, 10));
      hooks.releaseStop?.();
      await stopPromise;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps cancel state, cleans up orphan meeting, and avoids phase clobber when cancelConsent fires during slow capture.stop()', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-cancel-during-stop-'));
    try {
      let running = false;
      const hooks: {
        releaseStop: (() => void) | null;
        stopEnteredResolve: (() => void) | null;
        releaseWriteMeta: (() => void) | null;
        writeMetaEnteredResolve: (() => void) | null;
      } = {
        releaseStop: null,
        stopEnteredResolve: null,
        releaseWriteMeta: null,
        writeMetaEnteredResolve: null,
      };
      const stopEntered = new Promise<void>((resolve) => {
        hooks.stopEnteredResolve = resolve;
      });
      const writeMetaEntered = new Promise<void>((resolve) => {
        hooks.writeMetaEnteredResolve = resolve;
      });
      const consentViews: ConsentWindowViewState[] = [];
      const requests: Array<{ url: string; body: unknown }> = [];
      let createCalls = 0;

      const innerStore = createDiskRecordingStore(root, testBox());
      let writeMetaCalls = 0;
      const store = {
        ...innerStore,
        async writeMeta(id: string, meta: Parameters<typeof innerStore.writeMeta>[1]) {
          writeMetaCalls += 1;
          if (writeMetaCalls === 1) {
            hooks.writeMetaEnteredResolve?.();
            await new Promise<void>((resolve) => {
              hooks.releaseWriteMeta = resolve;
            });
          }
          return innerStore.writeMeta(id, meta);
        },
      };

      const capture: CaptureModule = {
        async start() {
          if (running) throw new Error('capture already running');
          running = true;
        },
        async stop() {
          hooks.stopEnteredResolve?.();
          await new Promise<void>((resolve) => {
            hooks.releaseStop = () => {
              running = false;
              resolve();
            };
          });
        },
        pieces: (async function* () {})(),
      };

      const fetchImpl: FetchLike = async (url, init) => {
        const u = String(url);
        requests.push({ url: u, body: init?.body ? JSON.parse(String(init.body)) : null });
        if (u.endsWith('/api/rpc/meetings/create')) {
          createCalls += 1;
          return json(200, { json: { meetingId: createCalls === 1 ? 'mtg-orphan-stop' : 'mtg-retry-after-err' } });
        }
        return json(200, { json: { open: true } });
      };

      const controller = createCaptureController({
        capture,
        recordingStore: store,
        fetch: fetchImpl,
        listWindows: async () => [],
        getSession: () => makeSession({ uploads: 'direct' }),
        onTrayState: () => undefined,
        ui: {
          updateConsentState: (s) => consentViews.push(s),
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const firstAttempt = controller.startCapture(makeDraft({ title: 'Cancel During SaveMeta' }));
      await writeMetaEntered;

      // User cancels while saveMeta is running (after capture.start succeeded), entering slow capture.stop().
      controller.cancelConsent();
      expect(controller.phase()).toBe('idle');
      hooks.releaseWriteMeta?.();
      await stopEntered;

      const retryAttempt = controller.startCapture(makeDraft({ title: 'Immediate Retry' }));
      await new Promise((resolve) => setTimeout(resolve, 10));
      hooks.releaseStop?.();

      const [failedOutcome, retryOutcome] = await Promise.all([firstAttempt, retryAttempt]);
      expect(failedOutcome).toEqual({ ok: false, error: 'Đã hủy ghi cuộc họp.' });
      expect(retryOutcome).toEqual({ ok: true, meetingId: 'mtg-retry-after-err' });
      expect(controller.phase()).toBe('recording');
      expect(consentViews.some((v) => v.error === 'boom')).toBe(false);
      expect(
        requests.some(
          (r) =>
            r.url.endsWith('/api/rpc/meetings/captureHeartbeat') &&
            JSON.stringify(r.body).includes('"meetingId":"mtg-orphan-stop"') &&
            JSON.stringify(r.body).includes('"end":true'),
        ),
      ).toBe(true);
      expect(
        requests.some(
          (r) =>
            r.url.endsWith('/api/rpc/meetings/recordingStopped') &&
            JSON.stringify(r.body).includes('"meetingId":"mtg-orphan-stop"'),
        ),
      ).toBe(true);

      const stopPromise = controller.stopCapture('user');
      await new Promise((resolve) => setTimeout(resolve, 10));
      hooks.releaseStop?.();
      await stopPromise;
      expect(controller.phase()).toBe('idle');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('enforces probe -> createDesktopMeeting -> prepareDir -> start order with zero audio before consent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-order-'));
    try {
      const order: string[] = [];
      const innerStore = createDiskRecordingStore(root, testBox());
      const store = {
        ...innerStore,
        async prepareDir(id: string) {
          order.push('prepareDir');
          return innerStore.prepareDir(id);
        },
      };
      const controller = createCaptureController({
        capture: {
          async probe() {
            order.push('probe');
          },
          async start() {
            order.push('start');
          },
          async stop() {
            order.push('stop');
          },
          pieces: (async function* () {})(),
        },
        recordingStore: store,
        fetch: async (url) => {
          if (String(url).endsWith('/api/rpc/meetings/create')) {
            order.push('createDesktopMeeting');
            return json(200, { json: { meetingId: 'mtg-order' } });
          }
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession(),
        onTrayState: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const res = await controller.startCapture(makeDraft());
      expect(res).toEqual({ ok: true, meetingId: 'mtg-order' });
      expect(order).toEqual(['probe', 'createDesktopMeeting', 'prepareDir', 'start']);
      await controller.stopCapture('user');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('cleans up orphan server capture immediately when capture.start fails after createDesktopMeeting', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-orphan-fail-'));
    try {
      const requests: Array<{ url: string; body: unknown }> = [];
      const consentViews: ConsentWindowViewState[] = [];
      const controller = createCaptureController({
        capture: {
          async probe() {},
          async start() {
            throw new Error('MICROPHONE_UNAVAILABLE');
          },
          async stop() {},
          pieces: (async function* () {})(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url, init) => {
          const u = String(url);
          requests.push({ url: u, body: init?.body ? JSON.parse(String(init.body)) : null });
          if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: 'mtg-orphan' } });
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession(),
        onTrayState: () => undefined,
        ui: {
          updateConsentState: (s) => consentViews.push(s),
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const res = await controller.startCapture(makeDraft({ noticeLanguage: 'en' }));
      expect(res.ok).toBe(false);
      expect(res.error).toContain('Không thể truy cập micro');
      expect(res.error).not.toContain('MICROPHONE_UNAVAILABLE');
      expect(consentViews.at(-1)?.error).toBe(res.error);
      expect(requests.some((r) => r.url.endsWith('/captureHeartbeat') && JSON.stringify(r.body).includes('"meetingId":"mtg-orphan"') && JSON.stringify(r.body).includes('"end":true'))).toBe(true);
      expect(requests.some((r) => r.url.endsWith('/recordingStopped') && JSON.stringify(r.body).includes('"meetingId":"mtg-orphan"') && JSON.stringify(r.body).includes('"lengthSeconds":0'))).toBe(true);
      expect(await readdir(join(root, 'recordings'))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('auto-stops on storage_full and preserves fatal stopReason against later user stopCapture', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-storage-full-'));
    try {
      const innerStore = createDiskRecordingStore(root, testBox());
      const store = {
        ...innerStore,
        async appendChunk(id: string, seq: number, bytes: Uint8Array) {
          if (seq === 1) throw new Error('ENOSPC');
          return innerStore.appendChunk(id, seq, bytes);
        },
      };
      const uploadCalls: Array<{ url: string; body: unknown }> = [];
      const hooks: {
        piece1Waiting: (() => void) | null;
        releasePiece1: (() => void) | null;
        stopEntered: (() => void) | null;
        releaseCaptureStop: (() => void) | null;
      } = {
        piece1Waiting: null,
        releasePiece1: null,
        stopEntered: null,
        releaseCaptureStop: null,
      };
      const waitPiece1 = new Promise<void>((resolve) => {
        hooks.piece1Waiting = resolve;
      });
      const stoppedWait = new Promise<void>((resolve) => {
        hooks.stopEntered = resolve;
      });
      const pillsHidden: number[] = [];

      const controller = createCaptureController({
        capture: {
          async probe() {},
          async start() {},
          async stop() {
            hooks.stopEntered?.();
            await new Promise<void>((resolve) => {
              hooks.releaseCaptureStop = resolve;
            });
          },
          pieces: {
            async *[Symbol.asyncIterator]() {
              yield { sequence: 0, offsetMs: 0, mimeType: 'audio/webm', data: new Uint8Array([1, 2, 3]) };
              await new Promise<void>((resolve) => {
                hooks.releasePiece1 = resolve;
                hooks.piece1Waiting?.();
              });
              yield { sequence: 1, offsetMs: 5000, mimeType: 'audio/webm', data: new Uint8Array([4, 5, 6]) };
            },
          },
        },
        recordingStore: store,
        fetch: async (url, init) => {
          const u = String(url);
          let body: unknown = null;
          if (typeof init?.body === 'string') {
            try {
              body = JSON.parse(init.body);
            } catch {
              body = init.body;
            }
          }
          uploadCalls.push({ url: u, body });
          if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: 'mtg-full' } });
          if (u.endsWith('/api/meetings/mtg-full/media')) return json(200, { fileId: 'f-1' });
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession({ uploads: 'direct' }),
        onTrayState: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => pillsHidden.push(1),
          closeConsent: () => undefined,
        },
      });

      await controller.startCapture(makeDraft());
      await waitPiece1;
      hooks.releasePiece1?.();
      await stoppedWait;
      // Concurrent manual user stop must not overwrite 'storage_full'.
      const userStopPromise = controller.stopCapture('user');
      hooks.releaseCaptureStop?.();
      await userStopPromise;

      expect(pillsHidden).toHaveLength(1);
      expect(controller.phase()).toBe('idle');
      expect(uploadCalls.some((c) => c.url.includes('/api/meetings/mtg-full/media?') && c.url.includes('stopReason=storage_full'))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('preserves user stopReason when onUnexpectedEnd fires after stopCapture(user) already began', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-user-stop-'));
    try {
      const hooks: {
        opts: CaptureStartOptions | undefined;
        stopEntered: (() => void) | null;
        releaseStop: (() => void) | null;
      } = { opts: undefined, stopEntered: null, releaseStop: null };
      const waitStop = new Promise<void>((resolve) => {
        hooks.stopEntered = resolve;
      });
      const stoppedPayloads: Array<Record<string, unknown>> = [];
      const controller = createCaptureController({
        capture: {
          async probe() {},
          async start(_s, _k, opts) {
            hooks.opts = opts;
          },
          async stop() {
            hooks.stopEntered?.();
            await new Promise<void>((resolve) => {
              hooks.releaseStop = resolve;
            });
          },
          pieces: (async function* () {})(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url, init) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: 'mtg-user-stop' } });
          if (u.endsWith('/api/rpc/meetings/recordingStopped')) {
            stoppedPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          }
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession(),
        onTrayState: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      await controller.startCapture(makeDraft());
      const stopPromise = controller.stopCapture('user');
      await waitStop;
      hooks.opts?.onUnexpectedEnd?.('device_lost');
      hooks.releaseStop?.();
      await stopPromise;

      expect(stoppedPayloads).toHaveLength(1);
      const rpcJson = stoppedPayloads[0]?.json as Record<string, unknown>;
      expect('reason' in rpcJson).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('enforces CONSENT_METHOD_NOT_ALLOWED strict policy, pushes all pre-check errors, and maps all errors to plain Vietnamese', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-vi-errors-'));
    try {
      const consentViews: ConsentWindowViewState[] = [];
      let sess: CaptureSessionInfo | null = null;
      let createResponse: () => Response = () => json(422, { code: 'CONSENT_METHOD_NOT_ALLOWED', message: 'written only' });
      let probeError: Error | null = null;
      let createCalls = 0;

      const controller = createCaptureController({
        capture: {
          async probe() {
            if (probeError) throw probeError;
          },
          async start() {},
          async stop() {},
          pieces: (async function* () {})(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url) => {
          if (String(url).endsWith('/api/rpc/meetings/create')) {
            createCalls += 1;
            return createResponse();
          }
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => sess,
        onTrayState: () => undefined,
        ui: {
          updateConsentState: (s) => consentViews.push(s),
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      // Pre-check: signed-out pushes consent error state.
      const noSessionRes = await controller.startCapture(makeDraft());
      expect(noSessionRes.ok).toBe(false);
      expect(consentViews.at(-1)).toMatchObject({ busy: false, error: noSessionRes.error });

      // Pre-check: reportConsentError pushes consent error state (e.g. invalid PID).
      const pidRes = controller.reportConsentError('Mã tiến trình ứng dụng không hợp lệ.');
      expect(pidRes.ok).toBe(false);
      expect(consentViews.at(-1)).toMatchObject({ busy: false, error: 'Mã tiến trình ứng dụng không hợp lệ.' });

      // CONSENT_METHOD_NOT_ALLOWED sets strictConsentPolicy = true and blocks told_at_start locally afterwards.
      sess = makeSession({ orgId: 'org-strict', userId: 'user-1' });
      const strictRes = await controller.startCapture(makeDraft({ consentMethod: 'told_at_start', noticeLanguage: 'en' }));
      expect(strictRes).toEqual({ ok: false, error: STRICT_CONSENT_POLICY_MESSAGE });
      expect(consentViews.at(-1)).toMatchObject({ busy: false, strictConsentPolicy: true, error: STRICT_CONSENT_POLICY_MESSAGE });

      const callsBefore = createCalls;
      const blockedLocally = await controller.startCapture(makeDraft({ consentMethod: 'told_at_start' }));
      expect(blockedLocally).toEqual({ ok: false, error: STRICT_CONSENT_POLICY_MESSAGE });
      expect(createCalls).toBe(callsBefore);

      // Different org session resets strictConsentPolicy.
      sess = makeSession({ orgId: 'org-relaxed', userId: 'user-1' });
      createResponse = () => json(200, { json: { meetingId: 'mtg-relaxed' } });
      expect(await controller.openConsent()).toMatchObject({ strictConsentPolicy: false });

      // Centralized Vietnamese error mapping (never leaks English/raw HTTP text even with noticeLanguage: 'en').
      for (const [err, expectedSnippet] of [
        [new Error('SYSTEM_LOOPBACK_NO_AUDIO'), 'Không thu được âm thanh hệ thống'],
        [new Error('CAPTURE_WORKER_FAILED'), 'Không thể khởi tạo trình ghi âm nội bộ'],
        [new Error('WASAPI loopback exited (1): raw C++ stderr'), 'Không thể kết nối âm thanh từ ứng dụng họp'],
        [new TypeError('fetch failed'), 'Không kết nối được tới máy chủ Ludy'],
      ] as const) {
        probeError = err;
        const r = await controller.startCapture(makeDraft({ noticeLanguage: 'en' }));
        expect(r.ok).toBe(false);
        expect(r.error).toContain(expectedSnippet);
        expect(r.error).not.toContain(err.message);
      }
      probeError = null;

      for (const [status, snippet] of [
        [401, 'Phiên đăng nhập đã hết hạn'],
        [403, 'Bạn không có quyền ghi âm'],
        [404, 'Máy chủ chưa hỗ trợ'],
        [429, 'Bạn thao tác quá nhanh'],
        [503, 'Máy chủ Ludy đang gặp sự cố tạm thời'],
      ] as const) {
        createResponse = () => json(status, { code: 'ERR', message: `Raw HTTP ${status} boom` });
        const r = await controller.startCapture(makeDraft({ noticeLanguage: 'en' }));
        expect(r.ok).toBe(false);
        expect(r.error).toContain(snippet);
        expect(r.error).not.toContain('boom');
        expect(r.error).not.toContain(`HTTP ${status}`);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('notifies onUploadFailed distinguishing keepsOnDisk vs memory-only and cleans up on prepareForQuit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-quit-fail-'));
    try {
      const uploadFailures: Array<{ meetingId: string; keptOnDisk: boolean }> = [];
      for (const keepsOnDisk of [true, false]) {
        const store = createDiskRecordingStore(root, testBox(keepsOnDisk));
        let piecesStopped = false;
        let wakePieces: (() => void) | null = null;
        const controller = createCaptureController({
          capture: {
            async probe() {},
            async start() {},
            async stop() {
              piecesStopped = true;
              wakePieces?.();
              wakePieces = null;
            },
            pieces: {
              async *[Symbol.asyncIterator]() {
                yield { sequence: 0, offsetMs: 0, mimeType: 'audio/webm', data: new Uint8Array([9, 8]) };
                if (!piecesStopped) {
                  await new Promise<void>((resolve) => {
                    wakePieces = resolve;
                  });
                }
              },
            },
          },
          recordingStore: store,
          fetch: async (url) => {
            const u = String(url);
            if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: `mtg-${String(keepsOnDisk)}` } });
            if (u.includes('/media')) return json(500, { code: 'INTERNAL_ERROR' });
            return json(200, { json: { open: true } });
          },
          listWindows: async () => [],
          getSession: () => makeSession({ uploads: 'direct' }),
          onTrayState: () => undefined,
          onUploadFailed: (info) => uploadFailures.push(info),
          ui: {
            updateConsentState: () => undefined,
            showPill: () => undefined,
            updatePill: () => undefined,
            hidePill: () => undefined,
            closeConsent: () => undefined,
          },
        });
        await controller.startCapture(makeDraft());
        await controller.prepareForQuit();
        expect(controller.phase()).toBe('idle');
      }
      expect(uploadFailures).toEqual([
        { meetingId: 'mtg-true', keptOnDisk: true },
        { meetingId: 'mtg-false', keptOnDisk: false },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('prepareForQuit returns immediately when probe or createDesktopMeeting hangs and cleans up late orphan meetings', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-quit-hang-'));
    try {
      // Case 1: stalled probe must not block prepareForQuit or allow later create/start during shutdown.
      const probeHooks: {
        entered: (() => void) | null;
        release: (() => void) | null;
      } = { entered: null, release: null };
      const probeEntered = new Promise<void>((resolve) => {
        probeHooks.entered = resolve;
      });
      let createCalls = 0;
      let startCalls = 0;
      const probeCtrl = createCaptureController({
        capture: {
          async probe() {
            probeHooks.entered?.();
            await new Promise<void>((resolve) => {
              probeHooks.release = resolve;
            });
          },
          async start() {
            startCalls += 1;
          },
          async stop() {},
          pieces: (async function* () {})(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url) => {
          if (String(url).endsWith('/api/rpc/meetings/create')) {
            createCalls += 1;
            return json(200, { json: { meetingId: 'mtg-never' } });
          }
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession(),
        onTrayState: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const stalledStart = probeCtrl.startCapture(makeDraft({ title: 'Stalled Probe' }));
      await probeEntered;
      expect(probeCtrl.phase()).toBe('preparing');
      await probeCtrl.prepareForQuit();
      expect(probeCtrl.phase()).toBe('idle');
      expect(await stalledStart).toEqual({ ok: false, error: 'Đã hủy ghi cuộc họp.' });

      // Even if the hung probe resolves after quit cleanup finished, no meeting or capture starts.
      probeHooks.release?.();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(createCalls).toBe(0);
      expect(startCalls).toBe(0);
      expect(await probeCtrl.startCapture(makeDraft())).toEqual({ ok: false, error: 'Đã hủy ghi cuộc họp.' });

      // Case 2: stalled createDesktopMeeting (even if fetch ignores AbortSignal) unblocks prepareForQuit and cleans up if it resolves late.
      const createHooks: {
        entered: (() => void) | null;
        release: (() => void) | null;
      } = { entered: null, release: null };
      const createEntered = new Promise<void>((resolve) => {
        createHooks.entered = resolve;
      });
      const requests: Array<{ url: string; body: unknown }> = [];
      let lateStartCalls = 0;
      const createCtrl = createCaptureController({
        capture: {
          async probe() {},
          async start() {
            lateStartCalls += 1;
          },
          async stop() {},
          pieces: (async function* () {})(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url, init) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/create')) {
            createHooks.entered?.();
            await new Promise<void>((resolve) => {
              createHooks.release = resolve;
            });
            return json(200, { json: { meetingId: 'mtg-late-orphan' } });
          }
          requests.push({ url: u, body: init?.body ? JSON.parse(String(init.body)) : null });
          return json(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession(),
        onTrayState: () => undefined,
        quitCleanupTimeoutMs: 50,
        ui: {
          updateConsentState: () => undefined,
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const stalledCreate = createCtrl.startCapture(makeDraft({ title: 'Stalled Create' }));
      await createEntered;
      await createCtrl.prepareForQuit();
      expect(createCtrl.phase()).toBe('idle');
      expect(await stalledCreate).toEqual({ ok: false, error: 'Đã hủy ghi cuộc họp.' });

      createHooks.release?.();
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(lateStartCalls).toBe(0);
      expect(
        requests.some(
          (r) =>
            r.url.endsWith('/api/rpc/meetings/captureHeartbeat') &&
            JSON.stringify(r.body).includes('"meetingId":"mtg-late-orphan"') &&
            JSON.stringify(r.body).includes('"end":true'),
        ),
      ).toBe(true);
      expect(
        requests.some(
          (r) =>
            r.url.endsWith('/api/rpc/meetings/recordingStopped') &&
            JSON.stringify(r.body).includes('"meetingId":"mtg-late-orphan"'),
        ),
      ).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('PCM 4-byte framing, worker startup cleanup, WASAPI ready handshake & MediaRecorder flush', () => {
  it('buffers 0..3 remainder bytes in createPcmFrameChunker and guards worklet misalignment (B4)', () => {
    const emitted: Uint8Array[] = [];
    const chunker = createPcmFrameChunker((buf) => emitted.push(new Uint8Array(buf)));

    chunker.push(new Uint8Array([1, 2, 3, 4, 5])); // 4n+1 -> emits 4, keeps 1
    chunker.push(new Uint8Array([6, 7, 8, 9, 10, 11])); // 1+6 = 7 (4n+3) -> emits 4, keeps 3
    chunker.push(new Uint8Array([12, 13, 14, 15, 16, 17])); // 3+6 = 9 (4n+1) -> emits 8, keeps 1
    chunker.push(new Uint8Array([18, 19])); // 1+2 = 3 (4n+3) -> emits 0, keeps 3
    chunker.push(new Uint8Array([20])); // 3+1 = 4 -> emits 4, keeps 0

    for (const piece of emitted) expect(piece.byteLength % 4).toBe(0);
    expect(Array.from(Buffer.concat(emitted))).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));

    // Direct worklet check with malformed 4n+2 payload truncates cleanly without throwing RangeError.
    const g = globalThis as Record<string, unknown>;
    const prevProc = g.AudioWorkletProcessor;
    const prevReg = g.registerProcessor;
    try {
      class FakeAudioWorkletProcessor {
        port = { onmessage: null as ((ev: { data: ArrayBuffer }) => void) | null };
      }
      let registeredCtor: (new () => FakeAudioWorkletProcessor & { process(i: Float32Array[][], o: Float32Array[][]): boolean }) | null = null;
      g.AudioWorkletProcessor = FakeAudioWorkletProcessor;
      g.registerProcessor = (name: string, ctor: typeof registeredCtor) => {
        if (name === PCM_WORKLET_NAME) registeredCtor = ctor;
      };
      registerPcmWorklet();
      const proc = new registeredCtor!();
      const malformed = new Uint8Array(6);
      const dv = new DataView(malformed.buffer);
      dv.setInt16(0, 16384, true);
      dv.setInt16(2, -16384, true);
      dv.setInt16(4, 32767, true);
      expect(() => proc.port.onmessage?.({ data: malformed.buffer })).not.toThrow();
      const left = new Float32Array(2);
      const right = new Float32Array(2);
      proc.process([], [[left, right]]);
      expect(left[0]).toBeCloseTo(0.5, 4);
      expect(right[0]).toBeCloseTo(-0.5, 4);
      expect(left[1]).toBe(0);
    } finally {
      g.AudioWorkletProcessor = prevProc;
      g.registerProcessor = prevReg;
    }
  });

  it('cleans worker/helper/fallback state if worker startup rejects and supports restart (B3, B8)', async () => {
    let workerClosed = 0;
    let disarmed = 0;
    let armed = 0;
    let sentPcm: Uint8Array[] = [];
    let readyOutcome: { ok: boolean; error?: string } = { ok: false, error: 'NO_MIC' };
    let fakeProc: (EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill(): boolean }) | null = null;

    const bridge: ElectronWorkerBridge = {
      async openWorkerWindow() {
        return {
          webContentsId: 77,
          sendStart: () => {
            queueMicrotask(() => readyHandlers.forEach((cb) => cb(readyOutcome)));
          },
          sendStop: () => {
            queueMicrotask(() => stopHandlers.forEach((cb) => cb()));
          },
          sendPcm: (buf) => sentPcm.push(new Uint8Array(buf)),
          close: () => {
            workerClosed += 1;
          },
        };
      },
      armSystemFallback: () => {
        armed += 1;
      },
      disarmSystemFallback: () => {
        disarmed += 1;
      },
      onWorkerReady: (cb) => {
        readyHandlers.add(cb);
        return () => readyHandlers.delete(cb);
      },
      onWorkerStopped: (cb) => {
        stopHandlers.add(cb);
        return () => stopHandlers.delete(cb);
      },
      onWorkerChunk: () => () => undefined,
      onWorkerLevels: () => () => undefined,
      onWorkerEnded: () => () => undefined,
    };
    const readyHandlers = new Set<(res: { ok: boolean; error?: string }) => void>();
    const stopHandlers = new Set<() => void>();

    const makeFakeChild = () => {
      const ee = new EventEmitter() as EventEmitter & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        kill(): boolean;
      };
      ee.stdin = new PassThrough();
      ee.stdout = new PassThrough();
      ee.stderr = new PassThrough();
      ee.kill = () => {
        ee.emit('exit', 0);
        return true;
      };
      return ee;
    };

    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge,
      startupTimeoutMs: 40,
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        fakeProc = makeFakeChild();
        return fakeProc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    // Startup timeout without WASAPI_READY sentinel rejects cleanly (no blind 400ms pass).
    await expect(mod.start('system-audio-and-microphone', '', { targetPid: 100 })).rejects.toThrow(/WASAPI_READY/);
    expect(disarmed).toBeGreaterThanOrEqual(1);

    // Worker failing ready after system-fallback cleans up queue, closes worker, and disarms fallback.
    readyOutcome = { ok: false, error: 'NO_MIC' };
    await expect(mod.start('system-audio', '', { allowSystemFallback: true })).rejects.toThrow('NO_MIC');
    expect(armed).toBe(1);
    expect(disarmed).toBeGreaterThanOrEqual(2);
    expect(workerClosed).toBe(1);
    expect(() => mod.pieces).toThrow('capture is not running');

    // Second start recovers cleanly when WASAPI_READY + worker ok both succeed, aligning 4n+1 PCM stdout splits.
    readyOutcome = { ok: true };
    const startPromise = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge,
      startupTimeoutMs: 200,
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        fakeProc = makeFakeChild();
        queueMicrotask(() => fakeProc?.stderr.write('WASAPI_READY\n'));
        return fakeProc as unknown as ChildProcessWithoutNullStreams;
      },
    });
    await startPromise.start('system-audio-and-microphone', '', { targetPid: 200 });
    fakeProc!.stdout.write(Buffer.from([1, 2, 3, 4, 5]));
    fakeProc!.stdout.write(Buffer.from([6, 7, 8]));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sentPcm.every((b) => b.byteLength % 4 === 0)).toBe(true);
    expect(Array.from(Buffer.concat(sentPcm))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    await startPromise.stop();
  });

  it('removes onWorkerReady listener immediately when cancelled mid-wait without waiting for worker-ready', async () => {
    const readyHandlers = new Set<(res: { ok: boolean; error?: string; micMissing?: boolean }) => void>();
    const stopHandlers = new Set<() => void>();
    let workerClosed = 0;
    let disarmed = 0;
    let sendStartResolve: (() => void) | null = null;
    const sendStartCalled = new Promise<void>((resolve) => {
      sendStartResolve = resolve;
    });

    const bridge: ElectronWorkerBridge = {
      async openWorkerWindow() {
        return {
          webContentsId: 88,
          sendStart: () => {
            sendStartResolve?.();
          },
          sendStop: () => {
            queueMicrotask(() => stopHandlers.forEach((cb) => cb()));
          },
          sendPcm: () => undefined,
          close: () => {
            workerClosed += 1;
          },
        };
      },
      armSystemFallback: () => undefined,
      disarmSystemFallback: () => {
        disarmed += 1;
      },
      onWorkerReady: (cb) => {
        readyHandlers.add(cb);
        return () => readyHandlers.delete(cb);
      },
      onWorkerStopped: (cb) => {
        stopHandlers.add(cb);
        return () => stopHandlers.delete(cb);
      },
      onWorkerChunk: () => () => undefined,
      onWorkerLevels: () => () => undefined,
      onWorkerEnded: () => () => undefined,
    };

    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge,
    });

    const ac = new AbortController();
    const startPromise = mod.start('microphone', '', { signal: ac.signal });
    await sendStartCalled;
    expect(readyHandlers.size).toBe(1);

    ac.abort();
    await expect(startPromise).rejects.toBeInstanceOf(CaptureCancelledError);
    // Listener must be removed immediately upon cancel, before any worker-ready event arrives.
    expect(readyHandlers.size).toBe(0);
    expect(workerClosed).toBe(1);
    expect(disarmed).toBe(1);
  });

  it('awaits pending Blob.arrayBuffer() before firing workerStopped (NB2)', async () => {
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevAudioCtx = g.AudioContext;
    const prevMediaRecorder = g.MediaRecorder;
    const prevNavigatorDesc = Object.getOwnPropertyDescriptor(g, 'navigator');

    try {
      let startHandler: ((cfg: { source: string; mode: string; liveNotes: boolean }) => void) | null = null;
      let stopHandler: (() => Promise<void> | void) | null = null;
      const events: string[] = [];
      const releaseReads: Array<() => void> = [];

      g.AudioContext = class {
        createMediaStreamDestination() {
          return { stream: {} };
        }
        createMediaStreamSource() {
          return { connect() {} };
        }
        createAnalyser() {
          return { fftSize: 1024, getFloatTimeDomainData() {} };
        }
        async close() {}
      };
      Object.defineProperty(g, 'navigator', {
        value: {
          mediaDevices: {
            getUserMedia: async () => ({
              getAudioTracks: () => [],
              getTracks: () => [],
            }),
          },
        },
        configurable: true,
        writable: true,
      });

      class FakeMediaRecorder {
        state = 'recording';
        mimeType = 'audio/webm';
        ondataavailable: ((ev: { data: { size: number; arrayBuffer(): Promise<ArrayBuffer> } }) => void) | null = null;
        private stopListeners: Array<() => void> = [];
        static isTypeSupported(t: string) {
          return t === 'audio/webm;codecs=opus';
        }
        constructor(_stream: unknown, opts?: { audioBitsPerSecond?: number }) {
          if (opts?.audioBitsPerSecond) events.push(`bps:${opts.audioBitsPerSecond}`);
        }
        addEventListener(type: string, cb: () => void) {
          if (type === 'stop') this.stopListeners.push(cb);
        }
        start() {}
        stop() {
          this.state = 'inactive';
          this.ondataavailable?.({
            data: {
              size: 4,
              arrayBuffer: () =>
                new Promise<ArrayBuffer>((resolve) => {
                  releaseReads.push(() => resolve(new Uint8Array([1, 2, 3, 4]).buffer));
                }),
            },
          });
          for (const cb of this.stopListeners) cb();
        }
      }
      g.MediaRecorder = FakeMediaRecorder;
      g.window = {
        ludyDesktopBridge: {
          onWorkerStart: (cb: typeof startHandler) => {
            startHandler = cb;
            return () => undefined;
          },
          onWorkerStop: (cb: typeof stopHandler) => {
            stopHandler = cb;
            return () => undefined;
          },
          onWorkerPcm: () => () => undefined,
          workerReady: () => events.push('ready'),
          workerStopped: () => events.push('stopped'),
          workerChunk: (c: { kind: string }) => events.push(`chunk:${c.kind}`),
          workerLevels: () => undefined,
          workerUnexpectedEnd: () => undefined,
        },
      };

      bootCaptureWorker();
      startHandler!({ source: 'microphone', mode: 'mic-only', liveNotes: true });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(events).toContain('bps:64000');
      expect(events).toContain('ready');

      const stopPromise = Promise.resolve(stopHandler!());
      await new Promise((resolve) => setTimeout(resolve, 10));
      // workerStopped must still be blocked on pending main + live Blob.arrayBuffer() reads!
      expect(events).not.toContain('stopped');
      expect(releaseReads.length).toBe(2);
      for (const release of releaseReads) release();
      await stopPromise;
      expect(events.indexOf('chunk:main')).toBeLessThan(events.indexOf('stopped'));
      expect(events.indexOf('chunk:live')).toBeLessThan(events.indexOf('stopped'));
    } finally {
      g.window = prevWindow;
      g.AudioContext = prevAudioCtx;
      g.MediaRecorder = prevMediaRecorder;
      if (prevNavigatorDesc) {
        Object.defineProperty(g, 'navigator', prevNavigatorDesc);
      } else {
        delete g.navigator;
      }
    }
  });
});

describe('build-native host guard & MSVC flag escaping', () => {
  it('skips natively outside win32 unless --require-win32 is enforced', async () => {
    if (process.platform === 'win32') return;
    const run = promisify(execFile);
    const script = fileURLToPath(new URL('../scripts/build-native.mjs', import.meta.url));
    const skipped = await run(process.execPath, [script]);
    expect(skipped.stdout).toContain('skipped native helper build');
    await expect(run(process.execPath, [script, '--require-win32'])).rejects.toThrow(/requires win32/);
  });

  it('formats cl.exe /Fo path without a trailing backslash before closing quote (B1)', async () => {
    const run = promisify(execFile);
    const script = fileURLToPath(new URL('../scripts/build-native.mjs', import.meta.url));
    const { stdout } = await run(process.execPath, [script, '--print-cl-args']);
    const line = stdout.trim();
    expect(line).toMatch(/\/Fo:"[^"]+ludy-wasapi-loopback\.obj"/);
    expect(line).not.toMatch(/\\"/);
    expect(line).toContain(' /MT /GS /sdl /guard:cf ');
    expect(line).toContain('/link /DYNAMICBASE /HIGHENTROPYVA /NXCOMPAT /GUARD:CF ole32.lib mmdevapi.lib user32.lib');
  });
});

describe('live audio health & silent-track auto-recovery (#9839)', () => {
  it('auto-clears silent warnings on recovery, handles dual-track priority & macOS CTA, preserves permanent micMissing, and clears transient silence on pause', async () => {
    expect(
      pillWindowHeight({
        warning: MAC_SILENT_LOOPBACK_WARNING_TEXT,
        macAudioSettingsAvailable: true,
        eventTitle: 'Weekly Sync',
        audioHealth: { app: 'silent', mic: 'active' },
        notesExpanded: true,
        noteStatus: 'Đã lưu',
      }),
    ).toBe(68 + 28 + 64 + 24 + 56 + 64 + 64);

    const root = await mkdtemp(join(tmpdir(), 'ludy-audio-health-'));
    try {
      let captureOpts: CaptureStartOptions | undefined;
      const pillUpdates: PillViewState[] = [];
      const trayPatches: Array<Partial<CaptureTrayState>> = [];
      let stopped = false;
      let releaseStream: (() => void) | null = null;
      const makePieces = () => {
        stopped = false;
        releaseStream = null;
        return (async function* () {
          yield { sequence: 0, data: new Uint8Array([1, 2, 3, 4]), mimeType: 'audio/webm', offsetMs: 0, durationMs: 1000 };
          if (!stopped) {
            await new Promise<void>((resolve) => {
              releaseStream = resolve;
            });
          }
        })();
      };

      const makeController = (platform: NodeJS.Platform, fireInitialMicMissing = false) => {
        let pieces = makePieces();
        const capture: CaptureModule = {
          async start(_s, _k, opts) {
            captureOpts = opts;
            pieces = makePieces();
            if (fireInitialMicMissing) {
              opts?.onMicMissing?.();
            }
          },
          async pause() {},
          async resume() {},
          async stop() {
            stopped = true;
            releaseStream?.();
          },
          get pieces() {
            return pieces;
          },
        };
        return createCaptureController({
          capture,
          platform,
          recordingStore: createDiskRecordingStore(root, testBox()),
          fetch: async (url) => {
            const u = String(url);
            if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: 'mtg-health' } });
            if (u.includes('/api/meetings/') && u.includes('/media')) return json(200, { fileId: 'file-h1' });
            if (u.endsWith('/api/rpc/meetings/recordingStopped')) return json(200, { json: { meetingId: 'mtg-health', ended: true } });
            return json(200, { json: { open: true } });
          },
          listWindows: async () => [],
          getSession: () => makeSession(),
          onTrayState: (patch) => trayPatches.push(patch),
          ui: {
            updateConsentState: () => undefined,
            showPill: (s) => pillUpdates.push(s),
            updatePill: (s) => pillUpdates.push(s),
            hidePill: () => undefined,
            closeConsent: () => undefined,
          },
        });
      };

      // 1. Dual-track silence & independent recovery on macOS: loopback takes priority, then falls back to mic, then clears.
      const macCtrl = makeController('darwin');
      const started = await macCtrl.startCapture(makeDraft({ source: 'system-audio-and-microphone' }));
      expect(started).toEqual({ ok: true, meetingId: 'mtg-health' });
      expect(pillUpdates.at(-1)?.audioHealth).toEqual({ app: 'active', mic: 'active' });

      captureOpts!.onSilentAlert!('silent-loopback');
      expect(pillUpdates.at(-1)?.warning).toBe(MAC_SILENT_LOOPBACK_WARNING_TEXT);
      expect(pillUpdates.at(-1)?.macAudioSettingsAvailable).toBe(true);
      expect(pillUpdates.at(-1)?.audioHealth).toEqual({ app: 'silent', mic: 'active' });
      expect(trayPatches.at(-1)?.warning).toBe(MAC_SILENT_LOOPBACK_WARNING_TEXT);

      captureOpts!.onSilentAlert!('silent-mic');
      expect(pillUpdates.at(-1)?.warning).toBe(MAC_SILENT_LOOPBACK_WARNING_TEXT);
      expect(pillUpdates.at(-1)?.macAudioSettingsAvailable).toBe(true);
      expect(pillUpdates.at(-1)?.audioHealth).toEqual({ app: 'silent', mic: 'silent' });

      // Loopback recovers while mic is still silent -> warning falls through to silent-mic and macAudioSettingsAvailable clears.
      captureOpts!.onSilentRecovered!('silent-loopback');
      expect(pillUpdates.at(-1)?.warning).toContain('Micro đang im lặng');
      expect(pillUpdates.at(-1)?.macAudioSettingsAvailable).toBeUndefined();
      expect(pillUpdates.at(-1)?.audioHealth).toEqual({ app: 'active', mic: 'silent' });
      expect(trayPatches.at(-1)?.warning).toContain('Micro đang im lặng');

      // Mic recovers -> warning clears to null on both Pill and Tray.
      captureOpts!.onSilentRecovered!('silent-mic');
      expect(pillUpdates.at(-1)?.warning).toBeNull();
      expect(pillUpdates.at(-1)?.macAudioSettingsAvailable).toBeUndefined();
      expect(pillUpdates.at(-1)?.audioHealth).toEqual({ app: 'active', mic: 'active' });
      expect(trayPatches.at(-1)?.warning).toBeNull();

      // Pause while silent clears transient silent warning on Pill and Tray.
      captureOpts!.onSilentAlert!('silent-loopback');
      expect(pillUpdates.at(-1)?.warning).toBe(MAC_SILENT_LOOPBACK_WARNING_TEXT);
      await macCtrl.pauseCapture();
      expect(pillUpdates.at(-1)?.paused).toBe(true);
      expect(pillUpdates.at(-1)?.warning).toBeNull();
      expect(pillUpdates.at(-1)?.macAudioSettingsAvailable).toBeUndefined();
      expect(trayPatches.at(-1)?.warning).toBeNull();

      await macCtrl.stopCapture('user');

      // 2. Permanent micMissing survives loopback silence+recovery, spurious mic recovery/health, and pause.
      pillUpdates.length = 0;
      trayPatches.length = 0;
      const missingCtrl = makeController('darwin', true);
      const startedMissing = await missingCtrl.startCapture(makeDraft({ source: 'system-audio-and-microphone' }));
      expect(startedMissing).toEqual({ ok: true, meetingId: 'mtg-health' });
      expect(pillUpdates.at(-1)?.warning).toContain('Micro đang im lặng');
      expect(pillUpdates.at(-1)?.audioHealth).toEqual({ app: 'active', mic: 'missing' });

      captureOpts!.onSilentAlert!('silent-loopback');
      expect(pillUpdates.at(-1)?.warning).toBe(MAC_SILENT_LOOPBACK_WARNING_TEXT);
      expect(pillUpdates.at(-1)?.audioHealth).toEqual({ app: 'silent', mic: 'missing' });

      captureOpts!.onSilentRecovered!('silent-loopback');
      expect(pillUpdates.at(-1)?.warning).toContain('Micro đang im lặng');
      expect(pillUpdates.at(-1)?.macAudioSettingsAvailable).toBeUndefined();
      expect(pillUpdates.at(-1)?.audioHealth).toEqual({ app: 'active', mic: 'missing' });

      // Spurious silent-mic recovery or active health update cannot clear permanent micMissing.
      const prevCount = pillUpdates.length;
      captureOpts!.onSilentRecovered!('silent-mic');
      const health: CaptureAudioHealth = { app: 'active', mic: 'active' };
      captureOpts!.onAudioHealth!(health);
      expect(pillUpdates.length).toBe(prevCount);
      expect(pillUpdates.at(-1)?.audioHealth).toEqual({ app: 'active', mic: 'missing' });
      expect(pillUpdates.at(-1)?.warning).toContain('Micro đang im lặng');

      await missingCtrl.pauseCapture();
      expect(pillUpdates.at(-1)?.audioHealth).toEqual({ app: 'active', mic: 'missing' });
      expect(pillUpdates.at(-1)?.warning).toContain('Micro đang im lặng');

      await missingCtrl.stopCapture('user');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
