// SPDX-License-Identifier: AGPL-3.0-only
// The in-app meeting recorder's logic (AI Meeting Notes M7, #2581): the MediaRecorder type each browser gets, the consent
// gate, the timer that stops while paused, and a recording that survives a reload because every chunk is on the device.
import { describe, expect, it } from 'vitest';
import {
  LEGACY_RECORDINGS_DB_NAME,
  RECORDINGS_DB_NAME,
  assembleRecording,
  beginRecording,
  createClock,
  createIndexedDbChunkStore,
  formatClock,
  lengthSecondsOf,
  pickRecorderMime,
  prepareCapture,
  recordingExtension,
  startBlocker,
  stopReasonForUpload,
  type ChunkStore,
  type RecordingMeta,
  type RecordingStopReason,
  type RecordingWriter,
} from '../src/index.ts';

function memoryStore(): ChunkStore & { failAfter: number | null } {
  const metas = new Map<string, RecordingMeta>();
  const chunks = new Map<string, Blob[]>();
  const store = {
    failAfter: null as number | null,
    put: (m: RecordingMeta) => Promise.resolve(void metas.set(m.id, m)),
    append: (id: string, seq: number, chunk: Blob) => {
      if (store.failAfter !== null && seq >= store.failAfter) return Promise.reject(new Error('QuotaExceededError'));
      const list = chunks.get(id) ?? [];
      list[seq] = chunk;
      chunks.set(id, list);
      return Promise.resolve();
    },
    list: (scope: string) => Promise.resolve([...metas.values()].filter((m) => m.scope === scope)),
    chunks: (id: string) => Promise.resolve(chunks.get(id) ?? []),
    remove: (id: string) => Promise.resolve(void (metas.delete(id), chunks.delete(id))),
  };
  return store;
}

// What each browser's MediaRecorder.isTypeSupported answers.
const supports = (...types: string[]) => (type: string) => types.includes(type);
const CHROME = supports('audio/webm;codecs=opus', 'audio/webm', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4');
const FIREFOX = supports('audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm', 'video/webm;codecs=vp8,opus', 'video/webm');
const SAFARI = supports('audio/mp4', 'video/mp4', 'audio/mp4;codecs=mp4a.40.2', 'video/mp4;codecs=avc1.42E01E,mp4a.40.2');

describe('pickRecorderMime', () => {
  it('Chrome and Edge record WebM Opus, and VP9 for video', () => {
    expect(pickRecorderMime(CHROME, 'audio')).toBe('audio/webm;codecs=opus');
    expect(pickRecorderMime(CHROME, 'video')).toBe('video/webm;codecs=vp9,opus');
  });
  it('Firefox records WebM Opus, and VP8 for video', () => {
    expect(pickRecorderMime(FIREFOX, 'audio')).toBe('audio/webm;codecs=opus');
    expect(pickRecorderMime(FIREFOX, 'video')).toBe('video/webm;codecs=vp8,opus');
  });
  it('an older Firefox with Ogg only gets Ogg Opus', () => {
    expect(pickRecorderMime(supports('audio/ogg;codecs=opus'), 'audio')).toBe('audio/ogg;codecs=opus');
  });
  it('Safari records MP4 with AAC', () => {
    expect(pickRecorderMime(SAFARI, 'audio')).toBe('audio/mp4;codecs=mp4a.40.2');
    expect(pickRecorderMime(SAFARI, 'video')).toBe('video/mp4;codecs=avc1.42E01E,mp4a.40.2');
  });
  it('returns undefined when nothing known is supported, so the browser picks its own', () => {
    expect(pickRecorderMime(() => false, 'audio')).toBeUndefined();
  });
});

describe('recordingExtension', () => {
  it('names the file by its container', () => {
    expect(recordingExtension('audio/webm;codecs=opus')).toBe('webm');
    expect(recordingExtension('video/webm')).toBe('webm');
    expect(recordingExtension('audio/ogg;codecs=opus')).toBe('ogg');
    expect(recordingExtension('audio/mp4;codecs=mp4a.40.2')).toBe('mp4');
    expect(recordingExtension('video/mp4')).toBe('mp4');
  });
});

describe('startBlocker (the consent gate)', () => {
  const ok = { title: 'Họp tuần', consentMethod: 'told_at_start', consentAgreed: true };
  it('lets a recording start only with a title, a notice method and the confirmation', () => {
    expect(startBlocker(ok)).toBeNull();
  });
  it('blocks without the confirmation', () => {
    expect(startBlocker({ ...ok, consentAgreed: false })).toBe('consentAgreed');
  });
  it('blocks without how participants were told', () => {
    expect(startBlocker({ ...ok, consentMethod: '' })).toBe('consentMethod');
  });
  it('blocks without a title', () => {
    expect(startBlocker({ ...ok, title: '   ' })).toBe('title');
  });
  it('fails closed on whitespace-only consentMethod and non-string/non-boolean inputs (#10406)', () => {
    expect(startBlocker({ ...ok, consentMethod: '   ' })).toBe('consentMethod');
    expect(startBlocker({ ...ok, consentMethod: '\t\n' })).toBe('consentMethod');
    expect(startBlocker({ ...ok, title: null as unknown as string })).toBe('title');
    expect(startBlocker({ ...ok, consentMethod: 123 as unknown as string })).toBe('consentMethod');
    expect(startBlocker({ ...ok, consentAgreed: 'true' as unknown as boolean })).toBe('consentAgreed');
    expect(startBlocker({ ...ok, consentAgreed: 1 as unknown as boolean })).toBe('consentAgreed');
    expect(startBlocker(null as unknown as typeof ok)).toBe('title');
  });
});

describe('clock', () => {
  it('does not count while paused', () => {
    const c = createClock();
    c.start(1_000);
    c.pause(11_000);
    expect(c.elapsedMs(500_000)).toBe(10_000);
    c.resume(600_000);
    expect(c.elapsedMs(605_000)).toBe(15_000);
  });
  it('restores the time a recovered recording had reached', () => {
    const c = createClock();
    c.restore(3_600_000);
    expect(c.elapsedMs(9_999_999)).toBe(3_600_000);
  });
  it('resists NaN, Infinity, negative, and backwards timestamps without poisoning banked time (#10406)', () => {
    const c = createClock();
    c.restore(Number.NaN);
    expect(c.elapsedMs(1_000)).toBe(0);
    c.restore(-5_000);
    expect(c.elapsedMs(1_000)).toBe(0);
    c.restore(Number.POSITIVE_INFINITY);
    expect(c.elapsedMs(1_000)).toBe(0);

    c.start(Number.NaN);
    expect(c.elapsedMs(5_000)).toBe(0);
    c.start(-100);
    expect(c.elapsedMs(5_000)).toBe(0);

    c.start(10_000);
    expect(c.elapsedMs(Number.NaN)).toBe(0);
    expect(c.elapsedMs(Number.POSITIVE_INFINITY)).toBe(0);
    expect(c.elapsedMs(-1)).toBe(0);
    expect(c.elapsedMs(5_000)).toBe(0);
    expect(c.elapsedMs(15_000)).toBe(5_000);

    c.pause(Number.NaN);
    expect(c.elapsedMs(20_000)).toBe(0);
    c.resume(Number.NaN);
    expect(c.elapsedMs(25_000)).toBe(0);
    c.resume(20_000);
    c.pause(28_000);
    expect(c.elapsedMs(50_000)).toBe(8_000);
    c.resume(30_000);
    c.pause(25_000);
    expect(c.elapsedMs(50_000)).toBe(8_000);
  });
  it('formats mm:ss and h:mm:ss, returns 00:00 for non-finite or non-positive inputs, and reports whole seconds of at least one', () => {
    expect(formatClock(0)).toBe('00:00');
    expect(formatClock(-5_000)).toBe('00:00');
    expect(formatClock(Number.NaN)).toBe('00:00');
    expect(formatClock(Number.POSITIVE_INFINITY)).toBe('00:00');
    expect(formatClock(Number.NEGATIVE_INFINITY)).toBe('00:00');
    expect(formatClock(65_000)).toBe('01:05');
    expect(formatClock(3_725_000)).toBe('1:02:05');
    expect(lengthSecondsOf(0)).toBe(1);
    expect(lengthSecondsOf(-5000)).toBe(1);
    expect(lengthSecondsOf(Number.NaN)).toBe(1);
    expect(lengthSecondsOf(Number.POSITIVE_INFINITY)).toBe(1);
    expect(lengthSecondsOf(Number.NEGATIVE_INFINITY)).toBe(1);
    expect(lengthSecondsOf(3_599_600)).toBe(3600);
  });
});

describe('a recording on the device', () => {
  const base = { id: 'r1', scope: 'acme:u1', meetingId: 'm1', title: 'Họp', kind: 'audio' as const, mimeType: 'audio/webm;codecs=opus', startedAt: 1 };

  it('a 60-minute recording survives a reload: every 5-second chunk is read back in order from a new session', async () => {
    const store = memoryStore();
    const writer = await beginRecording(store, base);
    const CHUNKS = 720; // 60 minutes at one chunk per 5 seconds
    for (let i = 0; i < CHUNKS; i++) await writer.addChunk(new Blob([new Uint8Array([i % 256])]), (i + 1) * 5000);
    // The page reloads: nothing of the writer survives, only the store.
    const [meta] = await store.list('acme:u1');
    expect(meta?.chunkCount).toBe(CHUNKS);
    expect(meta?.elapsedMs).toBe(3_600_000);
    const recovered = await assembleRecording(store, meta!);
    expect(recovered?.lengthSeconds).toBe(3600);
    expect(recovered?.file.size).toBe(CHUNKS);
    expect(recovered?.file.type).toBe('audio/webm');
    expect(recovered?.file.name).toBe('meeting-m1.webm');
    const bytes = new Uint8Array(await recovered!.file.arrayBuffer());
    expect(bytes[0]).toBe(0);
    expect(bytes[300]).toBe(300 % 256);
  });

  it('keeps writes in order when chunks arrive faster than they are stored', async () => {
    const store = memoryStore();
    const writer = await beginRecording(store, base);
    await Promise.all([1, 2, 3, 4].map((n) => writer.addChunk(new Blob([new Uint8Array([n])]), n * 5000)));
    const bytes = new Uint8Array(await (await assembleRecording(store, writer.meta()))!.file.arrayBuffer());
    expect([...bytes]).toEqual([1, 2, 3, 4]);
  });

  it('ignores an empty chunk', async () => {
    const store = memoryStore();
    const writer = await beginRecording(store, base);
    await writer.addChunk(new Blob([]), 5000);
    expect(writer.meta().chunkCount).toBe(0);
    expect(await assembleRecording(store, writer.meta())).toBeNull();
  });

  it('a refused write is thrown, and the count stays at what is really saved', async () => {
    const store = memoryStore();
    store.failAfter = 2;
    const writer = await beginRecording(store, base);
    await writer.addChunk(new Blob(['a']), 5000);
    await writer.addChunk(new Blob(['b']), 10_000);
    await expect(writer.addChunk(new Blob(['c']), 15_000)).rejects.toThrow('QuotaExceededError');
    expect(writer.meta().chunkCount).toBe(2);
    expect((await assembleRecording(store, writer.meta()))?.file.size).toBe(2);
  });

  it('is listed only for the member and org it belongs to, and gone once removed after the upload', async () => {
    const store = memoryStore();
    await beginRecording(store, base);
    expect(await store.list('acme:u2')).toHaveLength(0);
    expect(await store.list('other:u1')).toHaveLength(0);
    expect(await store.list('acme:u1')).toHaveLength(1);
    await store.remove('r1');
    expect(await store.list('acme:u1')).toHaveLength(0);
    expect(await store.chunks('r1')).toHaveLength(0);
  });

  it('does not advance chunkCount when store.put fails inside addChunk (#9992)', async () => {
    const store = memoryStore();
    const writer = await beginRecording(store, base);
    await writer.addChunk(new Blob(['a']), 5000);
    expect(writer.meta().chunkCount).toBe(1);

    const origPut = store.put;
    let failNextPut = true;
    store.put = (meta) => {
      if (failNextPut) {
        failNextPut = false;
        return Promise.reject(new Error('QuotaExceededError'));
      }
      return origPut(meta);
    };

    await expect(writer.addChunk(new Blob(['b']), 10_000)).rejects.toThrow('QuotaExceededError');
    expect(writer.meta().chunkCount).toBe(1);
    expect(writer.meta().elapsedMs).toBe(5000);
    expect((await store.list('acme:u1'))[0]?.chunkCount).toBe(1);

    // Retrying the failed chunk reuses the uncommitted seq cleanly and advances metadata once persisted.
    await writer.addChunk(new Blob(['b']), 10_000);
    expect(writer.meta().chunkCount).toBe(2);
    expect(writer.meta().elapsedMs).toBe(10_000);
    const recovered = await assembleRecording(store, writer.meta());
    expect(new TextDecoder().decode(await recovered!.file.arrayBuffer())).toBe('ab');
  });

  it('serializes concurrent markStopped calls behind a pending addChunk write (#9992)', async () => {
    const store = memoryStore();
    let releaseAppend: () => void = () => undefined;
    let releaseStoppedPut: () => void = () => undefined;
    let signalAppendStarted: () => void = () => undefined;
    let signalStoppedPutStarted: () => void = () => undefined;
    const appendStarted = new Promise<void>((resolve) => {
      signalAppendStarted = resolve;
    });
    const stoppedPutStarted = new Promise<void>((resolve) => {
      signalStoppedPutStarted = resolve;
    });
    const origAppend = store.append;
    const origPut = store.put;

    const writer = await beginRecording(store, base);

    store.append = async (id, seq, chunk) => {
      const gate = new Promise<void>((resolve) => {
        releaseAppend = resolve;
      });
      signalAppendStarted();
      await gate;
      await origAppend(id, seq, chunk);
    };
    let postBeginPutCount = 0;
    store.put = async (meta) => {
      postBeginPutCount += 1;
      if (postBeginPutCount === 2) {
        // Hold markStopped's own queued store.put (put #2) while letting addChunk's store.put (put #1) finish.
        const gate = new Promise<void>((resolve) => {
          releaseStoppedPut = resolve;
        });
        signalStoppedPutStarted();
        await gate;
      }
      await origPut(meta);
    };

    const chunkPromise = writer.addChunk(new Blob(['x']), 5000);
    await appendStarted;

    let firstResolved = false;
    let secondResolved = false;
    const firstStop = writer.markStopped('user').then(() => {
      firstResolved = true;
    });
    const secondStop = writer.markStopped('mic_lost').then(() => {
      secondResolved = true;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(writer.meta().stopped).toBe('user');
    expect(firstResolved).toBe(false);
    expect(secondResolved).toBe(false);

    releaseAppend();
    await chunkPromise;
    await stoppedPutStarted;
    await Promise.resolve();
    await Promise.resolve();
    expect(firstResolved).toBe(false);
    expect(secondResolved).toBe(false);

    releaseStoppedPut();
    await Promise.all([firstStop, secondStop]);
    expect(postBeginPutCount).toBe(2);
    expect(firstResolved).toBe(true);
    expect(secondResolved).toBe(true);
    const [saved] = await store.list('acme:u1');
    expect(saved?.chunkCount).toBe(1);
    expect(saved?.stopped).toBe('user');
  });

  it('preserves stopped when markStopped runs while addChunk store.put is in flight (#9992)', async () => {
    const store = memoryStore();
    let releaseChunkPut: () => void = () => undefined;
    let signalChunkPutStarted: () => void = () => undefined;
    const chunkPutStarted = new Promise<void>((resolve) => {
      signalChunkPutStarted = resolve;
    });
    let holdFirstChunkPut = true;
    const origPut = store.put;
    const writer = await beginRecording(store, base);

    store.put = async (meta) => {
      if (holdFirstChunkPut && meta.chunkCount === 1 && meta.stopped === undefined) {
        holdFirstChunkPut = false;
        const gate = new Promise<void>((resolve) => {
          releaseChunkPut = resolve;
        });
        signalChunkPutStarted();
        await gate;
      }
      await origPut(meta);
    };

    const chunkPromise = writer.addChunk(new Blob(['x']), 5000);
    await chunkPutStarted;
    const stopPromise = writer.markStopped('user');
    releaseChunkPut();
    await Promise.all([chunkPromise, stopPromise]);

    expect(writer.meta().chunkCount).toBe(1);
    expect(writer.meta().stopped).toBe('user');
    const [saved] = await store.list('acme:u1');
    expect(saved?.chunkCount).toBe(1);
    expect(saved?.stopped).toBe('user');
  });

  it('keeps elapsedMs finite and monotonic across out-of-order or non-finite addChunk and touch calls (#10406)', async () => {
    const store = memoryStore();
    const writer = await beginRecording(store, base);
    await writer.addChunk(new Blob(['a']), 10_000);
    await writer.addChunk(new Blob(['b']), 4_000);
    expect(writer.meta().elapsedMs).toBe(10_000);
    await writer.addChunk(new Blob(['c']), Number.NaN);
    expect(writer.meta().elapsedMs).toBe(10_000);
    await writer.addChunk(new Blob(['d']), Number.POSITIVE_INFINITY);
    expect(writer.meta().elapsedMs).toBe(10_000);
    await writer.addChunk(new Blob(['e']), -500);
    expect(writer.meta().elapsedMs).toBe(10_000);
    await writer.touch(Number.NaN);
    await writer.touch(Number.POSITIVE_INFINITY);
    await writer.touch(-100);
    expect(writer.meta().elapsedMs).toBe(10_000);
    await writer.touch(15_000);
    expect(writer.meta().elapsedMs).toBe(15_000);
  });

  it('returns null from assembleRecording for 0-byte or non-Blob chunks and sanitizes meetingId in filenames (#10406)', async () => {
    const emptyOnlyStore: ChunkStore = {
      ...memoryStore(),
      chunks: async () => [new Blob([]), undefined as unknown as Blob, new Blob([])],
    };
    const meta: RecordingMeta = { ...base, meetingId: '../bad/id\\name\r\n 1', elapsedMs: 5_000, chunkCount: 2, updatedAt: 10 };
    expect(await assembleRecording(emptyOnlyStore, meta)).toBeNull();

    const mixedStore: ChunkStore = {
      ...memoryStore(),
      chunks: async () => [undefined as unknown as Blob, new Blob([]), new Blob(['ok'])],
    };
    const assembled = await assembleRecording(mixedStore, meta);
    expect(assembled).not.toBeNull();
    expect(assembled?.file.name).toBe('meeting-.._bad_id_name___1.webm');
    expect(await assembled!.file.text()).toBe('ok');

    const emptyIdAssembled = await assembleRecording(mixedStore, { ...meta, meetingId: '' });
    expect(emptyIdAssembled?.file.name).toBe('meeting-unknown.webm');
  });
});

describe('stopReasonForUpload (#10406)', () => {
  it('returns undefined for user stop, preserves valid stop reason codes, and falls back to unknown for corrupt values', () => {
    expect(stopReasonForUpload({ stopped: 'user' })).toBeUndefined();
    expect(stopReasonForUpload({})).toBe('unknown');
    expect(stopReasonForUpload({ stopped: 'mic_lost' })).toBe('mic_lost');
    expect(stopReasonForUpload({ stopped: 'tab_closed' })).toBe('tab_closed');
    expect(stopReasonForUpload({ stopped: 'permission_lost' })).toBe('permission_lost');
    expect(stopReasonForUpload({ stopped: 'storage_full' })).toBe('storage_full');
    expect(stopReasonForUpload({ stopped: 'left_screen' })).toBe('left_screen');
    expect(stopReasonForUpload({ stopped: 'unknown' })).toBe('unknown');
    expect(stopReasonForUpload({ stopped: 'corrupt_code' as unknown as RecordingStopReason })).toBe('unknown');
    expect(stopReasonForUpload({ stopped: '' as unknown as RecordingStopReason })).toBe('unknown');
    expect(stopReasonForUpload({ stopped: 42 as unknown as RecordingStopReason })).toBe('unknown');
  });
});

describe('heartbeat', () => {
  it('touch refreshes updatedAt and never moves the elapsed time back', async () => {
    const store = memoryStore();
    const writer = await beginRecording(store, { id: 'r2', scope: 's', meetingId: 'm', title: 't', kind: 'audio', mimeType: 'audio/webm', startedAt: 1 });
    await writer.addChunk(new Blob(['a']), 5000);
    const before = writer.meta().updatedAt;
    await new Promise((r) => setTimeout(r, 5));
    await writer.touch(3000);
    expect(writer.meta().elapsedMs).toBe(5000);
    expect(writer.meta().updatedAt).toBeGreaterThan(before);
  });
});

describe('prepareCapture (setup order and cleanup, issue #2581 review finding 1)', () => {
  function rig(
    opts: {
      unmountAfter?: 'store' | 'stream' | 'meeting' | 'begin' | 'wakeLock';
      failAt?: 'store' | 'stream' | 'meeting' | 'recorder' | 'begin' | 'wakeLock';
      abortBegin?: (writer: RecordingWriter) => Promise<void> | void;
      tracks?: Array<{ stop(): void }>;
      wakeLockRelease?: () => unknown;
    } = {},
  ) {
    const log: string[] = [];
    let gone = false;
    let wakeLockCalls = 0;
    const maybeLeave = (at: string) => {
      if (opts.unmountAfter === at) gone = true;
    };
    const track = { stop: () => void log.push('track.stop') };
    const stream = { getTracks: () => opts.tracks ?? [track] };
    const recorder = { state: 'inactive', stop: () => void log.push('recorder.stop') };
    const writer = { meta: () => ({}) as RecordingMeta, addChunk: () => Promise.resolve(), touch: () => Promise.resolve(), markStopped: () => Promise.resolve() };
    const deps = {
      openStore: async () => {
        if (opts.failAt === 'store') throw new Error('idb');
        maybeLeave('store');
      },
      getStream: async () => {
        if (opts.failAt === 'stream') throw new Error('denied');
        log.push('stream');
        maybeLeave('stream');
        return stream;
      },
      createMeeting: async () => {
        log.push('meeting');
        if (opts.failAt === 'meeting') throw new Error('409');
        maybeLeave('meeting');
        return 'm1';
      },
      makeRecorder: () => {
        if (opts.failAt === 'recorder') throw new Error('mime');
        log.push('recorder');
        return recorder;
      },
      begin: async () => {
        if (opts.failAt === 'begin') throw new Error('quota');
        log.push('begin');
        maybeLeave('begin');
        return writer;
      },
      ...(opts.abortBegin ? { abortBegin: opts.abortBegin } : {}),
      wakeLock: async () => {
        wakeLockCalls += 1;
        if (opts.failAt === 'wakeLock') throw new Error('NotAllowedError');
        maybeLeave('wakeLock');
        return {
          release: () => {
            log.push('wake.release');
            return (opts.wakeLockRelease ? opts.wakeLockRelease() : Promise.resolve()) as Promise<void>;
          },
        };
      },
      unmounted: () => gone,
    };
    return { deps, log, writer, getWakeLockCalls: () => wakeLockCalls };
  }

  it('hands back a ready capture and releases nothing', async () => {
    const { deps, log } = rig();
    expect((await prepareCapture(deps)).status).toBe('ready');
    expect(log).toEqual(['stream', 'meeting', 'recorder', 'begin']);
  });

  it('leaving the screen while opening the store aborts before requesting the microphone (#10406)', async () => {
    const { deps, log } = rig({ unmountAfter: 'store' });
    expect((await prepareCapture(deps)).status).toBe('aborted');
    expect(log).toEqual([]);
  });

  it('leaving the screen after the microphone is open creates no meeting and stops the tracks', async () => {
    const { deps, log } = rig({ unmountAfter: 'stream' });
    expect((await prepareCapture(deps)).status).toBe('aborted');
    expect(log).toEqual(['stream', 'track.stop']);
  });

  it('leaving the screen while the meeting is being created stops the tracks and never builds a recorder', async () => {
    const { deps, log } = rig({ unmountAfter: 'meeting' });
    expect((await prepareCapture(deps)).status).toBe('aborted');
    expect(log).toEqual(['stream', 'meeting', 'track.stop']);
  });

  it('leaving the screen at the last step releases the tracks and the wake lock', async () => {
    const { deps, log } = rig({ unmountAfter: 'wakeLock' });
    expect((await prepareCapture(deps)).status).toBe('aborted');
    expect(log).toContain('track.stop');
    expect(log).toContain('wake.release');
  });

  it('a store that cannot open fails before the microphone or a meeting', async () => {
    const { deps, log } = rig({ failAt: 'store' });
    expect(await prepareCapture(deps)).toMatchObject({ status: 'failed', reason: 'store' });
    expect(log).toEqual([]);
  });

  it('a refused microphone fails before any meeting exists', async () => {
    const { deps, log } = rig({ failAt: 'stream' });
    expect(await prepareCapture(deps)).toMatchObject({ status: 'failed', reason: 'device' });
    expect(log).toEqual([]);
  });

  it.each(['meeting', 'recorder', 'begin'] as const)('a failure at %s stops the tracks', async (failAt) => {
    const { deps, log } = rig({ failAt });
    expect(await prepareCapture(deps)).toMatchObject({ status: 'failed', reason: 'setup' });
    expect(log).toContain('track.stop');
  });

  it('invokes abortBegin when unmounted after begin without requesting wakeLock and swallows abortBegin errors (#9992, #10406)', async () => {
    const abortedWith: unknown[] = [];
    const { deps, log, writer, getWakeLockCalls } = rig({
      unmountAfter: 'begin',
      abortBegin: async (w) => {
        abortedWith.push(w);
        log.push('abortBegin');
        throw new Error('cleanup failed');
      },
    });
    expect((await prepareCapture(deps)).status).toBe('aborted');
    expect(abortedWith).toEqual([writer]);
    expect(getWakeLockCalls()).toBe(0);
    expect(log).toEqual(['stream', 'meeting', 'recorder', 'begin', 'track.stop', 'abortBegin']);
  });

  it('invokes abortBegin when unmounted after wakeLock and guards non-thenable or rejecting wakeLock.release() (#10406)', async () => {
    const abortedWith: unknown[] = [];
    const { deps, log, writer } = rig({
      unmountAfter: 'wakeLock',
      wakeLockRelease: () => undefined,
      abortBegin: async (w) => {
        abortedWith.push(w);
        log.push('abortBegin');
      },
    });
    expect((await prepareCapture(deps)).status).toBe('aborted');
    expect(abortedWith).toEqual([writer]);
    expect(log).toEqual(['stream', 'meeting', 'recorder', 'begin', 'track.stop', 'wake.release', 'abortBegin']);

    const rejectingRig = rig({
      unmountAfter: 'wakeLock',
      wakeLockRelease: () => Promise.reject(new Error('release failed')),
    });
    expect((await prepareCapture(rejectingRig.deps)).status).toBe('aborted');
    expect(rejectingRig.log).toContain('wake.release');
  });

  it('stops every remaining media track even when an earlier track.stop() throws (#10406)', async () => {
    const stopped: string[] = [];
    const { deps } = rig({
      unmountAfter: 'stream',
      tracks: [
        {
          stop: () => {
            stopped.push('t1');
            throw new Error('track 1 exploded');
          },
        },
        {
          stop: () => {
            stopped.push('t2');
          },
        },
      ],
    });
    expect((await prepareCapture(deps)).status).toBe('aborted');
    expect(stopped).toEqual(['t1', 't2']);
  });

  it('invokes abortBegin when wakeLock rejects and swallows abortBegin errors (#9992)', async () => {
    const abortedWith: unknown[] = [];
    const { deps, log, writer } = rig({
      failAt: 'wakeLock',
      abortBegin: (w) => {
        abortedWith.push(w);
        log.push('abortBegin');
        throw new Error('sync cleanup failed');
      },
    });
    expect(await prepareCapture(deps)).toMatchObject({ status: 'failed', reason: 'setup' });
    expect(abortedWith).toEqual([writer]);
    expect(log).toEqual(['stream', 'meeting', 'recorder', 'begin', 'track.stop', 'abortBegin']);
  });
});

interface FakeDbData {
  recordings: Map<string, RecordingMeta>;
  chunks: Map<string, { id: string; seq: number; chunk: Blob }>;
}

function createFakeIdbFactory(initial: Record<string, FakeDbData> = {}, options: { failWriteOn?: string } = {}) {
  const databases = new Map<string, FakeDbData>();
  for (const [name, content] of Object.entries(initial)) {
    databases.set(name, {
      recordings: new Map(content.recordings),
      chunks: new Map(content.chunks),
    });
  }
  const deleted: string[] = [];

  const toReq = <T>(work: () => T): IDBRequest<T> => {
    const req = { result: undefined as unknown as T, error: null, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
    queueMicrotask(() => {
      req.result = work();
      req.onsuccess?.();
    });
    return req as unknown as IDBRequest<T>;
  };

  const open = (name: string) => {
    const existed = databases.has(name);
    let data = databases.get(name);
    if (!data) {
      data = { recordings: new Map(), chunks: new Map() };
      databases.set(name, data);
    }
    const storeNames = new Set(['recordings', 'chunks']);
    const db = {
      onversionchange: null as (() => void) | null,
      close: () => undefined,
      objectStoreNames: { contains: (s: string) => (existed ? storeNames.has(s) : false) },
      createObjectStore: (s: string) => {
        storeNames.add(s);
        return {};
      },
      transaction: (_stores: string[], mode?: IDBTransactionMode) => {
        let pending = 0;
        const shouldFailWrite = mode === 'readwrite' && options.failWriteOn === name;
        const tx = {
          oncomplete: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onabort: null as (() => void) | null,
          error: null as DOMException | Error | null,
          objectStore: (storeName: string) => {
            const finishSoon = <T>(work: () => T): IDBRequest<T> => {
              pending++;
              const req = toReq(() => {
                if (shouldFailWrite) {
                  pending--;
                  if (pending === 0) {
                    tx.error = new Error('QuotaExceededError');
                    queueMicrotask(() => tx.onabort?.());
                  }
                  return undefined as unknown as T;
                }
                const res = work();
                pending--;
                if (pending === 0) queueMicrotask(() => tx.oncomplete?.());
                return res;
              });
              return req;
            };
            return {
              getAll: (range?: { lower?: [string, number]; upper?: [string, number] }) =>
                finishSoon(() => {
                  if (storeName === 'recordings') return [...data!.recordings.values()];
                  const all = [...data!.chunks.values()];
                  if (range && Array.isArray(range.lower) && Array.isArray(range.upper)) {
                    const targetId = range.lower[0];
                    return all.filter((c) => c.id === targetId).sort((a, b) => a.seq - b.seq);
                  }
                  return all;
                }),
              put: (value: RecordingMeta | { id: string; seq: number; chunk: Blob }) =>
                finishSoon(() => {
                  if (storeName === 'recordings') {
                    const m = value as RecordingMeta;
                    data!.recordings.set(m.id, m);
                  } else {
                    const c = value as { id: string; seq: number; chunk: Blob };
                    data!.chunks.set(`${c.id}:${c.seq}`, c);
                  }
                  return undefined;
                }),
            };
          },
        };
        return tx as unknown as IDBTransaction;
      },
    };
    const req = { result: db, error: null, onupgradeneeded: null as (() => void) | null, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
    queueMicrotask(() => {
      if (!existed) req.onupgradeneeded?.();
      req.onsuccess?.();
    });
    return req as unknown as IDBOpenDBRequest;
  };

  const factory = {
    open,
    databases: async () => [...databases.keys()].map((name) => ({ name, version: 1 })),
    deleteDatabase: (name: string) => {
      deleted.push(name);
      databases.delete(name);
      return toReq(() => undefined) as unknown as IDBOpenDBRequest;
    },
    bound: (lower: unknown, upper: unknown) => ({ lower, upper }),
  };

  return { factory: factory as unknown as IDBFactory, databases, deleted };
}

describe('createIndexedDbChunkStore legacy migration (#3966)', () => {
  it('migrates legacy crove-meeting-recordings to ludy-meeting-recordings without overwriting existing entries', async () => {
    const originalKeyRange = globalThis.IDBKeyRange;
    const legacyMeta: RecordingMeta = {
      id: 'rec-legacy',
      scope: 'acme:u1',
      meetingId: 'm-legacy',
      title: 'Cuộc họp cũ',
      kind: 'audio',
      mimeType: 'audio/webm',
      startedAt: 100,
      elapsedMs: 5000,
      chunkCount: 1,
      updatedAt: 200,
    };
    const conflictLegacy: RecordingMeta = { ...legacyMeta, id: 'rec-new', title: 'Should not overwrite', startedAt: 150 };
    const currentMeta: RecordingMeta = { ...legacyMeta, id: 'rec-new', title: 'Existing Ludy recording', startedAt: 200 };
    const legacyBlob = new Blob(['legacy-chunk']);
    const newBlob = new Blob(['new-chunk']);

    const fake = createFakeIdbFactory({
      [LEGACY_RECORDINGS_DB_NAME]: {
        recordings: new Map([
          ['rec-legacy', legacyMeta],
          ['rec-new', conflictLegacy],
        ]),
        chunks: new Map([
          ['rec-legacy:0', { id: 'rec-legacy', seq: 0, chunk: legacyBlob }],
          ['rec-new:0', { id: 'rec-new', seq: 0, chunk: new Blob(['stale-chunk']) }],
        ]),
      },
      [RECORDINGS_DB_NAME]: {
        recordings: new Map([['rec-new', currentMeta]]),
        chunks: new Map([['rec-new:0', { id: 'rec-new', seq: 0, chunk: newBlob }]]),
      },
    });
    globalThis.IDBKeyRange = { bound: (lower: unknown, upper: unknown) => ({ lower, upper }) } as unknown as typeof IDBKeyRange;
    try {
      const store = createIndexedDbChunkStore(fake.factory);
      const list = await store.list('acme:u1');
      expect(list.map((m) => [m.id, m.title])).toEqual([
        ['rec-legacy', 'Cuộc họp cũ'],
        ['rec-new', 'Existing Ludy recording'],
      ]);
      expect(await store.chunks('rec-legacy')).toEqual([legacyBlob]);
      expect(await store.chunks('rec-new')).toEqual([newBlob]);
      expect(fake.deleted).toEqual([LEGACY_RECORDINGS_DB_NAME]);
    } finally {
      globalThis.IDBKeyRange = originalKeyRange;
    }
  });

  it('keeps crove-meeting-recordings intact when writing to ludy-meeting-recordings fails', async () => {
    const originalKeyRange = globalThis.IDBKeyRange;
    const legacyMeta: RecordingMeta = {
      id: 'rec-keep',
      scope: 'acme:u1',
      meetingId: 'm-keep',
      title: 'Bản ghi quan trọng',
      kind: 'audio',
      mimeType: 'audio/webm',
      startedAt: 100,
      elapsedMs: 5000,
      chunkCount: 1,
      updatedAt: 200,
    };
    const fake = createFakeIdbFactory(
      {
        [LEGACY_RECORDINGS_DB_NAME]: {
          recordings: new Map([['rec-keep', legacyMeta]]),
          chunks: new Map([['rec-keep:0', { id: 'rec-keep', seq: 0, chunk: new Blob(['important']) }]]),
        },
        [RECORDINGS_DB_NAME]: {
          recordings: new Map(),
          chunks: new Map(),
        },
      },
      { failWriteOn: RECORDINGS_DB_NAME },
    );
    globalThis.IDBKeyRange = { bound: (lower: unknown, upper: unknown) => ({ lower, upper }) } as unknown as typeof IDBKeyRange;
    try {
      const store = createIndexedDbChunkStore(fake.factory);
      expect(await store.list('acme:u1')).toEqual([]);
      expect(fake.deleted).toEqual([]);
      expect(fake.databases.get(LEGACY_RECORDINGS_DB_NAME)?.recordings.has('rec-keep')).toBe(true);
    } finally {
      globalThis.IDBKeyRange = originalKeyRange;
    }
  });
});

interface MockDbHandle {
  closed: boolean;
  triggerVersionChange(): void;
  triggerClose(): void;
}

function createRecoverableFakeIdb(openBehaviors: Array<'ok' | 'error' | 'blocked' | 'blocked-then-late-success' | 'sync-throw'>) {
  const recordings = new Map<string, RecordingMeta>();
  const handles: MockDbHandle[] = [];
  let openCalls = 0;

  const factory = {
    databases: async () => [{ name: RECORDINGS_DB_NAME, version: 1 }],
    deleteDatabase: () => ({ onsuccess: null, onerror: null, onblocked: null }),
    open: () => {
      openCalls += 1;
      const behavior = openBehaviors.shift() ?? 'ok';
      if (behavior === 'sync-throw') throw new Error('SecurityError');
      let dbClosed = false;
      const storeNames = new Set(['recordings', 'chunks']);
      const db = {
        onversionchange: null as (() => void) | null,
        onclose: null as (() => void) | null,
        close: () => {
          dbClosed = true;
        },
        objectStoreNames: { contains: (s: string) => storeNames.has(s) },
        createObjectStore: (s: string) => {
          storeNames.add(s);
          return {};
        },
        transaction: () => {
          if (dbClosed) throw new Error('InvalidStateError: database connection is closing');
          const tx = {
            oncomplete: null as (() => void) | null,
            onerror: null as (() => void) | null,
            onabort: null as (() => void) | null,
            error: null as Error | null,
            objectStore: () => ({
              getAll: () => {
                const req = { result: undefined as unknown, error: null, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
                queueMicrotask(() => {
                  req.result = [...recordings.values()];
                  req.onsuccess?.();
                  queueMicrotask(() => tx.oncomplete?.());
                });
                return req;
              },
              put: (value: RecordingMeta) => {
                const req = { result: undefined as unknown, error: null, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
                queueMicrotask(() => {
                  recordings.set(value.id, value);
                  req.onsuccess?.();
                  queueMicrotask(() => tx.oncomplete?.());
                });
                return req;
              },
            }),
          };
          return tx;
        },
      };
      const handle: MockDbHandle = {
        get closed() {
          return dbClosed;
        },
        triggerVersionChange: () => {
          db.onversionchange?.();
        },
        triggerClose: () => {
          dbClosed = true;
          db.onclose?.();
        },
      };
      handles.push(handle);
      const req = {
        result: db,
        error: behavior === 'error' ? new Error('TransientOpenError') : null,
        onupgradeneeded: null as (() => void) | null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      };
      queueMicrotask(() => {
        if (behavior === 'error') {
          req.onerror?.();
        } else if (behavior === 'blocked') {
          req.onblocked?.();
        } else if (behavior === 'blocked-then-late-success') {
          req.onblocked?.();
          queueMicrotask(() => req.onsuccess?.());
        } else {
          req.onsuccess?.();
        }
      });
      return req;
    },
  };

  return {
    factory: factory as unknown as IDBFactory,
    handles,
    get openCalls() {
      return openCalls;
    },
  };
}

describe('createIndexedDbChunkStore connection recovery (#9992)', () => {
  const sampleMeta: RecordingMeta = {
    id: 'rec-1',
    scope: 'acme:u1',
    meetingId: 'm1',
    title: 'Họp nhóm',
    kind: 'audio',
    mimeType: 'audio/webm',
    startedAt: 100,
    elapsedMs: 5000,
    chunkCount: 1,
    updatedAt: 200,
  };

  it('opens lazily and recovers after onversionchange closes the previous connection', async () => {
    const fake = createRecoverableFakeIdb(['ok', 'ok']);
    const store = createIndexedDbChunkStore(fake.factory);
    expect(fake.openCalls).toBe(0);

    await store.put(sampleMeta);
    expect(fake.openCalls).toBe(1);
    expect(fake.handles[0]?.closed).toBe(false);

    fake.handles[0]!.triggerVersionChange();
    expect(fake.handles[0]?.closed).toBe(true);

    const rows = await store.list('acme:u1');
    expect(fake.openCalls).toBe(2);
    expect(rows.map((r) => r.id)).toEqual(['rec-1']);
  });

  it('re-opens and succeeds after an unexpected db.onclose event', async () => {
    const fake = createRecoverableFakeIdb(['ok', 'ok']);
    const store = createIndexedDbChunkStore(fake.factory);
    await store.put(sampleMeta);
    expect(fake.openCalls).toBe(1);

    fake.handles[0]!.triggerClose();
    const rows = await store.list('acme:u1');
    expect(fake.openCalls).toBe(2);
    expect(rows.map((r) => r.id)).toEqual(['rec-1']);
  });

  it('rejects cleanly on open.onblocked, closes any late handle, and recovers on the next call', async () => {
    const fake = createRecoverableFakeIdb(['blocked-then-late-success', 'ok']);
    const store = createIndexedDbChunkStore(fake.factory);

    await expect(store.put(sampleMeta)).rejects.toThrow(/blocked/i);
    await Promise.resolve();
    await Promise.resolve();
    expect(fake.handles[0]?.closed).toBe(true);

    await store.put(sampleMeta);
    expect(fake.openCalls).toBe(2);
    expect((await store.list('acme:u1')).map((r) => r.id)).toEqual(['rec-1']);
  });

  it('recovers after a transient open.onerror and after a synchronous factory.open throw', async () => {
    const fake = createRecoverableFakeIdb(['error', 'sync-throw', 'ok']);
    const store = createIndexedDbChunkStore(fake.factory);

    await expect(store.list('acme:u1')).rejects.toThrow('TransientOpenError');
    await expect(store.list('acme:u1')).rejects.toThrow('SecurityError');
    await store.put(sampleMeta);
    expect(fake.openCalls).toBe(3);
    expect((await store.list('acme:u1')).map((r) => r.id)).toEqual(['rec-1']);
  });
});

describe('createIndexedDbChunkStore hardening (#10406)', () => {
  it('migrates legacy recordings atomically in one readwrite transaction without a separate readonly probe', async () => {
    const originalKeyRange = globalThis.IDBKeyRange;
    const txModesOnNewDb: IDBTransactionMode[] = [];
    const legacyMeta: RecordingMeta = {
      id: 'rec-legacy',
      scope: 'acme:u1',
      meetingId: 'm-legacy',
      title: 'Legacy meeting',
      kind: 'audio',
      mimeType: 'audio/webm',
      startedAt: 100,
      elapsedMs: 5_000,
      chunkCount: 1,
      updatedAt: 200,
    };
    const fake = createFakeIdbFactory({
      [LEGACY_RECORDINGS_DB_NAME]: {
        recordings: new Map([['rec-legacy', legacyMeta]]),
        chunks: new Map([['rec-legacy:0', { id: 'rec-legacy', seq: 0, chunk: new Blob(['legacy']) }]]),
      },
      [RECORDINGS_DB_NAME]: {
        recordings: new Map(),
        chunks: new Map(),
      },
    });
    const origOpen = fake.factory.open.bind(fake.factory);
    const wrappedFactory = {
      ...fake.factory,
      open: (name: string, version?: number) => {
        const req = version === undefined ? origOpen(name) : origOpen(name, version);
        if (name === RECORDINGS_DB_NAME) {
          const db = req.result;
          const origTx = db.transaction.bind(db);
          db.transaction = ((stores: string | Iterable<string>, mode?: IDBTransactionMode) => {
            txModesOnNewDb.push(mode ?? 'readonly');
            return mode === undefined ? origTx(stores) : origTx(stores, mode);
          }) as typeof db.transaction;
        }
        return req;
      },
    } as unknown as IDBFactory;

    globalThis.IDBKeyRange = { bound: (lower: unknown, upper: unknown) => ({ lower, upper }) } as unknown as typeof IDBKeyRange;
    try {
      const store = createIndexedDbChunkStore(wrappedFactory);
      const list = await store.list('acme:u1');
      expect(list.map((m) => m.id)).toEqual(['rec-legacy']);
      // First tx is the single atomic readwrite migration tx; second tx is store.list() readonly tx.
      expect(txModesOnNewDb).toEqual(['readwrite', 'readonly']);
    } finally {
      globalThis.IDBKeyRange = originalKeyRange;
    }
  });

  it('aborts openLegacyDb on onupgradeneeded when absent without creating an empty DB or calling deleteDatabase', async () => {
    const deleted: string[] = [];
    let legacyUpgradeAborted = false;
    let legacyCreated = false;
    const factory = {
      // Simulate environments where indexedDB.databases() is unavailable.
      deleteDatabase: (name: string) => {
        deleted.push(name);
        return { onsuccess: null, onerror: null, onblocked: null };
      },
      open: (name: string) => {
        if (name === LEGACY_RECORDINGS_DB_NAME) {
          const db = {
            close: () => undefined,
            objectStoreNames: { contains: () => false },
          };
          const req = {
            result: db,
            error: null as Error | null,
            transaction: {
              abort: () => {
                legacyUpgradeAborted = true;
              },
            },
            onupgradeneeded: null as ((event: IDBVersionChangeEvent) => void) | null,
            onsuccess: null as (() => void) | null,
            onerror: null as (() => void) | null,
            onblocked: null as (() => void) | null,
          };
          queueMicrotask(() => {
            req.onupgradeneeded?.({ oldVersion: 0, newVersion: 1 } as unknown as IDBVersionChangeEvent);
            if (legacyUpgradeAborted) {
              req.error = new Error('AbortError');
              req.onerror?.();
            } else {
              legacyCreated = true;
              req.onsuccess?.();
            }
          });
          return req;
        }
        const storeNames = new Set(['recordings', 'chunks']);
        const db = {
          onversionchange: null,
          onclose: null,
          close: () => undefined,
          objectStoreNames: { contains: (s: string) => storeNames.has(s) },
          createObjectStore: (s: string) => (storeNames.add(s), {}),
          transaction: () => {
            const tx = {
              oncomplete: null as (() => void) | null,
              onerror: null as (() => void) | null,
              onabort: null as (() => void) | null,
              error: null,
              objectStore: () => ({
                getAll: () => {
                  const req = { result: [] as unknown[], error: null, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
                  queueMicrotask(() => {
                    req.onsuccess?.();
                    queueMicrotask(() => tx.oncomplete?.());
                  });
                  return req;
                },
              }),
            };
            return tx;
          },
        };
        const req = { result: db, error: null, onupgradeneeded: null, onsuccess: null as (() => void) | null, onerror: null, onblocked: null };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    } as unknown as IDBFactory;

    const store = createIndexedDbChunkStore(factory);
    expect(await store.list('acme:u1')).toEqual([]);
    expect(legacyUpgradeAborted).toBe(true);
    expect(legacyCreated).toBe(false);
    expect(deleted).toEqual([]);
  });

  it('aborts transaction in run() when work(tx) throws synchronously before rethrowing', async () => {
    let txAborted = false;
    const factory = {
      databases: async () => [{ name: RECORDINGS_DB_NAME, version: 1 }],
      deleteDatabase: () => ({ onsuccess: null, onerror: null, onblocked: null }),
      open: () => {
        const db = {
          onversionchange: null,
          onclose: null,
          close: () => undefined,
          objectStoreNames: { contains: () => true },
          transaction: () => {
            const tx = {
              oncomplete: null as (() => void) | null,
              onerror: null as (() => void) | null,
              onabort: null as (() => void) | null,
              error: new Error('AbortError'),
              abort: () => {
                txAborted = true;
                queueMicrotask(() => tx.onabort?.());
              },
              objectStore: () => ({
                put: () => {
                  throw new Error('DataCloneError');
                },
              }),
            };
            return tx;
          },
        };
        const req = { result: db, error: null, onupgradeneeded: null, onsuccess: null as (() => void) | null, onerror: null, onblocked: null };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    } as unknown as IDBFactory;

    const store = createIndexedDbChunkStore(factory);
    await expect(
      store.put({
        id: 'r1',
        scope: 'acme:u1',
        meetingId: 'm1',
        title: 'Test',
        kind: 'audio',
        mimeType: 'audio/webm',
        startedAt: 1,
        elapsedMs: 0,
        chunkCount: 0,
        updatedAt: 1,
      }),
    ).rejects.toThrow('DataCloneError');
    expect(txAborted).toBe(true);
  });

  it('awaits transaction completion in list() and chunks(), filters corrupt rows, and sorts chunks numerically', async () => {
    const originalKeyRange = globalThis.IDBKeyRange;
    const b0 = new Blob(['zero']);
    const b1 = new Blob(['one']);
    const b2 = new Blob(['two']);
    let releaseTxComplete: () => void = () => undefined;
    let signalGetAllSucceeded: () => void = () => undefined;
    let getAllSucceeded = new Promise<void>((resolve) => {
      signalGetAllSucceeded = resolve;
    });
    const resetGetAllGate = () => {
      getAllSucceeded = new Promise<void>((resolve) => {
        signalGetAllSucceeded = resolve;
      });
    };

    const recordingsData: unknown[] = [
      null,
      { id: 'r-late', scope: 'acme:u1', meetingId: 'm2', title: 'Late', kind: 'audio', mimeType: 'audio/webm', startedAt: 200, elapsedMs: 1_000, chunkCount: 1, updatedAt: 200 },
      { id: 'r-nan', scope: 'acme:u1', meetingId: 'm3', title: 'NaN', kind: 'audio', mimeType: 'audio/webm', startedAt: Number.NaN, elapsedMs: 1_000, chunkCount: 1, updatedAt: 200 },
      { id: 'r-early', scope: 'acme:u1', meetingId: 'm1', title: 'Early', kind: 'audio', mimeType: 'audio/webm', startedAt: 100, elapsedMs: 1_000, chunkCount: 1, updatedAt: 200 },
      { scope: 'acme:u1' },
    ];
    const chunksData: unknown[] = [
      null,
      { id: 'r1', seq: 2, chunk: b2 },
      { id: 'r1', seq: 1, chunk: undefined },
      { id: 'r1', seq: 1, chunk: 'not-a-blob' },
      { id: 'r1', seq: 0, chunk: b0 },
      { id: 'r1', seq: 1, chunk: b1 },
    ];

    const factory = {
      databases: async () => [{ name: RECORDINGS_DB_NAME, version: 1 }],
      deleteDatabase: () => ({ onsuccess: null, onerror: null, onblocked: null }),
      open: () => {
        const db = {
          onversionchange: null,
          onclose: null,
          close: () => undefined,
          objectStoreNames: { contains: () => true },
          transaction: (stores: string[]) => {
            const tx = {
              mode: 'readonly' as IDBTransactionMode,
              abort: () => undefined,
              oncomplete: null as (() => void) | null,
              onerror: null as (() => void) | null,
              onabort: null as (() => void) | null,
              error: null,
              objectStore: () => ({
                getAll: () => {
                  const req = { result: undefined as unknown, error: null, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
                  queueMicrotask(() => {
                    req.result = stores.includes('recordings') ? recordingsData : chunksData;
                    req.onsuccess?.();
                    releaseTxComplete = () => tx.oncomplete?.();
                    signalGetAllSucceeded();
                  });
                  return req;
                },
              }),
            };
            return tx;
          },
        };
        const req = { result: db, error: null, onupgradeneeded: null, onsuccess: null as (() => void) | null, onerror: null, onblocked: null };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    } as unknown as IDBFactory;

    globalThis.IDBKeyRange = { bound: (lower: unknown, upper: unknown) => ({ lower, upper }) } as unknown as typeof IDBKeyRange;
    try {
      const store = createIndexedDbChunkStore(factory);

      let listResolved = false;
      const listPromise = store.list('acme:u1').then((rows) => {
        listResolved = true;
        return rows;
      });
      await getAllSucceeded;
      await Promise.resolve();
      await Promise.resolve();
      expect(listResolved).toBe(false);
      releaseTxComplete();
      const listed = await listPromise;
      expect(listed.map((r) => r.id)).toEqual(['r-early', 'r-late', 'r-nan']);

      resetGetAllGate();
      let chunksResolved = false;
      const chunksPromise = store.chunks('r1').then((rows) => {
        chunksResolved = true;
        return rows;
      });
      await getAllSucceeded;
      await Promise.resolve();
      await Promise.resolve();
      expect(chunksResolved).toBe(false);
      releaseTxComplete();
      const chunks = await chunksPromise;
      expect(chunks).toEqual([b0, b1, b2]);
    } finally {
      globalThis.IDBKeyRange = originalKeyRange;
    }
  });

  it('does not hang on minimal readonly IDB test doubles that omit tx lifecycle methods and never fire tx.oncomplete', async () => {
    const originalKeyRange = globalThis.IDBKeyRange;
    const sampleBlob = new Blob(['ok']);
    const sampleMeta: RecordingMeta = {
      id: 'r1',
      scope: 'acme:u1',
      meetingId: 'm1',
      title: 'Minimal mock',
      kind: 'audio',
      mimeType: 'audio/webm',
      startedAt: 10,
      elapsedMs: 1_000,
      chunkCount: 1,
      updatedAt: 10,
    };
    const factory = {
      databases: async () => [],
      open: () => {
        const db = {
          objectStoreNames: { contains: () => true },
          onversionchange: null,
          close: () => undefined,
          transaction: () => ({
            oncomplete: null,
            onerror: null,
            onabort: null,
            error: null,
            objectStore: (name: string) => ({
              getAll: () => {
                const req = {
                  result: name === 'recordings' ? [sampleMeta] : [{ id: 'r1', seq: 0, chunk: sampleBlob }],
                  onsuccess: null as (() => void) | null,
                  onerror: null as (() => void) | null,
                };
                queueMicrotask(() => req.onsuccess?.());
                return req;
              },
            }),
          }),
        };
        const req = { result: db, onupgradeneeded: null, onsuccess: null as (() => void) | null, onerror: null };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    } as unknown as IDBFactory;

    globalThis.IDBKeyRange = { bound: (lower: unknown, upper: unknown) => ({ lower, upper }) } as unknown as typeof IDBKeyRange;
    try {
      const store = createIndexedDbChunkStore(factory);
      expect((await store.list('acme:u1')).map((m) => m.id)).toEqual(['r1']);
      expect(await store.chunks('r1')).toEqual([sampleBlob]);
    } finally {
      globalThis.IDBKeyRange = originalKeyRange;
    }
  });
});
