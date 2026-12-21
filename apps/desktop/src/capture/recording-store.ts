// SPDX-License-Identifier: AGPL-3.0-only
// The local copy of a recording while it is made (#5861). The pieces are never on the disk in clear: each recording gets a random 256-bit key,
// every piece is sealed with it (AES-256-GCM, bound to the recording and the piece's place), and the key itself is stored only wrapped by the OS key
// store (the same `SecretBox` that holds the session token: Electron safeStorage, DPAPI on Windows, the login keychain on macOS). When the OS cannot
// encrypt (no key store, or Linux's plain-text fallback) nothing is written: the pieces stay in memory and end with the process, as the token does.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { SecretBox } from '../token-store.ts';
import type { LocalRecordingStore, RecordingMeta, StoredRecording } from './live-sender.ts';

// The most a recording may hold in memory when there is no key store: about 6 hours of the 64 kbps audio the worker records. Past it the write
// fails like a full disk, and the controller stops the recording with its storage-full reason.
export const MEMORY_RECORDING_LIMIT_BYTES = 256 * 1024 * 1024;

const FORMAT = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const KEY_FILE = 'key.wrap';
// What the sweep needs to know about the recording (meeting, account, length), sealed with the recording's key like the count: a file edited by someone else does not open.
const META_FILE = 'meta.seal';
const META_SEQ = -2;
// The sealed number of pieces written so far, rewritten after each piece: a piece deleted from the end (or the middle) is then caught, not assembled around.
const COUNT_FILE = 'count.seal';
const COUNT_SEQ = -1;
const PIECE_FILE = /^(\d{6,})\.bin$/;

export interface SealedStoreOptions {
  memoryLimitBytes?: number;
  // Replaceable in tests.
  random?: (size: number) => Uint8Array;
  readFile?: (path: string) => Promise<Buffer>;
}

// The recording id and the piece number are authenticated with the bytes: a piece copied to another recording, or to another place in the same one, does not open.
const aadOf = (recordingId: string, seq: number): Buffer => Buffer.from(`ludy-desktop-recording:${recordingId}:${String(seq)}`, 'utf8');

export function sealPiece(key: Uint8Array, recordingId: string, seq: number, plain: Uint8Array, random: (size: number) => Uint8Array = randomBytes): Uint8Array {
  const iv = Buffer.from(random(IV_BYTES));
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aadOf(recordingId, seq));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([Buffer.from([FORMAT]), iv, body, cipher.getAuthTag()]);
}

export function openPiece(key: Uint8Array, recordingId: string, seq: number, sealed: Uint8Array): Uint8Array {
  const blob = Buffer.from(sealed);
  if (blob.length < 1 + IV_BYTES + TAG_BYTES || blob[0] !== FORMAT) throw new Error('RECORDING_PIECE_INVALID');
  const iv = blob.subarray(1, 1 + IV_BYTES);
  const tag = blob.subarray(blob.length - TAG_BYTES);
  const body = blob.subarray(1 + IV_BYTES, blob.length - TAG_BYTES);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aadOf(recordingId, seq));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    // A changed piece, or one of another recording or place, or another key: one fixed error, never the library's words.
    throw new Error('RECORDING_PIECE_INVALID');
  }
}

const safeName = (recordingId: string): string => recordingId.replace(/[^A-Za-z0-9_-]/g, '_');

function isMeta(value: unknown): value is RecordingMeta {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  const text = (x: unknown): x is string => typeof x === 'string' && x.length > 0;
  const orNull = (x: unknown): boolean => x === null || text(x);
  return (
    v.v === 1 &&
    text(v.meetingId) &&
    text(v.ludyUrl) &&
    (v.ludyApiUrl === undefined || text(v.ludyApiUrl)) &&
    orNull(v.orgId) &&
    orNull(v.userId) &&
    typeof v.startedAtMs === 'number' &&
    Number.isFinite(v.startedAtMs) &&
    text(v.mimeType) &&
    (v.uploads === 'presigned' || v.uploads === 'direct') &&
    (v.state === 'recording' || v.state === 'pending') &&
    (v.lengthSeconds === null || (typeof v.lengthSeconds === 'number' && Number.isFinite(v.lengthSeconds))) &&
    orNull(v.stopReason)
  );
}

const pieceName = (seq: number): string => `${String(seq).padStart(6, '0')}.bin`;

// The place of a piece file, or null when the name is not exactly the one a piece of that place is written under: a copy named another way ('0000007.bin') never joins the recording.
function pieceSeqOf(name: string): number | null {
  const match = PIECE_FILE.exec(name);
  if (!match) return null;
  const seq = Number.parseInt(match[1] ?? '', 10);
  return Number.isSafeInteger(seq) && pieceName(seq) === name ? seq : null;
}

export function createSealedRecordingStore(baseDir: string, box: SecretBox, options: SealedStoreOptions = {}): LocalRecordingStore {
  const random = options.random ?? randomBytes;
  const read = options.readFile ?? ((path: string): Promise<Buffer> => readFile(path));
  const memoryLimit = options.memoryLimitBytes ?? MEMORY_RECORDING_LIMIT_BYTES;
  const dirFor = (id: string) => join(baseDir, 'recordings', safeName(id));
  // The key of each recording of this process, and the recordings that live in memory only.
  const keys = new Map<string, Buffer>();
  const memory = new Map<string, { pieces: Map<number, Uint8Array>; bytes: number }>();
  // How many pieces each recording of this process has written (the sealed count file holds the same number on the disk).
  const counts = new Map<string, number>();
  // Serializes per-recording mutations so overlapping appendChunk/writeMeta/remove calls never race on count.seal or temp files.
  const writeQueues = new Map<string, Promise<void>>();

  function enqueueWrite<T>(recordingId: string, task: () => Promise<T>): Promise<T> {
    const previous = writeQueues.get(recordingId) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    writeQueues.set(recordingId, tail);
    return run.finally(() => {
      if (writeQueues.get(recordingId) === tail) writeQueues.delete(recordingId);
    });
  }

  async function unwrapKey(recordingId: string): Promise<Buffer> {
    // A recording of an earlier run (the sweep of #5860): the key is unwrapped by the OS key store, or the recording cannot be read.
    if (!box.isAvailable()) throw new Error('RECORDING_KEY_UNAVAILABLE');
    const wrapped = await read(join(dirFor(recordingId), KEY_FILE));
    // The OS key store throwing (a keyring still locked at login, a keychain prompt that was denied) is "not now", never "this key is bad": it is told apart from a key of the wrong length.
    let unwrapped: string;
    try {
      unwrapped = box.decrypt(wrapped);
    } catch {
      throw new Error('RECORDING_KEY_UNAVAILABLE');
    }
    const key = Buffer.from(unwrapped, 'base64');
    if (key.length !== KEY_BYTES) {
      key.fill(0);
      throw new Error('RECORDING_KEY_INVALID');
    }
    return key;
  }

  async function keyOf(recordingId: string): Promise<Buffer> {
    const known = keys.get(recordingId);
    if (known) return known;
    const key = await unwrapKey(recordingId);
    keys.set(recordingId, key);
    return key;
  }

  // Reuses the active in-process key when present; otherwise unwraps transiently and zeroes it once done so failed sweeps never pin keys in memory.
  async function withRecordingKey<T>(recordingId: string, fn: (key: Buffer) => Promise<T>): Promise<T> {
    const cached = keys.get(recordingId);
    if (cached) return fn(cached);
    const transientKey = await unwrapKey(recordingId);
    try {
      return await fn(transientKey);
    } finally {
      transientKey.fill(0);
    }
  }

  // The folder entry is on the disk too (POSIX: fsync of the directory); Windows has no such call and ignores it.
  async function syncDir(path: string): Promise<void> {
    if (process.platform === 'win32') return;
    try {
      const handle = await open(path, 'r');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch {
      // A file system that cannot sync a directory is not a reason to lose the recording.
    }
  }

  // The bytes are on the disk (fsync) before the name is: a power loss leaves the old file or the whole new one, never a torn piece under the final name.
  async function writeFileAtomic(path: string, data: Uint8Array): Promise<void> {
    const temp = `${path}.${randomBytes(8).toString('hex')}.tmp`;
    let created = false;
    try {
      const handle = await open(temp, 'wx', 0o600);
      created = true;
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, path);
      await syncDir(dirname(path));
    } catch (error) {
      if (created) await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

  // The meta of a folder: 'absent' only when the file is not there (ENOENT); 'unavailable' when it cannot be read now (a lock, too many open files, no permission) or the OS key store cannot
  // open the key now: the folder is kept and asked again later; 'invalid' when it does not open (changed, of another recording, another key) or is not a meta: the recording is not vouched for.
  async function readMetaOf(recordingId: string, dir: string): Promise<{ status: StoredRecording['metaStatus']; meta: RecordingMeta | null }> {
    let blob: Buffer;
    try {
      blob = await read(join(dir, META_FILE));
    } catch (error) {
      return { status: codeOf(error) === 'ENOENT' ? 'absent' : 'unavailable', meta: null };
    }
    const cached = keys.get(recordingId);
    let transientKey: Buffer | null = null;
    let key: Buffer;
    if (cached) {
      key = cached;
    } else {
      try {
        transientKey = await unwrapKey(recordingId);
        key = transientKey;
      } catch (error) {
        const unavailable = (error instanceof Error && error.message === 'RECORDING_KEY_UNAVAILABLE') || (codeOf(error) !== undefined && codeOf(error) !== 'ENOENT');
        return { status: unavailable ? 'unavailable' : 'invalid', meta: null };
      }
    }
    try {
      const parsed: unknown = JSON.parse(Buffer.from(openPiece(key, recordingId, META_SEQ, blob)).toString('utf8'));
      return isMeta(parsed) ? { status: 'ok', meta: parsed } : { status: 'invalid', meta: null };
    } catch {
      return { status: 'invalid', meta: null };
    } finally {
      transientKey?.fill(0);
    }
  }

  return {
    async prepareDir(recordingId) {
      return enqueueWrite(recordingId, async () => {
        if (box.isAvailable()) {
          const key = Buffer.from(random(KEY_BYTES));
          try {
            const wrapped = box.encrypt(key.toString('base64'));
            await mkdir(dirFor(recordingId), { recursive: true, mode: 0o700 });
            await syncDir(join(baseDir, 'recordings'));
            await writeFileAtomic(join(dirFor(recordingId), KEY_FILE), wrapped);
            keys.set(recordingId, key);
            return;
          } catch {
            // The key store failed to wrap the key: nothing of this recording goes to the disk.
            key.fill(0);
            await rm(dirFor(recordingId), { recursive: true, force: true }).catch(() => undefined);
          }
        }
        memory.set(recordingId, { pieces: new Map(), bytes: 0 });
      });
    },

    async appendChunk(recordingId, seq, bytes) {
      const payload = Uint8Array.from(bytes);
      return enqueueWrite(recordingId, async () => {
        let keepPayload = false;
        try {
          const held = memory.get(recordingId);
          if (held) {
            const existing = held.pieces.get(seq);
            const previous = existing?.byteLength ?? 0;
            if (held.bytes - previous + payload.byteLength > memoryLimit) throw new Error('RECORDING_MEMORY_LIMIT');
            existing?.fill(0);
            held.pieces.set(seq, payload);
            held.bytes += payload.byteLength - previous;
            keepPayload = true;
            return;
          }
          const key = await keyOf(recordingId);
          const dir = dirFor(recordingId);
          await mkdir(dir, { recursive: true, mode: 0o700 });
          await writeFileAtomic(join(dir, pieceName(seq)), sealPiece(key, recordingId, seq, payload, random));
          // The count follows the piece: a crash in between leaves the count one behind, which assemble allows; never ahead.
          const next = Math.max(counts.get(recordingId) ?? 0, seq + 1);
          await writeFileAtomic(join(dir, COUNT_FILE), sealPiece(key, recordingId, COUNT_SEQ, Buffer.from(String(next), 'utf8'), random));
          counts.set(recordingId, next);
        } finally {
          if (!keepPayload) payload.fill(0);
        }
      });
    },

    async assemble(recordingId) {
      return enqueueWrite(recordingId, async () => {
        const held = memory.get(recordingId);
        if (held) return Buffer.concat([...held.pieces.entries()].sort((a, b) => a[0] - b[0]).map(([, piece]) => piece));
        const dir = dirFor(recordingId);
        // Only a folder that is not there is an empty recording: a listing that failed (a lock, too many open files) is an error, never "nothing was recorded".
        const names = await readdir(dir).catch((error: unknown) => {
          if (codeOf(error) === 'ENOENT') return [];
          throw error;
        });
        const seqs = names.flatMap((name) => {
          const seq = pieceSeqOf(name);
          return seq === null ? [] : [seq];
        });
        const countBlob = await read(join(dir, COUNT_FILE)).catch((error: unknown) => {
          if (codeOf(error) === 'ENOENT') return null;
          throw error;
        });
        if (seqs.length === 0 && countBlob === null) return new Uint8Array(0);
        // Pieces must be 0 to N with no gap, and no fewer than the sealed count says: a piece deleted from the middle, the start or the end is an error, never a shorter recording.
        seqs.sort((a, b) => a - b);
        if (countBlob === null || seqs.some((seq, index) => seq !== index)) throw new Error('RECORDING_PIECES_MISSING');
        return withRecordingKey(recordingId, async (key) => {
          const counted = Number.parseInt(Buffer.from(openPiece(key, recordingId, COUNT_SEQ, countBlob)).toString('utf8'), 10);
          if (!Number.isSafeInteger(counted) || counted < 0) throw new Error('RECORDING_PIECE_INVALID');
          if (seqs.length < counted) throw new Error('RECORDING_PIECES_MISSING');
          // Read and decrypt sequentially so long recordings keep at most one piece FD open and avoid EMFILE/RAM spikes.
          const parts: Uint8Array[] = [];
          let out: Buffer | null = null;
          try {
            for (const seq of seqs) {
              const sealed = await read(join(dir, pieceName(seq)));
              parts.push(openPiece(key, recordingId, seq, sealed));
            }
            out = Buffer.concat(parts);
            return out;
          } finally {
            for (const part of parts) {
              if (part !== out) part.fill(0);
            }
          }
        });
      });
    },

    keepsOnDisk(recordingId) {
      return !memory.has(recordingId);
    },

    async writeMeta(recordingId, meta) {
      // A recording held in memory has no folder; one whose folder is gone is not brought back.
      const serialized = JSON.stringify(meta);
      return enqueueWrite(recordingId, async () => {
        if (memory.has(recordingId)) return;
        await withRecordingKey(recordingId, async (key) => {
          await writeFileAtomic(join(dirFor(recordingId), META_FILE), sealPiece(key, recordingId, META_SEQ, Buffer.from(serialized, 'utf8'), random));
        });
      });
    },

    async list() {
      const root = join(baseDir, 'recordings');
      // No folder yet is no recordings; a listing that failed is an error, not "none".
      const entries = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
        if (codeOf(error) === 'ENOENT') return [];
        throw error;
      });
      const out: StoredRecording[] = [];
      for (const entry of entries) {
        // A folder whose name is not one this store writes (hand-made) is not listed: remove and assemble would address another folder by its cleaned name.
        if (!entry.isDirectory() || safeName(entry.name) !== entry.name) continue;
        const dir = join(root, entry.name);
        const info = await stat(dir).catch(() => null);
        if (info === null) continue;
        const { status: metaStatus, meta } = await readMetaOf(entry.name, dir);
        let lastPieceMs: number | null = null;
        for (const name of (await readdir(dir).catch(() => [])).filter((f) => PIECE_FILE.test(f))) {
          const piece = await stat(join(dir, name)).catch(() => null);
          if (piece !== null && (lastPieceMs === null || piece.mtimeMs > lastPieceMs)) lastPieceMs = piece.mtimeMs;
        }
        out.push({ recordingId: entry.name, meta, metaStatus, modifiedMs: info.mtimeMs, lastPieceMs });
      }
      return out;
    },

    async remove(recordingId) {
      return enqueueWrite(recordingId, async () => {
        // A recording held in memory is wiped before it is let go.
        for (const piece of memory.get(recordingId)?.pieces.values() ?? []) piece.fill(0);
        memory.delete(recordingId);
        counts.delete(recordingId);
        keys.get(recordingId)?.fill(0);
        keys.delete(recordingId);
        await rm(dirFor(recordingId), { recursive: true, force: true });
      });
    },
  };
}
