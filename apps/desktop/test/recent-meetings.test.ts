// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for encrypted per-account recent recorded meetings storage (#8536).
import { describe, expect, it } from 'vitest';
import {
  createRecentMeetingsRefresher,
  createRecentMeetingsStore,
  MAX_RECENT_MEETINGS,
  RECENT_MEETING_MAX_AGE_MS,
  recentMeetingsKeyFor,
  type RecentMeetingItem,
  type RecentMeetingsRefreshSession,
} from '../src/capture/recent-meetings.ts';
import type { DesktopMeetingStatusResult } from '../src/server-api.ts';
import type { FileIO, SecretBox } from '../src/token-store.ts';

const UUIDS = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
  '44444444-4444-4444-8444-444444444444',
  '55555555-5555-4555-8555-555555555555',
  '66666666-6666-4666-8666-666666666666',
];

function makeFakeBox(available = true): SecretBox {
  return {
    isAvailable: () => available,
    // Reversible XOR-like transform to guarantee plaintext title never appears on disk.
    encrypt: (plain) => Uint8Array.from(Buffer.from(plain, 'utf8'), (b) => b ^ 0x5a),
    decrypt: (blob) => Buffer.from(Uint8Array.from(blob, (b) => b ^ 0x5a)).toString('utf8'),
  };
}

function makeMemoryIo(): { io: FileIO; files: Map<string, Uint8Array>; writes: number } {
  const files = new Map<string, Uint8Array>();
  const state = {
    files,
    writes: 0,
    io: {
      read: async (path: string) => files.get(path) ?? null,
      write: async (path: string, data: Uint8Array) => {
        state.writes += 1;
        files.set(path, new Uint8Array(data));
      },
      remove: async (path: string) => {
        files.delete(path);
      },
    } satisfies FileIO,
  };
  return state;
}

describe('recentMeetingsStore (#8536)', () => {
  const NOW = Date.parse('2026-12-13T10:00:00.000Z');
  const FILE = '/tmp/recent-meetings.bin';

  it('keys strictly by ludyUrl|apiUrl|orgId|userId and rejects missing orgId', () => {
    expect(recentMeetingsKeyFor({ ludyUrl: 'https://app.ludy.vn', orgId: null, userId: 'u1' })).toBeNull();
    expect(recentMeetingsKeyFor({ ludyUrl: 'https://app.ludy.vn', orgId: '', userId: 'u1' })).toBeNull();
    expect(recentMeetingsKeyFor({ ludyUrl: 'https://app.ludy.vn', orgId: 'org-1', userId: 'u1' })).toBe(
      'https://app.ludy.vn|https://app.ludy.vn|org-1|u1',
    );
  });

  it('encrypts on disk (zero plaintext title), isolates accounts, caps at 5, and prunes >7 days', async () => {
    const mem = makeMemoryIo();
    const box = makeFakeBox(true);
    let clock = NOW;

    const store = createRecentMeetingsStore({ file: FILE, box, io: mem.io, now: () => clock });
    const keyA = recentMeetingsKeyFor({ ludyUrl: 'https://app.ludy.vn', orgId: 'org-a', userId: 'u1' })!;
    const keyB = recentMeetingsKeyFor({ ludyUrl: 'https://app.ludy.vn', orgId: 'org-b', userId: 'u2' })!;

    for (let i = 0; i < 6; i += 1) {
      await store.record(keyA, {
        meetingId: UUIDS[i]!,
        title: `Họp bí mật số ${i + 1}\u0007\n`,
        recordedAtMs: NOW - (6 - i) * 60_000,
        lengthSeconds: 120 + i,
      });
    }
    await store.record(keyB, {
      meetingId: UUIDS[0]!,
      title: 'Họp tổ chức B',
      recordedAtMs: NOW - 10_000,
      lengthSeconds: 60,
    });

    // Disk blob must not contain plaintext titles.
    const rawBlob = mem.files.get(FILE);
    expect(rawBlob).toBeDefined();
    const rawUtf8 = Buffer.from(rawBlob!).toString('utf8');
    expect(rawUtf8).not.toContain('Họp bí mật');
    expect(rawUtf8).not.toContain('Họp tổ chức B');

    // Fresh store instance decrypts and keeps per-account isolation + max 5 newest first.
    const reloaded = createRecentMeetingsStore({ file: FILE, box, io: mem.io, now: () => clock });
    const listA = await reloaded.list(keyA);
    expect(listA).toHaveLength(MAX_RECENT_MEETINGS);
    expect(listA[0]?.meetingId).toBe(UUIDS[5]);
    expect(listA[0]?.title).toBe('Họp bí mật số 6');
    expect(listA.some((m) => m.meetingId === UUIDS[0])).toBe(false);

    const listB = await reloaded.list(keyB);
    expect(listB).toHaveLength(1);
    expect(listB[0]?.title).toBe('Họp tổ chức B');

    // Advance clock past 7 days: expired entries are pruned automatically.
    clock = NOW + RECENT_MEETING_MAX_AGE_MS + 1000;
    expect(await reloaded.list(keyA)).toEqual([]);
    expect(await reloaded.list(keyB)).toEqual([]);
  });

  it('stays strictly in-memory when OS encryption is unavailable (zero disk writes) and rejects invalid UUIDs', async () => {
    const mem = makeMemoryIo();
    const store = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(false), io: mem.io, now: () => NOW });
    const key = recentMeetingsKeyFor({ ludyUrl: 'https://app.ludy.vn', orgId: 'org-a', userId: 'u1' })!;

    await store.record(key, {
      meetingId: 'not-a-uuid',
      title: 'Invalid',
      recordedAtMs: NOW,
      lengthSeconds: 10,
    });
    expect(await store.list(key)).toEqual([]);

    await store.record(key, {
      meetingId: UUIDS[0]!.toUpperCase(),
      title: 'Bản ghi trong bộ nhớ',
      recordedAtMs: NOW,
      lengthSeconds: 45,
    });
    expect(mem.writes).toBe(0);
    expect(mem.files.size).toBe(0);
    const list = await store.list(key);
    expect(list).toHaveLength(1);
    expect(list[0]?.meetingId).toBe(UUIDS[0]);
  });

  it('does not latch loadedFromDisk when safeStorage starts unavailable and merges disk + in-memory entries on late unlock (#9957)', async () => {
    const mem = makeMemoryIo();
    let available = true;
    const toggleBox: SecretBox = {
      isAvailable: () => available,
      encrypt: (plain) => Uint8Array.from(Buffer.from(plain, 'utf8'), (b) => b ^ 0x5a),
      decrypt: (blob) => Buffer.from(Uint8Array.from(blob, (b) => b ^ 0x5a)).toString('utf8'),
    };
    const keyA = recentMeetingsKeyFor({ ludyUrl: 'https://app.ludy.vn', orgId: 'org-a', userId: 'u1' })!;
    const keyB = recentMeetingsKeyFor({ ludyUrl: 'https://app.ludy.vn', orgId: 'org-b', userId: 'u2' })!;

    // Seed prior encrypted disk history across two accounts.
    const seeder = createRecentMeetingsStore({ file: FILE, box: toggleBox, io: mem.io, now: () => NOW });
    await seeder.record(keyA, {
      meetingId: UUIDS[0]!,
      title: 'Cuộc họp cũ trên đĩa',
      recordedAtMs: NOW - 120_000,
      lengthSeconds: 180,
      status: 'completed',
    });
    await seeder.record(keyB, {
      meetingId: UUIDS[1]!,
      title: 'Cuộc họp tổ chức B',
      recordedAtMs: NOW - 90_000,
      lengthSeconds: 120,
      status: 'completed',
    });
    const writesAfterSeed = mem.writes;

    // App restarts while OS keychain / safeStorage is still locked.
    available = false;
    const store = createRecentMeetingsStore({ file: FILE, box: toggleBox, io: mem.io, now: () => NOW });
    expect(await store.list(keyA)).toEqual([]);
    await store.record(keyA, {
      meetingId: UUIDS[2]!,
      title: 'Cuộc họp ghi lúc khóa',
      recordedAtMs: NOW - 30_000,
      lengthSeconds: 95,
      status: 'uploaded',
    });
    expect(mem.writes).toBe(writesAfterSeed);

    // Keychain unlocks later: first access must load disk history, merge in-memory entries, and flush to disk without wiping prior history.
    available = true;
    const mergedA = await store.list(keyA);
    expect(mergedA.map((m) => m.meetingId)).toEqual([UUIDS[2], UUIDS[0]]);
    expect((await store.list(keyB)).map((m) => m.meetingId)).toEqual([UUIDS[1]]);

    // Even before any new record(), the late-unlocked flush persisted the merged in-memory + disk history.
    const reloadedAfterUnlock = createRecentMeetingsStore({ file: FILE, box: toggleBox, io: mem.io, now: () => NOW });
    expect((await reloadedAfterUnlock.list(keyA)).map((m) => m.meetingId)).toEqual([UUIDS[2], UUIDS[0]]);
    expect((await reloadedAfterUnlock.list(keyB)).map((m) => m.meetingId)).toEqual([UUIDS[1]]);

    // Recording another item persists the merged set (not just the new item).
    await store.record(keyA, {
      meetingId: UUIDS[3]!,
      title: 'Cuộc họp sau khi mở khóa',
      recordedAtMs: NOW - 10_000,
      lengthSeconds: 60,
      status: 'uploaded',
    });
    const reloaded = createRecentMeetingsStore({ file: FILE, box: toggleBox, io: mem.io, now: () => NOW });
    expect((await reloaded.list(keyA)).map((m) => m.meetingId)).toEqual([UUIDS[3], UUIDS[2], UUIDS[0]]);
    expect((await reloaded.list(keyB)).map((m) => m.meetingId)).toEqual([UUIDS[1]]);
  });
});

describe('createRecentMeetingsRefresher races (#9957)', () => {
  const NOW = Date.parse('2026-12-18T10:00:00.000Z');
  const FILE = '/tmp/recent-refresher-races.bin';
  const BASE_URL = 'https://app.ludy.vn';
  const TOKEN_1 = `crx_${'a'.repeat(43)}`;
  const TOKEN_2 = `crx_${'b'.repeat(43)}`;

  it('ignores stale 401 responses after token rotation or session invalidation without invoking onUnauthorized', async () => {
    const mem = makeMemoryIo();
    const store = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: mem.io, now: () => NOW });
    const keyA = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-a', userId: 'u1' })!;
    const keyB = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-b', userId: 'u2' })!;

    await store.record(keyA, {
      meetingId: UUIDS[0]!,
      title: 'Token 1 meeting',
      recordedAtMs: NOW - 10_000,
      lengthSeconds: 60,
      status: 'uploaded',
      tokenId: 'tok-1',
    });
    await store.record(keyA, {
      meetingId: UUIDS[1]!,
      title: 'Token 2 meeting',
      recordedAtMs: NOW - 5_000,
      lengthSeconds: 60,
      status: 'uploaded',
      tokenId: 'tok-2',
    });

    let sess: RecentMeetingsRefreshSession | null = {
      key: keyA,
      apiUrl: BASE_URL,
      token: TOKEN_1,
      tokenId: 'tok-1',
      meetingsEnabled: true,
    };
    let unauthorizedCalls = 0;
    const fetchGate: { resolve: ((res: DesktopMeetingStatusResult) => void) | null } = { resolve: null };
    const startGate: { notify: (() => void) | null } = { notify: null };
    const waitForFetch = (): Promise<void> =>
      new Promise<void>((resolve) => {
        startGate.notify = resolve;
      });

    const refresher = createRecentMeetingsRefresher({
      store,
      getSession: () => sess,
      isHomeVisible: () => true,
      fetchStatus: async () =>
        new Promise<DesktopMeetingStatusResult>((resolve) => {
          fetchGate.resolve = resolve;
          startGate.notify?.();
          startGate.notify = null;
        }),
      onUpdate: () => undefined,
      onUnauthorized: () => {
        unauthorizedCalls += 1;
      },
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    // Case 1: tokenId rotates in getSession() mid-flight before syncSession() runs -> stale 401 must be ignored.
    const started1 = waitForFetch();
    const run1 = refresher.refreshNow(true);
    await started1;
    sess = { key: keyA, apiUrl: BASE_URL, token: TOKEN_2, tokenId: 'tok-2', meetingsEnabled: true };
    fetchGate.resolve?.({ state: 'unauthorized' });
    await run1;
    expect(unauthorizedCalls).toBe(0);
    expect(refresher.isRefreshing()).toBe(false);

    // Case 2: syncSession() switches account mid-flight -> stale 401 must be ignored.
    const started2 = waitForFetch();
    const run2 = refresher.refreshNow(true);
    await started2;
    sess = { key: keyB, apiUrl: BASE_URL, token: TOKEN_2, tokenId: 'tok-b', meetingsEnabled: true };
    refresher.syncSession();
    fetchGate.resolve?.({ state: 'unauthorized' });
    await run2;
    expect(unauthorizedCalls).toBe(0);

    // Case 3: matching live session & token gets 401 -> invokes onUnauthorized once.
    sess = { key: keyA, apiUrl: BASE_URL, token: TOKEN_2, tokenId: 'tok-2', meetingsEnabled: true };
    const started3 = waitForFetch();
    const run3 = refresher.refreshNow(true);
    await started3;
    fetchGate.resolve?.({ state: 'unauthorized' });
    await run3;
    expect(unauthorizedCalls).toBe(1);

    refresher.stop();
  });

  it('does not coalesce stronger onHomeOpened() onto an in-flight background auto-poll', async () => {
    const mem = makeMemoryIo();
    const store = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: mem.io, now: () => NOW });
    const key = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-a', userId: 'u1' })!;

    await store.record(key, {
      meetingId: UUIDS[0]!,
      title: 'Pending upload',
      recordedAtMs: NOW - 10_000,
      lengthSeconds: 60,
      status: 'uploaded',
      tokenId: 'tok-1',
    });
    await store.record(key, {
      meetingId: UUIDS[1]!,
      title: 'Terminal deleted on web',
      recordedAtMs: NOW - 20_000,
      lengthSeconds: 120,
      status: 'completed',
      tokenId: 'tok-1',
    });

    const timerRef: { tick: (() => void) | null } = { tick: null };
    const fetchedIds: string[] = [];
    const updates: Array<{ items: RecentMeetingItem[]; refreshing: boolean }> = [];
    let holdFirstPoll = true;
    const firstPollGate: { release: (() => void) | null } = { release: null };
    let firstPollAborted = false;
    let resolveFirstPollStarted!: () => void;
    const firstPollStarted = new Promise<void>((resolve) => {
      resolveFirstPollStarted = resolve;
    });

    const refresher = createRecentMeetingsRefresher({
      store,
      getSession: () => ({ key, apiUrl: BASE_URL, token: TOKEN_1, tokenId: 'tok-1', meetingsEnabled: true }),
      isHomeVisible: () => true,
      fetchStatus: async (_apiUrl, _token, meetingId, signal) => {
        fetchedIds.push(meetingId);
        if (holdFirstPoll) {
          holdFirstPoll = false;
          resolveFirstPollStarted();
          await new Promise<void>((resolve) => {
            firstPollGate.release = resolve;
            signal.addEventListener(
              'abort',
              () => {
                firstPollAborted = true;
                resolve();
              },
              { once: true },
            );
          });
          return { state: 'unknown' };
        }
        if (meetingId === UUIDS[1]) return { state: 'not_found' };
        return {
          state: 'found',
          meetingId,
          status: 'processing',
          keepVideo: false,
          liveNotes: false,
          hasAudio: true,
          hasVideo: false,
          lengthSeconds: 60,
        };
      },
      onUpdate: (_k, items, refreshing) => updates.push({ items, refreshing }),
      setInterval: (cb) => {
        timerRef.tick = cb;
        return 1;
      },
      clearInterval: () => {
        timerRef.tick = null;
      },
    });

    // Arm background timer via onMeetingRecorded and fire an auto-poll (includeTerminal: false, syncUiOnSkip: false).
    refresher.onMeetingRecorded(key, UUIDS[0]!);
    expect(timerRef.tick).not.toBeNull();
    timerRef.tick?.();
    await firstPollStarted;
    expect(fetchedIds).toEqual([UUIDS[0]]);

    // While auto-poll is in flight, onHomeOpened() must abort it rather than coalescing, check terminal UUIDS[1], and update UI.
    const openedItems = await refresher.onHomeOpened();
    firstPollGate.release?.();
    expect(firstPollAborted).toBe(true);
    expect(fetchedIds).toContain(UUIDS[1]);
    expect(openedItems.map((m) => ({ id: m.meetingId, status: m.status }))).toEqual([
      { id: UUIDS[0], status: 'processing' },
    ]);
    expect(updates.at(-1)?.refreshing).toBe(false);
    expect(updates.at(-1)?.items.map((m) => m.meetingId)).toEqual([UUIDS[0]]);

    refresher.stop();
  });

  it('clears visible refresh UI state when syncSession aborts an active refresh for the same key', async () => {
    const mem = makeMemoryIo();
    const store = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: mem.io, now: () => NOW });
    const keyA = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-a', userId: 'u1' })!;
    const keyB = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-b', userId: 'u2' })!;

    await store.record(keyA, {
      meetingId: UUIDS[0]!,
      title: 'Meeting A',
      recordedAtMs: NOW - 10_000,
      lengthSeconds: 60,
      status: 'uploaded',
      tokenId: 'tok-1',
    });

    let sess: RecentMeetingsRefreshSession | null = {
      key: keyA,
      apiUrl: BASE_URL,
      token: TOKEN_1,
      tokenId: 'tok-1',
      meetingsEnabled: true,
    };
    const updates: Array<{ key: string; refreshing: boolean }> = [];
    const fetchGate: { release: (() => void) | null } = { release: null };
    const startGate: { notify: (() => void) | null } = { notify: null };
    const waitForFetch = (): Promise<void> =>
      new Promise<void>((resolve) => {
        startGate.notify = resolve;
      });

    const refresher = createRecentMeetingsRefresher({
      store,
      getSession: () => sess,
      isHomeVisible: () => true,
      fetchStatus: async (_apiUrl, _token, _meetingId, signal) => {
        startGate.notify?.();
        startGate.notify = null;
        await new Promise<void>((resolve) => {
          fetchGate.release = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { state: 'unknown' };
      },
      onUpdate: (k, _items, refreshing) => updates.push({ key: k, refreshing }),
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    // Case 1: meetingsEnabled turns off on the same visible key -> emits refreshing: false for keyA.
    const started1 = waitForFetch();
    const run1 = refresher.refreshNow(true);
    await started1;
    expect(refresher.isRefreshing()).toBe(true);
    expect(updates.at(-1)).toEqual({ key: keyA, refreshing: true });

    sess = { key: keyA, apiUrl: BASE_URL, token: TOKEN_1, tokenId: 'tok-1', meetingsEnabled: false };
    refresher.syncSession();
    fetchGate.release?.();
    await run1;
    await store.list(keyA);
    expect(refresher.isRefreshing()).toBe(false);
    expect(updates.at(-1)).toEqual({ key: keyA, refreshing: false });

    // Case 2: token rotates on the same visible key -> emits refreshing: false for keyA.
    sess = { key: keyA, apiUrl: BASE_URL, token: TOKEN_1, tokenId: 'tok-1', meetingsEnabled: true };
    const started2 = waitForFetch();
    const run2 = refresher.refreshNow(true);
    await started2;
    expect(updates.at(-1)).toEqual({ key: keyA, refreshing: true });

    sess = { key: keyA, apiUrl: BASE_URL, token: TOKEN_2, tokenId: 'tok-2', meetingsEnabled: true };
    refresher.syncSession();
    fetchGate.release?.();
    await run2;
    await store.list(keyA);
    expect(refresher.isRefreshing()).toBe(false);
    expect(updates.at(-1)).toEqual({ key: keyA, refreshing: false });

    // Case 3: switching to a different account key does NOT emit a clear update for the old keyA.
    sess = { key: keyA, apiUrl: BASE_URL, token: TOKEN_1, tokenId: 'tok-1', meetingsEnabled: true };
    const started3 = waitForFetch();
    const run3 = refresher.refreshNow(true);
    await started3;
    const countBeforeSwitch = updates.length;
    sess = { key: keyB, apiUrl: BASE_URL, token: TOKEN_2, tokenId: 'tok-b', meetingsEnabled: true };
    refresher.syncSession();
    fetchGate.release?.();
    await run3;
    await store.list(keyA);
    expect(updates.slice(countBeforeSwitch)).toEqual([]);

    refresher.stop();
  });
});

describe('recent meetings transient read failures and listener safety (#10121)', () => {
  const NOW = Date.parse('2026-12-13T10:00:00.000Z');
  const FILE = '/tmp/recent-meetings-10121.bin';
  const BASE = 'https://app.ludy.vn';
  const keyA = recentMeetingsKeyFor({ ludyUrl: BASE, orgId: 'org-a', userId: 'u1' })!;
  const keyB = recentMeetingsKeyFor({ ludyUrl: BASE, orgId: 'org-b', userId: 'u2' })!;

  const seedDisk = async (mem: ReturnType<typeof makeMemoryIo>): Promise<void> => {
    const seed = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: mem.io, now: () => NOW });
    await seed.record(keyA, { meetingId: UUIDS[0]!, title: 'A0', recordedAtMs: NOW - 3_000, lengthSeconds: 10 });
    await seed.record(keyA, { meetingId: UUIDS[1]!, title: 'A1', recordedAtMs: NOW - 2_000, lengthSeconds: 10 });
    await seed.record(keyB, { meetingId: UUIDS[2]!, title: 'B2', recordedAtMs: NOW - 1_000, lengthSeconds: 10 });
  };

  const failingReads = (mem: ReturnType<typeof makeMemoryIo>, failures: number): FileIO => {
    let left = failures;
    return {
      read: async (path: string) => {
        if (left > 0) {
          left -= 1;
          throw new Error('EIO');
        }
        return mem.io.read(path);
      },
      write: mem.io.write,
      remove: mem.io.remove,
    };
  };

  it('never overwrites or deletes the disk file after a transient read failure, then merges on recovery', async () => {
    const mem = makeMemoryIo();
    await seedDisk(mem);
    const before = Buffer.from(mem.files.get(FILE)!).toString('hex');
    const writesBefore = mem.writes;

    const store = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: failingReads(mem, 2), now: () => NOW });
    await store.record(keyA, { meetingId: UUIDS[3]!, title: 'A3', recordedAtMs: NOW - 500, lengthSeconds: 10 });
    await store.updateStatus(keyA, UUIDS[3]!, 'processing');
    expect(mem.writes).toBe(writesBefore);
    expect(Buffer.from(mem.files.get(FILE)!).toString('hex')).toBe(before);

    const items = await store.list(keyA);
    expect(items.map((m) => m.meetingId).sort()).toEqual([UUIDS[0]!, UUIDS[1]!, UUIDS[3]!].sort());
    expect(mem.files.has(FILE)).toBe(true);
  });

  it('does not resurrect pre-load remove() and clearAccount() once the disk file loads', async () => {
    const mem = makeMemoryIo();
    await seedDisk(mem);
    const store = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: failingReads(mem, 2), now: () => NOW });

    await store.remove(keyA, UUIDS[0]!);
    await store.clearAccount(keyB);
    expect(mem.writes).toBe(3);

    expect((await store.list(keyA)).map((m) => m.meetingId)).toEqual([UUIDS[1]]);
    expect(await store.list(keyB)).toEqual([]);

    const fresh = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: mem.io, now: () => NOW });
    expect((await fresh.list(keyA)).map((m) => m.meetingId)).toEqual([UUIDS[1]]);
    expect(await fresh.list(keyB)).toEqual([]);
  });

  it('loads before the invalid-UUID early return in remove()', async () => {
    const mem = makeMemoryIo();
    await seedDisk(mem);
    const store = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: mem.io, now: () => NOW });
    const res = await store.remove(keyA, 'not-a-uuid');
    expect(res.removed).toBe(false);
    expect(res.items.map((m) => m.meetingId).sort()).toEqual([UUIDS[0]!, UUIDS[1]!].sort());
  });

  const makeRefresher = (opts: {
    store: ReturnType<typeof createRecentMeetingsStore>;
    onUpdate: (key: string, items: RecentMeetingItem[], refreshing: boolean) => void;
    onUnauthorized?: () => void;
    fetchStatus?: (apiUrl: string, token: string, id: string, signal: AbortSignal) => Promise<DesktopMeetingStatusResult>;
  }) => {
    const sess: RecentMeetingsRefreshSession = {
      key: keyA,
      apiUrl: BASE,
      token: 'tok',
      tokenId: 'tok-1',
      meetingsEnabled: true,
    };
    return createRecentMeetingsRefresher({
      store: opts.store,
      getSession: () => sess,
      isHomeVisible: () => true,
      fetchStatus: opts.fetchStatus ?? (async () => ({ state: 'unknown' })),
      onUpdate: opts.onUpdate,
      onUnauthorized: opts.onUnauthorized,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });
  };

  it('suspend() during a forced refresh emits refreshing: false', async () => {
    const mem = makeMemoryIo();
    const store = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: mem.io, now: () => NOW });
    await store.record(keyA, {
      meetingId: UUIDS[0]!,
      title: 'A0',
      recordedAtMs: NOW - 1_000,
      lengthSeconds: 10,
      status: 'uploaded',
      tokenId: 'tok-1',
    });
    const updates: boolean[] = [];
    const started: { notify: (() => void) | null } = { notify: null };
    const refresher = makeRefresher({
      store,
      onUpdate: (_k, _items, refreshing) => updates.push(refreshing),
      fetchStatus: (_a, _t, _id, signal) =>
        new Promise<DesktopMeetingStatusResult>((resolve) => {
          started.notify?.();
          signal.addEventListener('abort', () => resolve({ state: 'unknown' }), { once: true });
        }),
    });
    const fetchStarted = new Promise<void>((resolve) => {
      started.notify = resolve;
    });
    const run = refresher.refreshNow(true);
    await fetchStarted;
    expect(updates.at(-1)).toBe(true);

    refresher.suspend();
    await run;
    await store.list(keyA);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(refresher.isRefreshing()).toBe(false);
    expect(updates.at(-1)).toBe(false);
    refresher.stop();
  });

  it('a throwing onUpdate listener does not skip onUnauthorized', async () => {
    const mem = makeMemoryIo();
    const store = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: mem.io, now: () => NOW });
    await store.record(keyA, {
      meetingId: UUIDS[0]!,
      title: 'A0',
      recordedAtMs: NOW - 1_000,
      lengthSeconds: 10,
      status: 'uploaded',
      tokenId: 'tok-1',
    });
    let unauthorized = 0;
    const refresher = makeRefresher({
      store,
      onUpdate: () => {
        throw new Error('listener boom');
      },
      onUnauthorized: () => {
        unauthorized += 1;
      },
      fetchStatus: async () => ({ state: 'unauthorized' }) as DesktopMeetingStatusResult,
    });
    await expect(refresher.refreshNow(true)).resolves.toBeDefined();
    expect(unauthorized).toBe(1);
    refresher.stop();
  });

  it('clears a pre-load remove() tombstone when the same meetingId is re-recorded before disk load', async () => {
    const mem = makeMemoryIo();
    await seedDisk(mem);
    const store = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: failingReads(mem, 2), now: () => NOW });

    await store.remove(keyA, UUIDS[0]!);
    await store.record(keyA, {
      meetingId: UUIDS[0]!,
      title: 'A0 re-recorded',
      recordedAtMs: NOW - 100,
      lengthSeconds: 25,
    });

    const items = await store.list(keyA);
    expect(items.map((m) => m.meetingId)).toEqual([UUIDS[0], UUIDS[1]]);
    expect(items[0]?.title).toBe('A0 re-recorded');

    const fresh = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: mem.io, now: () => NOW });
    const persisted = await fresh.list(keyA);
    expect(persisted.map((m) => m.meetingId)).toEqual([UUIDS[0], UUIDS[1]]);
    expect(persisted[0]?.title).toBe('A0 re-recorded');
  });

  it('suspend() followed by resume() + refreshNow(true) while store.list() is pending does not clobber the newer refresh', async () => {
    const mem = makeMemoryIo();
    const baseStore = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: mem.io, now: () => NOW });
    await baseStore.record(keyA, {
      meetingId: UUIDS[0]!,
      title: 'A0',
      recordedAtMs: NOW - 1_000,
      lengthSeconds: 10,
      status: 'uploaded',
      tokenId: 'tok-1',
    });

    let pauseNextList = false;
    const pausedList: { release: (() => void) | null } = { release: null };
    const gatedStore: ReturnType<typeof createRecentMeetingsStore> = {
      list: (accountKey) => {
        if (pauseNextList) {
          pauseNextList = false;
          return new Promise<RecentMeetingItem[]>((resolve) => {
            pausedList.release = () => {
              void baseStore.list(accountKey).then(resolve);
            };
          });
        }
        return baseStore.list(accountKey);
      },
      record: baseStore.record,
      updateStatus: baseStore.updateStatus,
      remove: baseStore.remove,
      clearAccount: baseStore.clearAccount,
    };

    const updates: Array<{ key: string; refreshing: boolean }> = [];
    const sess: RecentMeetingsRefreshSession = {
      key: keyA,
      apiUrl: BASE,
      token: 'tok',
      tokenId: 'tok-1',
      meetingsEnabled: true,
    };
    let fetchCount = 0;
    const fetch1Started: { notify: (() => void) | null } = { notify: null };
    const fetch2Started: { notify: (() => void) | null } = { notify: null };
    const fetch2Release: { release: (() => void) | null } = { release: null };

    const refresher = createRecentMeetingsRefresher({
      store: gatedStore,
      getSession: () => sess,
      isHomeVisible: () => false,
      fetchStatus: (_a, _t, _id, signal) => {
        fetchCount += 1;
        const callIndex = fetchCount;
        return new Promise<DesktopMeetingStatusResult>((resolve) => {
          if (callIndex === 1) {
            fetch1Started.notify?.();
          } else {
            fetch2Started.notify?.();
            fetch2Release.release = () => resolve({ state: 'unknown' });
          }
          signal.addEventListener('abort', () => resolve({ state: 'unknown' }), { once: true });
        });
      },
      onUpdate: (key, _items, refreshing) => updates.push({ key, refreshing }),
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    const waitFetch1 = new Promise<void>((resolve) => {
      fetch1Started.notify = resolve;
    });
    const run1 = refresher.refreshNow(true);
    await waitFetch1;
    expect(updates.at(-1)).toEqual({ key: keyA, refreshing: true });

    pauseNextList = true;
    refresher.suspend();
    expect(pausedList.release).not.toBeNull();

    refresher.resume();
    const waitFetch2 = new Promise<void>((resolve) => {
      fetch2Started.notify = resolve;
    });
    const run2 = refresher.refreshNow(true);
    await waitFetch2;
    expect(refresher.isRefreshing()).toBe(true);
    const countDuringRun2 = updates.length;
    expect(updates.at(-1)).toEqual({ key: keyA, refreshing: true });

    // Resolving suspend()'s stale store.list() must not emit refreshing: false over the active run2.
    pausedList.release?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(updates.slice(countDuringRun2)).toEqual([]);
    expect(refresher.isRefreshing()).toBe(true);

    fetch2Release.release?.();
    await run1;
    await run2;
    expect(refresher.isRefreshing()).toBe(false);
    expect(updates.at(-1)).toEqual({ key: keyA, refreshing: false });
    refresher.stop();
  });

  it('suspend() followed by stop() or account switch while store.list() is pending emits no stale update', async () => {
    const runCase = async (afterSuspend: (refresher: ReturnType<typeof createRecentMeetingsRefresher>, setSession: (s: RecentMeetingsRefreshSession) => void) => void) => {
      const mem = makeMemoryIo();
      const baseStore = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: mem.io, now: () => NOW });
      await baseStore.record(keyA, {
        meetingId: UUIDS[0]!,
        title: 'A0',
        recordedAtMs: NOW - 1_000,
        lengthSeconds: 10,
        status: 'uploaded',
        tokenId: 'tok-1',
      });

      let pauseNextList = false;
      const pausedList: { release: (() => void) | null } = { release: null };
      const gatedStore: ReturnType<typeof createRecentMeetingsStore> = {
        list: (accountKey) => {
          if (pauseNextList) {
            pauseNextList = false;
            return new Promise<RecentMeetingItem[]>((resolve) => {
              pausedList.release = () => {
                void baseStore.list(accountKey).then(resolve);
              };
            });
          }
          return baseStore.list(accountKey);
        },
        record: baseStore.record,
        updateStatus: baseStore.updateStatus,
        remove: baseStore.remove,
        clearAccount: baseStore.clearAccount,
      };

      let currentSession: RecentMeetingsRefreshSession = {
        key: keyA,
        apiUrl: BASE,
        token: 'tok',
        tokenId: 'tok-1',
        meetingsEnabled: true,
      };
      const updates: Array<{ key: string; refreshing: boolean }> = [];
      const started: { notify: (() => void) | null } = { notify: null };
      const refresher = createRecentMeetingsRefresher({
        store: gatedStore,
        getSession: () => currentSession,
        isHomeVisible: () => true,
        fetchStatus: (_a, _t, _id, signal) =>
          new Promise<DesktopMeetingStatusResult>((resolve) => {
            started.notify?.();
            signal.addEventListener('abort', () => resolve({ state: 'unknown' }), { once: true });
          }),
        onUpdate: (key, _items, refreshing) => updates.push({ key, refreshing }),
        setInterval: () => 1,
        clearInterval: () => undefined,
      });

      const waitFetch = new Promise<void>((resolve) => {
        started.notify = resolve;
      });
      const run = refresher.refreshNow(true);
      await waitFetch;
      expect(updates.at(-1)).toEqual({ key: keyA, refreshing: true });

      pauseNextList = true;
      refresher.suspend();
      expect(pausedList.release).not.toBeNull();
      const countBefore = updates.length;

      afterSuspend(refresher, (next) => {
        currentSession = next;
      });

      pausedList.release?.();
      await run;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(updates.slice(countBefore)).toEqual([]);
      refresher.stop();
    };

    await runCase((refresher) => {
      refresher.stop();
    });

    await runCase((_refresher, setSession) => {
      setSession({
        key: keyB,
        apiUrl: BASE,
        token: 'tok-b',
        tokenId: 'tok-b',
        meetingsEnabled: true,
      });
    });
  });

  it('runRefresh() early exit when meetingsEnabled flips false mid-load clears a pending refresh spinner', async () => {
    const mem = makeMemoryIo();
    const baseStore = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: mem.io, now: () => NOW });
    await baseStore.record(keyA, {
      meetingId: UUIDS[0]!,
      title: 'A0',
      recordedAtMs: NOW - 1_000,
      lengthSeconds: 10,
      status: 'uploaded',
      tokenId: 'tok-1',
    });

    const listGates: Array<() => void> = [];
    let gateLists = false;
    const gatedStore: ReturnType<typeof createRecentMeetingsStore> = {
      list: (accountKey) => {
        if (gateLists) {
          return new Promise<RecentMeetingItem[]>((resolve) => {
            listGates.push(() => {
              void baseStore.list(accountKey).then(resolve);
            });
          });
        }
        return baseStore.list(accountKey);
      },
      record: baseStore.record,
      updateStatus: baseStore.updateStatus,
      remove: baseStore.remove,
      clearAccount: baseStore.clearAccount,
    };

    let sess: RecentMeetingsRefreshSession = {
      key: keyA,
      apiUrl: BASE,
      token: 'tok',
      tokenId: 'tok-1',
      meetingsEnabled: true,
    };
    const updates: Array<{ key: string; refreshing: boolean }> = [];
    const started: { notify: (() => void) | null } = { notify: null };
    const refresher = createRecentMeetingsRefresher({
      store: gatedStore,
      getSession: () => sess,
      isHomeVisible: () => true,
      fetchStatus: (_a, _t, _id, signal) =>
        new Promise<DesktopMeetingStatusResult>((resolve) => {
          started.notify?.();
          signal.addEventListener('abort', () => resolve({ state: 'unknown' }), { once: true });
        }),
      onUpdate: (key, _items, refreshing) => updates.push({ key, refreshing }),
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    const waitFetch = new Promise<void>((resolve) => {
      started.notify = resolve;
    });
    const run1 = refresher.refreshNow(true);
    await waitFetch;
    expect(updates.at(-1)).toEqual({ key: keyA, refreshing: true });

    // Hide Home while store.list is gated so pendingUiRefreshClearKey remains set for keyA.
    gateLists = true;
    refresher.onHomeHidden();
    // Start a second refresh before onHomeHidden's clear resolves, then disable meetingsEnabled mid-load.
    const run2 = refresher.refreshNow(true);
    sess = { ...sess, meetingsEnabled: false };
    gateLists = false;
    while (listGates.length > 0) {
      listGates.shift()!();
    }

    await run1;
    await run2;
    expect(refresher.isRefreshing()).toBe(false);
    expect(updates.at(-1)).toEqual({ key: keyA, refreshing: false });
    refresher.stop();
  });
});

describe('recent meetings decrypt/parse failures with pending tombstones (#13318)', () => {
  const NOW = Date.parse('2026-12-13T10:00:00.000Z');
  const FILE = '/tmp/recent-meetings-13318.bin';
  const BASE = 'https://app.ludy.vn';
  const keyA = recentMeetingsKeyFor({ ludyUrl: BASE, orgId: 'org-a', userId: 'u1' })!;
  const keyB = recentMeetingsKeyFor({ ludyUrl: BASE, orgId: 'org-b', userId: 'u2' })!;
  const keyC = recentMeetingsKeyFor({ ludyUrl: BASE, orgId: 'org-c', userId: 'u3' })!;

  const makeTrackedIo = () => {
    const files = new Map<string, Uint8Array>();
    const state = {
      files,
      writes: 0,
      removes: 0,
      io: {
        read: async (path: string) => files.get(path) ?? null,
        write: async (path: string, data: Uint8Array) => {
          state.writes += 1;
          files.set(path, new Uint8Array(data));
        },
        remove: async (path: string) => {
          state.removes += 1;
          files.delete(path);
        },
      } satisfies FileIO,
    };
    return state;
  };

  const seedDisk = async (
    mem: ReturnType<typeof makeTrackedIo>,
    entries: Array<{ key: string; id: string; title: string; offsetMs: number }>,
  ): Promise<void> => {
    const seed = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: mem.io, now: () => NOW });
    for (const entry of entries) {
      await seed.record(entry.key, {
        meetingId: entry.id,
        title: entry.title,
        recordedAtMs: NOW - entry.offsetMs,
        lengthSeconds: 10,
      });
    }
  };

  it('preserves disk file and queues tombstones when decrypt throws after a read failure or on initial load', async () => {
    const mem = makeTrackedIo();
    await seedDisk(mem, [
      { key: keyA, id: UUIDS[0]!, title: 'A0', offsetMs: 3_000 },
      { key: keyA, id: UUIDS[1]!, title: 'A1', offsetMs: 2_000 },
      { key: keyB, id: UUIDS[2]!, title: 'B2', offsetMs: 1_000 },
      { key: keyC, id: UUIDS[3]!, title: 'C3', offsetMs: 500 },
    ]);
    const before = Buffer.from(mem.files.get(FILE)!).toString('hex');
    const writesBefore = mem.writes;
    const removesBefore = mem.removes;

    const baseBox = makeFakeBox(true);
    let failDecrypt = true;
    const flakyBox: SecretBox = {
      isAvailable: () => true,
      encrypt: baseBox.encrypt,
      decrypt: (blob) => {
        if (failDecrypt) throw new Error('keychain decrypt failed');
        return baseBox.decrypt(blob);
      },
    };

    const store = createRecentMeetingsStore({ file: FILE, box: flakyBox, io: mem.io, now: () => NOW });
    await store.remove(keyA, UUIDS[0]!);
    await store.clearAccount(keyB);
    await store.list(keyA);

    expect(mem.files.has(FILE)).toBe(true);
    expect(Buffer.from(mem.files.get(FILE)!).toString('hex')).toBe(before);
    expect(mem.writes).toBe(writesBefore);
    expect(mem.removes).toBe(removesBefore);

    // Once decryption succeeds, queued tombstones apply while unrelated accounts remain intact.
    failDecrypt = false;
    expect((await store.list(keyA)).map((m) => m.meetingId)).toEqual([UUIDS[1]]);
    expect(await store.list(keyB)).toEqual([]);
    expect((await store.list(keyC)).map((m) => m.meetingId)).toEqual([UUIDS[3]]);

    const reloaded = createRecentMeetingsStore({ file: FILE, box: baseBox, io: mem.io, now: () => NOW });
    expect((await reloaded.list(keyA)).map((m) => m.meetingId)).toEqual([UUIDS[1]]);
    expect(await reloaded.list(keyB)).toEqual([]);
    expect((await reloaded.list(keyC)).map((m) => m.meetingId)).toEqual([UUIDS[3]]);
  });

  it('preserves disk file and queues tombstones when decrypted payload is invalid JSON, bad envelope, or non-string', async () => {
    const mem = makeTrackedIo();
    await seedDisk(mem, [
      { key: keyA, id: UUIDS[0]!, title: 'A0', offsetMs: 3_000 },
      { key: keyA, id: UUIDS[1]!, title: 'A1', offsetMs: 2_000 },
      { key: keyB, id: UUIDS[2]!, title: 'B2', offsetMs: 1_000 },
    ]);
    const before = Buffer.from(mem.files.get(FILE)!).toString('hex');
    const writesBefore = mem.writes;
    const removesBefore = mem.removes;

    const baseBox = makeFakeBox(true);
    let mode: 'bad-json' | 'bad-envelope' | 'non-string' | 'ok' = 'bad-json';
    const flakyBox: SecretBox = {
      isAvailable: () => true,
      encrypt: baseBox.encrypt,
      decrypt: (blob) => {
        if (mode === 'bad-json') return '{not-json';
        if (mode === 'bad-envelope') return JSON.stringify({ v: 2, accounts: {} });
        if (mode === 'non-string') return null as unknown as string;
        return baseBox.decrypt(blob);
      },
    };

    const store = createRecentMeetingsStore({ file: FILE, box: flakyBox, io: mem.io, now: () => NOW });
    await store.remove(keyA, UUIDS[0]!);
    mode = 'bad-envelope';
    await store.list(keyA);
    mode = 'non-string';
    await store.list(keyB);

    expect(mem.files.has(FILE)).toBe(true);
    expect(Buffer.from(mem.files.get(FILE)!).toString('hex')).toBe(before);
    expect(mem.writes).toBe(writesBefore);
    expect(mem.removes).toBe(removesBefore);

    mode = 'ok';
    expect((await store.list(keyA)).map((m) => m.meetingId)).toEqual([UUIDS[1]]);
    expect((await store.list(keyB)).map((m) => m.meetingId)).toEqual([UUIDS[2]]);

    const reloaded = createRecentMeetingsStore({ file: FILE, box: baseBox, io: mem.io, now: () => NOW });
    expect((await reloaded.list(keyA)).map((m) => m.meetingId)).toEqual([UUIDS[1]]);
    expect((await reloaded.list(keyB)).map((m) => m.meetingId)).toEqual([UUIDS[2]]);
  });

  it('keeps tombstones queued for retry when persist() write fails after successful decrypt', async () => {
    const mem = makeTrackedIo();
    await seedDisk(mem, [
      { key: keyA, id: UUIDS[0]!, title: 'A0', offsetMs: 2_000 },
      { key: keyA, id: UUIDS[1]!, title: 'A1', offsetMs: 1_000 },
      { key: keyB, id: UUIDS[2]!, title: 'B2', offsetMs: 500 },
    ]);
    const before = Buffer.from(mem.files.get(FILE)!).toString('hex');

    let failRead = true;
    let failWrite = true;
    const flakyIo: FileIO = {
      read: async (path) => {
        if (failRead) {
          failRead = false;
          throw new Error('EIO');
        }
        return mem.io.read(path);
      },
      write: async (path, data) => {
        if (failWrite) {
          failWrite = false;
          throw new Error('ENOSPC');
        }
        await mem.io.write(path, data);
      },
      remove: mem.io.remove,
    };

    const store = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: flakyIo, now: () => NOW });
    await store.remove(keyA, UUIDS[0]!);

    // First load after read recovery decrypts and applies tombstone in memory, but persist write fails.
    expect((await store.list(keyA)).map((m) => m.meetingId)).toEqual([UUIDS[1]]);
    expect(Buffer.from(mem.files.get(FILE)!).toString('hex')).toBe(before);

    // Subsequent call retries persist() and flushes the queued tombstone to disk.
    expect((await store.list(keyA)).map((m) => m.meetingId)).toEqual([UUIDS[1]]);
    const reloaded = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: mem.io, now: () => NOW });
    expect((await reloaded.list(keyA)).map((m) => m.meetingId)).toEqual([UUIDS[1]]);
    expect((await reloaded.list(keyB)).map((m) => m.meetingId)).toEqual([UUIDS[2]]);
  });

  it('keeps tombstones queued for retry when persist() remove fails for the last remaining account', async () => {
    const mem = makeTrackedIo();
    await seedDisk(mem, [{ key: keyA, id: UUIDS[0]!, title: 'A0', offsetMs: 1_000 }]);

    let failRead = true;
    let failRemove = true;
    const flakyIo: FileIO = {
      read: async (path) => {
        if (failRead) {
          failRead = false;
          throw new Error('EIO');
        }
        return mem.io.read(path);
      },
      write: mem.io.write,
      remove: async (path) => {
        if (failRemove) {
          failRemove = false;
          throw new Error('EACCES');
        }
        await mem.io.remove(path);
      },
    };

    const store = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: flakyIo, now: () => NOW });
    await store.clearAccount(keyA);

    expect(await store.list(keyA)).toEqual([]);
    expect(mem.files.has(FILE)).toBe(true);

    expect(await store.list(keyA)).toEqual([]);
    expect(mem.files.has(FILE)).toBe(false);
  });

  it('quarantines a permanently unreadable file on record() so new history persists', async () => {
    const mem = makeTrackedIo();
    await seedDisk(mem, [{ key: keyB, id: UUIDS[2]!, title: 'B2 old', offsetMs: 1_000 }]);
    const before = Buffer.from(mem.files.get(FILE)!).toString('hex');

    const baseBox = makeFakeBox(true);
    const alwaysFailDecrypt: SecretBox = {
      isAvailable: () => true,
      encrypt: baseBox.encrypt,
      decrypt: () => {
        throw new Error('rotated OS key');
      },
    };

    const store = createRecentMeetingsStore({ file: FILE, box: alwaysFailDecrypt, io: mem.io, now: () => NOW });
    await store.remove(keyA, UUIDS[0]!);
    expect(Buffer.from(mem.files.get(FILE)!).toString('hex')).toBe(before);

    await store.record(keyA, {
      meetingId: UUIDS[1]!,
      title: 'A1 new',
      recordedAtMs: NOW - 500,
      lengthSeconds: 42,
    });

    expect(mem.files.has(`${FILE}.corrupt`)).toBe(true);
    expect(Buffer.from(mem.files.get(`${FILE}.corrupt`)!).toString('hex')).toBe(before);

    const reloaded = createRecentMeetingsStore({ file: FILE, box: baseBox, io: mem.io, now: () => NOW });
    expect((await reloaded.list(keyA)).map((m) => m.meetingId)).toEqual([UUIDS[1]]);
    expect(await reloaded.list(keyB)).toEqual([]);
  });

  it('leaves the original unreadable file untouched when quarantine write or encrypt fails during record()', async () => {
    const mem = makeTrackedIo();
    await seedDisk(mem, [{ key: keyB, id: UUIDS[2]!, title: 'B2 old', offsetMs: 1_000 }]);
    const before = Buffer.from(mem.files.get(FILE)!).toString('hex');

    const baseBox = makeFakeBox(true);
    const failQuarantineIo: FileIO = {
      read: mem.io.read,
      write: async (path, data) => {
        if (path === `${FILE}.corrupt`) throw new Error('EACCES');
        await mem.io.write(path, data);
      },
      remove: mem.io.remove,
    };
    const alwaysFailDecrypt: SecretBox = {
      isAvailable: () => true,
      encrypt: baseBox.encrypt,
      decrypt: () => {
        throw new Error('decrypt boom');
      },
    };

    const store1 = createRecentMeetingsStore({ file: FILE, box: alwaysFailDecrypt, io: failQuarantineIo, now: () => NOW });
    await store1.record(keyA, { meetingId: UUIDS[1]!, title: 'A1', recordedAtMs: NOW - 500, lengthSeconds: 10 });
    expect(Buffer.from(mem.files.get(FILE)!).toString('hex')).toBe(before);

    const failEncryptBox: SecretBox = {
      isAvailable: () => true,
      encrypt: () => {
        throw new Error('encrypt boom');
      },
      decrypt: () => {
        throw new Error('decrypt boom');
      },
    };
    const store2 = createRecentMeetingsStore({ file: FILE, box: failEncryptBox, io: mem.io, now: () => NOW });
    await store2.record(keyA, { meetingId: UUIDS[1]!, title: 'A1', recordedAtMs: NOW - 500, lengthSeconds: 10 });
    expect(Buffer.from(mem.files.get(FILE)!).toString('hex')).toBe(before);
  });

  it('retries post-load remove() and clearAccount() deletions when persist() fails transiently', async () => {
    const mem = makeTrackedIo();
    await seedDisk(mem, [
      { key: keyA, id: UUIDS[0]!, title: 'A0', offsetMs: 2_000 },
      { key: keyA, id: UUIDS[1]!, title: 'A1', offsetMs: 1_000 },
      { key: keyB, id: UUIDS[2]!, title: 'B2', offsetMs: 500 },
    ]);

    let failNextWrite = false;
    let failNextRemove = false;
    const flakyIo: FileIO = {
      read: mem.io.read,
      write: async (path, data) => {
        if (failNextWrite) {
          failNextWrite = false;
          throw new Error('ENOSPC');
        }
        await mem.io.write(path, data);
      },
      remove: async (path) => {
        if (failNextRemove) {
          failNextRemove = false;
          throw new Error('EACCES');
        }
        await mem.io.remove(path);
      },
    };

    const store = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: flakyIo, now: () => NOW });
    expect((await store.list(keyA)).map((m) => m.meetingId)).toEqual([UUIDS[1], UUIDS[0]]);

    // Post-load remove() fails write -> next list() retries and persists it.
    failNextWrite = true;
    expect((await store.remove(keyA, UUIDS[0]!)).removed).toBe(true);
    const midReload = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: mem.io, now: () => NOW });
    expect((await midReload.list(keyA)).map((m) => m.meetingId)).toEqual([UUIDS[1], UUIDS[0]]);

    await store.list(keyA);
    const afterRemoveReload = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: mem.io, now: () => NOW });
    expect((await afterRemoveReload.list(keyA)).map((m) => m.meetingId)).toEqual([UUIDS[1]]);

    // Post-load clearAccount() leaving one account fails write -> next list() retries.
    failNextWrite = true;
    await store.clearAccount(keyB);
    await store.list(keyA);
    const afterClearBReload = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(true), io: mem.io, now: () => NOW });
    expect(await afterClearBReload.list(keyB)).toEqual([]);

    // Post-load clearAccount() on last remaining account fails remove -> next list() retries and deletes file.
    failNextRemove = true;
    await store.clearAccount(keyA);
    expect(mem.files.has(FILE)).toBe(true);
    await store.list(keyA);
    expect(mem.files.has(FILE)).toBe(false);
  });
});
