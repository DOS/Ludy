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
const PIECE_FILE = /^\d{6,}\.bin$/;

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

export function createSealedRecordingStore(baseDir: string, box: SecretBox, options: SealedStoreOptions = {}): LocalRecordingStore {
  const random = options.random ?? randomBytes;
  const memoryLimit = options.memoryLimitBytes ?? MEMORY_RECORDING_LIMIT_BYTES;
  const dirFor = (id: string) => join(baseDir, 'recordings', safeName(id));
  // The key of each recording of this process, and the recordings that live in memory only.
  const keys = new Map<string, Buffer>();
  const memory = new Map<string, { pieces: Map<number, Uint8Array>; bytes: number }>();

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
      await writeFileAtomic(join(dir, `${String(seq).padStart(6, '0')}.bin`), sealPiece(key, recordingId, seq, bytes, random));
    },

    async assemble(recordingId) {
      const held = memory.get(recordingId);
      if (held) return Buffer.concat([...held.pieces.entries()].sort((a, b) => a[0] - b[0]).map(([, piece]) => piece));
      const dir = dirFor(recordingId);
      const files = (await readdir(dir).catch(() => [])).filter((f) => PIECE_FILE.test(f)).sort();
      if (files.length === 0) return new Uint8Array(0);
      const key = await keyOf(recordingId);
      const parts = await Promise.all(
        files.map(async (name) => openPiece(key, recordingId, Number.parseInt(name.slice(0, -'.bin'.length), 10), await readFile(join(dir, name)))),
      );
      return Buffer.concat(parts);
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
        if (!entry.isDirectory()) continue;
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
      memory.delete(recordingId);
      keys.get(recordingId)?.fill(0);
      keys.delete(recordingId);
      await rm(dirFor(recordingId), { recursive: true, force: true });
    },
  };
}
