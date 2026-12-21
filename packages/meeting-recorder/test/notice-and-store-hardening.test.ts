// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for immutable legal notices, locale/copy normalization, MIME/startBlocker hygiene,
// immutable writer snapshots, assembleRecording bounds, and IndexedDB chunk-store safety (#11010).
import { describe, expect, it } from 'vitest';
import {
  HR_MINUTES_COPY_NOTICE,
  IMPORT_NOTICE,
  IMPORT_WRITTEN_NOTICE,
  LEGACY_RECORDINGS_DB_NAME,
  MAX_RECORDING_LENGTH_SECONDS,
  RECORDINGS_DB_NAME,
  RECORDING_NOTICE,
  RECORDING_NOTICE_LANGUAGES,
  assembleRecording,
  beginRecording,
  createIndexedDbChunkStore,
  importNoticeFor,
  lengthSecondsOf,
  noticeLanguageFor,
  noticeToCopy,
  otherNoticeLanguage,
  pickRecorderMime,
  recordingExtension,
  startBlocker,
  stopReasonForUpload,
  type ChunkStore,
  type RecordingMeta,
  type RecordingNoticeLanguage,
} from '../src/index.ts';

function memoryStore(): ChunkStore & { saved: RecordingMeta[]; chunkMap: Map<string, Blob[]> } {
  const metas = new Map<string, RecordingMeta>();
  const saved: RecordingMeta[] = [];
  const chunkMap = new Map<string, Blob[]>();
  return {
    saved,
    chunkMap,
    put: async (meta) => {
      saved.push(meta);
      metas.set(meta.id, meta);
    },
    append: async (id, seq, chunk) => {
      const list = chunkMap.get(id) ?? [];
      list[seq] = chunk;
      chunkMap.set(id, list);
    },
    list: async (scope) => [...metas.values()].filter((m) => m.scope === scope),
    chunks: async (id) => chunkMap.get(id) ?? [],
    remove: async (id) => {
      metas.delete(id);
      chunkMap.delete(id);
    },
  };
}

function createTrackingIdbFactory(initial?: {
  legacyRecordings?: RecordingMeta[];
  legacyChunks?: Array<{ id: string; seq: number; chunk: Blob }>;
}) {
  let openCalls = 0;
  const deleted: string[] = [];
  const recordings = new Map<string, RecordingMeta>();
  const chunks = new Map<string, { id: string; seq: number; chunk: Blob }>();
  const legacyRecordings = new Map<string, RecordingMeta>();
  const legacyChunks = new Map<string, { id: string; seq: number; chunk: Blob }>();
  for (const r of initial?.legacyRecordings ?? []) legacyRecordings.set(r.id, r);
  for (const c of initial?.legacyChunks ?? []) legacyChunks.set(`${c.id}:${c.seq}`, c);

  const toReq = <T>(work: () => T): IDBRequest<T> => {
    const req = {
      result: undefined as unknown as T,
      error: null,
      onsuccess: null as (() => void) | null,
      onerror: null as (() => void) | null,
    };
    queueMicrotask(() => {
      req.result = work();
      req.onsuccess?.();
    });
    return req as unknown as IDBRequest<T>;
  };

  const makeDb = (recMap: Map<string, RecordingMeta>, chunkStoreMap: Map<string, { id: string; seq: number; chunk: Blob }>) => ({
    onversionchange: null as (() => void) | null,
    onclose: null as (() => void) | null,
    close: () => undefined,
    objectStoreNames: { contains: (s: string) => s === 'recordings' || s === 'chunks' },
    createObjectStore: () => ({}),
    transaction: (_stores: string[], mode?: IDBTransactionMode) => {
      let pending = 0;
      const tx = {
        mode: mode ?? 'readonly',
        abort: () => undefined,
        oncomplete: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onabort: null as (() => void) | null,
        error: null,
        objectStore: (storeName: string) => {
          const finishSoon = <T>(work: () => T): IDBRequest<T> => {
            pending += 1;
            return toReq(() => {
              const res = work();
              pending -= 1;
              if (pending === 0) queueMicrotask(() => tx.oncomplete?.());
              return res;
            });
          };
          return {
            getAll: (range?: { lower?: [string, number]; upper?: [string, number] }) =>
              finishSoon(() => {
                if (storeName === 'recordings') return [...recMap.values()];
                const all = [...chunkStoreMap.values()];
                if (range && Array.isArray(range.lower) && Array.isArray(range.upper)) {
                  const targetId = range.lower[0];
                  const minSeq = range.lower[1];
                  const maxSeq = range.upper[1];
                  return all
                    .filter((c) => c.id === targetId && c.seq >= minSeq && c.seq <= maxSeq)
                    .sort((a, b) => a.seq - b.seq);
                }
                return all;
              }),
            put: (value: RecordingMeta | { id: string; seq: number; chunk: Blob }) =>
              finishSoon(() => {
                if (storeName === 'recordings') {
                  const m = value as RecordingMeta;
                  recMap.set(m.id, m);
                } else {
                  const c = value as { id: string; seq: number; chunk: Blob };
                  chunkStoreMap.set(`${c.id}:${c.seq}`, c);
                }
                return undefined;
              }),
            delete: (keyOrRange: string | [string, number] | { lower?: [string, number]; upper?: [string, number] }) =>
              finishSoon(() => {
                if (storeName === 'recordings' && typeof keyOrRange === 'string') {
                  recMap.delete(keyOrRange);
                } else if (storeName === 'chunks' && Array.isArray(keyOrRange)) {
                  chunkStoreMap.delete(`${keyOrRange[0]}:${keyOrRange[1]}`);
                } else if (
                  storeName === 'chunks' &&
                  typeof keyOrRange === 'object' &&
                  keyOrRange !== null &&
                  !Array.isArray(keyOrRange) &&
                  Array.isArray(keyOrRange.lower) &&
                  Array.isArray(keyOrRange.upper)
                ) {
                  const targetId = keyOrRange.lower[0];
                  const minSeq = keyOrRange.lower[1];
                  const maxSeq = keyOrRange.upper[1];
                  for (const [k, v] of chunkStoreMap.entries()) {
                    if (v.id === targetId && v.seq >= minSeq && v.seq <= maxSeq) chunkStoreMap.delete(k);
                  }
                }
                return undefined;
              }),
          };
        },
      };
      return tx as unknown as IDBTransaction;
    },
  });

  const hasLegacy = (initial?.legacyRecordings?.length ?? 0) > 0 || (initial?.legacyChunks?.length ?? 0) > 0;
  const factory = {
    databases: async () =>
      hasLegacy
        ? [
            { name: RECORDINGS_DB_NAME, version: 1 },
            { name: LEGACY_RECORDINGS_DB_NAME, version: 1 },
          ]
        : [{ name: RECORDINGS_DB_NAME, version: 1 }],
    deleteDatabase: (name: string) => {
      deleted.push(name);
      return toReq(() => undefined) as unknown as IDBOpenDBRequest;
    },
    open: (name: string) => {
      openCalls += 1;
      const db = name === LEGACY_RECORDINGS_DB_NAME ? makeDb(legacyRecordings, legacyChunks) : makeDb(recordings, chunks);
      const req = {
        result: db,
        error: null,
        onupgradeneeded: null as (() => void) | null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      };
      queueMicrotask(() => req.onsuccess?.());
      return req as unknown as IDBOpenDBRequest;
    },
  };

  return {
    factory: factory as unknown as IDBFactory,
    recordings,
    chunks,
    legacyRecordings,
    legacyChunks,
    deleted,
    get openCalls() {
      return openCalls;
    },
  };
}

describe('legal notice immutability and locale/copy guards (#11010)', () => {
  it('deep-freezes all legal notice singletons, their text maps, and RECORDING_NOTICE_LANGUAGES', () => {
    expect(Object.isFrozen(RECORDING_NOTICE_LANGUAGES)).toBe(true);
    expect(() => {
      (RECORDING_NOTICE_LANGUAGES as unknown as string[]).push('fr');
    }).toThrow(TypeError);

    for (const notice of [RECORDING_NOTICE, IMPORT_NOTICE, IMPORT_WRITTEN_NOTICE, HR_MINUTES_COPY_NOTICE]) {
      expect(Object.isFrozen(notice)).toBe(true);
      expect(Object.isFrozen(notice.text)).toBe(true);
      expect(() => {
        (notice as { version: string }).version = 'tampered';
      }).toThrow(TypeError);
      expect(() => {
        (notice.text as { vi: string }).vi = 'tampered';
      }).toThrow(TypeError);
      expect(() => {
        (notice.text as { en: string }).en = 'tampered';
      }).toThrow(TypeError);
    }

    expect(RECORDING_NOTICE.version).toBe('2026-11-v1');
    expect(IMPORT_NOTICE.version).toBe('2026-11-imp-v1');
    expect(IMPORT_WRITTEN_NOTICE.version).toBe('2026-12-impw-v1');
    expect(HR_MINUTES_COPY_NOTICE.version).toBe('2026-12-hrm-v1');
  });

  it('normalizes BCP-47, case, whitespace, and non-string inputs in noticeLanguageFor and otherNoticeLanguage', () => {
    for (const enTag of ['en', 'EN', ' en ', '\ten-US\n', 'en-GB', 'en_US', 'en-Latn-US', 'EN_gb']) {
      expect(noticeLanguageFor(enTag)).toBe('en');
      expect(otherNoticeLanguage(enTag as unknown as RecordingNoticeLanguage)).toBe('vi');
    }

    for (const viFallback of ['vi', 'vi-VN', 'auto', 'english', 'eng', 'fr', '', '   ', null, undefined, 123, {}, 'toString', 'constructor']) {
      expect(noticeLanguageFor(viFallback as unknown as string)).toBe('vi');
      expect(otherNoticeLanguage(viFallback as unknown as RecordingNoticeLanguage)).toBe('en');
    }
  });

  it('prevents prototype key leaks in noticeToCopy and normalizes BCP-47 tags', () => {
    expect(noticeToCopy('en-US' as unknown as RecordingNoticeLanguage)).toEqual({
      text: RECORDING_NOTICE.text.en,
      version: RECORDING_NOTICE.version,
    });
    expect(noticeToCopy(' EN ' as unknown as RecordingNoticeLanguage)).toEqual({
      text: RECORDING_NOTICE.text.en,
      version: RECORDING_NOTICE.version,
    });

    const expectedVi = { text: RECORDING_NOTICE.text.vi, version: RECORDING_NOTICE.version };
    for (const badLang of ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty', 'fr', '', '   ', null, undefined, 42, {}]) {
      const copied = noticeToCopy(badLang as unknown as RecordingNoticeLanguage);
      expect(copied).toEqual(expectedVi);
      expect(typeof copied.text).toBe('string');
      expect(copied.version).toBe(RECORDING_NOTICE.version);
    }
  });

  it('trims and normalizes method in importNoticeFor before matching platform_notice', () => {
    for (const platform of ['platform_notice', ' platform_notice ', 'PLATFORM_NOTICE', '\tPlatform_Notice\n']) {
      expect(importNoticeFor(platform)).toBe(IMPORT_NOTICE);
    }
    for (const written of ['in_invite', 'in_writing', '', '   ', null, undefined, 123, {}, 'toString']) {
      expect(importNoticeFor(written as unknown as string)).toBe(IMPORT_WRITTEN_NOTICE);
    }
  });
});

describe('pickRecorderMime, recordingExtension, and startBlocker hardening (#11010)', () => {
  it('catches throwing codec probes in pickRecorderMime and continues to later fallbacks', () => {
    const audioMime = pickRecorderMime((type) => {
      if (type === 'audio/webm;codecs=opus') throw new Error('DOMException');
      return type === 'audio/mp4';
    }, 'audio');
    expect(audioMime).toBe('audio/mp4');

    const videoMime = pickRecorderMime((type) => {
      if (type.includes('vp9')) throw new TypeError('probe crash');
      return type === 'video/webm;codecs=vp8,opus';
    }, 'video');
    expect(videoMime).toBe('video/webm;codecs=vp8,opus');

    expect(
      pickRecorderMime(() => {
        throw new Error('always throws');
      }, 'audio'),
    ).toBeUndefined();
    expect(pickRecorderMime(null as unknown as (type: string) => boolean, 'audio')).toBeUndefined();
    expect(pickRecorderMime((() => 'yes') as unknown as (type: string) => boolean, 'audio')).toBeUndefined();
  });

  it('guards non-strings and enforces strict audio/video subtypes in recordingExtension', () => {
    expect(recordingExtension(' AUDIO/MP4 ; codecs=mp4a.40.2 ')).toBe('mp4');
    expect(recordingExtension('VIDEO/MP4')).toBe('mp4');
    expect(recordingExtension('audio/ogg;codecs=opus')).toBe('ogg');
    expect(recordingExtension('video/ogg;codecs=theora')).toBe('ogg');

    for (const badMime of ['application/mp4', 'text/mp4', 'evil/ogg', 'foo/bar/mp4', 'text/html', '', null, undefined, 123, {}]) {
      expect(recordingExtension(badMime as unknown as string)).toBe('webm');
    }
  });

  it('blocks invisible-only titles and consentMethod values in startBlocker', () => {
    const ok = { title: 'Họp tuần', consentMethod: 'told_at_start', consentAgreed: true };
    expect(startBlocker(ok)).toBeNull();
    // NFD Vietnamese diacritics stay visible.
    expect(startBlocker({ ...ok, title: 'Ho\u0323p tua\u0302\u0300n' })).toBeNull();

    const invisibleValues = [
      '\u200B\u200C\u200D\uFEFF\u2060',
      '\u200E\u200F\u202A\u202E\u2066\u2069',
      '\u2800\u3164\u115F\u1160\uFFA0',
      '\u034F\u00AD\u180B\u180E\uFE0F',
      '\x00\x07\x1F\x7F \t\r\n',
      '\u00A0\u2028\u2029\u3000',
    ];
    for (const hidden of invisibleValues) {
      expect(startBlocker({ ...ok, title: hidden })).toBe('title');
      expect(startBlocker({ ...ok, consentMethod: hidden })).toBe('consentMethod');
    }
    expect(startBlocker([] as unknown as typeof ok)).toBe('title');
  });
});

describe('writer.meta immutability, assembleRecording bounds, and stopReasonForUpload (#11010)', () => {
  const base = {
    id: 'rec-1',
    scope: 'acme:u1',
    meetingId: 'm1',
    title: 'Họp tuần',
    kind: 'audio' as const,
    mimeType: 'audio/webm;codecs=opus',
    startedAt: 100,
  };

  it('returns a defensive clone from writer.meta() so external mutation cannot corrupt IDB writes', async () => {
    const store = memoryStore();
    const writer = await beginRecording(store, base);
    const snapshot = writer.meta();
    expect(snapshot).not.toBe(writer.meta());

    snapshot.id = 'evil-id';
    snapshot.scope = 'other:u9';
    snapshot.chunkCount = 999;
    snapshot.elapsedMs = 999_999;
    snapshot.stopped = 'mic_lost';

    expect(writer.meta().id).toBe('rec-1');
    expect(writer.meta().scope).toBe('acme:u1');
    expect(writer.meta().chunkCount).toBe(0);
    expect(writer.meta().elapsedMs).toBe(0);
    expect(writer.meta().stopped).toBeUndefined();

    // Mutating the object passed to store.put must not poison internal state either.
    store.saved[0]!.chunkCount = 777;
    await writer.addChunk(new Blob(['audio-data']), 5_000);
    expect(writer.meta().chunkCount).toBe(1);
    expect(store.chunkMap.get('rec-1')).toHaveLength(1);
    expect(store.saved.at(-1)?.id).toBe('rec-1');
    expect(store.saved.at(-1)?.chunkCount).toBe(1);
    expect(store.saved.at(-1)?.stopped).toBeUndefined();
  });

  it('blocks MIME injection and bounds meetingId filename length in assembleRecording', async () => {
    const store: ChunkStore = {
      ...memoryStore(),
      chunks: async () => [new Blob(['bytes'])],
    };
    const meta: RecordingMeta = { ...base, elapsedMs: 5_000, chunkCount: 1, updatedAt: 200 };

    for (const badMime of [
      'text/html',
      'text/html;charset=utf-8',
      'image/svg+xml',
      'application/javascript',
      'audio/webm\r\nContent-Disposition: attachment; filename="x.html"',
      'audio/mp4;codecs=mp4a\r\nX-Injected: 1',
      'audio/..',
      'audio/foo bar',
    ]) {
      const audioRes = await assembleRecording(store, { ...meta, kind: 'audio', mimeType: badMime });
      expect(audioRes?.file.type).toBe('audio/webm');
      expect(audioRes?.file.name).toBe('meeting-m1.webm');

      const videoRes = await assembleRecording(store, { ...meta, kind: 'video', mimeType: badMime });
      expect(videoRes?.file.type).toBe('video/webm');
      expect(videoRes?.file.name).toBe('meeting-m1.webm');
    }

    const mp4Res = await assembleRecording(store, { ...meta, mimeType: ' AUDIO/MP4 ; codecs=mp4a.40.2 ' });
    expect(mp4Res?.file.type).toBe('audio/mp4');
    expect(mp4Res?.file.name).toBe('meeting-m1.mp4');

    const oggRes = await assembleRecording(store, { ...meta, kind: 'video', mimeType: 'video/ogg;codecs=theora' });
    expect(oggRes?.file.type).toBe('video/ogg');
    expect(oggRes?.file.name).toBe('meeting-m1.ogg');

    const longId = 'a'.repeat(500);
    const bounded = await assembleRecording(store, { ...meta, meetingId: longId });
    expect(bounded?.file.name).toBe(`meeting-${'a'.repeat(120)}.webm`);
    expect(bounded?.file.name.length).toBeLessThanOrEqual(135);

    expect(await assembleRecording(store, null as unknown as RecordingMeta)).toBeNull();
    expect(await assembleRecording(store, undefined as unknown as RecordingMeta)).toBeNull();
  });

  it('guards nullish and non-object meta in stopReasonForUpload', () => {
    for (const invalid of [null, undefined, 'user', 42, true]) {
      expect(stopReasonForUpload(invalid as unknown as Pick<RecordingMeta, 'stopped'>)).toBe('unknown');
    }
  });
});

describe('IndexedDB chunk-store bounds and lengthSecondsOf clamping (#11010)', () => {
  it('rejects invalid append and put inputs without opening IndexedDB', async () => {
    const fake = createTrackingIdbFactory();
    const store = createIndexedDbChunkStore(fake.factory);
    const blob = new Blob(['ok']);

    for (const badId of ['', '   ', null, undefined, 123, {}]) {
      await expect(store.append(badId as unknown as string, 0, blob)).rejects.toThrow(RangeError);
    }
    for (const badSeq of [-1, -100, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '0', null, undefined]) {
      await expect(store.append('r1', badSeq as unknown as number, blob)).rejects.toThrow(RangeError);
    }
    for (const badChunk of ['not-a-blob', null, undefined, 123, { size: 4 }]) {
      await expect(store.append('r1', 0, badChunk as unknown as Blob)).rejects.toThrow(TypeError);
    }

    const validMeta: RecordingMeta = {
      id: 'r1',
      scope: 'acme:u1',
      meetingId: 'm1',
      title: 'Họp',
      kind: 'audio',
      mimeType: 'audio/webm',
      startedAt: 1,
      elapsedMs: 1_000,
      chunkCount: 0,
      updatedAt: 1,
    };
    await expect(store.put(null as unknown as RecordingMeta)).rejects.toThrow(RangeError);
    await expect(store.put({ ...validMeta, id: '' })).rejects.toThrow(RangeError);
    await expect(store.put({ ...validMeta, scope: '   ' })).rejects.toThrow(RangeError);
    expect(fake.openCalls).toBe(0);
  });

  it('fails closed on invalid list(scope), chunks(id), and remove(id) without opening IndexedDB', async () => {
    const fake = createTrackingIdbFactory();
    const store = createIndexedDbChunkStore(fake.factory);

    for (const badScope of ['', '   ', '\t\n', null, undefined, 123, {}]) {
      expect(await store.list(badScope as unknown as string)).toEqual([]);
    }
    for (const badId of ['', '   ', null, undefined, 123, {}]) {
      expect(await store.chunks(badId as unknown as string)).toEqual([]);
      await expect(store.remove(badId as unknown as string)).resolves.toBeUndefined();
    }
    expect(fake.openCalls).toBe(0);
  });

  it('stores valid chunks, normalizes -0 seq, removes cleanly, and preserves legacy DB when corrupt rows are skipped', async () => {
    const originalKeyRange = globalThis.IDBKeyRange;
    const legacyMeta: RecordingMeta = {
      id: 'rec-mig',
      scope: 'acme:u1',
      meetingId: 'm-mig',
      title: 'Legacy',
      kind: 'audio',
      mimeType: 'audio/webm',
      startedAt: 10,
      elapsedMs: 1_000,
      chunkCount: 1,
      updatedAt: 10,
    };
    const goodLegacyBlob = new Blob(['good']);
    const fake = createTrackingIdbFactory({
      legacyRecordings: [legacyMeta],
      legacyChunks: [
        { id: 'rec-mig', seq: -5, chunk: new Blob(['orphan-negative']) },
        { id: 'rec-mig', seq: 1.5, chunk: new Blob(['orphan-float']) },
        { id: 'rec-mig', seq: 0, chunk: goodLegacyBlob },
      ],
    });
    globalThis.IDBKeyRange = { bound: (lower: unknown, upper: unknown) => ({ lower, upper }) } as unknown as typeof IDBKeyRange;
    try {
      const store = createIndexedDbChunkStore(fake.factory);
      expect((await store.list('acme:u1')).map((m) => m.id)).toEqual(['rec-mig']);
      expect(await store.chunks('rec-mig')).toEqual([goodLegacyBlob]);
      expect(fake.chunks.has('rec-mig:-5')).toBe(false);
      expect(fake.chunks.has('rec-mig:1.5')).toBe(false);
      expect(fake.deleted).toEqual([]);
      // Migrated valid rows are pruned from legacy DB while skipped corrupt chunks remain preserved.
      expect(fake.legacyRecordings.has('rec-mig')).toBe(false);
      expect(fake.legacyChunks.has('rec-mig:0')).toBe(false);
      expect(fake.legacyChunks.has('rec-mig:-5')).toBe(true);
      expect(fake.legacyChunks.has('rec-mig:1.5')).toBe(true);

      // Deleting the migrated recording and reopening a fresh store must never resurrect it.
      await store.remove('rec-mig');
      const reopenedStore = createIndexedDbChunkStore(fake.factory);
      expect(await reopenedStore.list('acme:u1')).toEqual([]);
      expect(await reopenedStore.chunks('rec-mig')).toEqual([]);

      const b0 = new Blob(['zero']);
      await store.append('rec-2', -0, b0);
      expect(Object.is(fake.chunks.get('rec-2:0')?.seq, 0)).toBe(true);
      expect(await store.chunks('rec-2')).toEqual([b0]);
      await store.remove('rec-2');
      expect(await store.chunks('rec-2')).toEqual([]);
    } finally {
      globalThis.IDBKeyRange = originalKeyRange;
    }
  });

  it('deletes a legacy database that lacks recordings or chunks object stores without throwing', async () => {
    const deleted: string[] = [];
    const factory = {
      databases: async () => [
        { name: RECORDINGS_DB_NAME, version: 1 },
        { name: LEGACY_RECORDINGS_DB_NAME, version: 1 },
      ],
      deleteDatabase: (name: string) => {
        deleted.push(name);
        return { onsuccess: null, onerror: null, onblocked: null };
      },
      open: (name: string) => {
        const isLegacy = name === LEGACY_RECORDINGS_DB_NAME;
        const db = {
          onversionchange: null,
          onclose: null,
          close: () => undefined,
          objectStoreNames: { contains: () => !isLegacy },
          createObjectStore: () => ({}),
          transaction: () => {
            const tx = {
              mode: 'readonly',
              abort: () => undefined,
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
    expect(deleted).toEqual([LEGACY_RECORDINGS_DB_NAME]);
  });

  it('clamps lengthSecondsOf to MAX_RECORDING_LENGTH_SECONDS while preserving normal positive values', () => {
    expect(MAX_RECORDING_LENGTH_SECONDS).toBe(86_400);
    expect(lengthSecondsOf(100)).toBe(1);
    expect(lengthSecondsOf(1_500)).toBe(2);
    expect(lengthSecondsOf(86_400_000)).toBe(86_400);
    expect(lengthSecondsOf(86_400_500)).toBe(86_400);
    expect(lengthSecondsOf(1e20)).toBe(86_400);
    expect(lengthSecondsOf(Number.MAX_SAFE_INTEGER)).toBe(86_400);
    expect(lengthSecondsOf(Number.MAX_VALUE)).toBe(86_400);
    expect(lengthSecondsOf('5000' as unknown as number)).toBe(1);
    expect(lengthSecondsOf(null as unknown as number)).toBe(1);
    expect(lengthSecondsOf(undefined as unknown as number)).toBe(1);
  });
});
