// SPDX-License-Identifier: AGPL-3.0-only
// The in-app meeting recorder (AI Meeting Notes M7, #2581; plan section 5.5 (b), ADR-0047). Pure logic and the on-device
// store: which MediaRecorder type each browser gets, the timer that stops while paused, the consent gate, and the chunk
// store that keeps a recording on the device as it goes, so a reload or a closed tab does not lose it. The screen
// (routes/meeting-record.tsx) owns the browser APIs; nothing here calls a model, and nothing leaves the device.

import type { RecordingStopReason } from './stop-reason.ts';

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

// The type to ask MediaRecorder for, or undefined when none of the known types is supported (the browser then picks its
// own, and the recording keeps the type the recorder reports).
export function pickRecorderMime(isTypeSupported: (type: string) => boolean, kind: RecordingKind): string | undefined {
  return (kind === 'video' ? VIDEO_TYPES : AUDIO_TYPES).find((type) => isTypeSupported(type));
}

export function recordingExtension(mimeType: string): string {
  const base = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (base.endsWith('/mp4')) return 'mp4';
  if (base.endsWith('/ogg')) return 'ogg';
  return 'webm';
}

// Why a recording cannot start yet, or null. The same facts the server records on the meeting row; the screen checks them
// before it creates the meeting, and creating the meeting is what stores the consent, so no capture precedes it.
export function startBlocker(input: { title: string; consentMethod: string; consentAgreed: boolean }): 'title' | 'consentMethod' | 'consentAgreed' | null {
  if (input.title.trim().length === 0) return 'title';
  if (input.consentMethod === '') return 'consentMethod';
  if (!input.consentAgreed) return 'consentAgreed';
  return null;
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
  return {
    start(now) {
      banked = 0;
      runningSince = now;
    },
    pause(now) {
      if (runningSince === null) return;
      banked += Math.max(0, now - runningSince);
      runningSince = null;
    },
    resume(now) {
      if (runningSince === null) runningSince = now;
    },
    elapsedMs(now) {
      return banked + (runningSince === null ? 0 : Math.max(0, now - runningSince));
    },
    restore(elapsedMs) {
      banked = elapsedMs;
      runningSince = null;
    },
  };
}

export function formatClock(elapsedMs: number): string {
  const total = Math.floor(Math.max(0, elapsedMs) / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

// The upload carries a positive whole number of seconds (the server refuses 0).
export function lengthSecondsOf(elapsedMs: number): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 1;
  return Math.max(1, Math.round(elapsedMs / 1000));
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
    return entries.some((entry) => entry.name === LEGACY_RECORDINGS_DB_NAME);
  } catch {
    return true;
  }
}

async function openLegacyDb(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let settled = false;
    const open = factory.open(LEGACY_RECORDINGS_DB_NAME);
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
  let shouldDeleteLegacy = false;
  try {
    if (!legacyDb.objectStoreNames.contains('recordings') || !legacyDb.objectStoreNames.contains('chunks')) {
      shouldDeleteLegacy = true;
      return;
    }
    const readTx = legacyDb.transaction(['recordings', 'chunks'], 'readonly');
    const readDone = done(readTx);
    const recordingsReq = request(readTx.objectStore('recordings').getAll()) as Promise<RecordingMeta[]>;
    const chunksReq = request(readTx.objectStore('chunks').getAll()) as Promise<Array<{ id: string; seq: number; chunk: Blob }>>;
    const [recordings, chunks] = await Promise.all([recordingsReq, chunksReq, readDone]);

    if (recordings.length > 0) {
      const existingTx = newDb.transaction(['recordings'], 'readonly');
      const existingDone = done(existingTx);
      const existingReq = request(existingTx.objectStore('recordings').getAll()) as Promise<RecordingMeta[]>;
      const [existing] = await Promise.all([existingReq, existingDone]);
      const existingIds = new Set(existing.map((r) => r.id));
      const toCopy = recordings.filter((r) => !existingIds.has(r.id));
      if (toCopy.length > 0) {
        const copiedIds = new Set(toCopy.map((r) => r.id));
        const writeTx = newDb.transaction(['recordings', 'chunks'], 'readwrite');
        const writeDone = done(writeTx);
        for (const meta of toCopy) writeTx.objectStore('recordings').put(meta);
        for (const row of chunks) {
          if (copiedIds.has(row.id)) writeTx.objectStore('chunks').put(row);
        }
        await writeDone;
      }
    }
    shouldDeleteLegacy = true;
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
  const run = async (stores: string[], mode: IDBTransactionMode, work: (tx: IDBTransaction) => void): Promise<void> => {
    const tx = await openTx(stores, mode);
    work(tx);
    await done(tx);
  };
  return {
    put: (meta) => run(['recordings'], 'readwrite', (tx) => void tx.objectStore('recordings').put(meta)),
    append: (id, seq, chunk) => run(['chunks'], 'readwrite', (tx) => void tx.objectStore('chunks').put({ id, seq, chunk })),
    async list(scope) {
      const tx = await openTx(['recordings'], 'readonly');
      const all = (await request(tx.objectStore('recordings').getAll())) as RecordingMeta[];
      return all.filter((m) => m.scope === scope).sort((a, b) => a.startedAt - b.startedAt);
    },
    async chunks(id) {
      const tx = await openTx(['chunks'], 'readonly');
      const rows = (await request(tx.objectStore('chunks').getAll(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER])))) as Array<{ chunk: Blob }>;
      return rows.map((r) => r.chunk);
    },
    remove: (id) =>
      run(['recordings', 'chunks'], 'readwrite', (tx) => {
        tx.objectStore('recordings').delete(id);
        tx.objectStore('chunks').delete(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
      }),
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
  await store.put(current);
  // Writes queue up behind each other: the browser may deliver a chunk while the last one is still being stored.
  let queue: Promise<void> = Promise.resolve();
  let stoppedWrite: Promise<void> | null = null;
  return {
    meta: () => current,
    addChunk(chunk, elapsedMs) {
      const next = queue.then(async () => {
        if (chunk.size === 0) return;
        await store.append(current.id, current.chunkCount, chunk);
        // Commit in-memory metadata only after store.put succeeds so quota/storage failures never drift chunkCount ahead of persisted metadata (#9992).
        const nextMeta: RecordingMeta = { ...current, chunkCount: current.chunkCount + 1, elapsedMs, updatedAt: Date.now() };
        await store.put(nextMeta);
        current = current.stopped !== undefined && nextMeta.stopped === undefined ? { ...nextMeta, stopped: current.stopped } : nextMeta;
      });
      queue = next.catch(() => undefined);
      return next;
    },
    touch(elapsedMs) {
      const next = queue.then(async () => {
        const nextMeta: RecordingMeta = { ...current, elapsedMs: Math.max(current.elapsedMs, elapsedMs), updatedAt: Date.now() };
        await store.put(nextMeta);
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
        .then(() => store.put(current))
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
  const parts = await store.chunks(meta.id);
  if (parts.length === 0) return null;
  const type = meta.mimeType.split(';')[0]?.trim() || (meta.kind === 'video' ? 'video/webm' : 'audio/webm');
  const file = new File(parts, `meeting-${meta.meetingId}.${recordingExtension(meta.mimeType)}`, { type });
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
  let stream: S;
  try {
    stream = await deps.getStream();
  } catch {
    return { status: 'failed', reason: 'device' };
  }
  const stopTracks = () => {
    for (const track of stream.getTracks()) track.stop();
  };
  let writer: RecordingWriter | null = null;
  let wakeLock: { release(): Promise<void> } | null = null;
  const releaseWakeLock = () => {
    const target = wakeLock;
    wakeLock = null;
    if (!target) return;
    try {
      void target.release().catch(() => undefined);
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
  return meta.stopped === 'user' ? undefined : (meta.stopped ?? 'unknown');
}
