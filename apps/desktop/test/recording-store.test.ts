// SPDX-License-Identifier: AGPL-3.0-only
// The sealed local recording store (#5861): pieces are never on the disk in clear, the key lives only wrapped by the OS key store, a piece does not open
// elsewhere, and with no key store nothing is written.
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDiskRecordingStore } from '../src/capture/live-sender.ts';
import { MEMORY_RECORDING_LIMIT_BYTES, openPiece, sealPiece } from '../src/capture/recording-store.ts';
import type { SecretBox } from '../src/token-store.ts';
import { testBox } from './support/recording-box.ts';

const PLAIN = Buffer.from('RIFF-a-recognizable-piece-of-a-meeting: "we will pay the supplier on Friday"');

async function withRoot<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'ludy-seal-'));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const filesOf = async (dir: string): Promise<string[]> => (await readdir(dir)).sort();

describe('sealed recording store', () => {
  it('writes no byte of a piece in clear and no raw key, and assembles the pieces in order', async () => {
    await withRoot(async (root) => {
      const store = createDiskRecordingStore(root, testBox());
      await store.prepareDir('rec-1');
      await store.appendChunk('rec-1', 1, Buffer.from('second'));
      await store.appendChunk('rec-1', 0, PLAIN);
      const dir = join(root, 'recordings', 'rec-1');
      expect(await filesOf(dir)).toEqual(['000000.bin', '000001.bin', 'count.seal', 'key.wrap']);
      for (const name of await filesOf(dir)) {
        const bytes = await readFile(join(dir, name));
        expect(bytes.includes(PLAIN), name).toBe(false);
        expect(bytes.includes(Buffer.from('second')), name).toBe(false);
      }
      expect(Buffer.from(await store.assemble('rec-1')).equals(Buffer.concat([PLAIN, Buffer.from('second')]))).toBe(true);
    });
  });

  it('a new process opens a recording of an earlier run through the OS key store, and not without it', async () => {
    await withRoot(async (root) => {
      const first = createDiskRecordingStore(root, testBox());
      await first.prepareDir('rec-2');
      await first.appendChunk('rec-2', 0, PLAIN);
      const second = createDiskRecordingStore(root, testBox());
      expect(Buffer.from(await second.assemble('rec-2')).equals(PLAIN)).toBe(true);
      // The key store is gone (another user, another machine): the key cannot be unwrapped, so nothing opens.
      const without = createDiskRecordingStore(root, testBox(false));
      await expect(without.assemble('rec-2')).rejects.toThrow('RECORDING_KEY_UNAVAILABLE');
      // A key store of another user cannot unwrap it either.
      const other: SecretBox = { isAvailable: () => true, encrypt: (plain) => Buffer.from(plain), decrypt: () => 'not a key' };
      await expect(createDiskRecordingStore(root, other).assemble('rec-2')).rejects.toThrow('RECORDING_KEY_INVALID');
    });
  });

  it('refuses a piece that was changed, or moved to another recording or another place', async () => {
    await withRoot(async (root) => {
      const store = createDiskRecordingStore(root, testBox());
      await store.prepareDir('rec-a');
      await store.prepareDir('rec-b');
      await store.appendChunk('rec-a', 0, PLAIN);
      await store.appendChunk('rec-b', 0, Buffer.from('other recording'));
      const pieceA = join(root, 'recordings', 'rec-a', '000000.bin');
      const pieceB = join(root, 'recordings', 'rec-b', '000000.bin');

      // The same piece in a different recording.
      const original = await readFile(pieceB);
      await writeFile(pieceB, await readFile(pieceA));
      await expect(store.assemble('rec-b')).rejects.toThrow();
      await writeFile(pieceB, original);
      expect(Buffer.from(await store.assemble('rec-b')).toString('utf8')).toBe('other recording');

      // The same piece at another place of the same recording.
      await writeFile(join(root, 'recordings', 'rec-a', '000005.bin'), await readFile(pieceA));
      await expect(store.assemble('rec-a')).rejects.toThrow();
      await rm(join(root, 'recordings', 'rec-a', '000005.bin'));

      // One flipped byte.
      const flipped = await readFile(pieceA);
      flipped[flipped.length - 20] = (flipped[flipped.length - 20] ?? 0) ^ 0xff;
      await writeFile(pieceA, flipped);
      await expect(store.assemble('rec-a')).rejects.toThrow();
    });
  });

  it('with no key store nothing reaches the disk, the pieces are held in memory, and remove forgets them', async () => {
    await withRoot(async (root) => {
      const store = createDiskRecordingStore(root, testBox(false));
      await store.prepareDir('rec-3');
      await store.appendChunk('rec-3', 1, Buffer.from('b'));
      await store.appendChunk('rec-3', 0, Buffer.from('a'));
      expect(await readdir(root)).toEqual([]);
      expect(Buffer.from(await store.assemble('rec-3')).toString('utf8')).toBe('ab');
      await store.remove('rec-3');
      expect((await store.assemble('rec-3')).byteLength).toBe(0);
    });
  });

  it('with no key store a recording past the memory limit fails the write like a full disk', async () => {
    await withRoot(async (root) => {
      const store = createDiskRecordingStore(root, testBox(false), { memoryLimitBytes: 10 });
      await store.prepareDir('rec-4');
      await store.appendChunk('rec-4', 0, Buffer.alloc(6));
      await expect(store.appendChunk('rec-4', 1, Buffer.alloc(6))).rejects.toThrow('RECORDING_MEMORY_LIMIT');
      // Writing the same piece again replaces it, so it is not counted twice.
      await store.appendChunk('rec-4', 0, Buffer.alloc(8));
      expect(MEMORY_RECORDING_LIMIT_BYTES).toBeGreaterThan(10);
    });
  });

  it('a key store that fails to wrap the key leaves nothing on the disk and the recording goes on in memory', async () => {
    await withRoot(async (root) => {
      const failing: SecretBox = {
        isAvailable: () => true,
        encrypt: () => {
          throw new Error('wrap failed');
        },
        decrypt: () => '',
      };
      const store = createDiskRecordingStore(root, failing);
      await store.prepareDir('rec-5');
      await store.appendChunk('rec-5', 0, PLAIN);
      expect(await readdir(join(root, 'recordings')).catch(() => [])).toEqual([]);
      expect(Buffer.from(await store.assemble('rec-5')).equals(PLAIN)).toBe(true);
    });
  });

  it('removes the folder and the key of a recording', async () => {
    await withRoot(async (root) => {
      const store = createDiskRecordingStore(root, testBox());
      await store.prepareDir('rec-6');
      await store.appendChunk('rec-6', 0, PLAIN);
      await store.remove('rec-6');
      expect(await readdir(join(root, 'recordings'))).toEqual([]);
      expect((await store.assemble('rec-6')).byteLength).toBe(0);
    });
  });

  it('seals and opens a piece with its own key only, with a different iv every time', () => {
    const key = randomBytes(32);
    const first = sealPiece(key, 'rec', 0, PLAIN);
    const second = sealPiece(key, 'rec', 0, PLAIN);
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(false);
    expect(Buffer.from(openPiece(key, 'rec', 0, first)).equals(PLAIN)).toBe(true);
    expect(() => openPiece(randomBytes(32), 'rec', 0, first)).toThrow();
    expect(() => openPiece(key, 'rec', 1, first)).toThrow();
    expect(() => openPiece(key, 'other', 0, first)).toThrow();
    expect(() => openPiece(key, 'rec', 0, first.subarray(0, 10))).toThrow('RECORDING_PIECE_INVALID');
  });
  it('lists the recordings on the disk with their meta and the time of the last piece, and none held in memory (#5860)', async () => {
    await withRoot(async (root) => {
      const store = createDiskRecordingStore(root, testBox());
      const meta = {
        v: 1 as const,
        meetingId: 'mtg-1',
        ludyUrl: 'https://ludy.example.vn',
        orgId: 'org-1',
        userId: null,
        startedAtMs: 1_800_000_000_000,
        mimeType: 'audio/webm',
        uploads: 'direct' as const,
        state: 'pending' as const,
        lengthSeconds: 90,
        stopReason: 'mic_lost',
      };
      await store.prepareDir('rec-meta');
      await store.appendChunk('rec-meta', 0, PLAIN);
      await store.writeMeta('rec-meta', meta);
      await store.prepareDir('rec-nometa');
      await store.appendChunk('rec-nometa', 0, PLAIN);
      // A plain meta.json (nothing of this store writes one) is not a meta.
      await writeFile(join(root, 'recordings', 'rec-nometa', 'meta.json'), '{"v":1,"meetingId":7}');
      const listed = (await store.list()).sort((a, b) => a.recordingId.localeCompare(b.recordingId));
      expect(listed.map((r) => r.recordingId)).toEqual(['rec-meta', 'rec-nometa']);
      expect(listed[0]?.metaStatus).toBe('ok');
      expect(listed[0]?.meta).toEqual(meta);
      expect(listed[0]?.lastPieceMs).toBeGreaterThan(0);
      // No sealed meta: the recording never reached the server.
      expect(listed[1]).toMatchObject({ metaStatus: 'absent', meta: null });
      // The meta is sealed: its file holds none of its words.
      const sealed = await readFile(join(root, 'recordings', 'rec-meta', 'meta.seal'));
      expect(sealed.includes(Buffer.from('mtg-1'))).toBe(false);
      expect(sealed.includes(Buffer.from('org-1'))).toBe(false);

      const memory = createDiskRecordingStore(root, testBox(false));
      await memory.prepareDir('rec-mem');
      await memory.appendChunk('rec-mem', 0, PLAIN);
      await memory.writeMeta('rec-mem', meta);
      expect((await memory.list()).map((r) => r.recordingId).sort()).toEqual(['rec-meta', 'rec-nometa']);
      expect(await readdir(join(root, 'recordings'))).not.toContain('rec-mem');
    });
  });

  it('a piece that does not open fails with one fixed error, never the library text (#5860)', async () => {
    await withRoot(async (root) => {
      const store = createDiskRecordingStore(root, testBox());
      await store.prepareDir('rec-x');
      await store.appendChunk('rec-x', 0, PLAIN);
      const file = join(root, 'recordings', 'rec-x', '000000.bin');
      const bytes = await readFile(file);
      bytes[bytes.length - 3] = (bytes[bytes.length - 3] ?? 0) ^ 0x55;
      await writeFile(file, bytes);
      await expect(store.assemble('rec-x')).rejects.toThrow('RECORDING_PIECE_INVALID');
    });
  });

  it('takes a piece only under the exact name of its place: a copy under another name never joins or reorders the recording (#5862)', async () => {
    await withRoot(async (root) => {
      const store = createDiskRecordingStore(root, testBox());
      await store.prepareDir('rec-n');
      await store.appendChunk('rec-n', 0, Buffer.from('first'));
      await store.appendChunk('rec-n', 1, Buffer.from('second'));
      const dir = join(root, 'recordings', 'rec-n');
      const expected = Buffer.concat([Buffer.from('first'), Buffer.from('second')]);
      // The same sealed bytes under names that would duplicate or reorder: seven digits, a suffix, a prefix, a different case of nothing.
      await copyFile(join(dir, '000000.bin'), join(dir, '0000000.bin'));
      await copyFile(join(dir, '000001.bin'), join(dir, '000001.bin.tmp'));
      await copyFile(join(dir, '000000.bin'), join(dir, 'x000000.bin'));
      await copyFile(join(dir, '000001.bin'), join(dir, '0000001.bin'));
      expect(Buffer.from(await store.assemble('rec-n')).equals(expected)).toBe(true);
    });
  });

  it('refuses a recording with a piece deleted from the start, the middle or the end, or all of them, or with the count gone (#5862)', async () => {
    await withRoot(async (root) => {
      const make = async (id: string) => {
        const store = createDiskRecordingStore(root, testBox());
        await store.prepareDir(id);
        for (const seq of [0, 1, 2]) await store.appendChunk(id, seq, Buffer.from(`piece-${String(seq)}`));
        return { store, dir: join(root, 'recordings', id) };
      };
      const whole = await make('rec-whole');
      expect(Buffer.from(await whole.store.assemble('rec-whole')).toString('utf8')).toBe('piece-0piece-1piece-2');
      for (const [name, files] of [
        ['the start', ['000000.bin']],
        ['the middle', ['000001.bin']],
        ['the end', ['000002.bin']],
        ['the end and the middle', ['000001.bin', '000002.bin']],
        ['every piece', ['000000.bin', '000001.bin', '000002.bin']],
      ] as const) {
        const { store, dir } = await make(`rec-${name.replaceAll(' ', '-')}`);
        for (const file of files) await rm(join(dir, file));
        await expect(store.assemble(`rec-${name.replaceAll(' ', '-')}`), name).rejects.toThrow('RECORDING_PIECES_MISSING');
      }
      // The sealed count is part of the recording: without it the pieces cannot be vouched for.
      const noCount = await make('rec-nocount');
      await rm(join(noCount.dir, 'count.seal'));
      await expect(noCount.store.assemble('rec-nocount')).rejects.toThrow('RECORDING_PIECES_MISSING');
    });
  });

  it('allows the count to be one behind the pieces (a crash between the piece and its count) and pieces written out of order (#5862)', async () => {
    await withRoot(async (root) => {
      const store = createDiskRecordingStore(root, testBox());
      await store.prepareDir('rec-lag');
      await store.appendChunk('rec-lag', 0, Buffer.from('a'));
      const dir = join(root, 'recordings', 'rec-lag');
      const oldCount = await readFile(join(dir, 'count.seal'));
      await store.appendChunk('rec-lag', 1, Buffer.from('b'));
      await writeFile(join(dir, 'count.seal'), oldCount);
      expect(Buffer.from(await store.assemble('rec-lag')).toString('utf8')).toBe('ab');

      await store.prepareDir('rec-order');
      await store.appendChunk('rec-order', 1, Buffer.from('b'));
      await store.appendChunk('rec-order', 0, Buffer.from('a'));
      expect(Buffer.from(await store.assemble('rec-order')).toString('utf8')).toBe('ab');
    });
  });

  it('a recording with no piece and no count is empty, and a count that is not sealed by this recording is refused (#5862)', async () => {
    await withRoot(async (root) => {
      const store = createDiskRecordingStore(root, testBox());
      await store.prepareDir('rec-none');
      expect((await store.assemble('rec-none')).byteLength).toBe(0);
      await store.prepareDir('rec-a');
      await store.prepareDir('rec-b');
      await store.appendChunk('rec-a', 0, Buffer.from('a'));
      await store.appendChunk('rec-b', 0, Buffer.from('b'));
      await copyFile(join(root, 'recordings', 'rec-a', 'count.seal'), join(root, 'recordings', 'rec-b', 'count.seal'));
      await expect(store.assemble('rec-b')).rejects.toThrow('RECORDING_PIECE_INVALID');
    });
  });
  it('does not list a folder whose name is not one this store writes, and says whether a recording is on the disk (#5860)', async () => {
    await withRoot(async (root) => {
      const store = createDiskRecordingStore(root, testBox());
      await store.prepareDir('rec-ok');
      await mkdir(join(root, 'recordings', 'foo.bar'), { recursive: true });
      expect((await store.list()).map((r) => r.recordingId)).toEqual(['rec-ok']);
      expect(store.keepsOnDisk('rec-ok')).toBe(true);
      const memory = createDiskRecordingStore(root, testBox(false));
      await memory.prepareDir('rec-mem');
      expect(memory.keepsOnDisk('rec-mem')).toBe(false);
      await memory.appendChunk('rec-mem', 0, PLAIN);
      await memory.remove('rec-mem');
      expect((await memory.assemble('rec-mem')).byteLength).toBe(0);
    });
  });
  const metaOf = () => ({
    v: 1 as const,
    meetingId: 'mtg-1',
    ludyUrl: 'https://ludy.example.vn',
    orgId: 'org-1',
    userId: 'user-1',
    startedAtMs: 1_800_000_000_000,
    mimeType: 'audio/webm',
    uploads: 'direct' as const,
    state: 'pending' as const,
    lengthSeconds: 90,
    stopReason: null,
  });

  it('a meta that was changed, or taken from another recording, does not open: the recording is not vouched for (#5863)', async () => {
    await withRoot(async (root) => {
      const store = createDiskRecordingStore(root, testBox());
      for (const id of ['rec-a', 'rec-b', 'rec-c']) {
        await store.prepareDir(id);
        await store.appendChunk(id, 0, PLAIN);
        await store.writeMeta(id, metaOf());
      }
      const fileOf = (id: string) => join(root, 'recordings', id, 'meta.seal');
      // One byte of the sealed meta changed (someone edited the account or the meeting).
      const flipped = await readFile(fileOf('rec-a'));
      flipped[flipped.length - 20] = (flipped[flipped.length - 20] ?? 0) ^ 0xff;
      await writeFile(fileOf('rec-a'), flipped);
      // The sealed meta of another recording put in its place (bound to the recording id and its key).
      await copyFile(fileOf('rec-c'), fileOf('rec-b'));
      const byId = new Map((await store.list()).map((r) => [r.recordingId, r]));
      expect(byId.get('rec-a')).toMatchObject({ metaStatus: 'invalid', meta: null });
      // rec-b now holds rec-c's file, sealed for rec-c's id and key: it does not open there.
      expect(byId.get('rec-b')).toMatchObject({ metaStatus: 'invalid', meta: null });
      expect(byId.get('rec-c')).toMatchObject({ metaStatus: 'ok' });
    });
  });

  it('only a missing meta is absent: a read that fails, or a key store that cannot open the key now, is unavailable (#5863)', async () => {
    await withRoot(async (root) => {
      const store = createDiskRecordingStore(root, testBox());
      await store.prepareDir('rec-locked');
      await store.appendChunk('rec-locked', 0, PLAIN);
      await store.writeMeta('rec-locked', metaOf());
      await store.prepareDir('rec-key');
      await store.appendChunk('rec-key', 0, PLAIN);
      await store.writeMeta('rec-key', metaOf());
      await store.prepareDir('rec-gone');
      // A lock or a permission error is a read that fails with a code other than ENOENT: here a directory stands where the file is (EISDIR).
      await rm(join(root, 'recordings', 'rec-locked', 'meta.seal'));
      await mkdir(join(root, 'recordings', 'rec-locked', 'meta.seal'));
      const listed = new Map((await store.list()).map((r) => [r.recordingId, r]));
      expect(listed.get('rec-locked')).toMatchObject({ metaStatus: 'unavailable', meta: null });
      expect(listed.get('rec-gone')).toMatchObject({ metaStatus: 'absent', meta: null });
      // The OS key store cannot open the key now (a new process, no key store): the meta cannot be read, so it is kept, not dropped.
      const later = createDiskRecordingStore(root, testBox(false));
      const withoutKeys = new Map((await later.list()).map((r) => [r.recordingId, r]));
      expect(withoutKeys.get('rec-key')).toMatchObject({ metaStatus: 'unavailable', meta: null });
    });
  });

  it('does not list a symlink in the recordings folder, so nothing outside it is read or removed (#5863)', async () => {
    await withRoot(async (root) => {
      const outside = join(root, 'outside');
      await mkdir(outside, { recursive: true });
      await writeFile(join(outside, 'precious.txt'), 'not a recording');
      const store = createDiskRecordingStore(root, testBox());
      await store.prepareDir('rec-real');
      await symlink(outside, join(root, 'recordings', 'rec-link'), process.platform === 'win32' ? 'junction' : 'dir');
      expect((await store.list()).map((r) => r.recordingId)).toEqual(['rec-real']);
      expect(await readFile(join(outside, 'precious.txt'), 'utf8')).toBe('not a recording');
    });
  });

  it('a key store that throws when it unwraps the key is "not now": the recording is not read and not called bad (#5863)', async () => {
    await withRoot(async (root) => {
      const first = createDiskRecordingStore(root, testBox());
      await first.prepareDir('rec-locked-ring');
      await first.appendChunk('rec-locked-ring', 0, PLAIN);
      const throwing: SecretBox = {
        isAvailable: () => true,
        encrypt: (plain) => Buffer.from(plain),
        decrypt: () => {
          throw new Error('keyring is locked');
        },
      };
      const later = createDiskRecordingStore(root, throwing);
      await expect(later.assemble('rec-locked-ring')).rejects.toThrow('RECORDING_KEY_UNAVAILABLE');
      // The library's words never reach a caller.
      await expect(later.assemble('rec-locked-ring')).rejects.not.toThrow('keyring');
      // A key that unwraps to the wrong length is bad: that one is told apart.
      const wrong: SecretBox = { isAvailable: () => true, encrypt: (plain) => Buffer.from(plain), decrypt: () => 'AAAA' };
      await expect(createDiskRecordingStore(root, wrong).assemble('rec-locked-ring')).rejects.toThrow('RECORDING_KEY_INVALID');
    });
  });

  it('does not cache unwrapped keys during list() and unlinks .tmp files if writeFileAtomic fails', async () => {
    await withRoot(async (root) => {
      const seed = createDiskRecordingStore(root, testBox());
      await seed.prepareDir('rec-nocache');
      await seed.appendChunk('rec-nocache', 0, PLAIN);
      await seed.writeMeta('rec-nocache', metaOf());

      let available = true;
      const baseBox = testBox(true);
      const toggleBox: SecretBox = {
        isAvailable: () => available,
        encrypt: (plain) => baseBox.encrypt(plain),
        decrypt: (blob) => baseBox.decrypt(blob),
      };
      const store = createDiskRecordingStore(root, toggleBox);

      // Listing opens meta transiently without populating the in-memory key cache.
      const firstList = await store.list();
      expect(firstList).toEqual([expect.objectContaining({ recordingId: 'rec-nocache', metaStatus: 'ok' })]);

      available = false;
      const secondList = await store.list();
      expect(secondList).toEqual([expect.objectContaining({ recordingId: 'rec-nocache', metaStatus: 'unavailable', meta: null })]);
      await expect(store.assemble('rec-nocache')).rejects.toThrow('RECORDING_KEY_UNAVAILABLE');

      // Force writeFileAtomic rename failure by placing a directory at meta.seal and confirm no .tmp files remain.
      available = true;
      const dir = join(root, 'recordings', 'rec-tmp-clean');
      await seed.prepareDir('rec-tmp-clean');
      await mkdir(join(dir, 'meta.seal'));
      await expect(seed.writeMeta('rec-tmp-clean', metaOf())).rejects.toThrow();
      expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    });
  });

  it('assembles 305 pieces sequentially with max concurrent reads <= 1 and exact concatenated audio (#9969)', async () => {
    await withRoot(async (root) => {
      const pieceCount = 305;
      const box = testBox();
      const writer = createDiskRecordingStore(root, box);
      await writer.prepareDir('rec-long');
      const dir = join(root, 'recordings', 'rec-long');
      const key = Buffer.from(box.decrypt(await readFile(join(dir, 'key.wrap'))), 'base64');
      const expectedParts: Buffer[] = [];
      try {
        // Seed sealed pieces directly to avoid 1,200+ fsync calls in unit tests while keeping the exact on-disk format.
        for (let seq = 0; seq < pieceCount; seq += 1) {
          const chunk = Buffer.from(`piece-${String(seq).padStart(4, '0')}|`);
          expectedParts.push(chunk);
          await writeFile(join(dir, `${String(seq).padStart(6, '0')}.bin`), sealPiece(key, 'rec-long', seq, chunk));
        }
        await writeFile(join(dir, 'count.seal'), sealPiece(key, 'rec-long', -1, Buffer.from(String(pieceCount), 'utf8')));
      } finally {
        key.fill(0);
      }

      let activeReads = 0;
      let maxConcurrentReads = 0;
      let pieceReads = 0;
      const reader = createDiskRecordingStore(root, box, {
        readFile: async (path) => {
          activeReads += 1;
          maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
          if (path.endsWith('.bin')) pieceReads += 1;
          try {
            await new Promise<void>((resolve) => setImmediate(resolve));
            return await readFile(path);
          } finally {
            activeReads -= 1;
          }
        },
      });

      const assembled = await reader.assemble('rec-long');
      expect(maxConcurrentReads).toBe(1);
      expect(pieceReads).toBe(pieceCount);
      expect(Buffer.from(assembled).equals(Buffer.concat(expectedParts))).toBe(true);
    });
  });

  it('serializes overlapping appendChunk, writeMeta, assemble, and remove calls without .tmp collisions or key-zeroing races and keeps count.seal monotonic (#9969)', async () => {
    await withRoot(async (root) => {
      const store = createDiskRecordingStore(root, testBox());
      await store.prepareDir('rec-overlap');

      const order = [11, 0, 7, 3, 9, 1, 5, 10, 2, 8, 4, 6];
      const expected = Buffer.concat(Array.from({ length: order.length }, (_, i) => Buffer.from(`chunk-${String(i).padStart(2, '0')};`)));
      const tasks: Array<Promise<void>> = [];
      for (const [index, seq] of order.entries()) {
        tasks.push(store.appendChunk('rec-overlap', seq, Buffer.from(`chunk-${String(seq).padStart(2, '0')};`)));
        if (index % 3 === 2) {
          tasks.push(store.writeMeta('rec-overlap', { ...metaOf(), lengthSeconds: (index + 1) * 10 }));
        }
      }
      await Promise.all(tasks);

      const dir = join(root, 'recordings', 'rec-overlap');
      expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
      expect(Buffer.from(await store.assemble('rec-overlap')).equals(expected)).toBe(true);

      const listed = await store.list();
      expect(listed).toEqual([expect.objectContaining({ recordingId: 'rec-overlap', metaStatus: 'ok', meta: expect.objectContaining({ lengthSeconds: 120 }) })]);

      // Deleting the final piece proves count.seal stayed monotonically at 12 instead of regressing to 7 when seq 6 ran last.
      await rm(join(dir, '000011.bin'));
      await expect(store.assemble('rec-overlap')).rejects.toThrow('RECORDING_PIECES_MISSING');

      // Overlapping assemble() followed by remove() must let assemble() finish before remove() zeroes the active key.
      const delayedStore = createDiskRecordingStore(root, testBox(), {
        readFile: async (path) => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          return readFile(path);
        },
      });
      await delayedStore.prepareDir('rec-assemble-remove');
      await delayedStore.appendChunk('rec-assemble-remove', 0, Buffer.from('part-a'));
      await delayedStore.appendChunk('rec-assemble-remove', 1, Buffer.from('part-b'));
      const [assembledBeforeRemove] = await Promise.all([delayedStore.assemble('rec-assemble-remove'), delayedStore.remove('rec-assemble-remove')]);
      expect(Buffer.from(assembledBeforeRemove).toString('utf8')).toBe('part-apart-b');
      expect(await readdir(join(root, 'recordings'))).not.toContain('rec-assemble-remove');

      // Overlapping appendChunk followed by remove must leave no orphaned directory behind.
      await store.prepareDir('rec-remove-race');
      await Promise.all([store.appendChunk('rec-remove-race', 0, PLAIN), store.remove('rec-remove-race')]);
      expect(await readdir(join(root, 'recordings'))).not.toContain('rec-remove-race');
    });
  });

  it('does not retain unwrapped AES-256 keys after assemble() on a disk-only recording while reusing active in-process keys (#9969)', async () => {
    await withRoot(async (root) => {
      const seed = createDiskRecordingStore(root, testBox());
      await seed.prepareDir('rec-disk-only');
      await seed.appendChunk('rec-disk-only', 0, PLAIN);

      let available = true;
      const baseBox = testBox(true);
      const toggleBox: SecretBox = {
        isAvailable: () => available,
        encrypt: (plain) => baseBox.encrypt(plain),
        decrypt: (blob) => baseBox.decrypt(blob),
      };
      const store = createDiskRecordingStore(root, toggleBox);

      // First assemble succeeds transiently on a disk-only recording.
      expect(Buffer.from(await store.assemble('rec-disk-only')).equals(PLAIN)).toBe(true);

      // Locking SecretBox proves the unwrapped key was zeroed and not retained in memory.
      available = false;
      await expect(store.assemble('rec-disk-only')).rejects.toThrow('RECORDING_KEY_UNAVAILABLE');

      // A failed assemble on a disk-only recording also leaves no cached key behind.
      available = true;
      const piecePath = join(root, 'recordings', 'rec-disk-only', '000000.bin');
      const original = await readFile(piecePath);
      const tampered = Buffer.from(original);
      tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
      await writeFile(piecePath, tampered);
      await expect(store.assemble('rec-disk-only')).rejects.toThrow('RECORDING_PIECE_INVALID');
      await writeFile(piecePath, original);
      available = false;
      await expect(store.assemble('rec-disk-only')).rejects.toThrow('RECORDING_KEY_UNAVAILABLE');

      // An active in-process recording created by this store still reuses its in-memory key.
      available = true;
      await store.prepareDir('rec-inproc');
      await store.appendChunk('rec-inproc', 0, PLAIN);
      available = false;
      expect(Buffer.from(await store.assemble('rec-inproc')).equals(PLAIN)).toBe(true);
      await store.remove('rec-inproc');
    });
  });
});
