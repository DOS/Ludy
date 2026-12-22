// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #11641: capture-run invisible-filler/variation-selector/NFC title hygiene and raw scan cap,
// grapheme-safe upload error truncation (Intl.Segmenter + combining-mark fallback), Unicode-strict ISO heldOf parsing,
// getter/Proxy single-read snapshots across heldOf/startCapture/reportEnded/uploadSaved, finite stopTimeoutMs ceiling,
// and throwing error.message / error.name getter isolation.
import type { ChunkStore, RecordingMeta } from '@ludy/meeting-recorder';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LudyError, type Client } from '../src/api.ts';
import { heldOf, reportEnded, startCapture, uploadSaved, type CaptureDeps, type CaptureParams } from '../src/capture-run.ts';

async function flushMicrotasks(turns = 16): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

interface FakeTrack {
  enabled: boolean;
  readyState: 'live' | 'ended';
  stop: ReturnType<typeof vi.fn<() => void>>;
  addEventListener: ReturnType<typeof vi.fn<(type: string, listener: () => void) => void>>;
  removeEventListener: ReturnType<typeof vi.fn<(type: string, listener: () => void) => void>>;
}

function makeTrack(): FakeTrack {
  return {
    enabled: true,
    readyState: 'live',
    stop: vi.fn<() => void>(),
    addEventListener: vi.fn<(type: string, listener: () => void) => void>(),
    removeEventListener: vi.fn<(type: string, listener: () => void) => void>(),
  };
}

class FakeStream {
  audioTracks: FakeTrack[];
  videoTracks: FakeTrack[];

  constructor(audioTracks: FakeTrack[] = [makeTrack()], videoTracks: FakeTrack[] = []) {
    this.audioTracks = audioTracks;
    this.videoTracks = videoTracks;
  }

  getTracks = (): FakeTrack[] => [...this.audioTracks, ...this.videoTracks];
  getAudioTracks = (): FakeTrack[] => this.audioTracks;
  getVideoTracks = (): FakeTrack[] => this.videoTracks;
}

class FakeRecorder {
  static instances: FakeRecorder[] = [];
  static isTypeSupported: (type: string) => boolean = () => true;

  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  stopMode: 'microtask' | 'hang' = 'microtask';
  private listeners = new Map<string, Array<(event: unknown) => void>>();

  constructor() {
    FakeRecorder.instances.push(this);
  }

  start(): void {
    this.state = 'recording';
  }

  pause(): void {
    this.state = 'paused';
  }

  resume(): void {
    this.state = 'recording';
  }

  stop(): void {
    if (this.stopMode === 'hang') return;
    this.state = 'inactive';
    queueMicrotask(() => {
      this.emitChunk('final-chunk');
      this.emit('stop');
    });
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((fn) => fn !== listener),
    );
  }

  emitChunk(text: string): void {
    const event = { data: new Blob([text], { type: 'audio/webm' }) };
    this.ondataavailable?.(event);
    this.emit('dataavailable', event);
  }

  emit(type: string, event: unknown = {}): void {
    for (const listener of (this.listeners.get(type) ?? []).slice()) listener(event);
  }
}

function memoryStore(): {
  store: ChunkStore;
  metas: Map<string, RecordingMeta>;
  chunks: Map<string, Blob[]>;
  removedIds: string[];
} {
  const metas = new Map<string, RecordingMeta>();
  const chunks = new Map<string, Blob[]>();
  const removedIds: string[] = [];
  return {
    metas,
    chunks,
    removedIds,
    store: {
      put: async (meta) => {
        metas.set(meta.id, { ...meta });
      },
      append: async (id, seq, chunk) => {
        const list = chunks.get(id) ?? [];
        list[seq] = chunk;
        chunks.set(id, list);
      },
      list: async () => [...metas.values()],
      chunks: async (id) => chunks.get(id) ?? [],
      remove: async (id) => {
        removedIds.push(id);
        metas.delete(id);
        chunks.delete(id);
      },
    },
  };
}

function baseParams(overrides: Partial<CaptureParams> = {}): CaptureParams {
  return {
    address: 'https://api.ludy.vn',
    token: 'crx_test',
    orgId: 'org-1',
    uploads: 'direct',
    title: 'Weekly Sync',
    consentMethod: 'told_at_start',
    consentAgreed: true,
    keepVideo: false,
    liveNotes: false,
    streamId: 'stream-1',
    ...overrides,
  };
}

function validMeta(overrides: Partial<RecordingMeta> = {}): RecordingMeta {
  return {
    id: 'rec-valid-1',
    scope: 'org-1',
    meetingId: 'mtg-valid-1',
    title: 'Weekly Sync',
    kind: 'audio',
    mimeType: 'audio/webm',
    startedAt: 1_700_000_000_000,
    elapsedMs: 12_000,
    chunkCount: 1,
    updatedAt: 1_700_000_012_000,
    stopped: 'user',
    ...overrides,
  };
}

function makeClient(meetingId: string) {
  const createInputs: Array<Parameters<Client['createMeeting']>[0]> = [];
  const uploadInputs: Array<Parameters<Client['uploadMedia']>[0]> = [];
  const stoppedInputs: Array<Parameters<Client['recordingStopped']>[0]> = [];

  const client = {
    createMeeting: vi.fn(async (input: Parameters<Client['createMeeting']>[0]) => {
      createInputs.push(input);
      return { meetingId };
    }),
    captureHeartbeat: vi.fn(async () => ({ open: true })),
    sendLiveChunk: vi.fn(async () => undefined),
    uploadMedia: vi.fn(async (input: Parameters<Client['uploadMedia']>[0]) => {
      uploadInputs.push(input);
      return { fileId: 'file-1' };
    }),
    recordingStopped: vi.fn(async (input: Parameters<Client['recordingStopped']>[0]) => {
      stoppedInputs.push(input);
    }),
  };

  return { client, createInputs, uploadInputs, stoppedInputs };
}

function stubAudioContext(): void {
  vi.stubGlobal(
    'AudioContext',
    class {
      state = 'running';
      destination = {};
      createMediaStreamDestination = () => ({ stream: new FakeStream() });
      createMediaStreamSource = () => ({ connect: () => undefined, disconnect: () => undefined });
      close = async () => undefined;
    },
  );
}

afterEach(() => {
  FakeRecorder.instances = [];
  FakeRecorder.isTypeSupported = () => true;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('capture-run invisible-filler / variation-selector / NFC title hygiene and scan cap (#11641)', () => {
  it('rejects variation-selector, Hangul-filler, Braille-blank, and lone-ZWJ-only titles as title without touching store or client', async () => {
    const invisibleTitles = [
      '\uFE00',
      '\uFE0F',
      '\u{E0100}',
      '\u{E01EF}',
      '\u115F',
      '\u1160',
      '\u3164',
      '\uFFA0',
      '\u2800',
      '\u200D',
      '  \uFE00\uFE0F\u{E0100}\u{E01EF}\u115F\u1160\u3164\uFFA0\u2800\u200D  ',
      `${'\u2800'.repeat(5_000)}Hidden After Scan Cap`,
    ];

    for (const title of invisibleTitles) {
      const store = {
        list: vi.fn(async () => []),
        put: vi.fn(async () => undefined),
        append: vi.fn(async () => undefined),
        chunks: vi.fn(async () => []),
        remove: vi.fn(async () => undefined),
      } satisfies ChunkStore;
      const clientFactory = vi.fn();
      const getTabStream = vi.fn();

      const res = await startCapture(baseParams({ title }), {
        store,
        client: clientFactory,
        getTabStream,
        getMicStream: async () => null,
        now: () => 1_000_000,
      });

      expect(res, JSON.stringify(title.slice(0, 32))).toEqual({ ok: false, reason: 'title' });
      expect(store.list).not.toHaveBeenCalled();
      expect(clientFactory).not.toHaveBeenCalled();
      expect(getTabStream).not.toHaveBeenCalled();
    }
  });

  it('normalizes NFD Vietnamese titles to NFC, strips embedded fillers/variation selectors, and bounds overlong raw titles without splitting surrogates', async () => {
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubAudioContext();

    // Case 1: NFD Vietnamese + embedded fillers/variation selectors -> NFC clean title.
    const mem1 = memoryStore();
    const cli1 = makeClient('mtg-nfc-title');
    const nfdTitle = '  Ho\u0323p\u3164\uFE0F tua\u0302\u0300n\u2800\u{E0100}\uFFA0 Q4  ';
    const res1 = await startCapture(baseParams({ title: nfdTitle }), {
      store: mem1.store,
      client: () => cli1.client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 1_000_000,
    });

    expect(res1.ok).toBe(true);
    if (!res1.ok) throw new Error('expected startCapture to succeed');
    expect(cli1.createInputs[0]?.title).toBe('Họp tuần Q4');
    expect([...mem1.metas.values()][0]?.title).toBe('Họp tuần Q4');
    await res1.running.stop();

    // Case 2: Overlong title with surrogate pair straddling the 4096 UTF-16 raw scan cap.
    FakeRecorder.instances = [];
    const mem2 = memoryStore();
    const cli2 = makeClient('mtg-capped-title');
    const overlongTitle = `${'a'.repeat(4_095)}😀${'z'.repeat(2_000)}`;
    const res2 = await startCapture(baseParams({ title: overlongTitle }), {
      store: mem2.store,
      client: () => cli2.client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 1_000_000,
    });

    expect(res2.ok).toBe(true);
    if (!res2.ok) throw new Error('expected startCapture to succeed');
    const sentTitle = cli2.createInputs[0]?.title ?? '';
    expect(sentTitle.length).toBe(4_095);
    expect(sentTitle).toBe('a'.repeat(4_095));
    await res2.running.stop();
  });

  it('rejects orgId, meta.id, and meta.meetingId containing variation selectors, Hangul fillers, Braille blank, or ZWJ', async () => {
    const badTokens = ['id\uFE0F1', 'id\u{E0100}1', 'id\u31641', 'id\u28001', 'id\u115F1', 'id\uFFA01', 'id\u200D1'];
    const { store } = memoryStore();
    const { client } = makeClient('mtg-unused');

    for (const token of badTokens) {
      const startRes = await startCapture(baseParams({ orgId: token }), {
        store,
        client: () => client as unknown as Client,
        getTabStream: async () => new FakeStream() as unknown as MediaStream,
        getMicStream: async () => null,
        now: () => 1_000_000,
      });
      expect(startRes, token).toEqual({ ok: false, reason: 'setup' });

      const uploadResId = await uploadSaved({ store }, client as unknown as Client, 'direct', validMeta({ id: token }));
      expect(uploadResId, token).toEqual({ ok: false, message: 'Không tải lên được' });

      const uploadResMeeting = await uploadSaved(
        { store },
        client as unknown as Client,
        'direct',
        validMeta({ meetingId: token }),
      );
      expect(uploadResMeeting, token).toEqual({ ok: false, message: 'Không tải lên được' });

      await expect(reportEnded(client as unknown as Client, validMeta({ meetingId: token }))).resolves.toBeUndefined();
    }
    expect(client.recordingStopped).not.toHaveBeenCalled();
  });
});

describe('capture-run grapheme-safe error truncation and Unicode-strict heldOf ISO validation (#11641)', () => {
  it('truncates upload error messages on grapheme boundaries without splitting NFD Vietnamese marks or ZWJ emoji clusters', async () => {
    const { store } = memoryStore();
    const meta = validMeta();
    await store.put(meta);
    await store.append(meta.id, 0, new Blob(['audio-data'], { type: 'audio/webm' }));

    // 1. NFD Vietnamese 'e\u0302\u0323' normalizes to single NFC code point 'ệ' and stays intact at index 240.
    const cliNfd = makeClient(meta.meetingId);
    cliNfd.client.uploadMedia.mockRejectedValueOnce(new Error(`${'a'.repeat(239)}e\u0302\u0323tail`));
    const resNfd = await uploadSaved({ store }, cliNfd.client as unknown as Client, 'direct', meta);
    expect(resNfd).toEqual({ ok: false, message: `${'a'.repeat(239)}ệ` });

    // 2. Non-precomposable combining cluster 'x\u0323\u0301' (3 code points after NFC) straddling cap 240 is omitted whole instead of leaving bare 'x'.
    const cliMark = makeClient(meta.meetingId);
    cliMark.client.uploadMedia.mockRejectedValueOnce(new Error(`${'a'.repeat(239)}x\u0323\u0301tail`));
    const resMark = await uploadSaved({ store }, cliMark.client as unknown as Client, 'direct', meta);
    expect(resMark).toEqual({ ok: false, message: 'a'.repeat(239) });

    // 3. ZWJ emoji family (7 code points) straddling cap 240 is omitted whole rather than split mid-ZWJ.
    const family = '👨‍👩‍👧‍👦';
    const cliZwjOverflow = makeClient(meta.meetingId);
    cliZwjOverflow.client.uploadMedia.mockRejectedValueOnce(new Error(`${'a'.repeat(238)}${family}tail`));
    const resZwjOverflow = await uploadSaved({ store }, cliZwjOverflow.client as unknown as Client, 'direct', meta);
    expect(resZwjOverflow).toEqual({ ok: false, message: 'a'.repeat(238) });

    // 4. ZWJ emoji fitting exactly within 240 code points stays completely intact.
    const cliZwjFit = makeClient(meta.meetingId);
    cliZwjFit.client.uploadMedia.mockRejectedValueOnce(new Error(`${'a'.repeat(233)}${family}tail`));
    const resZwjFit = await uploadSaved({ store }, cliZwjFit.client as unknown as Client, 'direct', meta);
    expect(resZwjFit).toEqual({ ok: false, message: `${'a'.repeat(233)}${family}` });

    // 5. Filler/variation-selector/lone-ZWJ-only errors fall back to default message.
    const cliInvisible = makeClient(meta.meetingId);
    cliInvisible.client.uploadMedia.mockRejectedValueOnce(new Error('\u200D\u2800\u3164\uFE0F\u{E0100}'));
    const resInvisible = await uploadSaved({ store }, cliInvisible.client as unknown as Client, 'direct', meta);
    expect(resInvisible).toEqual({ ok: false, message: 'Không tải lên được' });
  });

  it('uses trailing combining-mark fallback without splitting clusters when Intl.Segmenter is unavailable', async () => {
    const { store } = memoryStore();
    const meta = validMeta();
    await store.put(meta);
    await store.append(meta.id, 0, new Blob(['audio-data'], { type: 'audio/webm' }));

    const origIntl = globalThis.Intl;
    vi.stubGlobal('Intl', { ...origIntl, Segmenter: undefined });

    const cli1 = makeClient(meta.meetingId);
    cli1.client.uploadMedia.mockRejectedValueOnce(new Error(`${'a'.repeat(239)}x\u0323\u0301tail`));
    const res1 = await uploadSaved({ store }, cli1.client as unknown as Client, 'direct', meta);
    expect(res1).toEqual({ ok: false, message: 'a'.repeat(239) });

    const cli2 = makeClient(meta.meetingId);
    cli2.client.uploadMedia.mockRejectedValueOnce(new Error(`${'a'.repeat(238)}x\u0323\u0301tail`));
    const res2 = await uploadSaved({ store }, cli2.client as unknown as Client, 'direct', meta);
    expect(res2).toEqual({ ok: false, message: 'a'.repeat(238) });

    const cli3 = makeClient(meta.meetingId);
    cli3.client.uploadMedia.mockRejectedValueOnce(new Error(`${'a'.repeat(238)}👨‍👩‍👧‍👦tail`));
    const res3 = await uploadSaved({ store }, cli3.client as unknown as Client, 'direct', meta);
    expect(res3.ok).toBe(false);
    if (!res3.ok) {
      expect(res3.message.endsWith('\u200D')).toBe(false);
    }
  });

  it('rejects BOM, C1, BiDi, invisible, variation-selector, and non-ASCII whitespace wrappers in heldOf ISO timestamps', () => {
    const base = '2027-01-20T07:02:00.000Z';
    expect(heldOf({ kind: 'app', since: `  ${base}  ` })).toEqual({ kind: 'app', since: base });

    const hostileSinceValues = [
      `\uFEFF${base}`,
      `${base}\uFEFF`,
      `\u0085${base}`,
      `\u009F${base}`,
      `\u202E${base}`,
      `\u2066${base}\u2069`,
      `\u200B${base}`,
      `\u200D${base}`,
      `\uFE0F${base}`,
      `\u{E0100}${base}`,
      `\u2800${base}`,
      `\u3164${base}`,
      `\u115F${base}`,
      `\uFFA0${base}`,
      `\u00A0${base}`,
      `${base}\u00A0`,
      `\u3000${base}`,
      `\u2028${base}`,
      `\u2029${base}`,
      `\t${base}`,
    ];

    for (const since of hostileSinceValues) {
      expect(heldOf({ kind: 'extension', since }), JSON.stringify(since)).toBeNull();
    }
  });
});

describe('capture-run getter/Proxy single-read snapshots on heldOf, startCapture, reportEnded, and uploadSaved (#11641)', () => {
  it('returns null from heldOf on throwing getters, hostile proxies, and revoked proxies without crashing CAPTURE_ALREADY_RUNNING', async () => {
    const throwingKind = {
      get kind() {
        throw new Error('kind boom');
      },
      since: '2027-01-20T07:02:00.000Z',
    };
    const throwingSince = {
      kind: 'app',
      get since() {
        throw new Error('since boom');
      },
    };
    const throwingOwn = {
      kind: 'app',
      since: '2027-01-20T07:02:00.000Z',
      get own() {
        throw new Error('own boom');
      },
    };
    const hostileTrapProxy = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('trap boom');
        },
      },
    );
    const revocable = Proxy.revocable({ kind: 'app', since: '2027-01-20T07:02:00.000Z' }, {});
    revocable.revoke();

    expect(heldOf(throwingKind)).toBeNull();
    expect(heldOf(throwingSince)).toBeNull();
    expect(heldOf(throwingOwn)).toBeNull();
    expect(heldOf(hostileTrapProxy)).toBeNull();
    expect(heldOf(revocable.proxy)).toBeNull();

    // End-to-end inside startCapture on CAPTURE_ALREADY_RUNNING with throwing details getter.
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubAudioContext();
    const { store } = memoryStore();
    const { client } = makeClient('mtg-unused');
    client.createMeeting.mockRejectedValueOnce(new LudyError('CAPTURE_ALREADY_RUNNING', 409, 'busy', throwingSince));

    const res = await startCapture(baseParams(), {
      store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 1_000_000,
    });

    expect(res).toEqual({ ok: false, reason: 'captureRunning' });
  });

  it('snapshots all params and deps fields once at entry in startCapture, preventing async TOCTOU drift and catching hostile inputs', async () => {
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubAudioContext();

    // 1. Hostile non-object, revoked Proxy, and throwing-getter params/deps fail closed as setup.
    const revocableParams = Proxy.revocable(baseParams(), {});
    revocableParams.revoke();
    const revocableDeps = Proxy.revocable(
      {
        store: memoryStore().store,
        client: () => makeClient('mtg-x').client as unknown as Client,
        getTabStream: async () => new FakeStream() as unknown as MediaStream,
        getMicStream: async () => null,
        now: () => 1_000_000,
      } satisfies CaptureDeps,
      {},
    );
    revocableDeps.revoke();

    const safeDeps: CaptureDeps = {
      store: memoryStore().store,
      client: () => makeClient('mtg-x').client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 1_000_000,
    };

    for (const badParams of [
      null,
      undefined,
      [],
      revocableParams.proxy,
      {
        ...baseParams(),
        get joinUrl() {
          throw new Error('joinUrl boom');
        },
      },
      {
        ...baseParams(),
        get uploads() {
          throw new Error('uploads boom');
        },
      },
      {
        ...baseParams(),
        uploads: 'invalid-mode',
      },
    ]) {
      expect(await startCapture(badParams as CaptureParams, safeDeps)).toEqual({ ok: false, reason: 'setup' });
    }
    // Prototype-inherited params have no own title, so consentBlocker fails closed with 'title' before touching store/client/devices.
    expect(await startCapture(Object.create(baseParams()) as CaptureParams, safeDeps)).toEqual({
      ok: false,
      reason: 'title',
    });

    for (const badDeps of [
      null,
      [],
      revocableDeps.proxy,
      {
        ...safeDeps,
        get store() {
          throw new Error('store boom');
        },
      },
      {
        ...safeDeps,
        get stopTimeoutMs() {
          throw new Error('timeout boom');
        },
      },
      {
        ...safeDeps,
        store: {
          ...memoryStore().store,
          get list() {
            throw new Error('store.list boom');
          },
        },
      },
    ]) {
      expect(await startCapture(baseParams(), badDeps as CaptureDeps)).toEqual({ ok: false, reason: 'setup' });
    }

    // 2. Mutating getters on params and deps are each read ONCE at entry, preventing TOCTOU drift.
    const counts: Record<string, number> = {};
    const bump = (key: string): number => {
      counts[key] = (counts[key] ?? 0) + 1;
      return counts[key]!;
    };

    const mutatingParams = {
      address: 'https://api.ludy.vn',
      token: 'crx_test',
      orgId: 'org-snap',
      title: 'Snap Meeting',
      consentAgreed: true,
      keepVideo: false,
      streamId: 'stream-snap',
      get consentMethod() {
        return bump('consentMethod') === 1 ? 'in_call_chat' : 'told_at_start';
      },
      get liveNotes() {
        return bump('liveNotes') === 1 ? false : true;
      },
      get uploads() {
        return bump('uploads') === 1 ? 'direct' : 'presigned';
      },
      get joinUrl() {
        return bump('joinUrl') === 1 ? 'https://meet.google.com/abc-defg-hij' : 'https://evil.example/hijack';
      },
      get projectId() {
        return bump('projectId') === 1 ? 'proj-1' : 'proj-2';
      },
      get partyId() {
        return bump('partyId') === 1 ? 'party-1' : 'party-2';
      },
    } as unknown as CaptureParams;

    const firstStore = memoryStore();
    const secondStore = memoryStore();
    const { client, createInputs, uploadInputs } = makeClient('mtg-snap-1');
    const mutatingDeps = {
      get store() {
        return bump('store') === 1 ? firstStore.store : secondStore.store;
      },
      get stopTimeoutMs() {
        return bump('stopTimeoutMs') === 1 ? 5_000 : 1;
      },
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 2_000_000,
    } as unknown as CaptureDeps;

    const res = await startCapture(mutatingParams, mutatingDeps);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');

    expect(createInputs).toHaveLength(1);
    expect(createInputs[0]).toMatchObject({
      title: 'Snap Meeting',
      consentMethod: 'in_call_chat',
      liveNotes: false,
      joinUrl: 'https://meet.google.com/abc-defg-hij',
      projectId: 'proj-1',
      partyId: 'party-1',
    });
    // liveNotes stayed false (only 1 recorder created).
    expect(FakeRecorder.instances).toHaveLength(1);

    const stopRes = await res.running.stop();
    expect(stopRes).toEqual({ uploaded: true, meetingId: 'mtg-snap-1' });
    expect(uploadInputs).toHaveLength(1);
    expect(uploadInputs[0]?.uploads).toBe('direct');
    // Every mutating getter was invoked exactly once at entry.
    expect(counts).toEqual({
      consentMethod: 1,
      liveNotes: 1,
      uploads: 1,
      joinUrl: 1,
      projectId: 1,
      partyId: 1,
      store: 1,
      stopTimeoutMs: 1,
    });
    expect(secondStore.metas.size).toBe(0);
    expect(secondStore.removedIds).toEqual([]);
  });

  it('guards reportEnded against throwing/revoked/mutating meta getters without uncaught rejections', async () => {
    const { client, stoppedInputs } = makeClient('mtg-report');
    const c = client as unknown as Client;

    const revocable = Proxy.revocable(validMeta(), {});
    revocable.revoke();
    const throwingMeetingId = {
      ...validMeta(),
      get meetingId() {
        throw new Error('meetingId boom');
      },
    };
    const throwingElapsed = {
      ...validMeta(),
      get elapsedMs() {
        throw new Error('elapsedMs boom');
      },
    };
    const throwingStopped = {
      ...validMeta(),
      get stopped() {
        throw new Error('stopped boom');
      },
    };

    for (const bad of [revocable.proxy, throwingMeetingId, throwingElapsed, throwingStopped]) {
      await expect(reportEnded(c, bad as RecordingMeta)).resolves.toBeUndefined();
    }
    expect(stoppedInputs).toEqual([]);

    // Mutating getters are read once.
    let meetingIdReads = 0;
    let elapsedReads = 0;
    let stoppedReads = 0;
    const mutatingMeta = {
      get meetingId() {
        meetingIdReads += 1;
        return meetingIdReads === 1 ? 'mtg-snap-end' : 'mtg-corrupted';
      },
      get elapsedMs() {
        elapsedReads += 1;
        return elapsedReads === 1 ? 12_600 : 999_999_999;
      },
      get stopped() {
        stoppedReads += 1;
        return stoppedReads === 1 ? 'mic_lost' : 'user';
      },
    } as unknown as RecordingMeta;

    await reportEnded(c, mutatingMeta);
    expect(meetingIdReads).toBe(1);
    expect(elapsedReads).toBe(1);
    expect(stoppedReads).toBe(1);
    expect(stoppedInputs).toEqual([{ meetingId: 'mtg-snap-end', reason: 'mic_lost', lengthSeconds: 13 }]);
  });

  it('guards uploadSaved against throwing/mutating meta, invalid kind, and hostile deps.store without uncaught rejections or TOCTOU drift', async () => {
    const { store, removedIds } = memoryStore();
    const seededMeta = validMeta({ id: 'rec-snap-1', meetingId: 'mtg-snap-upload', kind: 'audio', stopped: 'tab_closed' });
    await store.put(seededMeta);
    await store.append(seededMeta.id, 0, new Blob(['audio-bytes'], { type: 'audio/webm' }));

    const { client, uploadInputs, stoppedInputs } = makeClient('mtg-snap-upload');
    const c = client as unknown as Client;

    // 1. Hostile/invalid meta, invalid/inherited kind, invalid uploads, hostile deps.store all fail closed.
    const revocableMeta = Proxy.revocable(seededMeta, {});
    revocableMeta.revoke();
    const revocableDeps = Proxy.revocable({ store }, {});
    revocableDeps.revoke();
    const inheritedKindMeta = Object.assign(Object.create({ kind: 'audio' }) as Record<string, unknown>, {
      id: 'rec-snap-1',
      meetingId: 'mtg-snap-upload',
      mimeType: 'audio/webm',
      elapsedMs: 10_000,
    });

    const hostileMetaCases: unknown[] = [
      revocableMeta.proxy,
      inheritedKindMeta,
      { ...seededMeta, kind: 'screen' },
      { ...seededMeta, kind: undefined },
      {
        ...seededMeta,
        get id() {
          throw new Error('id boom');
        },
      },
      {
        ...seededMeta,
        get kind() {
          throw new Error('kind boom');
        },
      },
      {
        ...seededMeta,
        get stopped() {
          throw new Error('stopped boom');
        },
      },
    ];

    for (const badMeta of hostileMetaCases) {
      expect(await uploadSaved({ store }, c, 'direct', badMeta as RecordingMeta)).toEqual({
        ok: false,
        message: 'Không tải lên được',
      });
    }

    expect(await uploadSaved({ store }, c, 'evil' as 'direct', seededMeta)).toEqual({
      ok: false,
      message: 'Không tải lên được',
    });

    for (const badDeps of [
      null,
      revocableDeps.proxy,
      {
        get store() {
          throw new Error('deps.store boom');
        },
      },
      {
        store: {
          get chunks() {
            throw new Error('store.chunks boom');
          },
          remove: async () => undefined,
        },
      },
    ]) {
      expect(await uploadSaved(badDeps as Pick<CaptureDeps, 'store'>, c, 'direct', seededMeta)).toEqual({
        ok: false,
        message: 'Không tải lên được',
      });
    }

    expect(uploadInputs).toEqual([]);
    expect(stoppedInputs).toEqual([]);
    expect(removedIds).toEqual([]);

    // 2. Mutating meta and deps.store getters are read ONCE; subsequent reads cannot redirect remove() or uploadMedia().
    let idReads = 0;
    let meetingIdReads = 0;
    let kindReads = 0;
    let stoppedReads = 0;
    let storeReads = 0;
    const decoyStore = memoryStore();

    const mutatingMeta = {
      get id() {
        idReads += 1;
        return idReads === 1 ? 'rec-snap-1' : 'rec-victim-other';
      },
      get meetingId() {
        meetingIdReads += 1;
        return meetingIdReads === 1 ? 'mtg-snap-upload' : 'mtg-other';
      },
      get kind() {
        kindReads += 1;
        return kindReads === 1 ? 'audio' : 'video';
      },
      mimeType: 'audio/webm',
      elapsedMs: 12_000,
      get stopped() {
        stoppedReads += 1;
        return stoppedReads === 1 ? 'tab_closed' : 'user';
      },
    } as unknown as RecordingMeta;

    const mutatingDeps = {
      get store() {
        storeReads += 1;
        return storeReads === 1 ? store : decoyStore.store;
      },
    } as Pick<CaptureDeps, 'store'>;

    const okRes = await uploadSaved(mutatingDeps, c, 'direct', mutatingMeta);
    expect(okRes).toEqual({ ok: true });
    expect(idReads).toBe(1);
    expect(meetingIdReads).toBe(1);
    expect(kindReads).toBe(1);
    expect(stoppedReads).toBe(1);
    expect(storeReads).toBe(1);
    expect(uploadInputs).toHaveLength(1);
    expect(uploadInputs[0]).toMatchObject({
      meetingId: 'mtg-snap-upload',
      kind: 'audio',
      uploads: 'direct',
      stopReason: 'tab_closed',
    });
    expect(removedIds).toEqual(['rec-snap-1']);
    expect(decoyStore.removedIds).toEqual([]);
  });
});

describe('capture-run finite stopTimeoutMs upper bound and error.message getter safety (#11641)', () => {
  it('clamps stopTimeoutMs above safe timer ceiling (e.g. > 2^31-1 ms) to 60_000 ms so setTimeout cannot overflow to 1 ms', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubAudioContext();

    const { store } = memoryStore();
    const { client, uploadInputs } = makeClient('mtg-timeout-clamp');
    let nowMs = 3_000_000;
    const res = await startCapture(baseParams(), {
      store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => nowMs,
      // Exceeds 32-bit signed int max (2_147_483_647) which would overflow Node/Chrome setTimeout into 1 ms.
      stopTimeoutMs: 2_147_483_648,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');
    const rec = FakeRecorder.instances[0]!;
    nowMs += 5_000;
    rec.emitChunk('buffered-audio');
    await flushMicrotasks();
    rec.stopMode = 'hang';

    let settled = false;
    const stopPromise = res.running.stop().then((out) => {
      settled = true;
      return out;
    });
    await flushMicrotasks();

    // Must NOT have fired at 1 ms (overflow) or 59_999 ms.
    await vi.advanceTimersByTimeAsync(10);
    expect(settled).toBe(false);
    expect(uploadInputs).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(59_989);
    expect(settled).toBe(false);
    expect(uploadInputs).toHaveLength(0);

    // Fires cleanly at the 60_000 ms ceiling.
    await vi.advanceTimersByTimeAsync(1);
    const stopRes = await stopPromise;
    expect(stopRes).toEqual({ uploaded: true, meetingId: 'mtg-timeout-clamp' });
    expect(uploadInputs).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails safe with default upload error message when error.message or error.name getters throw or error is a revoked Proxy', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { store } = memoryStore();
    const meta = validMeta();
    await store.put(meta);
    await store.append(meta.id, 0, new Blob(['audio-data'], { type: 'audio/webm' }));

    // 1. Throwing error.message getter on an Error instance.
    const throwingMsgError = new Error('hidden');
    Object.defineProperty(throwingMsgError, 'message', {
      get() {
        throw new Error('message getter boom');
      },
    });
    const cli1 = makeClient(meta.meetingId);
    cli1.client.uploadMedia.mockRejectedValueOnce(throwingMsgError);
    expect(await uploadSaved({ store }, cli1.client as unknown as Client, 'direct', meta)).toEqual({
      ok: false,
      message: 'Không tải lên được',
    });

    // 2. Revoked Proxy rejected as error.
    const revocableErr = Proxy.revocable(new Error('revoked'), {});
    revocableErr.revoke();
    const cli2 = makeClient(meta.meetingId);
    cli2.client.uploadMedia.mockRejectedValueOnce(revocableErr.proxy);
    expect(await uploadSaved({ store }, cli2.client as unknown as Client, 'direct', meta)).toEqual({
      ok: false,
      message: 'Không tải lên được',
    });

    // 3. Throwing error.name getter during post-upload store.remove() failure still returns { ok: true }.
    const throwingNameErr = new Error('cleanup failed');
    Object.defineProperty(throwingNameErr, 'name', {
      get() {
        throw new Error('name getter boom');
      },
    });
    const cli3 = makeClient(meta.meetingId);
    const failingRemoveStore: ChunkStore = {
      ...store,
      remove: async () => {
        throw throwingNameErr;
      },
    };
    expect(await uploadSaved({ store: failingRemoveStore }, cli3.client as unknown as Client, 'direct', meta)).toEqual({
      ok: true,
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
