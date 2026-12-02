// SPDX-License-Identifier: AGPL-3.0-only
// The local copy of a recording while it is made (#5861). The pieces are never on the disk in clear: each recording gets a random 256-bit key,
// every piece is sealed with it (AES-256-GCM, bound to the recording and the piece's place), and the key itself is stored only wrapped by the OS key
// store (the same `SecretBox` that holds the session token: Electron safeStorage, DPAPI on Windows, the login keychain on macOS). When the OS cannot
// encrypt (no key store, or Linux's plain-text fallback) nothing is written: the pieces stay in memory and end with the process, as the token does.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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
const META_FILE = 'meta.json';
// The sealed number of pieces written so far, rewritten after each piece: a piece deleted from the end (or the middle) is then caught, not assembled around.
const COUNT_FILE = 'count.seal';
const COUNT_SEQ = -1;
const PIECE_FILE = /^(\d{6,})\.bin$/;

export interface SealedStoreOptions {
  memoryLimitBytes?: number;
  // Replaceable in tests.
  random?: (size: number) => Uint8Array;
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
  const memoryLimit = options.memoryLimitBytes ?? MEMORY_RECORDING_LIMIT_BYTES;
  const dirFor = (id: string) => join(baseDir, 'recordings', safeName(id));
  // The key of each recording of this process, and the recordings that live in memory only.
  const keys = new Map<string, Buffer>();
  const memory = new Map<string, { pieces: Map<number, Uint8Array>; bytes: number }>();
  // How many pieces each recording of this process has written (the sealed count file holds the same number on the disk).
  const counts = new Map<string, number>();

  async function keyOf(recordingId: string): Promise<Buffer> {
    const known = keys.get(recordingId);
    if (known) return known;
    // A recording of an earlier run (the sweep of #5860): the key is unwrapped by the OS key store, or the recording cannot be read.
    if (!box.isAvailable()) throw new Error('RECORDING_KEY_UNAVAILABLE');
    const wrapped = await readFile(join(dirFor(recordingId), KEY_FILE));
    const key = Buffer.from(box.decrypt(wrapped), 'base64');
    if (key.length !== KEY_BYTES) throw new Error('RECORDING_KEY_INVALID');
    keys.set(recordingId, key);
    return key;
  }

  async function writeFileAtomic(path: string, data: Uint8Array): Promise<void> {
    const temp = `${path}.tmp`;
    await writeFile(temp, data, { mode: 0o600 });
    await rename(temp, path);
  }

  return {
    async prepareDir(recordingId) {
      if (box.isAvailable()) {
        const key = Buffer.from(random(KEY_BYTES));
        try {
          const wrapped = box.encrypt(key.toString('base64'));
          await mkdir(dirFor(recordingId), { recursive: true, mode: 0o700 });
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
    },

    async appendChunk(recordingId, seq, bytes) {
      const held = memory.get(recordingId);
      if (held) {
        const previous = held.pieces.get(seq)?.byteLength ?? 0;
        if (held.bytes - previous + bytes.byteLength > memoryLimit) throw new Error('RECORDING_MEMORY_LIMIT');
        held.pieces.set(seq, Uint8Array.from(bytes));
        held.bytes += bytes.byteLength - previous;
        return;
      }
      const key = await keyOf(recordingId);
      const dir = dirFor(recordingId);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFileAtomic(join(dir, pieceName(seq)), sealPiece(key, recordingId, seq, bytes, random));
      // The count follows the piece: a crash in between leaves the count one behind, which assemble allows; never ahead.
      const next = Math.max(counts.get(recordingId) ?? 0, seq + 1);
      counts.set(recordingId, next);
      await writeFileAtomic(join(dir, COUNT_FILE), sealPiece(key, recordingId, COUNT_SEQ, Buffer.from(String(next), 'utf8'), random));
    },

    async assemble(recordingId) {
      const held = memory.get(recordingId);
      if (held) return Buffer.concat([...held.pieces.entries()].sort((a, b) => a[0] - b[0]).map(([, piece]) => piece));
      const dir = dirFor(recordingId);
      // Only a folder that is not there is an empty recording: a listing that failed (a lock, too many open files) is an error, never "nothing was recorded".
      const names = await readdir(dir).catch((error: unknown) => {
        if ((error as { code?: unknown } | null)?.code === 'ENOENT') return [];
        throw error;
      });
      const seqs = names.flatMap((name) => {
        const seq = pieceSeqOf(name);
        return seq === null ? [] : [seq];
      });
      const countBlob = await readFile(join(dir, COUNT_FILE)).catch((error: unknown) => {
        if ((error as { code?: unknown } | null)?.code === 'ENOENT') return null;
        throw error;
      });
      if (seqs.length === 0 && countBlob === null) return new Uint8Array(0);
      // Pieces must be 0 to N with no gap, and no fewer than the sealed count says: a piece deleted from the middle, the start or the end is an error, never a shorter recording.
      seqs.sort((a, b) => a - b);
      if (countBlob === null || seqs.some((seq, index) => seq !== index)) throw new Error('RECORDING_PIECES_MISSING');
      const key = await keyOf(recordingId);
      const counted = Number.parseInt(Buffer.from(openPiece(key, recordingId, COUNT_SEQ, countBlob)).toString('utf8'), 10);
      if (!Number.isSafeInteger(counted) || counted < 0) throw new Error('RECORDING_PIECE_INVALID');
      if (seqs.length < counted) throw new Error('RECORDING_PIECES_MISSING');
      const parts = await Promise.all(seqs.map(async (seq) => openPiece(key, recordingId, seq, await readFile(join(dir, pieceName(seq))))));
      return Buffer.concat(parts);
    },

    keepsOnDisk(recordingId) {
      return !memory.has(recordingId);
    },

    async writeMeta(recordingId, meta) {
      // A recording held in memory has no folder; one whose folder is gone is not brought back.
      if (memory.has(recordingId)) return;
      await writeFileAtomic(join(dirFor(recordingId), META_FILE), Buffer.from(JSON.stringify(meta), 'utf8'));
    },

    async list() {
      const root = join(baseDir, 'recordings');
      const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
      const out: StoredRecording[] = [];
      for (const entry of entries) {
        // A folder whose name is not one this store writes (hand-made) is not listed: remove and assemble would address another folder by its cleaned name.
        if (!entry.isDirectory() || safeName(entry.name) !== entry.name) continue;
        const dir = join(root, entry.name);
        const info = await stat(dir).catch(() => null);
        if (info === null) continue;
        let meta: RecordingMeta | null = null;
        try {
          const parsed: unknown = JSON.parse(await readFile(join(dir, META_FILE), 'utf8'));
          if (isMeta(parsed)) meta = parsed;
        } catch {
          meta = null;
        }
        let lastPieceMs: number | null = null;
        for (const name of (await readdir(dir).catch(() => [])).filter((f) => PIECE_FILE.test(f))) {
          const piece = await stat(join(dir, name)).catch(() => null);
          if (piece !== null && (lastPieceMs === null || piece.mtimeMs > lastPieceMs)) lastPieceMs = piece.mtimeMs;
        }
        out.push({ recordingId: entry.name, meta, modifiedMs: info.mtimeMs, lastPieceMs });
      }
      return out;
    },

    async remove(recordingId) {
      // A recording held in memory is wiped before it is let go.
      for (const piece of memory.get(recordingId)?.pieces.values() ?? []) piece.fill(0);
      memory.delete(recordingId);
      counts.delete(recordingId);
      keys.get(recordingId)?.fill(0);
      keys.delete(recordingId);
      await rm(dirFor(recordingId), { recursive: true, force: true });
    },
  };
}
