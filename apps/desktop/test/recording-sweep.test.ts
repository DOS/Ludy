// SPDX-License-Identifier: AGPL-3.0-only
// The sweep of the recordings kept on the disk (#5860): uploaded again as the account that made them, within a bounded number of tries, or deleted when too old, when the
// server has no meeting for them, or when they can never be read; never sent to another org, never while a recording is made.
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createDiskRecordingStore, type LocalRecordingStore, type RecordingMeta } from '../src/capture/live-sender.ts';
import {
  createRecordingSweeper,
  RECORDING_MAX_AGE_MS,
  sameAccount,
  UPLOAD_ATTEMPTS,
  UPLOAD_BACKOFF_MS,
  type SweepResult,
  type SweepSession,
  type SweepUploadInput,
} from '../src/capture/recording-sweep.ts';
import { testBox } from './support/recording-box.ts';

const NOW = 1_800_000_000_000;
const SESSION: SweepSession = { ludyUrl: 'https://ludy.example.vn', token: `crx_${'t'.repeat(43)}`, orgId: 'org-1', userId: 'user-1', uploads: 'direct' };
const PIECE = Buffer.from('a piece of a meeting');

const metaOf = (over: Partial<RecordingMeta> = {}): RecordingMeta => ({
  v: 1,
  meetingId: 'mtg-1',
  ludyUrl: SESSION.ludyUrl,
  orgId: 'org-1',
  userId: 'user-1',
  startedAtMs: NOW - 60_000,
  mimeType: 'audio/webm',
  uploads: 'direct',
  state: 'pending',
  lengthSeconds: 600,
  stopReason: null,
  ...over,
});

const failure = (status: number, code = 'HTTP_ERROR'): Error => Object.assign(new Error(`HTTP ${String(status)}`), { status, code });

interface Harness {
  root: string;
  store: LocalRecordingStore;
  uploads: SweepUploadInput[];
  sleeps: number[];
  pending: number[];
  logs: string[];
}

async function withHarness(
  run: (h: Harness, make: (over?: { session?: SweepSession | null; busy?: () => boolean; upload?: (input: SweepUploadInput) => Promise<unknown>; box?: ReturnType<typeof testBox> }) => ReturnType<typeof createRecordingSweeper>) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'ludy-sweep-'));
  try {
    const store = createDiskRecordingStore(root, testBox());
    const h: Harness = { root, store, uploads: [], sleeps: [], pending: [], logs: [] };
    const make: Parameters<typeof run>[1] = (over = {}) =>
      createRecordingSweeper({
        store: over.box ? createDiskRecordingStore(root, over.box) : store,
        getSession: () => (over.session === undefined ? SESSION : over.session),
        upload: async (_session, input) => {
          // A copy: the sweep wipes the bytes it was given when the attempts are over.
          h.uploads.push({ ...input, bytes: Uint8Array.from(input.bytes) });
          return over.upload ? over.upload(input) : { fileId: 'f' };
        },
        isBusy: over.busy ?? (() => false),
        onPending: (count) => h.pending.push(count),
        now: () => NOW,
        sleep: async (ms) => void h.sleeps.push(ms),
        log: (line) => h.logs.push(line),
      });
    await run(h, make);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function keep(store: LocalRecordingStore, id: string, meta: RecordingMeta | null): Promise<void> {
  await store.prepareDir(id);
  await store.appendChunk(id, 0, PIECE);
  if (meta) await store.writeMeta(id, meta);
}

const folders = async (root: string): Promise<string[]> => (await readdir(join(root, 'recordings')).catch(() => [])).sort();

describe('recording sweep', () => {
  it('uploads a kept recording with its meeting, length and reason, then deletes it', async () => {
    await withHarness(async (h, make) => {
      await keep(h.store, 'rec-1', metaOf({ lengthSeconds: 640, stopReason: 'mic_lost' }));
      const result = await make().run();
      expect(result).toEqual({ skipped: false, uploaded: 1, deleted: 0, pending: 0 });
      expect(h.uploads).toHaveLength(1);
      expect(h.uploads[0]).toMatchObject({ meetingId: 'mtg-1', mimeType: 'audio/webm', lengthSeconds: 640, uploads: 'direct', stopReason: 'mic_lost' });
      expect(Buffer.from(h.uploads[0]?.bytes ?? []).equals(PIECE)).toBe(true);
      expect(await folders(h.root)).toEqual([]);
      expect(h.pending).toEqual([0]);
    });
  });

  it('sends a recording a crash cut short with the length from its start to its last piece and the reason unknown', async () => {
    await withHarness(async (h, make) => {
      const startedAtMs = NOW - 3_600_000;
      await keep(h.store, 'rec-crash', metaOf({ state: 'recording', lengthSeconds: null, startedAtMs }));
      const piece = join(h.root, 'recordings', 'rec-crash', '000000.bin');
      await utimes(piece, new Date(startedAtMs + 125_000), new Date(startedAtMs + 125_000));
      await make().run();
      expect(h.uploads[0]).toMatchObject({ lengthSeconds: 125, stopReason: 'unknown' });
      expect(await folders(h.root)).toEqual([]);
    });
  });

  it('tries three times with a backoff and then keeps it waiting, counted for the tray', async () => {
    await withHarness(async (h, make) => {
      await keep(h.store, 'rec-slow', metaOf());
      const result = await make({ upload: () => Promise.reject(failure(503)) }).run();
      expect(h.uploads).toHaveLength(UPLOAD_ATTEMPTS);
      expect(h.sleeps).toEqual([...UPLOAD_BACKOFF_MS]);
      expect(result).toEqual({ skipped: false, uploaded: 0, deleted: 0, pending: 1 });
      expect(await folders(h.root)).toEqual(['rec-slow']);
      expect(h.pending).toEqual([1]);
    });
  });

  it('a network error (no status) is tried again, and a later success deletes the recording', async () => {
    await withHarness(async (h, make) => {
      await keep(h.store, 'rec-net', metaOf());
      let calls = 0;
      const result = await make({
        upload: () => {
          calls += 1;
          return calls < 2 ? Promise.reject(new Error('fetch failed')) : Promise.resolve({ fileId: 'f' });
        },
      }).run();
      expect(h.uploads).toHaveLength(2);
      expect(h.sleeps).toEqual([UPLOAD_BACKOFF_MS[0]]);
      expect(result.uploaded).toBe(1);
      expect(await folders(h.root)).toEqual([]);
    });
  });

  it('deletes a recording the server has no meeting for, or refuses, at the first answer, by the code of the answer', async () => {
    const answers: Array<[number, string]> = [
      [404, 'MEETING_NOT_FOUND'],
      [409, 'MEDIA_ALREADY_RECORDED'],
      [409, 'MEDIA_JOINED_IN_USE'],
      [409, 'MEDIA_RETENTION_PASSED'],
      [413, 'FILE_TOO_LARGE'],
    ];
    for (const [status, code] of answers) {
      await withHarness(async (h, make) => {
        await keep(h.store, 'rec-gone', metaOf());
        const result = await make({ upload: () => Promise.reject(failure(status, code)) }).run();
        expect(h.uploads, code).toHaveLength(1);
        expect(result, code).toEqual({ skipped: false, uploaded: 0, deleted: 1, pending: 0 });
        expect(await folders(h.root)).toEqual([]);
      });
    }
  });

  it('a 404 or a 413 that is not the meeting (a gateway, the storage host) is not "gone": it is tried again and kept', async () => {
    for (const [status, code] of [[404, 'HTTP_ERROR'], [413, 'HTTP_ERROR'], [404, 'STORAGE_UPLOAD_FAILED'], [409, 'HTTP_ERROR'], [410, 'HTTP_ERROR']] as const) {
      await withHarness(async (h, make) => {
        await keep(h.store, 'rec-keep', metaOf());
        const result = await make({ upload: () => Promise.reject(failure(status, code)) }).run();
        expect(h.uploads, code).toHaveLength(UPLOAD_ATTEMPTS);
        expect(result, `${String(status)} ${code}`).toEqual({ skipped: false, uploaded: 0, deleted: 0, pending: 1 });
        expect(await folders(h.root)).toEqual(['rec-keep']);
      });
    }
  });

  it('a refused token (401) keeps everything and tries no other recording', async () => {
    await withHarness(async (h, make) => {
      await keep(h.store, 'rec-a', metaOf({ meetingId: 'mtg-a' }));
      await keep(h.store, 'rec-b', metaOf({ meetingId: 'mtg-b' }));
      const result = await make({ upload: () => Promise.reject(failure(401)) }).run();
      expect(h.uploads).toHaveLength(1);
      expect(result).toMatchObject({ uploaded: 0, deleted: 0, pending: 2 });
      expect(await folders(h.root)).toEqual(['rec-a', 'rec-b']);
    });
  });

  it('never sends a recording to another org, another user or another deployment, and keeps it', async () => {
    await withHarness(async (h, make) => {
      await keep(h.store, 'rec-org', metaOf({ meetingId: 'mtg-org', orgId: 'org-2' }));
      await keep(h.store, 'rec-user', metaOf({ meetingId: 'mtg-user', userId: 'user-2' }));
      await keep(h.store, 'rec-url', metaOf({ meetingId: 'mtg-url', ludyUrl: 'https://other.example.vn' }));
      await keep(h.store, 'rec-noorg', metaOf({ meetingId: 'mtg-noorg', orgId: null }));
      // Recorded by a session that did not know its user: another member of the org with a known user is not that user.
      await keep(h.store, 'rec-nouser', metaOf({ meetingId: 'mtg-nouser', userId: null }));
      const result = await make().run();
      expect(h.uploads).toEqual([]);
      expect(result).toEqual({ skipped: false, uploaded: 0, deleted: 0, pending: 5 });
      expect(await folders(h.root)).toEqual(['rec-noorg', 'rec-nouser', 'rec-org', 'rec-url', 'rec-user']);
    });
  });

  it('sends nothing while signed out, but still deletes what is too old or has no meeting', async () => {
    await withHarness(async (h, make) => {
      await keep(h.store, 'rec-fresh', metaOf());
      await keep(h.store, 'rec-old', metaOf({ startedAtMs: NOW - RECORDING_MAX_AGE_MS - 1 }));
      await keep(h.store, 'rec-nometa', null);
      const result = await make({ session: null }).run();
      expect(h.uploads).toEqual([]);
      expect(result).toEqual({ skipped: false, uploaded: 0, deleted: 2, pending: 1 });
      expect(await folders(h.root)).toEqual(['rec-fresh']);
    });
  });

  it('keeps a recording of exactly seven days and deletes one a millisecond older, even for the right account', async () => {
    await withHarness(async (h, make) => {
      await keep(h.store, 'rec-edge', metaOf({ startedAtMs: NOW - RECORDING_MAX_AGE_MS }));
      await keep(h.store, 'rec-over', metaOf({ meetingId: 'mtg-over', startedAtMs: NOW - RECORDING_MAX_AGE_MS - 1 }));
      await make().run();
      expect(h.uploads.map((u) => u.meetingId)).toEqual(['mtg-1']);
      expect(await folders(h.root)).toEqual([]);
    });
  });

  it('does nothing while a recording is made or sent, and stops when one starts', async () => {
    await withHarness(async (h, make) => {
      await keep(h.store, 'rec-1', metaOf());
      await keep(h.store, 'rec-nometa', null);
      expect(await make({ busy: () => true }).run()).toEqual({ skipped: true, uploaded: 0, deleted: 0, pending: 0 });
      expect(await folders(h.root)).toEqual(['rec-1', 'rec-nometa']);
      expect(h.pending).toEqual([]);
      // Busy from the second check on: the first folder is handled, the rest are left.
      let checks = 0;
      await make({ busy: () => (checks += 1) > 2 }).run();
      expect(await folders(h.root)).toHaveLength(1);
    });
  });

  it('keeps a recording whose key store is not available now, and deletes one that can never be read', async () => {
    await withHarness(async (h, make) => {
      await keep(h.store, 'rec-key', metaOf());
      const result = await make({ box: testBox(false) }).run();
      expect(h.uploads).toEqual([]);
      expect(result).toMatchObject({ uploaded: 0, deleted: 0, pending: 1 });
      expect(await folders(h.root)).toEqual(['rec-key']);

      // A piece that does not open (changed, or from another key) can never be sent.
      await writeFile(join(h.root, 'recordings', 'rec-key', '000000.bin'), Buffer.alloc(64, 7));
      const second = await make().run();
      expect(h.uploads).toEqual([]);
      expect(second).toMatchObject({ uploaded: 0, deleted: 1, pending: 0 });
      expect(await folders(h.root)).toEqual([]);
    });
  });

  it('deletes a recording that holds no piece', async () => {
    await withHarness(async (h, make) => {
      await h.store.prepareDir('rec-empty');
      await h.store.writeMeta('rec-empty', metaOf());
      const result = await make().run();
      expect(h.uploads).toEqual([]);
      expect(result).toMatchObject({ deleted: 1, pending: 0 });
    });
  });

  it('a sweep that is running makes the next call a no-op', async () => {
    await withHarness(async (h, make) => {
      await keep(h.store, 'rec-1', metaOf());
      let release: () => void = () => undefined;
      const sweeper = make({ upload: () => new Promise((resolve) => (release = () => resolve({ fileId: 'f' }))) });
      const first = sweeper.run();
      await vi.waitFor(() => expect(h.uploads).toHaveLength(1));
      expect((await sweeper.run()).skipped).toBe(true);
      release();
      expect((await first).uploaded).toBe(1);
    });
  });

  it('deleteAll removes every kept recording, whatever its state, unless one is being made', async () => {
    await withHarness(async (h, make) => {
      await keep(h.store, 'rec-1', metaOf());
      await keep(h.store, 'rec-2', metaOf({ orgId: 'org-9' }));
      await keep(h.store, 'rec-3', null);
      expect(await make({ busy: () => true }).deleteAll()).toEqual({ skipped: true, deleted: 0 });
      expect(await folders(h.root)).toHaveLength(3);
      expect(await make().deleteAll()).toEqual({ skipped: false, deleted: 3 });
      expect(await folders(h.root)).toEqual([]);
      expect(h.pending.at(-1)).toBe(0);
      expect(h.uploads).toEqual([]);
    });
  });

  it('sameAccount needs the same deployment and the same org and user, all known: an unknown user is not the same user', () => {
    expect(sameAccount(metaOf(), SESSION)).toBe(true);
    expect(sameAccount(metaOf({ userId: null }), { ...SESSION, userId: null })).toBe(false);
    expect(sameAccount(metaOf({ userId: null }), SESSION)).toBe(false);
    expect(sameAccount(metaOf(), { ...SESSION, userId: null })).toBe(false);
    expect(sameAccount(metaOf({ userId: 'user-2' }), SESSION)).toBe(false);
    expect(sameAccount(metaOf({ orgId: 'org-2' }), SESSION)).toBe(false);
    expect(sameAccount(metaOf({ orgId: null }), SESSION)).toBe(false);
    expect(sameAccount(metaOf(), { ...SESSION, orgId: null })).toBe(false);
    expect(sameAccount(metaOf({ ludyUrl: 'https://other.example.vn' }), SESSION)).toBe(false);
    expect(
      sameAccount(
        metaOf({ ludyUrl: 'https://app.ludy.vn', ludyApiUrl: 'https://api.ludy.vn' }),
        { ...SESSION, ludyUrl: 'https://app.ludy.vn', apiUrl: 'https://api.ludy.vn' },
      ),
    ).toBe(true);
    expect(
      sameAccount(
        metaOf({ ludyUrl: 'https://app.ludy.vn', ludyApiUrl: 'https://api.ludy.vn' }),
        { ...SESSION, ludyUrl: 'https://app.ludy.vn', apiUrl: 'https://other-api.example.vn' },
      ),
    ).toBe(false);
    expect(
      sameAccount(
        metaOf({ ludyUrl: 'https://app.ludy.vn' }),
        { ...SESSION, ludyUrl: 'https://app.ludy.vn', apiUrl: 'https://api.ludy.vn' },
      ),
    ).toBe(false);
  });

  it('keeps a recording whose user is unknown on either side, and sends nothing (the age limit ends it)', async () => {
    await withHarness(async (h, make) => {
      await keep(h.store, 'rec-unknown', metaOf({ userId: null }));
      expect(await make().run()).toEqual({ skipped: false, uploaded: 0, deleted: 0, pending: 1 });
      expect(await make({ session: { ...SESSION, userId: null } }).run()).toMatchObject({ uploaded: 0, deleted: 0, pending: 1 });
      await keep(h.store, 'rec-known', metaOf());
      await make({ session: { ...SESSION, userId: null } }).run();
      expect(h.uploads).toEqual([]);
      expect(await folders(h.root)).toEqual(['rec-known', 'rec-unknown']);
    });
  });

  it('deletes a recording whose sealed meta was changed (it cannot be redirected to another meeting) and keeps one whose meta cannot be read now', async () => {
    await withHarness(async (h, make) => {
      await keep(h.store, 'rec-tampered', metaOf({ meetingId: 'mtg-a' }));
      await keep(h.store, 'rec-locked', metaOf({ meetingId: 'mtg-b' }));
      await keep(h.store, 'rec-fine', metaOf({ meetingId: 'mtg-c' }));
      const tampered = join(h.root, 'recordings', 'rec-tampered', 'meta.seal');
      const bytes = await readFile(tampered);
      bytes[bytes.length - 20] = (bytes[bytes.length - 20] ?? 0) ^ 0xff;
      await writeFile(tampered, bytes);
      // A lock, no permission: a read of the meta that fails with a code other than ENOENT (a directory stands where the file is).
      await rm(join(h.root, 'recordings', 'rec-locked', 'meta.seal'));
      await mkdir(join(h.root, 'recordings', 'rec-locked', 'meta.seal'));
      const result = await make().run();
      expect(h.uploads.map((u) => u.meetingId)).toEqual(['mtg-c']);
      expect(result).toEqual({ skipped: false, uploaded: 1, deleted: 1, pending: 1 });
      expect(await folders(h.root)).toEqual(['rec-locked']);
    });
  });

  it('never follows a symlink in the recordings folder: what it points at is not read, sent or removed', async () => {
    await withHarness(async (h, make) => {
      const outside = join(h.root, 'outside');
      await mkdir(outside, { recursive: true });
      await writeFile(join(outside, 'precious.txt'), 'not a recording');
      await keep(h.store, 'rec-real', metaOf());
      await symlink(outside, join(h.root, 'recordings', 'rec-link'), process.platform === 'win32' ? 'junction' : 'dir');
      const result = await make({ session: null }).run();
      expect(result).toMatchObject({ uploaded: 0, deleted: 0, pending: 1 });
      expect(await readFile(join(outside, 'precious.txt'), 'utf8')).toBe('not a recording');
      expect(await make().deleteAll()).toEqual({ skipped: false, deleted: 1 });
      expect(await readFile(join(outside, 'precious.txt'), 'utf8')).toBe('not a recording');
    });
  });

  it('sends the recording the way it was made (direct or presigned), not the session default', async () => {
    await withHarness(async (h, make) => {
      await keep(h.store, 'rec-presigned', metaOf({ uploads: 'presigned' }));
      await make().run();
      expect(h.uploads[0]?.uploads).toBe('presigned');
    });
  });

  it('skips a recording dated in the future (a clock that is wrong now): not deleted, not sent, looked at again later; a few minutes ahead is fine', async () => {
    await withHarness(async (h, make) => {
      await keep(h.store, 'rec-future', metaOf({ meetingId: 'mtg-future', startedAtMs: NOW + 24 * 3600 * 1000 }));
      await keep(h.store, 'rec-near', metaOf({ meetingId: 'mtg-near', startedAtMs: NOW + 60_000 }));
      const result = await make().run();
      expect(h.uploads.map((u) => u.meetingId)).toEqual(['mtg-near']);
      expect(result).toEqual({ skipped: false, uploaded: 1, deleted: 0, pending: 1 });
      expect(await folders(h.root)).toEqual(['rec-future']);
      // The clock is right at the next sweep: the recording is judged by its real age.
      const later = createRecordingSweeper({
        store: h.store,
        getSession: () => SESSION,
        upload: async (_session, input) => void h.uploads.push({ ...input, bytes: Uint8Array.from(input.bytes) }),
        isBusy: () => false,
        onPending: () => undefined,
        now: () => NOW + 24 * 3600 * 1000,
        sleep: async () => undefined,
      });
      expect((await later.run()).uploaded).toBe(1);
      expect(h.uploads.map((u) => u.meetingId)).toEqual(['mtg-near', 'mtg-future']);
    });
  });

  it('a key store that throws (a keyring locked at login, a denied keychain prompt) keeps every recording: nothing is deleted, nothing is sent', async () => {
    await withHarness(async (h, make) => {
      await keep(h.store, 'rec-1', metaOf({ meetingId: 'mtg-1' }));
      await keep(h.store, 'rec-2', metaOf({ meetingId: 'mtg-2' }));
      const locked = {
        isAvailable: () => true,
        encrypt: (plain: string) => Buffer.from(plain),
        decrypt: (): string => {
          throw new Error('keyring is locked');
        },
      };
      // A new process at login: the key is not in memory, and the key store refuses to unwrap it.
      const result = await make({ box: locked }).run();
      expect(h.uploads).toEqual([]);
      expect(result).toEqual({ skipped: false, uploaded: 0, deleted: 0, pending: 2 });
      expect(await folders(h.root)).toEqual(['rec-1', 'rec-2']);
      expect(h.logs.join(' ')).not.toContain('keyring');
      // The key store answers later: the same recordings are sent.
      expect((await make().run()).uploaded).toBe(2);
    });
  });

  it('deletes what an older build left: plain piece files with no key and no meta, signed in or not', async () => {
    await withHarness(async (h, make) => {
      for (const id of ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']) {
        const dir = join(h.root, 'recordings', id);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, '000000.bin'), 'plain audio of an older build');
        await writeFile(join(dir, '000001.bin'), 'more plain audio');
      }
      const out = await make({ session: null }).run();
      expect(out).toEqual({ skipped: false, uploaded: 0, deleted: 2, pending: 0 });
      expect(await folders(h.root)).toEqual([]);
      expect(h.uploads).toEqual([]);
    });
  });

  it('clears running before onPending, coalesces concurrent run() into one rerun, deletes RECORDING_PIECES_MISSING, re-reads session per entry, and invokes onUnauthorized on 401', async () => {
    await withHarness(async (h) => {
      // 1. RECORDING_PIECES_MISSING is deleted permanently as unrecoverable.
      await h.store.prepareDir('rec-missing-piece');
      await h.store.appendChunk('rec-missing-piece', 0, PIECE);
      await h.store.appendChunk('rec-missing-piece', 1, PIECE);
      await h.store.writeMeta('rec-missing-piece', metaOf({ meetingId: 'mtg-missing' }));
      await rm(join(h.root, 'recordings', 'rec-missing-piece', '000000.bin'));

      const missingRes = await createRecordingSweeper({
        store: h.store,
        getSession: () => SESSION,
        upload: async () => ({ fileId: 'unused' }),
        isBusy: () => false,
        onPending: (count) => h.pending.push(count),
        now: () => NOW,
        sleep: async () => undefined,
      }).run();
      expect(missingRes).toEqual({ skipped: false, uploaded: 0, deleted: 1, pending: 0 });
      expect(await folders(h.root)).toEqual([]);

      // 2. Concurrent run() sets rerunRequested, coalesces into one rerun with aggregated results, and running=false is cleared before onPending.
      await keep(h.store, 'rec-coalesce', metaOf({ meetingId: 'mtg-c' }));
      let currentSession: SweepSession | null = null;
      let releaseEndOfPass0: () => void = () => undefined;
      const pendingEvents: number[] = [];
      let uploadCalls = 0;

      const coalesceSweeper = createRecordingSweeper({
        store: h.store,
        getSession: () => currentSession,
        upload: async (_s, input) => {
          uploadCalls += 1;
          h.uploads.push({ ...input, bytes: Uint8Array.from(input.bytes) });
          return { fileId: 'f' };
        },
        isBusy: () => false,
        onPending: (count) => {
          pendingEvents.push(count);
        },
        now: () => NOW,
        sleep: async () => undefined,
      });

      const origList = h.store.list.bind(h.store);
      let listCall = 0;
      h.store.list = async () => {
        listCall += 1;
        // Pause on the end-of-pass-0 list() call (after pass 0 saw currentSession === null and skipped upload).
        if (listCall === 2) {
          await new Promise<void>((resolve) => {
            releaseEndOfPass0 = resolve;
          });
        }
        return origList();
      };

      const firstRun = coalesceSweeper.run();
      await vi.waitFor(() => expect(listCall).toBe(2));
      // Sign in while pass 0 is still running and call run() twice: coalesced into a single iterative rerun.
      currentSession = SESSION;
      expect((await coalesceSweeper.run()).skipped).toBe(true);
      expect((await coalesceSweeper.run()).skipped).toBe(true);
      releaseEndOfPass0();
      const coalescedResult = await firstRun;
      expect(coalescedResult).toEqual({ skipped: false, uploaded: 1, deleted: 0, pending: 0 });
      expect(uploadCalls).toBe(1);
      expect(pendingEvents).toEqual([1, 0]);
      expect(await folders(h.root)).toEqual([]);

      // Also verify running is cleared before onPending fires so a synchronous run() inside onPending is not skipped.
      h.store.list = origList;
      let onPendingRun: Promise<SweepResult> | null = null;
      const reentrantSweeper = createRecordingSweeper({
        store: h.store,
        getSession: () => SESSION,
        upload: async () => ({ fileId: 'f' }),
        isBusy: () => false,
        onPending: () => {
          if (!onPendingRun) onPendingRun = reentrantSweeper.run();
        },
        now: () => NOW,
        sleep: async () => undefined,
      });
      await reentrantSweeper.run();
      expect(onPendingRun).not.toBeNull();
      expect((await onPendingRun!).skipped).toBe(false);

      // 3. Re-reads getSession() on each entry and invokes onUnauthorized on 401.
      await keep(h.store, 'rec-1', metaOf({ meetingId: 'mtg-1' }));
      await keep(h.store, 'rec-2', metaOf({ meetingId: 'mtg-2' }));
      let sess: SweepSession | null = SESSION;
      let unauthorizedCalls = 0;
      const seenMeetings: string[] = [];
      const loopSweeper = createRecordingSweeper({
        store: h.store,
        getSession: () => sess,
        upload: async (_s, input) => {
          seenMeetings.push(input.meetingId);
          // Switch session to another user mid-loop after first upload.
          sess = { ...SESSION, userId: 'user-other' };
          return { fileId: 'f' };
        },
        isBusy: () => false,
        onPending: () => undefined,
        onUnauthorized: () => {
          unauthorizedCalls += 1;
        },
        now: () => NOW,
        sleep: async () => undefined,
      });
      const loopRes = await loopSweeper.run();
      expect(seenMeetings).toEqual(['mtg-1']);
      expect(loopRes).toEqual({ skipped: false, uploaded: 1, deleted: 0, pending: 1 });
      expect(unauthorizedCalls).toBe(0);

      // Now test 401 triggers onUnauthorized.
      sess = SESSION;
      const unauthSweeper = createRecordingSweeper({
        store: h.store,
        getSession: () => sess,
        upload: async () => Promise.reject(failure(401)),
        isBusy: () => false,
        onPending: () => undefined,
        onUnauthorized: () => {
          unauthorizedCalls += 1;
        },
        now: () => NOW,
        sleep: async () => undefined,
      });
      await unauthSweeper.run();
      expect(unauthorizedCalls).toBe(1);
    });
  });

  it('aborts retry cleanly when isBusy() turns true during retry backoff and skips onPending() so active recordings are not counted (#9969)', async () => {
    await withHarness(async (h) => {
      await keep(h.store, 'rec-retry', metaOf({ meetingId: 'mtg-retry' }));
      await keep(h.store, 'rec-second', metaOf({ meetingId: 'mtg-second' }));
      let busy = false;
      const pendingEvents: number[] = [];
      let uploadAttempts = 0;

      const sweeper = createRecordingSweeper({
        store: h.store,
        getSession: () => SESSION,
        upload: async () => {
          uploadAttempts += 1;
          throw failure(503);
        },
        isBusy: () => busy,
        onPending: (count) => pendingEvents.push(count),
        now: () => NOW,
        sleep: async () => {
          // A new recording starts while the sweeper is sleeping between retries.
          busy = true;
          await keep(h.store, 'rec-active', metaOf({ meetingId: 'mtg-active', state: 'recording' }));
        },
      });

      const result = await sweeper.run();
      expect(uploadAttempts).toBe(1);
      expect(result).toEqual({ skipped: false, uploaded: 0, deleted: 0, pending: 0 });
      expect(pendingEvents).toEqual([]);
      expect(await folders(h.root)).toEqual(['rec-active', 'rec-retry', 'rec-second']);
    });
  });

  it('aborts retry on sign-out or account switch during backoff and uses refreshed tokens for the same account (#9969)', async () => {
    // 1. Sign-out during backoff aborts without retrying with a stale session.
    await withHarness(async (h) => {
      await keep(h.store, 'rec-signout', metaOf({ meetingId: 'mtg-signout' }));
      let currentSession: SweepSession | null = SESSION;
      let attempts = 0;
      const pendingEvents: number[] = [];

      const sweeper = createRecordingSweeper({
        store: h.store,
        getSession: () => currentSession,
        upload: async () => {
          attempts += 1;
          throw failure(503);
        },
        isBusy: () => false,
        onPending: (count) => pendingEvents.push(count),
        now: () => NOW,
        sleep: async () => {
          currentSession = null;
        },
      });

      const result = await sweeper.run();
      expect(attempts).toBe(1);
      expect(result).toEqual({ skipped: false, uploaded: 0, deleted: 0, pending: 1 });
      expect(pendingEvents).toEqual([1]);
      expect(await folders(h.root)).toEqual(['rec-signout']);
    });

    // 2. Account switch during backoff aborts without uploading under another account's or stale session.
    await withHarness(async (h) => {
      await keep(h.store, 'rec-switch', metaOf({ meetingId: 'mtg-switch' }));
      let currentSession: SweepSession | null = SESSION;
      let attempts = 0;
      const pendingEvents: number[] = [];

      const sweeper = createRecordingSweeper({
        store: h.store,
        getSession: () => currentSession,
        upload: async () => {
          attempts += 1;
          throw failure(503);
        },
        isBusy: () => false,
        onPending: (count) => pendingEvents.push(count),
        now: () => NOW,
        sleep: async () => {
          currentSession = { ...SESSION, userId: 'user-other', token: `crx_${'o'.repeat(43)}` };
        },
      });

      const result = await sweeper.run();
      expect(attempts).toBe(1);
      expect(result).toEqual({ skipped: false, uploaded: 0, deleted: 0, pending: 1 });
      expect(pendingEvents).toEqual([1]);
      expect(await folders(h.root)).toEqual(['rec-switch']);
    });

    // 3. Token refresh for the same account during backoff is picked up on the retry attempt.
    await withHarness(async (h) => {
      await keep(h.store, 'rec-refresh', metaOf({ meetingId: 'mtg-refresh' }));
      const initialToken = `crx_${'a'.repeat(43)}`;
      const refreshedToken = `crx_${'b'.repeat(43)}`;
      let currentSession: SweepSession | null = { ...SESSION, token: initialToken };
      const seenTokens: string[] = [];

      const sweeper = createRecordingSweeper({
        store: h.store,
        getSession: () => currentSession,
        upload: async (session) => {
          seenTokens.push(session.token);
          if (seenTokens.length === 1) throw failure(503);
          return { fileId: 'f' };
        },
        isBusy: () => false,
        onPending: (count) => h.pending.push(count),
        now: () => NOW,
        sleep: async () => {
          currentSession = { ...SESSION, token: refreshedToken };
        },
      });

      const result = await sweeper.run();
      expect(seenTokens).toEqual([initialToken, refreshedToken]);
      expect(result).toEqual({ skipped: false, uploaded: 1, deleted: 0, pending: 0 });
      expect(await folders(h.root)).toEqual([]);
    });
  });

  it('skips onPending() when isBusy() turns true mid-sweep and preserves accumulated uploaded/deleted counts when trailing store.list() fails (#9969)', async () => {
    // 1. Busy turning true mid-sweep skips onPending() while keeping uploaded count.
    await withHarness(async (h) => {
      await keep(h.store, 'rec-a', metaOf({ meetingId: 'mtg-a' }));
      await keep(h.store, 'rec-b', metaOf({ meetingId: 'mtg-b' }));
      let busy = false;
      const pendingEvents: number[] = [];

      const sweeper = createRecordingSweeper({
        store: h.store,
        getSession: () => SESSION,
        upload: async () => {
          busy = true;
          await keep(h.store, 'rec-active', metaOf({ meetingId: 'mtg-active', state: 'recording' }));
          return { fileId: 'f' };
        },
        isBusy: () => busy,
        onPending: (count) => pendingEvents.push(count),
        now: () => NOW,
        sleep: async () => undefined,
      });

      const result = await sweeper.run();
      expect(result).toEqual({ skipped: false, uploaded: 1, deleted: 0, pending: 0 });
      expect(pendingEvents).toEqual([]);
      expect(await folders(h.root)).toHaveLength(2);
    });

    // 2. Trailing store.list() failure in run() preserves uploaded and deleted counts.
    await withHarness(async (h) => {
      await keep(h.store, 'rec-ok', metaOf({ meetingId: 'mtg-ok' }));
      await keep(h.store, 'rec-old', metaOf({ meetingId: 'mtg-old', startedAtMs: NOW - RECORDING_MAX_AGE_MS - 1 }));
      const origList = h.store.list.bind(h.store);
      let listCalls = 0;
      const pendingEvents: number[] = [];
      h.store.list = async () => {
        listCalls += 1;
        if (listCalls === 2) throw new Error('EIO');
        return origList();
      };

      const sweeper = createRecordingSweeper({
        store: h.store,
        getSession: () => SESSION,
        upload: async () => ({ fileId: 'f' }),
        isBusy: () => false,
        onPending: (count) => pendingEvents.push(count),
        now: () => NOW,
        sleep: async () => undefined,
      });

      const result = await sweeper.run();
      expect(result).toEqual({ skipped: false, uploaded: 1, deleted: 1, pending: 0 });
      expect(pendingEvents).toEqual([]);
      expect(await folders(h.root)).toEqual([]);

      // Sweeper unlocked cleanly after the error.
      const next = await sweeper.run();
      expect(next).toEqual({ skipped: false, uploaded: 0, deleted: 0, pending: 0 });
      expect(pendingEvents).toEqual([0]);
    });

    // 3. Trailing store.list() failure in deleteAll() preserves deleted count, and mid-delete busy skips onPending().
    await withHarness(async (h) => {
      await keep(h.store, 'rec-d1', metaOf({ meetingId: 'mtg-d1' }));
      await keep(h.store, 'rec-d2', metaOf({ meetingId: 'mtg-d2' }));
      const origList = h.store.list.bind(h.store);
      let listCalls = 0;
      const pendingEvents: number[] = [];
      h.store.list = async () => {
        listCalls += 1;
        if (listCalls === 2) throw new Error('EIO');
        return origList();
      };

      const sweeper = createRecordingSweeper({
        store: h.store,
        getSession: () => SESSION,
        upload: async () => ({ fileId: 'f' }),
        isBusy: () => false,
        onPending: (count) => pendingEvents.push(count),
        now: () => NOW,
        sleep: async () => undefined,
      });

      expect(await sweeper.deleteAll()).toEqual({ skipped: false, deleted: 2 });
      expect(pendingEvents).toEqual([]);

      h.store.list = origList;
      await keep(h.store, 'rec-d3', metaOf({ meetingId: 'mtg-d3' }));
      await keep(h.store, 'rec-d4', metaOf({ meetingId: 'mtg-d4' }));
      let busy = false;
      const origRemove = h.store.remove.bind(h.store);
      h.store.remove = async (id) => {
        await origRemove(id);
        busy = true;
      };
      const busyDeleteSweeper = createRecordingSweeper({
        store: h.store,
        getSession: () => SESSION,
        upload: async () => ({ fileId: 'f' }),
        isBusy: () => busy,
        onPending: (count) => pendingEvents.push(count),
        now: () => NOW,
        sleep: async () => undefined,
      });
      expect(await busyDeleteSweeper.deleteAll()).toEqual({ skipped: false, deleted: 1 });
      expect(pendingEvents).toEqual([]);
    });
  });
});
