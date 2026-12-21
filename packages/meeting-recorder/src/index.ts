// SPDX-License-Identifier: AGPL-3.0-only
// The in-app meeting recorder (AI Meeting Notes M7, #2581; plan section 5.5 (b), ADR-0047). Pure logic and the on-device
// store: which MediaRecorder type each browser gets, the timer that stops while paused, the consent gate, and the chunk
// store that keeps a recording on the device as it goes, so a reload or a closed tab does not lose it. The screen
// (routes/meeting-record.tsx) owns the browser APIs; nothing here calls a model, and nothing leaves the device.

import { isRecordingStopReason, type RecordingStopReason } from './stop-reason.ts';

export type RecordingKind = 'audio' | 'video';

// Browsers differ: Chrome, Edge and Firefox record WebM (Opus; Firefox audio may be Ogg Opus), Safari records MP4 (AAC).
// The first type the browser supports wins. The kernel sniffs WebM, Ogg and MP4 and crove-media normalizes all of them.
const AUDIO_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
] as const;
const VIDEO_TYPES = [
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm',
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/mp4',
] as const;

const INVISIBLE_TEXT_CHARS_RE =
  /[\p{Cc}\p{Cf}\u00AD\u115F\u1160\u180E\u2028\u2029\u2800\u3164\uFFA0\uFFF9-\uFFFB]|\p{Variation_Selector}|\u034F/gu;
const SAFE_MEDIA_MIME_RE = /^(?:audio|video)\/[a-z0-9][a-z0-9.+-]{0,63}$/;
const MAX_FILENAME_MEETING_ID_LENGTH = 120;
export const MAX_RECORDING_LENGTH_SECONDS = 24 * 3600;

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasVisibleText(value: unknown): boolean {
  return typeof value === 'string' && value.replace(INVISIBLE_TEXT_CHARS_RE, '').trim().length > 0;
}

function isValidStoreId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function safeRecordingMime(rawMime: unknown, kind: RecordingKind): string {
  const fallback = kind === 'video' ? 'video/webm' : 'audio/webm';
  if (typeof rawMime !== 'string' || hasAsciiControlChar(rawMime)) return fallback;
  const base = rawMime.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return SAFE_MEDIA_MIME_RE.test(base) ? base : fallback;
}

// The type to ask MediaRecorder for, or undefined when none of the known types is supported (the browser then picks its
// own, and the recording keeps the type the recorder reports).
export function pickRecorderMime(isTypeSupported: (type: string) => boolean, kind: RecordingKind): string | undefined {
  if (typeof isTypeSupported !== 'function') return undefined;
  const candidates = kind === 'video' ? VIDEO_TYPES : AUDIO_TYPES;
  for (const type of candidates) {
    try {
      if (isTypeSupported(type) === true) return type;
    } catch {
      // Treat throwing codec probes as unsupported so later candidates are still probed.
    }
  }
  return undefined;
}

export function recordingExtension(mimeType: string): string {
  if (typeof mimeType !== 'string') return 'webm';
  const base = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (base === 'audio/mp4' || base === 'video/mp4') return 'mp4';
  if (base === 'audio/ogg' || base === 'video/ogg') return 'ogg';
  return 'webm';
}

// Why a recording cannot start yet, or null. The same facts the server records on the meeting row; the screen checks them
// before it creates the meeting, and creating the meeting is what stores the consent, so no capture precedes it.
export function startBlocker(input: { title: string; consentMethod: string; consentAgreed: boolean }): 'title' | 'consentMethod' | 'consentAgreed' | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return 'title';
  if (!hasVisibleText(input.title)) return 'title';
  if (!hasVisibleText(input.consentMethod)) return 'consentMethod';
  if (input.consentAgreed !== true) return 'consentAgreed';
  return null;
}

function finiteNonNegative(value: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function compareFiniteNumbers(a: number, b: number): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// A stopwatch that does not run while paused. `now` is injected so it tests without timers.
export interface Clock {
  start(now: number): void;
  pause(now: number): void;
  resume(now: number): void;
  elapsedMs(now: number): number;
  // Restores the time a recovered recording had reached.
  restore(elapsedMs: number): void;
}

export function createClock(): Clock {
  let banked = 0;
  let runningSince: number | null = null;
  const isValidNow = (now: number): boolean => typeof now === 'number' && Number.isFinite(now) && now >= 0;
  return {
    start(now) {
      banked = 0;
      runningSince = isValidNow(now) ? now : null;
    },
    pause(now) {
      if (runningSince === null) return;
      if (isValidNow(now)) {
        const delta = now - runningSince;
        if (Number.isFinite(delta) && delta > 0) {
          const next = banked + delta;
          if (Number.isFinite(next)) banked = next;
        }
      }
      runningSince = null;
    },
    resume(now) {
      if (runningSince === null && isValidNow(now)) runningSince = now;
    },
    elapsedMs(now) {
      if (runningSince === null || !isValidNow(now)) return banked;
      const delta = now - runningSince;
      if (!Number.isFinite(delta) || delta <= 0) return banked;
      const next = banked + delta;
      return Number.isFinite(next) ? next : banked;
    },
    restore(elapsedMs) {
      banked = finiteNonNegative(elapsedMs);
      runningSince = null;
    },
  };
}

export function formatClock(elapsedMs: number): string {
  if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return '00:00';
  const total = Math.floor(elapsedMs / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

// The upload carries a positive whole number of seconds (the server refuses 0 and caps recordings at 24 hours).
export function lengthSecondsOf(elapsedMs: number): number {
  if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return 1;
  const rounded = Math.round(elapsedMs / 1000);
  if (!Number.isSafeInteger(rounded) || rounded > MAX_RECORDING_LENGTH_SECONDS) return MAX_RECORDING_LENGTH_SECONDS;
  return Math.max(1, rounded);
}

export interface RecordingMeta {
  id: string;
  // The org slug and member the recording belongs to: another member on the same device never sees it.
  scope: string;
  meetingId: string;
  title: string;
  kind: RecordingKind;
  mimeType: string;
  startedAt: number;
  elapsedMs: number;
  chunkCount: number;
  // Touched while the recording is live (every chunk and a heartbeat), so another tab can tell it is still being written.
  updatedAt: number;
  // How the recording ended (A1, #3159): 'user' when the recorder clicked stop, a reason code when it ended by itself; absent while
  // it runs or when nobody saw it end (a closed tab). The upload sends a reason code so the meeting can say it stopped early.
  stopped?: 'user' | RecordingStopReason;
}

// Where the chunks live. The screen uses IndexedDB; tests use a map.
export interface ChunkStore {
  put(meta: RecordingMeta): Promise<void>;
  append(id: string, seq: number, chunk: Blob): Promise<void>;
  list(scope: string): Promise<RecordingMeta[]>;
  chunks(id: string): Promise<Blob[]>;
  remove(id: string): Promise<void>;
}

export const RECORDINGS_DB_NAME = 'ludy-meeting-recordings';
export const LEGACY_RECORDINGS_DB_NAME = 'crove-meeting-recordings';

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

async function hasLegacyDb(factory: IDBFactory): Promise<boolean> {
  if (typeof factory.databases !== 'function') return true;
  try {
    const entries = await factory.databases();
    return Array.isArray(entries) ? entries.some((entry) => entry?.name === LEGACY_RECORDINGS_DB_NAME) : true;
  } catch {
    return true;
  }
}

async function openLegacyDb(factory: IDBFactory): Promise<IDBDatabase | null> {
  return new Promise<IDBDatabase | null>((resolve, reject) => {
    let settled = false;
    let open: IDBOpenDBRequest;
    try {
      open = factory.open(LEGACY_RECORDINGS_DB_NAME);
    } catch (error) {
      settled = true;
      reject(error);
      return;
    }
    open.onupgradeneeded = (event: IDBVersionChangeEvent | undefined) => {
      if (settled) return;
      const db = open.result as IDBDatabase | undefined;
      const oldVersion = typeof event?.oldVersion === 'number' ? event.oldVersion : undefined;
      const hasStores = Boolean(db?.objectStoreNames?.contains('recordings') || db?.objectStoreNames?.contains('chunks'));
      // If the legacy DB did not exist yet, abort the upgrade so no empty database is created on disk.
      if ((oldVersion === undefined || oldVersion === 0) && !hasStores) {
        settled = true;
        try {
          open.transaction?.abort();
        } catch {
          // Ignore abort errors on a newly created legacy database.
        }
        resolve(null);
      }
    };
    open.onsuccess = () => {
      if (settled) {
        try {
          open.result.close();
        } catch {
          // Ignore close errors on an abandoned legacy open request.
        }
        return;
      }
      settled = true;
      resolve(open.result);
    };
    open.onerror = () => {
      if (settled) return;
      settled = true;
      reject(open.error ?? new Error('Failed to open legacy IndexedDB'));
    };
    open.onblocked = () => {
      if (settled) return;
      settled = true;
      reject(new Error('Legacy IndexedDB open blocked'));
    };
  });
}

// Migrates any un-uploaded recordings and chunks left in `crove-meeting-recordings` once on first store open, without
// overwriting entries already in `ludy-meeting-recordings` or deleting the legacy database if copying fails.
async function migrateLegacyRecordings(factory: IDBFactory, newDb: IDBDatabase): Promise<void> {
  if (!(await hasLegacyDb(factory))) return;
  const legacyDb = await openLegacyDb(factory);
  if (!legacyDb) return;
  let shouldDeleteLegacy = false;
  try {
    if (!legacyDb.objectStoreNames.contains('recordings') || !legacyDb.objectStoreNames.contains('chunks')) {
      shouldDeleteLegacy = true;
      return;
    }
    const readTx = legacyDb.transaction(['recordings', 'chunks'], 'readonly');
    const readDone = done(readTx);
    let recordingsReq: Promise<unknown> | undefined;
    let chunksReq: Promise<unknown>;
    try {
      recordingsReq = request(readTx.objectStore('recordings').getAll()) as Promise<unknown>;
      chunksReq = request(readTx.objectStore('chunks').getAll()) as Promise<unknown>;
    } catch (error) {
      void recordingsReq?.catch(() => undefined);
      void readDone.catch(() => undefined);
      try {
        if (typeof readTx.abort === 'function') readTx.abort();
      } catch {
        // Ignore abort errors when transaction is already inactive.
      }
      throw error;
    }
    const [rawRecordings, rawChunks] = await Promise.all([recordingsReq, chunksReq, readDone]);
    if (!Array.isArray(rawRecordings) || !Array.isArray(rawChunks)) {
      throw new Error('Failed to read legacy IndexedDB recordings');
    }
    const recordings = rawRecordings.filter(
      (r): r is RecordingMeta =>
        typeof r === 'object' &&
        r !== null &&
        isValidStoreId((r as { id?: unknown }).id) &&
        isValidStoreId((r as { scope?: unknown }).scope),
    );
    const chunks = rawChunks.filter(
      (row): row is { id: string; seq: number; chunk: Blob } =>
        typeof row === 'object' &&
        row !== null &&
        isValidStoreId((row as { id?: unknown }).id) &&
        Number.isSafeInteger((row as { seq?: unknown }).seq) &&
        (row as { seq: number }).seq >= 0 &&
        (row as { chunk?: unknown }).chunk instanceof Blob,
    );
    const droppedCount = rawRecordings.length - recordings.length + (rawChunks.length - chunks.length);

    if (recordings.length > 0) {
      // Check existing IDs and copy missing legacy rows inside one atomic readwrite transaction to prevent TOCTOU overwrites.
      const writeTx = newDb.transaction(['recordings', 'chunks'], 'readwrite');
      const writeDone = done(writeTx);
      let recordingsStore: IDBObjectStore;
      let chunksStore: IDBObjectStore;
      let existingReq: ReturnType<IDBObjectStore['getAll']>;
      try {
        recordingsStore = writeTx.objectStore('recordings');
        chunksStore = writeTx.objectStore('chunks');
        existingReq = recordingsStore.getAll();
      } catch (error) {
        void writeDone.catch(() => undefined);
        try {
          if (typeof writeTx.abort === 'function') writeTx.abort();
        } catch {
          // Ignore abort errors when transaction is already inactive.
        }
        throw error;
      }
      const writeApplied = new Promise<void>((resolve, reject) => {
        existingReq.onsuccess = () => {
          const writes: Array<Promise<unknown>> = [];
          try {
            const rawExisting: unknown = existingReq.result;
            if (!Array.isArray(rawExisting)) {
              try {
                if (typeof writeTx.abort === 'function') writeTx.abort();
              } catch {
                // Ignore abort errors when transaction is already finishing.
              }
              reject(new Error('Failed to read existing recordings'));
              return;
            }
            const existingIds = new Set(
              rawExisting
                .filter((r): r is RecordingMeta => typeof r === 'object' && r !== null && isValidStoreId((r as { id?: unknown }).id))
                .map((r) => r.id),
            );
            const toCopy = recordings.filter((r) => !existingIds.has(r.id));
            if (toCopy.length === 0) {
              resolve();
              return;
            }
            const copiedIds = new Set(toCopy.map((r) => r.id));
            for (const meta of toCopy) writes.push(request(recordingsStore.put(meta)));
            for (const row of chunks) {
              if (copiedIds.has(row.id)) writes.push(request(chunksStore.put(row)));
            }
            void Promise.all(writes).then(
              () => resolve(),
              (err) => reject(err),
            );
          } catch (error) {
            for (const w of writes) void w.catch(() => undefined);
            try {
              if (typeof writeTx.abort === 'function') writeTx.abort();
            } catch {
              // Ignore abort errors when transaction is already finishing.
            }
            reject(error);
          }
        };
        existingReq.onerror = () => reject(existingReq.error ?? new Error('IndexedDB request failed'));
      });
      await Promise.all([writeApplied, writeDone]);
      if (droppedCount > 0) {
        // Remove migrated valid rows from the legacy DB so deleting an uploaded recording later never resurrects it,
        // while keeping skipped corrupt rows in the legacy DB.
        let pruneTx: IDBTransaction | null = null;
        let pruneDone: Promise<void> | null = null;
        try {
          pruneTx = legacyDb.transaction(['recordings', 'chunks'], 'readwrite');
          pruneDone = done(pruneTx);
          const legacyRecStore = pruneTx.objectStore('recordings');
          const legacyChunkStore = pruneTx.objectStore('chunks');
          if (typeof legacyRecStore.delete === 'function' && typeof legacyChunkStore.delete === 'function') {
            const migratedIds = new Set(recordings.map((r) => r.id));
            for (const id of migratedIds) legacyRecStore.delete(id);
            for (const row of chunks) {
              if (migratedIds.has(row.id)) legacyChunkStore.delete([row.id, row.seq]);
            }
            await pruneDone;
          } else {
            void pruneDone.catch(() => undefined);
            if (typeof pruneTx.abort === 'function') pruneTx.abort();
          }
        } catch {
          void pruneDone?.catch(() => undefined);
          try {
            if (pruneTx && typeof pruneTx.abort === 'function') pruneTx.abort();
          } catch {
            // Ignore abort errors when legacy prune transaction is already inactive.
          }
        }
      }
    }
    shouldDeleteLegacy = droppedCount === 0;
  } finally {
    legacyDb.close();
    if (shouldDeleteLegacy) {
      try {
        const del = factory.deleteDatabase(LEGACY_RECORDINGS_DB_NAME);
        del.onerror = () => undefined;
        del.onblocked = () => undefined;
      } catch {
        // Ignore cleanup errors if IndexedDB refuses deleting the legacy database.
      }
    }
  }
}

export function createIndexedDbChunkStore(factory: IDBFactory = indexedDB): ChunkStore {
  let dbPromise: Promise<IDBDatabase> | null = null;
  const getDb = (): Promise<IDBDatabase> => {
    if (dbPromise) return dbPromise;
    const state: { failedBeforeAssign: boolean; pending: Promise<IDBDatabase> | null } = {
      failedBeforeAssign: false,
      pending: null,
    };
    const clearCached = () => {
      if (state.pending === null) {
        state.failedBeforeAssign = true;
      } else if (dbPromise === state.pending) {
        dbPromise = null;
      }
    };
    const pending = new Promise<IDBDatabase>((resolve, reject) => {
      let settled = false;
      let closed = false;
      let open: IDBOpenDBRequest;
      try {
        open = factory.open(RECORDINGS_DB_NAME, 1);
      } catch (error) {
        settled = true;
        clearCached();
        reject(error);
        return;
      }
      open.onupgradeneeded = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains('recordings')) db.createObjectStore('recordings', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('chunks')) db.createObjectStore('chunks', { keyPath: ['id', 'seq'] });
      };
      open.onsuccess = () => {
        const db = open.result;
        if (settled) {
          try {
            db.close();
          } catch {
            // Ignore close errors on an abandoned open request.
          }
          return;
        }
        settled = true;
        // A newer version of the app in another tab may upgrade the database: close and clear the cached handle so the next call re-opens.
        db.onversionchange = () => {
          closed = true;
          try {
            db.close();
          } finally {
            clearCached();
          }
        };
        db.onclose = () => {
          closed = true;
          clearCached();
        };
        void migrateLegacyRecordings(factory, db)
          .catch(() => undefined)
          .then(() => {
            if (closed) {
              clearCached();
              reject(new Error('IndexedDB connection closed during open'));
              return;
            }
            resolve(db);
          });
      };
      open.onerror = () => {
        if (settled) return;
        settled = true;
        clearCached();
        reject(open.error ?? new Error('IndexedDB is not available'));
      };
      open.onblocked = () => {
        if (settled) return;
        settled = true;
        clearCached();
        reject(new Error('IndexedDB open blocked'));
      };
    });
    state.pending = pending;
    if (!state.failedBeforeAssign) {
      dbPromise = pending;
      // Clear cached promise on rejection and avoid unhandled rejections when a caller stops awaiting.
      void pending.catch(clearCached);
    }
    return pending;
  };
  const isInvalidState = (error: unknown): boolean =>
    (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'InvalidStateError') ||
    (error instanceof Error && error.message.includes('InvalidStateError'));
  const openTx = async (stores: string[], mode: IDBTransactionMode): Promise<IDBTransaction> => {
    const first = getDb();
    const db = await first;
    try {
      return db.transaction(stores, mode);
    } catch (error) {
      if (!isInvalidState(error)) throw error;
      if (dbPromise === first) dbPromise = null;
      return (await getDb()).transaction(stores, mode);
    }
  };
  const abortQuietly = (tx: IDBTransaction): void => {
    try {
      if (typeof tx.abort === 'function') tx.abort();
    } catch {
      // Ignore abort errors if the transaction is already inactive.
    }
  };
  // Real IndexedDB transactions always expose standard lifecycle properties (`mode` / `abort`) and fire `tx.oncomplete`
  // after readonly reads. Minimal test doubles that omit them only fire `req.onsuccess` on `getAll()`.
  const awaitsTxCompletion = (tx: IDBTransaction): boolean =>
    typeof tx.abort === 'function' || typeof (tx as { mode?: unknown }).mode === 'string';
  const readTx = async (storeName: string, runReq: (store: IDBObjectStore) => ReturnType<IDBObjectStore['getAll']>): Promise<unknown> => {
    const tx = await openTx([storeName], 'readonly');
    const completion = done(tx);
    let req: Promise<unknown>;
    try {
      req = request(runReq(tx.objectStore(storeName)));
    } catch (error) {
      void completion.catch(() => undefined);
      abortQuietly(tx);
      throw error;
    }
    if (awaitsTxCompletion(tx)) {
      const [raw] = await Promise.all([req, completion]);
      return raw;
    }
    const txFailed = completion.then(
      () => new Promise<never>(() => undefined),
      (error: unknown) => Promise.reject(error),
    );
    void txFailed.catch(() => undefined);
    return await Promise.race([req, txFailed]);
  };
  const run = async (stores: string[], mode: IDBTransactionMode, work: (tx: IDBTransaction) => void): Promise<void> => {
    const tx = await openTx(stores, mode);
    const completion = done(tx);
    try {
      work(tx);
    } catch (error) {
      void completion.catch(() => undefined);
      abortQuietly(tx);
      throw error;
    }
    await completion;
  };
  return {
    async put(meta) {
      if (typeof meta !== 'object' || meta === null || Array.isArray(meta) || !isValidStoreId(meta.id) || !isValidStoreId(meta.scope)) {
        throw new RangeError('Invalid recording metadata: id and scope must be non-blank strings');
      }
      await run(['recordings'], 'readwrite', (tx) => void tx.objectStore('recordings').put(meta));
    },
    async append(id, seq, chunk) {
      if (!isValidStoreId(id)) {
        throw new RangeError('Invalid chunk recording id: expected a non-blank string');
      }
      if (!Number.isSafeInteger(seq) || seq < 0) {
        throw new RangeError('Invalid chunk sequence number: expected a non-negative safe integer');
      }
      if (!(chunk instanceof Blob)) {
        throw new TypeError('Invalid chunk payload: expected a Blob');
      }
      const normalizedSeq = seq === 0 ? 0 : seq;
      await run(['chunks'], 'readwrite', (tx) => void tx.objectStore('chunks').put({ id, seq: normalizedSeq, chunk }));
    },
    async list(scope) {
      if (!isValidStoreId(scope)) return [];
      const raw = await readTx('recordings', (store) => store.getAll());
      if (!Array.isArray(raw)) return [];
      const safeTime = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : Number.MAX_SAFE_INTEGER);
      return raw
        .filter((m): m is RecordingMeta => typeof m === 'object' && m !== null && (m as { scope?: unknown }).scope === scope && isValidStoreId((m as { id?: unknown }).id))
        .sort((a, b) => compareFiniteNumbers(safeTime(a.startedAt), safeTime(b.startedAt)));
    },
    async chunks(id) {
      if (!isValidStoreId(id)) return [];
      const raw = await readTx('chunks', (store) => store.getAll(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER])));
      if (!Array.isArray(raw)) return [];
      const valid: Array<{ seq: number; chunk: Blob; index: number }> = [];
      for (let index = 0; index < raw.length; index += 1) {
        const row = raw[index] as { seq?: unknown; chunk?: unknown } | null | undefined;
        if (row && row.chunk instanceof Blob) {
          const seq = typeof row.seq === 'number' && Number.isFinite(row.seq) ? row.seq : Number.MAX_SAFE_INTEGER;
          valid.push({ seq, chunk: row.chunk, index });
        }
      }
      valid.sort((a, b) => compareFiniteNumbers(a.seq, b.seq) || compareFiniteNumbers(a.index, b.index));
      return valid.map((row) => row.chunk);
    },
    async remove(id) {
      if (!isValidStoreId(id)) return;
      await run(['recordings', 'chunks'], 'readwrite', (tx) => {
        tx.objectStore('recordings').delete(id);
        tx.objectStore('chunks').delete(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
      });
    },
  };
}

// A recording being written to the store. Each chunk is awaited in order, so the meta's chunk count never runs ahead of
// the chunks that are really on the device; a failed write is thrown to the screen, which stops and keeps what is saved.
export interface RecordingWriter {
  meta: () => RecordingMeta;
  addChunk(chunk: Blob, elapsedMs: number): Promise<void>;
  touch(elapsedMs: number): Promise<void>;
  // Records how the recording ended, once (the first word wins), and saves it with the chunks.
  markStopped(by: 'user' | RecordingStopReason): Promise<void>;
}

export interface BeginRecordingOptions {
  onMarkStoppedError?: (error: unknown) => void;
}

export async function beginRecording(
  store: ChunkStore,
  meta: Omit<RecordingMeta, 'chunkCount' | 'elapsedMs' | 'updatedAt'>,
  options?: BeginRecordingOptions,
): Promise<RecordingWriter> {
  let current: RecordingMeta = { ...meta, chunkCount: 0, elapsedMs: 0, updatedAt: Date.now() };
  await store.put({ ...current });
  // Writes queue up behind each other: the browser may deliver a chunk while the last one is still being stored.
  let queue: Promise<void> = Promise.resolve();
  let stoppedWrite: Promise<void> | null = null;
  return {
    meta: () => ({ ...current }),
    addChunk(chunk, elapsedMs) {
      const next = queue.then(async () => {
        if (!(chunk instanceof Blob) || chunk.size === 0) return;
        await store.append(current.id, current.chunkCount, chunk);
        const safeElapsed = finiteNonNegative(elapsedMs);
        // Commit in-memory metadata only after store.put succeeds so quota/storage failures never drift chunkCount ahead of persisted metadata (#9992).
        const nextMeta: RecordingMeta = {
          ...current,
          chunkCount: current.chunkCount + 1,
          elapsedMs: Math.max(finiteNonNegative(current.elapsedMs), safeElapsed),
          updatedAt: Date.now(),
        };
        await store.put({ ...nextMeta });
        current = current.stopped !== undefined && nextMeta.stopped === undefined ? { ...nextMeta, stopped: current.stopped } : nextMeta;
      });
      queue = next.catch(() => undefined);
      return next;
    },
    touch(elapsedMs) {
      const next = queue.then(async () => {
        const safeElapsed = finiteNonNegative(elapsedMs);
        const nextMeta: RecordingMeta = {
          ...current,
          elapsedMs: Math.max(finiteNonNegative(current.elapsedMs), safeElapsed),
          updatedAt: Date.now(),
        };
        await store.put({ ...nextMeta });
        current = current.stopped !== undefined && nextMeta.stopped === undefined ? { ...nextMeta, stopped: current.stopped } : nextMeta;
      });
      queue = next.catch(() => undefined);
      return next;
    },
    markStopped(by) {
      // Set at once (the screen reads it right after), saved behind the chunks; concurrent/repeat calls share the in-flight write.
      if (stoppedWrite !== null) return stoppedWrite;
      if (current.stopped !== undefined) return Promise.resolve();
      current = { ...current, stopped: by };
      // Never rejects: the mark is already in memory, and a device too full to save it must not stop the recording from ending.
      const next = queue
        .then(() => store.put({ ...current }))
        .catch((error: unknown) => {
          try {
            options?.onMarkStoppedError?.(error);
          } catch {
            /* Best-effort telemetry must never reject markStopped or break queue. */
          }
        });
      stoppedWrite = next;
      queue = next;
      return next;
    },
  };
}

// The whole recording as one file, read back from the device, for the upload. null when nothing was saved.
export async function assembleRecording(store: ChunkStore, meta: RecordingMeta): Promise<{ file: File; lengthSeconds: number } | null> {
  if (typeof meta !== 'object' || meta === null) return null;
  const rawParts = await store.chunks(meta.id);
  if (!Array.isArray(rawParts)) return null;
  const parts = rawParts.filter((part): part is Blob => part instanceof Blob && part.size > 0);
  if (parts.length === 0) return null;
  const totalBytes = parts.reduce((sum, part) => sum + part.size, 0);
  if (totalBytes <= 0) return null;
  const type = safeRecordingMime(meta.mimeType, meta.kind);
  const rawMeetingId = typeof meta.meetingId === 'string' ? meta.meetingId : '';
  const safeMeetingId = rawMeetingId.slice(0, MAX_FILENAME_MEETING_ID_LENGTH).replace(/[^a-zA-Z0-9._-]/g, '_') || 'unknown';
  const file = new File(parts, `meeting-${safeMeetingId}.${recordingExtension(type)}`, { type });
  if (file.size <= 0) return null;
  return { file, lengthSeconds: lengthSecondsOf(meta.elapsedMs) };
}

export interface CaptureStream {
  getTracks(): Array<{ stop(): void }>;
}
export interface CaptureRecorder {
  state: string;
  stop(): void;
}
export interface CaptureDeps<S extends CaptureStream, R extends CaptureRecorder> {
  // Opens the device store: a failure here must leave no meeting behind.
  openStore(): Promise<void>;
  getStream(): Promise<S>;
  // The meeting row stores the consent; the caller reuses an already created one on a retry.
  createMeeting(): Promise<string>;
  makeRecorder(stream: S): R;
  begin(meetingId: string, recorder: R): Promise<RecordingWriter>;
  // Optional cleanup for the 0-chunk recording created by `begin` if setup aborts or throws afterward.
  abortBegin?(writer: RecordingWriter): Promise<void> | void;
  wakeLock(): Promise<{ release(): Promise<void> } | null>;
  // True once the screen has been left: nothing may keep capturing with no controls.
  unmounted(): boolean;
}
export type CaptureResult<S extends CaptureStream, R extends CaptureRecorder> =
  | { status: 'ready'; stream: S; recorder: R; writer: RecordingWriter; wakeLock: { release(): Promise<void> } | null }
  | { status: 'aborted' }
  | { status: 'failed'; reason: 'store' | 'device' | 'setup'; error?: unknown };

// The order of setup, and its cleanup: store, then devices, then the meeting, the recorder, the device copy and the wake
// lock. After every await the screen may have been left (aborted: devices released, the recorder never started); a
// failure releases whatever was taken so far. The recorder is started by the caller, only on `ready`.
export async function prepareCapture<S extends CaptureStream, R extends CaptureRecorder>(deps: CaptureDeps<S, R>): Promise<CaptureResult<S, R>> {
  try {
    await deps.openStore();
  } catch {
    return { status: 'failed', reason: 'store' };
  }
  if (deps.unmounted()) return { status: 'aborted' };
  let stream: S;
  try {
    stream = await deps.getStream();
  } catch {
    return { status: 'failed', reason: 'device' };
  }
  const stopTracks = () => {
    let tracks: Array<{ stop(): void }>;
    try {
      tracks = stream.getTracks();
    } catch {
      return;
    }
    for (const track of tracks) {
      try {
        track.stop();
      } catch {
        // Ignore individual track stop failures so every remaining track is still stopped.
      }
    }
  };
  let writer: RecordingWriter | null = null;
  let wakeLock: { release(): Promise<void> } | null = null;
  const releaseWakeLock = () => {
    const target = wakeLock;
    wakeLock = null;
    if (!target) return;
    try {
      void Promise.resolve(target.release()).catch(() => undefined);
    } catch {
      // Ignore synchronous wakeLock.release() failures during abort or setup cleanup.
    }
  };
  const cleanupBegin = async () => {
    if (!writer || !deps.abortBegin) return;
    const target = writer;
    writer = null;
    try {
      await deps.abortBegin(target);
    } catch {
      // Best-effort cleanup of an orphan 0-chunk record must never mask abort or setup failure.
    }
  };
  try {
    if (deps.unmounted()) return (stopTracks(), { status: 'aborted' });
    const meetingId = await deps.createMeeting();
    if (deps.unmounted()) return (stopTracks(), { status: 'aborted' });
    const recorder = deps.makeRecorder(stream);
    writer = await deps.begin(meetingId, recorder);
    if (deps.unmounted()) {
      stopTracks();
      await cleanupBegin();
      return { status: 'aborted' };
    }
    wakeLock = await deps.wakeLock();
    if (deps.unmounted()) {
      stopTracks();
      releaseWakeLock();
      await cleanupBegin();
      return { status: 'aborted' };
    }
    return { status: 'ready', stream, recorder, writer, wakeLock };
  } catch (error) {
    stopTracks();
    releaseWakeLock();
    await cleanupBegin();
    return { status: 'failed', reason: 'setup', error };
  }
}

// Live notes (ADR-0052 L4a): the sender, the audio-only live recorder wrapper and the stop order.
export * from './live.ts';
export * from './notice.ts';
export * from './stop-reason.ts';

// The reason code an upload of this recording carries (A1, #3159): none when the recorder stopped it, the code when it ended by itself,
// 'unknown' when nobody saw it end (a closed tab, a crash) and it is being recovered.
export function stopReasonForUpload(meta: Pick<RecordingMeta, 'stopped'>): RecordingStopReason | undefined {
  if (typeof meta !== 'object' || meta === null) return 'unknown';
  if (meta.stopped === 'user') return undefined;
  return isRecordingStopReason(meta.stopped) ? meta.stopped : 'unknown';
}
