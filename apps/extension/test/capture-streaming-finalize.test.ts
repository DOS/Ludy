// SPDX-License-Identifier: AGPL-3.0-only
// Extension Slice 2 default-on chunked streaming upload & fast auto-finalize (#13450, Epic #13392):
// verifies audio-only captures stream chunks by default, finalize immediately via POST /api/meetings/:id/live-assemble
// without re-uploading a monolithic blob when all pieces landed, preserve stopReason on tab_closed, fall back cleanly
// to uploadSaved on any chunk drop / assemble error / keepVideo capture, and validate assembleLive client responses.
import type { ChunkStore, RecordingMeta } from '@ludy/meeting-recorder';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LudyError, createClient, type Client } from '../src/api.ts';
import { startCapture, type CaptureDeps, type CaptureParams } from '../src/capture-run.ts';

class FakeRecorder {
  static instances: FakeRecorder[] = [];
  static isTypeSupported = () => true;
  state = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  private listeners = new Map<string, Array<(event: unknown) => void>>();
  slice: number | undefined;
  constructor() {
    FakeRecorder.instances.push(this);
  }
  start(slice?: number) {
    this.state = 'recording';
    this.slice = slice;
  }
  stop() {
    this.state = 'inactive';
    queueMicrotask(() => {
      this.piece('last');
      this.emit('stop');
    });
  }
  pause() {
    this.state = 'paused';
  }
  resume() {
    this.state = 'recording';
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  piece(text: string) {
    const event = { data: new Blob([text]) };
    this.ondataavailable?.(event);
    this.emit('dataavailable', event);
  }
  emit(type: string, event: unknown = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const VALID_MEETING_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const VALID_FILE_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c';

class FakeStream {
  tracks: Array<{ stop(): void }>;
  videoTracks: Array<{ stop(): void }>;
  constructor(
    tracks: Array<{ stop(): void }> = [{ stop() {} }],
    videoTracks: Array<{ stop(): void }> = [],
  ) {
    this.tracks = tracks;
    this.videoTracks = videoTracks;
  }
  getTracks = () => [...this.tracks, ...this.videoTracks];
  getAudioTracks = () => this.tracks;
  getVideoTracks = () => this.videoTracks;
}

class FakeAudioContext {
  destination = {};
  createMediaStreamDestination = () => ({ stream: new FakeStream() });
  createMediaStreamSource = () => ({ connect() {} });
  close = () => Promise.resolve();
}

function memoryStore() {
  const metas = new Map<string, RecordingMeta>();
  const chunks = new Map<string, Blob[]>();
  const store: ChunkStore = {
    put: (m) => Promise.resolve(void metas.set(m.id, m)),
    append: (id, seq, chunk) => Promise.resolve(void chunks.set(id, Object.assign(chunks.get(id) ?? [], { [seq]: chunk }))),
    list: () => Promise.resolve([...metas.values()]),
    chunks: (id) => Promise.resolve(chunks.get(id) ?? []),
    remove: (id) => Promise.resolve(void (metas.delete(id), chunks.delete(id))),
  };
  return { store, metas, chunks };
}

const makeParams = (over: Partial<CaptureParams> = {}): CaptureParams => ({
  address: 'https://app.ludy.vn',
  token: 'crx_test',
  orgId: 'org-1',
  uploads: 'direct',
  title: 'Hop nhom',
  consentMethod: 'told_at_start',
  consentAgreed: true,
  keepVideo: false,
  liveNotes: false,
  streamId: 'stream-1',
  ...over,
});

function setupStreaming(opts: {
  sendLiveChunk?: Client['sendLiveChunk'];
  assembleLive?: NonNullable<Client['assembleLive']>;
  extensionMeetingStatus?: Client['extensionMeetingStatus'];
  tabVideoTracks?: Array<{ stop(): void }>;
} = {}) {
  const mem = memoryStore();
  const calls: string[] = [];
  const client = {
    createMeeting: vi.fn(async () => ({ meetingId: VALID_MEETING_ID })),
    captureHeartbeat: vi.fn(async () => ({ open: true })),
    sendLiveChunk: vi.fn(async (input: Parameters<Client['sendLiveChunk']>[0]) => {
      calls.push(`live ${input.seq}`);
      if (opts.sendLiveChunk) await opts.sendLiveChunk(input);
    }),
    assembleLive: vi.fn(async (input: Parameters<NonNullable<Client['assembleLive']>>[0]) => {
      calls.push(`assemble ${input.stopReason ?? 'manual'}`);
      if (opts.assembleLive) return opts.assembleLive(input);
      return {
        meetingId: input.meetingId,
        fileId: VALID_FILE_ID,
        pieces: 2,
        missing: [],
        lengthSeconds: 20,
      };
    }),
    extensionMeetingStatus: vi.fn(async (meetingId: string) => {
      if (opts.extensionMeetingStatus) return opts.extensionMeetingStatus(meetingId);
      return {
        state: 'found' as const,
        meetingId,
        status: 'ready' as const,
        keepVideo: false,
        liveNotes: false,
        hasAudio: false,
        hasVideo: false,
        lengthSeconds: null,
      };
    }),
    uploadMedia: vi.fn(async () => {
      calls.push('full upload');
      return { fileId: VALID_FILE_ID };
    }),
    recordingStopped: vi.fn(async () => undefined),
  };
  const deps: CaptureDeps = {
    store: mem.store,
    client: () => client as unknown as Client,
    getTabStream: () =>
      Promise.resolve(new FakeStream([{ stop() {} }], opts.tabVideoTracks ?? []) as unknown as MediaStream),
    getMicStream: () => Promise.resolve(null),
    now: () => Date.now(),
  };
  return { client, deps, calls, mem };
}

beforeEach(() => {
  FakeRecorder.instances = [];
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  vi.stubGlobal('MediaStream', FakeStream);
  vi.stubGlobal('AudioContext', FakeAudioContext);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('default-on streaming & fast auto-finalize (#13450)', () => {
  it('streams audio chunks by default without spoofing liveNotes=true and finalizes via assembleLive', async () => {
    const { client, deps, calls, mem } = setupStreaming();
    const started = await startCapture(makeParams({ liveNotes: false, keepVideo: false }), deps);
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    // Preserves the user's unchecked liveNotes preference instead of spoofing live-notes consent.
    expect(client.createMeeting).toHaveBeenCalledWith(expect.objectContaining({ liveNotes: false }));
    expect(FakeRecorder.instances).toHaveLength(2);
    const [main, live] = FakeRecorder.instances as [FakeRecorder, FakeRecorder];
    main.piece('local-safety-backup');
    live.piece('chunk-0');

    const stopped = await started.running.stop();
    expect(stopped).toMatchObject({ uploaded: true, meetingId: VALID_MEETING_ID });
    expect(calls).toEqual(['live 0', 'live 1', 'assemble manual']);
    expect(client.assembleLive).toHaveBeenCalledWith({
      meetingId: VALID_MEETING_ID,
      finalize: true,
      expectedLengthSeconds: expect.any(Number),
    });
    expect(client.uploadMedia).not.toHaveBeenCalled();
    expect(mem.metas.size).toBe(0);
  });

  it('forwards stopReason=tab_closed on fast assembleLive when the recorded tab closes', async () => {
    const { client, deps, calls } = setupStreaming();
    const started = await startCapture(makeParams({ liveNotes: false, keepVideo: false }), deps);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const [main, live] = FakeRecorder.instances as [FakeRecorder, FakeRecorder];
    main.piece('backup');
    live.piece('chunk-0');

    const stopped = await started.running.stop('tab_closed');
    expect(stopped.uploaded).toBe(true);
    expect(calls).toEqual(['live 0', 'live 1', 'assemble tab_closed']);
    expect(client.assembleLive).toHaveBeenCalledWith({
      meetingId: VALID_MEETING_ID,
      finalize: true,
      expectedLengthSeconds: expect.any(Number),
      stopReason: 'tab_closed',
    });
    expect(client.uploadMedia).not.toHaveBeenCalled();
  });

  it('falls back to full uploadMedia when any live chunk fails or drops, preserving zero-loss audio', async () => {
    const { client, deps, calls } = setupStreaming({
      sendLiveChunk: () => Promise.reject(new LudyError('LIVE_CLOSED', 409, 'closed')),
    });
    const started = await startCapture(makeParams({ liveNotes: false, keepVideo: false }), deps);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const [main, live] = FakeRecorder.instances as [FakeRecorder, FakeRecorder];
    main.piece('backup');
    live.piece('chunk-0');

    const stopped = await started.running.stop();
    expect(stopped.uploaded).toBe(true);
    expect(client.assembleLive).not.toHaveBeenCalled();
    expect(client.uploadMedia).toHaveBeenCalledTimes(1);
    expect(calls.at(-1)).toBe('full upload');
  });

  it('falls back to full uploadMedia when assembleLive rejects or reports missing pieces', async () => {
    const { client, deps, calls } = setupStreaming({
      assembleLive: () => Promise.reject(new LudyError('LIVE_ASSEMBLE_INCOMPLETE', 409, 'incomplete')),
    });
    const started = await startCapture(makeParams({ liveNotes: false, keepVideo: false }), deps);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const [main, live] = FakeRecorder.instances as [FakeRecorder, FakeRecorder];
    main.piece('backup');
    live.piece('chunk-0');

    const stopped = await started.running.stop();
    expect(stopped.uploaded).toBe(true);
    expect(client.assembleLive).toHaveBeenCalledTimes(1);
    expect(client.uploadMedia).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['live 0', 'live 1', 'assemble manual', 'full upload']);
  });

  it('refuses to delete local backup and falls back to full upload when assembled duration is significantly shorter than recorded time', async () => {
    let clockMs = 1_000_000;
    const { client, deps, calls } = setupStreaming({
      assembleLive: async (input) => ({
        meetingId: input.meetingId,
        fileId: VALID_FILE_ID,
        pieces: 2,
        missing: [],
        // Only 31s assembled out of 60s recorded -> must NOT delete local recording!
        lengthSeconds: 31,
      }),
    });
    deps.now = () => clockMs;
    const started = await startCapture(makeParams({ liveNotes: false, keepVideo: false }), deps);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const [main, live] = FakeRecorder.instances as [FakeRecorder, FakeRecorder];
    clockMs += 60_000;
    main.piece('full-60s-backup');
    live.piece('chunk-0');

    const stopped = await started.running.stop();
    expect(stopped.uploaded).toBe(true);
    expect(client.assembleLive).toHaveBeenCalledWith(expect.objectContaining({ expectedLengthSeconds: 60 }));
    expect(client.uploadMedia).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['live 0', 'live 1', 'assemble manual', 'full upload']);
  });

  it('confirms server completion and removes local backup when assembleLive times out after commit and fallback upload hits MEDIA_JOINED_IN_USE', async () => {
    let clockMs = 1_000_000;
    let statusCalls = 0;
    const { client, deps, mem } = setupStreaming({
      assembleLive: () => Promise.reject(new LudyError('TIMEOUT', 0, 'request timed out')),
      extensionMeetingStatus: async (meetingId) => {
        statusCalls += 1;
        // First status check fails transiently, forcing fallback uploadMedia -> server responds 409 MEDIA_JOINED_IN_USE;
        // second status check confirms the server holds the complete 60s audio.
        if (statusCalls === 1) throw new LudyError('NETWORK', 0, 'transient drop');
        return {
          state: 'found' as const,
          meetingId,
          status: 'ready' as const,
          keepVideo: false,
          liveNotes: false,
          hasAudio: true,
          hasVideo: false,
          lengthSeconds: 60,
        };
      },
    });
    client.uploadMedia.mockRejectedValue(new LudyError('MEDIA_JOINED_IN_USE', 409, 'joined recording already used'));
    deps.now = () => clockMs;
    const started = await startCapture(makeParams({ liveNotes: false, keepVideo: false }), deps);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const [main, live] = FakeRecorder.instances as [FakeRecorder, FakeRecorder];
    clockMs += 60_000;
    main.piece('full-60s-backup');
    live.piece('chunk-0');

    const stopped = await started.running.stop();
    expect(stopped).toMatchObject({ uploaded: true, meetingId: VALID_MEETING_ID });
    expect(client.extensionMeetingStatus).toHaveBeenCalledTimes(2);
    expect(client.uploadMedia).toHaveBeenCalledTimes(1);
    expect(mem.metas.size).toBe(0);
  });

  it('keeps local recording in IndexedDB when both assembleLive and fallback uploadMedia fail', async () => {
    const { client, deps, mem } = setupStreaming({
      assembleLive: () => Promise.reject(new LudyError('LIVE_ASSEMBLE_INCOMPLETE', 409, 'incomplete')),
    });
    // Use a non-transient rejection so uploadSaved fails without waiting through retry backoff timers.
    client.uploadMedia.mockRejectedValue(new LudyError('NOT_SIGNED_IN', 401, 'signed out'));
    const started = await startCapture(makeParams({ liveNotes: false, keepVideo: false }), deps);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const [main, live] = FakeRecorder.instances as [FakeRecorder, FakeRecorder];
    main.piece('backup');
    live.piece('chunk-0');

    const stopped = await started.running.stop();
    expect(stopped.uploaded).toBe(false);
    expect(mem.metas.size).toBe(1);
  });

  it('does not auto-stream video captures (keepVideo=true with a real video track, liveNotes=false) and uploads normally', async () => {
    const { client, deps, calls } = setupStreaming({ tabVideoTracks: [{ stop() {} }] });
    const started = await startCapture(makeParams({ liveNotes: false, keepVideo: true }), deps);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(client.createMeeting).toHaveBeenCalledWith(expect.objectContaining({ liveNotes: false, keepVideo: true }));
    expect(FakeRecorder.instances).toHaveLength(1);
    FakeRecorder.instances[0]!.piece('video-chunk');

    const stopped = await started.running.stop();
    expect(stopped.uploaded).toBe(true);
    expect(client.sendLiveChunk).not.toHaveBeenCalled();
    expect(client.assembleLive).not.toHaveBeenCalled();
    expect(calls).toEqual(['full upload']);
  });
});

describe('createClient().assembleLive (#13450)', () => {
  it('posts bounded JSON to /api/meetings/:id/live-assemble and validates UUID and response shape', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ meetingId: VALID_MEETING_ID, fileId: VALID_FILE_ID, pieces: 3, missing: [], lengthSeconds: 45 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const client = createClient('https://app.ludy.vn', 'crx_test', fetchMock as unknown as typeof fetch);

    await expect(client.assembleLive!({ meetingId: 'not-a-uuid', finalize: true })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      status: 400,
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const res = await client.assembleLive!({ meetingId: VALID_MEETING_ID, finalize: true, stopReason: 'tab_closed' });
    expect(res).toEqual({ meetingId: VALID_MEETING_ID, fileId: VALID_FILE_ID, pieces: 3, missing: [], lengthSeconds: 45 });
    expect(fetchMock).toHaveBeenCalledWith(
      `https://app.ludy.vn/api/meetings/${VALID_MEETING_ID}/live-assemble`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ finalize: true, stopReason: 'tab_closed' }),
      }),
    );
  });
});
