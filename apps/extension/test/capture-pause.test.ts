// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for pause and resume recording in Ludy Chrome Extension (#8978):
// recordingElapsedMs helper, capture-run MediaRecorder/live/mic-track pause, heartbeat continuity, stop-while-paused upload,
// offscreen tick suppression & capture-pause/resume/status IPC, background RECORDING_KEY/badge/recent duration, and popup UI/notes offset.
import type { ChunkStore, RecordingMeta } from '@ludy/meeting-recorder';
import { describe, expect, it, vi } from 'vitest';
import type { Client } from '../src/api.ts';
import { startCapture, type CaptureDeps, type CaptureParams } from '../src/capture-run.ts';
import { RECORDING_KEY, recordingElapsedMs, type RecordingState } from '../src/messages.ts';
import { RECENT_MEETINGS_KEY, recentMeetingsAccountKey } from '../src/recent-meetings.ts';
import { ENGLISH, VIETNAMESE } from '../src/strings.ts';

const MEETING_ID = '33333333-3333-4333-8333-333333333333';
const jsonRes = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('recordingElapsedMs helper and strings parity (#8978)', () => {
  it('computes active duration accurately across pause and resume intervals', () => {
    const base: RecordingState = {
      meetingId: MEETING_ID,
      title: 'Sync',
      startedAt: 1_000_000,
      keepVideo: false,
      micMissing: false,
    };
    expect(recordingElapsedMs(base, 1_012_000)).toBe(12_000);

    const paused: RecordingState = { ...base, paused: true, elapsedMs: 12_000 };
    expect(recordingElapsedMs(paused, 1_090_000)).toBe(12_000);
    expect(recordingElapsedMs(paused, 2_000_000)).toBe(12_000);

    const resumed: RecordingState = { ...base, paused: false, elapsedMs: 12_000, resumedAt: 1_090_000 };
    expect(recordingElapsedMs(resumed, 1_095_000)).toBe(17_000);
    expect(recordingElapsedMs(resumed, 1_080_000)).toBe(12_000);
  });

  it('keeps pause/resume bilingual UI copy non-empty, <= 75 chars, and free of em dashes', () => {
    const keys = ['pause', 'pausing', 'resume', 'resuming', 'pausedBadge', 'pausedTitle', 'pauseFailed', 'resumeFailed'] as const;
    for (const key of keys) {
      for (const dict of [VIETNAMESE, ENGLISH]) {
        const text = dict[key];
        expect(text.length, key).toBeGreaterThan(0);
        expect(text.length, key).toBeLessThanOrEqual(75);
        expect(text, key).not.toContain('\u2014');
      }
      expect(VIETNAMESE[key]).not.toBe(ENGLISH[key]);
    }
  });
});

describe('capture-run pause/resume, heartbeat continuity, and stop-while-paused (#8978)', () => {
  class FakeRecorder {
    static instances: FakeRecorder[] = [];
    static isTypeSupported = () => true;
    state = 'inactive';
    mimeType = 'audio/webm';
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    private listeners = new Map<string, Array<(event: unknown) => void>>();
    constructor() {
      FakeRecorder.instances.push(this);
    }
    start() {
      this.state = 'recording';
    }
    pause() {
      this.state = 'paused';
    }
    resume() {
      this.state = 'recording';
    }
    stop() {
      this.state = 'inactive';
      queueMicrotask(() => {
        const event = { data: new Blob(['pre-pause-chunk']) };
        this.ondataavailable?.(event);
        this.emit('dataavailable', event);
        this.emit('stop');
      });
    }
    addEventListener(type: string, listener: (event: unknown) => void) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }
    emitChunk(text: string) {
      const event = { data: new Blob([text]) };
      this.ondataavailable?.(event);
      this.emit('dataavailable', event);
    }
    emit(type: string, event: unknown = {}) {
      for (const listener of this.listeners.get(type) ?? []) listener(event);
    }
  }

  class FakeStream {
    tracks: Array<{ enabled: boolean; stop(): void }>;
    constructor(tracks = [{ enabled: true, stop() {} }]) {
      this.tracks = tracks;
    }
    getTracks = () => this.tracks;
    getAudioTracks = () => this.tracks;
    getVideoTracks = () => [];
  }

  function memoryStore(): ChunkStore {
    const metas = new Map<string, RecordingMeta>();
    const chunks = new Map<string, Blob[]>();
    return {
      put: async (m) => void metas.set(m.id, m),
      append: async (id, seq, chunk) => void chunks.set(id, Object.assign(chunks.get(id) ?? [], { [seq]: chunk })),
      list: async () => [...metas.values()],
      chunks: async (id) => chunks.get(id) ?? [],
      remove: async (id) => void (metas.delete(id), chunks.delete(id)),
    };
  }

  const baseParams = (liveNotes: boolean): CaptureParams => ({
    address: 'https://api.ludy.vn',
    token: 'crx_test',
    orgId: 'org-1',
    uploads: 'direct',
    title: 'Weekly Review',
    consentMethod: 'told_at_start',
    consentAgreed: true,
    keepVideo: false,
    liveNotes,
    streamId: 'stream-1',
  });

  it('pauses main and live recorders, mutes mic tracks without suspending speakers, preserves heartbeats, and uploads pre-pause length on stop-while-paused', async () => {
    vi.useFakeTimers();
    const g = globalThis as Record<string, unknown>;
    const prevMediaRecorder = g.MediaRecorder;
    const prevAudioCtx = g.AudioContext;
    const prevMediaStream = g.MediaStream;

    let nowMs = 1_000_000;
    FakeRecorder.instances = [];
    const tabTrack = { enabled: true, stop: vi.fn() };
    const micTrack = { enabled: true, stop: vi.fn() };
    const destinationConns: unknown[] = [];

    try {
      g.MediaRecorder = FakeRecorder;
      g.MediaStream = FakeStream;
      g.AudioContext = class {
        destination = { tag: 'speakers' };
        createMediaStreamDestination = () => ({ stream: new FakeStream() });
        createMediaStreamSource = () => ({
          connect: (target: unknown) => {
            destinationConns.push(target);
          },
        });
        suspend = () => {
          throw new Error('must not suspend speakers AudioContext while paused');
        };
        close = async () => undefined;
      };

      const uploadedLengths: number[] = [];
      let heartbeatCount = 0;
      let liveCount = 0;
      const client = {
        createMeeting: async () => ({ meetingId: MEETING_ID }),
        captureHeartbeat: async (input: { meetingId: string; end?: boolean }) => {
          if (!input.end) heartbeatCount += 1;
          return { open: true };
        },
        sendLiveChunk: async () => {
          liveCount += 1;
        },
        uploadMedia: async (input: { lengthSeconds: number }) => {
          uploadedLengths.push(input.lengthSeconds);
          return { fileId: 'f-1' };
        },
        recordingStopped: async () => undefined,
      };
      const deps: CaptureDeps = {
        store: memoryStore(),
        client: () => client as unknown as Client,
        getTabStream: async () => new FakeStream([tabTrack]) as unknown as MediaStream,
        getMicStream: async () => new FakeStream([micTrack]) as unknown as MediaStream,
        now: () => nowMs,
      };

      const res = await startCapture(baseParams(true), deps);
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error('startCapture failed');
      const { running } = res;
      const [mainRec, liveRec] = FakeRecorder.instances;
      expect(mainRec?.state).toBe('recording');
      expect(liveRec?.state).toBe('recording');
      expect(destinationConns).toContainEqual({ tag: 'speakers' });

      // Record for 12s then emit live chunk.
      nowMs += 12_000;
      expect(running.elapsedMs()).toBe(12_000);
      mainRec!.emitChunk('first-12s');
      liveRec!.emitChunk('live-12s');
      await Promise.resolve();
      expect(liveCount).toBe(1);

      // Pause: both recorders enter 'paused', mic track disables, tab track stays enabled for speakers, clock freezes.
      const pausedState = await running.pause!();
      expect(pausedState).toEqual({ paused: true, elapsedMs: 12_000 });
      expect(running.isPaused!()).toBe(true);
      expect(mainRec!.state).toBe('paused');
      expect(liveRec!.state).toBe('paused');
      expect(micTrack.enabled).toBe(false);
      expect(tabTrack.enabled).toBe(true);

      // Advance 90s while paused: elapsed clock stays frozen at 12_000 and 30s heartbeats keep firing.
      nowMs += 90_000;
      await vi.advanceTimersByTimeAsync(90_000);
      expect(running.elapsedMs()).toBe(12_000);
      expect(heartbeatCount).toBe(3);

      // Stop directly while still paused -> uploads pre-pause audio with active duration (12s, not 102s).
      const stopped = await running.stop();
      expect(stopped).toEqual({ uploaded: true, meetingId: MEETING_ID });
      expect(uploadedLengths).toEqual([12]);
    } finally {
      vi.useRealTimers();
      g.MediaRecorder = prevMediaRecorder;
      g.AudioContext = prevAudioCtx;
      g.MediaStream = prevMediaStream;
    }
  });

  it('resumes recorders and mic track and accumulates post-resume duration only', async () => {
    const g = globalThis as Record<string, unknown>;
    const prevMediaRecorder = g.MediaRecorder;
    const prevAudioCtx = g.AudioContext;
    const prevMediaStream = g.MediaStream;

    let nowMs = 5_000_000;
    FakeRecorder.instances = [];
    const micTrack = { enabled: true, stop: vi.fn() };

    try {
      g.MediaRecorder = FakeRecorder;
      g.MediaStream = FakeStream;
      g.AudioContext = class {
        destination = {};
        createMediaStreamDestination = () => ({ stream: new FakeStream() });
        createMediaStreamSource = () => ({ connect() {} });
        close = async () => undefined;
      };

      const uploadedLengths: number[] = [];
      const client = {
        createMeeting: async () => ({ meetingId: MEETING_ID }),
        captureHeartbeat: async () => ({ open: true }),
        sendLiveChunk: async () => undefined,
        uploadMedia: async (input: { lengthSeconds: number }) => {
          uploadedLengths.push(input.lengthSeconds);
          return { fileId: 'f-2' };
        },
        recordingStopped: async () => undefined,
      };
      const deps: CaptureDeps = {
        store: memoryStore(),
        client: () => client as unknown as Client,
        getTabStream: async () => new FakeStream() as unknown as MediaStream,
        getMicStream: async () => new FakeStream([micTrack]) as unknown as MediaStream,
        now: () => nowMs,
      };

      const res = await startCapture(baseParams(false), deps);
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error('startCapture failed');

      nowMs += 10_000;
      await res.running.pause!();
      nowMs += 120_000;
      const resumed = await res.running.resume!();
      expect(resumed).toEqual({ paused: false, elapsedMs: 10_000, resumedAt: nowMs });
      expect(res.running.isPaused!()).toBe(false);
      expect(micTrack.enabled).toBe(true);
      expect(FakeRecorder.instances[0]!.state).toBe('recording');

      nowMs += 8_000;
      expect(res.running.elapsedMs()).toBe(18_000);
      await res.running.stop();
      expect(uploadedLengths).toEqual([18]);
    } finally {
      g.MediaRecorder = prevMediaRecorder;
      g.AudioContext = prevAudioCtx;
      g.MediaStream = prevMediaStream;
    }
  });
});

describe('offscreen and background worker pause/resume handling (#8978)', () => {
  it('suppresses ticks while paused in offscreen.ts and updates RECORDING_KEY, amber badge, and recent length in background.ts', async () => {
    vi.resetModules();
    vi.useFakeTimers();
    try {
      let paused = false;
      let elapsedMs = 12_000;
      const offscreenListeners: Array<(raw: unknown, sender: unknown, respond: (res: unknown) => void) => boolean | undefined> = [];
      const bgListeners: Array<(raw: unknown, sender: unknown, respond: (res: unknown) => void) => boolean | undefined> = [];
      const badgeTexts: string[] = [];
      const badgeColors: string[] = [];
      const badgeTitles: string[] = [];
      const runtimeMessagesSent: unknown[] = [];

      vi.doMock('../src/capture-run.ts', () => ({
        startCapture: async () => ({
          ok: true,
          running: {
            meetingId: MEETING_ID,
            startedAt: 1_000_000,
            micMissing: false,
            isPaused: () => paused,
            elapsedMs: () => elapsedMs,
            pause: async () => {
              paused = true;
              return { paused: true, elapsedMs };
            },
            resume: async () => {
              paused = false;
              return { paused: false, elapsedMs, resumedAt: 1_090_000 };
            },
            onLost: () => undefined,
            stop: async () => ({ uploaded: true, meetingId: MEETING_ID }),
          },
        }),
      }));

      // Step 1: Test offscreen.ts directly.
      vi.stubGlobal('chrome', {
        runtime: {
          id: 'ext-1',
          sendMessage: async (m: unknown) => {
            runtimeMessagesSent.push(m);
            return undefined;
          },
          onMessage: {
            addListener: (fn: typeof offscreenListeners[number]) => offscreenListeners.push(fn),
          },
        },
      });
      await import('../src/offscreen.ts');
      const sendOffscreen = (msg: unknown) =>
        new Promise<unknown>((resolve) => {
          const asyncHandled = offscreenListeners[0]!(msg, { id: 'ext-1' }, resolve);
          if (!asyncHandled) resolve(undefined);
        });

      await sendOffscreen({
        target: 'offscreen',
        type: 'capture-start',
        address: 'https://api.ludy.vn',
        token: 'crx_test',
        orgId: 'org-1',
        uploads: 'direct',
        title: 'Sync',
        consentMethod: 'told_at_start',
        consentAgreed: true,
        keepVideo: false,
        liveNotes: false,
        streamId: 'stream-1',
      });
      await vi.advanceTimersByTimeAsync(1100);
      expect(runtimeMessagesSent).toContainEqual({ type: 'tick', elapsedMs: 12_000 });

      const pauseOff = await sendOffscreen({ target: 'offscreen', type: 'capture-pause' });
      expect(pauseOff).toEqual({ ok: true, paused: true, elapsedMs: 12_000 });

      const ticksBefore = runtimeMessagesSent.length;
      await vi.advanceTimersByTimeAsync(3100);
      expect(runtimeMessagesSent).toHaveLength(ticksBefore);

      let statusRes: unknown;
      offscreenListeners[0]!({ target: 'offscreen', type: 'capture-status' }, { id: 'ext-1' }, (r) => {
        statusRes = r;
      });
      expect(statusRes).toEqual({ active: true, meetingId: MEETING_ID, paused: true });

      const resumeOff = await sendOffscreen({ target: 'offscreen', type: 'capture-resume' });
      expect(resumeOff).toEqual({ ok: true, paused: false, elapsedMs: 12_000, resumedAt: 1_090_000 });

      // Step 2: Test background.ts delegating pause/resume/stop cleanly.
      vi.resetModules();
      vi.doUnmock('../src/capture-run.ts');
      const storageData: Record<string, unknown> = {
        'ludy-extension-state': {
          appAddress: 'https://app.ludy.vn',
          apiAddress: 'https://api.ludy.vn',
          activeOrg: 'org-1',
          accounts: {
            'org-1': {
              orgId: 'org-1',
              orgSlug: 'dos',
              token: 'crx_test',
              tokenId: 'tok-1',
              expiresAt: '2027-01-01T00:00:00.000Z',
            },
          },
          enabled: { meetings: true },
        },
        [RECORDING_KEY]: {
          meetingId: MEETING_ID,
          title: 'Paused Meeting',
          startedAt: Date.now() - 200_000,
          keepVideo: false,
          micMissing: false,
          orgId: 'org-1',
          address: 'https://api.ludy.vn',
          tokenId: 'tok-1',
        },
      };
      vi.stubGlobal('navigator', { language: 'vi-VN' });
      vi.stubGlobal('chrome', {
        i18n: { getUILanguage: () => 'vi' },
        offscreen: { closeDocument: async () => undefined },
        storage: {
          local: {
            setAccessLevel: async () => undefined,
            get: async (keys: string | string[]) => {
              const list = Array.isArray(keys) ? keys : [keys];
              return Object.fromEntries(list.filter((k) => k in storageData).map((k) => [k, storageData[k]]));
            },
            set: async (items: Record<string, unknown>) => Object.assign(storageData, items),
            remove: async (key: string) => {
              delete storageData[key];
            },
          },
          session: { remove: async () => undefined },
        },
        action: {
          setBadgeText: async (d: { text: string }) => badgeTexts.push(d.text),
          setBadgeBackgroundColor: async (d: { color: string }) => badgeColors.push(d.color),
          setTitle: async (d: { title: string }) => badgeTitles.push(d.title),
        },
        runtime: {
          id: 'ext-bg',
          getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
          sendMessage: async (msg: { target?: string; type?: string }) => {
            if (msg.target === 'offscreen' && msg.type === 'capture-pause') {
              return { ok: true, paused: true, elapsedMs: 12_000 };
            }
            if (msg.target === 'offscreen' && msg.type === 'capture-resume') {
              return { ok: true, paused: false, elapsedMs: 12_000, resumedAt: Date.now() };
            }
            if (msg.target === 'offscreen' && msg.type === 'capture-stop') {
              return { ok: true, uploaded: true, meetingId: MEETING_ID };
            }
            return { ok: false, reason: 'idle' };
          },
          onMessage: {
            addListener: (fn: typeof bgListeners[number]) => bgListeners.push(fn),
          },
        },
      });

      await import('../src/background.ts');
      const sendBg = (msg: unknown) =>
        new Promise<unknown>((resolve) => {
          const handled = bgListeners[0]!(msg, { id: 'ext-bg' }, resolve);
          expect(handled).toBe(true);
        });

      const pauseBg = await sendBg({ type: 'pause' });
      expect(pauseBg).toEqual({ ok: true, paused: true, elapsedMs: 12_000 });
      expect(storageData[RECORDING_KEY]).toMatchObject({ paused: true, elapsedMs: 12_000 });
      expect(badgeTexts.at(-1)).toBe('||');
      expect(badgeColors.at(-1)).toBe('#d97706');
      expect(badgeTitles.at(-1)).toBe('Ludy đang tạm dừng (00:12)');

      // Stray tick while paused must not switch the badge back to REC!
      const badgeLenAfterPause = badgeTexts.length;
      bgListeners[0]!({ type: 'tick', elapsedMs: 99_000 }, { id: 'ext-bg' }, () => undefined);
      await Promise.resolve();
      await Promise.resolve();
      expect(badgeTexts).toHaveLength(badgeLenAfterPause);

      // Stop while paused records exact active lengthSeconds (12s, not 200s wall elapsed!).
      const stoppedBg = await sendBg({ type: 'stop' });
      expect(stoppedBg).toEqual({ ok: true, uploaded: true, meetingId: MEETING_ID });
      const recentKey = recentMeetingsAccountKey({
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        orgId: 'org-1',
        tokenId: 'tok-1',
      });
      expect(recentKey).toBeTruthy();
      const recentEnvelope = storageData[RECENT_MEETINGS_KEY] as
        | { v: number; accounts: Record<string, Array<{ meetingId: string; lengthSeconds: number }>> }
        | undefined;
      expect(recentEnvelope?.accounts[recentKey!]?.[0]).toMatchObject({ meetingId: MEETING_ID, lengthSeconds: 12 });
    } finally {
      vi.useRealTimers();
      vi.doUnmock('../src/capture-run.ts');
      vi.unstubAllGlobals();
    }
  });
});

describe('extension popup UI pause/resume, frozen [mm:ss] notes, and stop-while-paused (#8978)', () => {
  interface FakeEvent {
    key: string;
    prevented: boolean;
    preventDefault: () => void;
  }

  interface FakeNode {
    tag: string;
    id: string;
    className: string;
    value: string;
    disabled: boolean;
    hidden: boolean;
    attributes: Record<string, string>;
    parent: FakeNode | null;
    children: Array<FakeNode | string>;
    listeners: Map<string, Array<(event?: FakeEvent) => void>>;
    isConnected: boolean;
    textContent: string;
    setAttribute: (k: string, v: string) => void;
    removeAttribute: (k: string) => void;
    append: (...items: Array<FakeNode | string>) => void;
    replaceChildren: (...items: Array<FakeNode | string>) => void;
    addEventListener: (event: string, cb: (event?: FakeEvent) => void) => void;
    after: () => void;
    remove: () => void;
    focus: () => void;
    click: () => void;
    pressKey: (key: string) => FakeEvent;
    setValue: (next: string) => void;
    textContentValue: () => string;
  }

  function makeFakeNode(tag: string, idMap: Map<string, FakeNode>): FakeNode {
    const node: FakeNode = {
      tag,
      id: '',
      className: '',
      value: '',
      disabled: false,
      hidden: false,
      attributes: {},
      parent: null,
      children: [],
      listeners: new Map(),
      isConnected: false,
      get textContent() {
        return node.textContentValue();
      },
      set textContent(next: string) {
        node.children = next ? [next] : [];
      },
      setAttribute(k, v) {
        node.attributes[k] = v;
        if (k === 'id') {
          node.id = v;
          idMap.set(v, node);
        } else if (k === 'class') {
          node.className = v;
        } else if (k === 'value') {
          node.value = v;
        }
      },
      removeAttribute(k) {
        delete node.attributes[k];
      },
      append(...items) {
        for (const item of items) {
          node.children.push(item);
          if (typeof item !== 'string') {
            item.parent = node;
            markConnected(item, node.isConnected);
          }
        }
      },
      replaceChildren(...items) {
        for (const child of node.children) {
          if (typeof child !== 'string') {
            child.parent = null;
            markConnected(child, false);
          }
        }
        node.children = [];
        node.append(...items);
        let top = node;
        while (top.parent) top = top.parent;
        if (top.isConnected) rebuildIds(top, idMap);
      },
      addEventListener(event, cb) {
        node.listeners.set(event, [...(node.listeners.get(event) ?? []), cb]);
      },
      after() {},
      remove() {},
      focus() {},
      click() {
        for (const cb of node.listeners.get('click') ?? []) cb();
      },
      pressKey(key) {
        const event: FakeEvent = {
          key,
          prevented: false,
          preventDefault() {
            event.prevented = true;
          },
        };
        for (const cb of node.listeners.get('keydown') ?? []) cb(event);
        return event;
      },
      setValue(next) {
        node.value = next;
        for (const cb of node.listeners.get('input') ?? []) cb();
      },
      textContentValue() {
        return node.children.map((c) => (typeof c === 'string' ? c : c.textContentValue())).join('');
      },
    };
    return node;
  }

  function markConnected(node: FakeNode, connected: boolean): void {
    node.isConnected = connected;
    for (const c of node.children) {
      if (typeof c !== 'string') markConnected(c, connected);
    }
  }

  function rebuildIds(root: FakeNode, idMap: Map<string, FakeNode>): void {
    idMap.clear();
    const visit = (n: FakeNode) => {
      if (n.id) idMap.set(n.id, n);
      for (const c of n.children) {
        if (typeof c !== 'string') visit(c);
      }
    };
    visit(root);
  }

  function findByClass(root: FakeNode, cls: string): FakeNode[] {
    const out: FakeNode[] = [];
    const visit = (n: FakeNode) => {
      if (n.className.split(/\s+/).includes(cls)) out.push(n);
      for (const c of n.children) {
        if (typeof c !== 'string') visit(c);
      }
    };
    visit(root);
    return out;
  }

  const settle = async () => {
    for (let i = 0; i < 8; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  it('toggles pause/resume, shows paused badge and frozen [mm:ss] bookmark/note offsets, and stops while paused', async () => {
    vi.resetModules();
    const idMap = new Map<string, FakeNode>();
    const root = makeFakeNode('div', idMap);
    root.id = 'root';
    root.isConnected = true;

    const nowSpy = vi.spyOn(Date, 'now');
    let fakeNow = 5_000_000;
    nowSpy.mockImplementation(() => fakeNow);

    const localData: Record<string, unknown> = {
      'ludy-extension-state': {
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        activeOrg: 'org-1',
        accounts: {
          'org-1': {
            orgId: 'org-1',
            orgSlug: 'demo',
            orgName: 'Demo',
            token: `crx_${'p'.repeat(43)}`,
            tokenId: 'tok-1',
            expiresAt: '2027-01-01T00:00:00.000Z',
          },
        },
        enabled: { meetings: true },
      },
      [RECORDING_KEY]: {
        meetingId: MEETING_ID,
        title: 'Khách hàng ABC',
        startedAt: fakeNow - 12_000,
        keepVideo: false,
        micMissing: false,
        orgId: 'org-1',
        address: 'https://api.ludy.vn',
        tokenId: 'tok-1',
      },
    };
    const sessionData: Record<string, unknown> = {};
    const noteSeconds: Array<{ elapsedSeconds: number; text?: string }> = [];
    let failNextPause = false;

    vi.stubGlobal('document', {
      getElementById: (id: string) => (id === 'root' ? root : (idMap.get(id) ?? null)),
      createElement: (tag: string) => makeFakeNode(tag, idMap),
    });
    vi.stubGlobal('IDBKeyRange', {
      bound: (lower: unknown, upper: unknown) => ({ lower, upper }),
    });
    vi.stubGlobal('indexedDB', {
      databases: async () => [],
      open: () => {
        const db = {
          objectStoreNames: { contains: () => true },
          onversionchange: null as null | (() => void),
          close: () => undefined,
          transaction: () => ({
            oncomplete: null as null | (() => void),
            onerror: null as null | (() => void),
            onabort: null as null | (() => void),
            error: null as null | Error,
            objectStore: () => ({
              getAll: () => {
                const req = { result: [] as unknown[], onsuccess: null as null | (() => void), onerror: null as null | (() => void) };
                queueMicrotask(() => req.onsuccess?.());
                return req;
              },
            }),
          }),
        };
        const openReq = { result: db, onsuccess: null as null | (() => void), onerror: null as null | (() => void), onupgradeneeded: null as null | (() => void) };
        queueMicrotask(() => openReq.onsuccess?.());
        return openReq;
      },
    });
    vi.stubGlobal('navigator', { language: 'vi', userAgent: 'Chrome', clipboard: { writeText: async () => undefined } });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/extension/me')) {
        return jsonRes(200, {
          tokenId: 'tok-1',
          orgId: 'org-1',
          orgSlug: 'demo',
          orgName: 'Demo',
          scopes: ['meetings'],
          expiresAt: '2027-01-01T00:00:00.000Z',
          features: { meetings: true, agenda: false, notes: false },
        });
      }
      if (url.endsWith('/api/rpc/meetings/notesAppend')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { json: { elapsedSeconds: number; text?: string } };
        noteSeconds.push({ elapsedSeconds: parsed.json.elapsedSeconds, ...(parsed.json.text ? { text: parsed.json.text } : {}) });
        return jsonRes(200, { json: { meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-15T06:00:00.000Z' } });
      }
      if (url.endsWith('/api/config')) return jsonRes(200, { uploads: 'direct', modules: ['meetings'] });
      return jsonRes(200, { json: {} });
    });
    vi.stubGlobal('chrome', {
      i18n: { getUILanguage: () => 'vi' },
      runtime: {
        getManifest: () => ({ web_accessible_resources: [] }),
        getURL: (p: string) => `chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/${p}`,
        sendMessage: async (msg: { type?: string }) => {
          const currentRec = localData[RECORDING_KEY] as RecordingState | undefined;
          if (msg.type === 'pause') {
            if (failNextPause) {
              failNextPause = false;
              return { ok: false, reason: 'error' };
            }
            if (!currentRec) return { ok: false, reason: 'idle' };
            localData[RECORDING_KEY] = { ...currentRec, paused: true, elapsedMs: 12_000 };
            return { ok: true, paused: true, elapsedMs: 12_000 };
          }
          if (msg.type === 'resume') {
            if (!currentRec) return { ok: false, reason: 'idle' };
            localData[RECORDING_KEY] = { ...currentRec, paused: false, elapsedMs: 12_000, resumedAt: fakeNow };
            return { ok: true, paused: false, elapsedMs: 12_000, resumedAt: fakeNow };
          }
          if (msg.type === 'stop') {
            delete localData[RECORDING_KEY];
            return { ok: true, uploaded: true, meetingId: MEETING_ID };
          }
          return { ok: false, reason: 'idle' };
        },
      },
      storage: {
        local: {
          get: async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.filter((k) => k in localData).map((k) => [k, localData[k]]));
          },
          set: async (items: Record<string, unknown>) => Object.assign(localData, items),
          remove: async (key: string) => {
            delete localData[key];
          },
        },
        session: {
          get: async (key: string) => (key in sessionData ? { [key]: sessionData[key] } : {}),
          set: async (items: Record<string, unknown>) => Object.assign(sessionData, items),
          remove: async (key: string) => {
            delete sessionData[key];
          },
        },
      },
      permissions: { contains: async () => true, request: async () => true, remove: async () => true },
      tabs: { query: async () => [{ id: 1, url: 'https://meet.google.com/abc' }], create: async () => undefined },
    });

    try {
      await import('../src/popup.ts');
      await settle();

      // Failed pause surfaces user-facing error banner and keeps recording controls intact.
      failNextPause = true;
      idMap.get('pause-recording')!.click();
      await settle();
      expect(idMap.get('popup-notice')?.textContentValue()).toBe(VIETNAMESE.pauseFailed);

      // Successful pause shows amber paused card, badge, PAUSE 00:12 clock, and Resume button.
      idMap.get('pause-recording')!.click();
      await settle();
      expect(findByClass(root, 'rec-card')[0]?.className).toContain('is-paused');
      expect(idMap.get('rec-paused-badge')?.textContentValue()).toBe(VIETNAMESE.pausedBadge);
      expect(idMap.get('pause-recording')?.textContentValue()).toBe(VIETNAMESE.resume);
      expect(idMap.get('pause-recording')?.attributes['aria-pressed']).toBe('true');

      // Advancing 90s while paused keeps [mm:ss] bookmark and quick notes frozen at 00:12.
      fakeNow += 90_000;
      await settle();
      expect(idMap.get('rec-bookmark')?.textContentValue()).toContain('[00:12]');

      idMap.get('rec-bookmark')!.click();
      await settle();
      idMap.get('rec-note-input')!.setValue('Ghi chú lúc tạm dừng');
      idMap.get('rec-note-input')!.pressKey('Enter');
      await settle();
      expect(noteSeconds).toEqual([
        { elapsedSeconds: 12 },
        { elapsedSeconds: 12, text: 'Ghi chú lúc tạm dừng' },
      ]);

      // Resume -> advance 6s -> clock reaches 00:18!
      idMap.get('pause-recording')!.click();
      await settle();
      expect(idMap.get('pause-recording')?.textContentValue()).toBe(VIETNAMESE.pause);
      expect(idMap.get('rec-paused-badge')).toBeUndefined();

      fakeNow += 6_000;
      idMap.get('pause-recording')!.click();
      await settle();

      // Stop directly while paused -> uploads cleanly.
      idMap.get('stop-recording')!.click();
      await settle();
      expect(localData[RECORDING_KEY]).toBeUndefined();
      expect(idMap.get('popup-notice')?.textContentValue()).toBe(VIETNAMESE.uploaded);
    } finally {
      nowSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
