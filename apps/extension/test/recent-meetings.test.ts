// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for per-account recent recorded meetings history, status mapping, URL safety, and API parsing (#8684).
import { describe, expect, it, vi } from 'vitest';
import { createClient } from '../src/api.ts';
import {
  applyRecentMeetingServerStatus,
  categorizeRecentStatus,
  clearRecentMeetingsForAccount,
  clearRecentMeetingsForOrg,
  countRecentMeetings,
  filterRecentMeetings,
  isTerminalRecentStatus,
  loadRecentMeetings,
  mapServerStatusToRecent,
  MAX_RECENT_ACCOUNTS,
  MAX_RECENT_MEETINGS,
  meetingWebUrl,
  RECENT_MEETING_FILTER_IDS,
  RECENT_MEETING_MAX_AGE_MS,
  RECENT_MEETING_MAX_FUTURE_SKEW_MS,
  RECENT_MEETINGS_KEY,
  recentMeetingsAccountKey,
  recentMeetingsToCheck,
  recordRecentMeeting,
  removeRecentMeeting,
  sanitizeRecentMeetingEntry,
  updateRecentMeetingStatus,
  type RecentMeetingEntry,
} from '../src/recent-meetings.ts';
import type { StorageArea } from '../src/state.ts';
import { ENGLISH, VIETNAMESE } from '../src/strings.ts';

function memoryStorage(): StorageArea {
  const data = new Map<string, unknown>();
  return {
    async get(keys) {
      if (keys == null) return Object.fromEntries(data.entries());
      const list = Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const k of list) {
        if (data.has(k)) out[k] = data.get(k);
      }
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v));
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) data.delete(k);
    },
  };
}

const ID_1 = '11111111-1111-4111-8111-111111111111';
const ID_2 = '22222222-2222-4222-8222-222222222222';
const ID_3 = '33333333-3333-4333-8333-333333333333';
const ID_4 = '44444444-4444-4444-8444-444444444444';
const ID_5 = '55555555-5555-4555-8555-555555555555';
const ID_6 = '66666666-6666-4666-8666-666666666666';

describe('recentMeetingsAccountKey & meetingWebUrl (#8684)', () => {
  it('requires appAddress, apiAddress, orgId, and tokenId for strict per-account isolation', () => {
    expect(
      recentMeetingsAccountKey({
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        orgId: 'org-1',
        tokenId: 'tok-1',
      }),
    ).toBe('https://app.ludy.vn|https://api.ludy.vn|org-1|tok-1');
    expect(
      recentMeetingsAccountKey({
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        orgId: 'org-1',
        tokenId: null,
      }),
    ).toBeNull();
    expect(
      recentMeetingsAccountKey({
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        orgId: '',
        tokenId: 'tok-1',
      }),
    ).toBeNull();
  });

  it('builds safe meeting URLs and rejects invalid origins, slugs, or non-UUID IDs', () => {
    expect(meetingWebUrl('https://app.ludy.vn', 'cong-ty-dos', ID_1)).toBe(
      `https://app.ludy.vn/o/cong-ty-dos/meetings/${ID_1}`,
    );
    expect(meetingWebUrl('http://127.0.0.1:5173', 'local-org', ID_1.toUpperCase())).toBe(
      `http://127.0.0.1:5173/o/local-org/meetings/${ID_1}`,
    );
    expect(meetingWebUrl('http://evil.example.com', 'org', ID_1)).toBeNull();
    expect(meetingWebUrl('javascript:alert(1)', 'org', ID_1)).toBeNull();
    expect(meetingWebUrl('https://app.ludy.vn', '../other', ID_1)).toBeNull();
    expect(meetingWebUrl('https://app.ludy.vn', 'org', 'not-a-uuid')).toBeNull();
  });
});

describe('recent meetings storage & retention (#8684)', () => {
  it('caps at 5 newest items per account, strips control chars, isolates accounts, and prunes expired items', async () => {
    const area = memoryStorage();
    const now = Date.parse('2026-12-14T10:00:00Z');
    const keyA = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-a',
      tokenId: 'tok-a',
    });
    const keyB = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-b',
      tokenId: 'tok-b',
    });

    const ids = [ID_1, ID_2, ID_3, ID_4, ID_5, ID_6];
    for (let i = 0; i < ids.length; i += 1) {
      await recordRecentMeeting(
        area,
        keyA,
        {
          meetingId: ids[i]!,
          title: `Meeting\n\t #${i + 1}`,
          recordedAtMs: now - (ids.length - i) * 60_000,
          lengthSeconds: 120 + i,
        },
        now,
      );
    }

    await recordRecentMeeting(
      area,
      keyB,
      {
        meetingId: ID_1,
        title: 'Org B Secret',
        recordedAtMs: now,
        lengthSeconds: 60,
      },
      now,
    );

    const listA = await loadRecentMeetings(area, keyA, now);
    expect(listA).toHaveLength(MAX_RECENT_MEETINGS);
    expect(listA.map((item) => item.meetingId)).toEqual([ID_6, ID_5, ID_4, ID_3, ID_2]);
    expect(listA[0]?.title).toBe('Meeting #6');

    const listB = await loadRecentMeetings(area, keyB, now);
    expect(listB).toHaveLength(1);
    expect(listB[0]?.title).toBe('Org B Secret');

    // Status update and removal stay scoped to keyA.
    const updated = await updateRecentMeetingStatus(area, keyA, ID_6, 'completed', 245, now);
    expect(updated.changed).toBe(true);
    expect(updated.items[0]).toMatchObject({ meetingId: ID_6, status: 'completed', lengthSeconds: 245 });

    const removed = await removeRecentMeeting(area, keyA, ID_5, now);
    expect(removed.removed).toBe(true);
    expect(removed.items.some((x) => x.meetingId === ID_5)).toBe(false);

    // Clearing org A removes only org A, keeping org B intact.
    await clearRecentMeetingsForOrg(area, {
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-a',
    }, now);
    expect(await loadRecentMeetings(area, keyA, now)).toEqual([]);
    expect(await loadRecentMeetings(area, keyB, now)).toHaveLength(1);

    await clearRecentMeetingsForAccount(area, keyB, now);
    expect(await loadRecentMeetings(area, keyB, now)).toEqual([]);

    // Retention pruning after > 7 days removes expired items both in memory and on disk (#10081).
    await recordRecentMeeting(
      area,
      keyA,
      { meetingId: ID_6, title: 'Expiring meeting', recordedAtMs: now, lengthSeconds: 90 },
      now,
    );
    expect(await loadRecentMeetings(area, keyA, now + RECENT_MEETING_MAX_AGE_MS + 60_000)).toEqual([]);
    expect(await area.get(RECENT_MEETINGS_KEY)).toEqual({});
  });

  it('serializes concurrent storage mutations without losing updates and prunes beyond 20 accounts', async () => {
    const raw = memoryStorage();
    // Inject an artificial async yield on `get` to force overlapping RMW calls without a queue to clobber each other.
    const slowArea: StorageArea = {
      async get(keys) {
        const res = await raw.get(keys);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return res;
      },
      set: (items) => raw.set(items),
      remove: (keys) => raw.remove(keys),
    };
    const now = Date.parse('2026-12-14T10:00:00Z');
    const key = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-race',
      tokenId: 'tok-race',
    });

    await Promise.all([
      recordRecentMeeting(slowArea, key, { meetingId: ID_1, title: 'One', recordedAtMs: now - 3000, lengthSeconds: 10 }, now),
      recordRecentMeeting(slowArea, key, { meetingId: ID_2, title: 'Two', recordedAtMs: now - 2000, lengthSeconds: 20 }, now),
      recordRecentMeeting(slowArea, key, { meetingId: ID_3, title: 'Three', recordedAtMs: now - 1000, lengthSeconds: 30 }, now),
    ]);
    await Promise.all([
      updateRecentMeetingStatus(slowArea, key, ID_1, 'processing', 15, now),
      updateRecentMeetingStatus(slowArea, key, ID_2, 'completed', 25, now),
      removeRecentMeeting(slowArea, key, ID_3, now),
    ]);

    const final = await loadRecentMeetings(slowArea, key, now);
    expect(final.map((x) => ({ id: x.meetingId, status: x.status, len: x.lengthSeconds }))).toEqual([
      { id: ID_2, status: 'completed', len: 25 },
      { id: ID_1, status: 'processing', len: 15 },
    ]);

    // 20-account LRU cap: add 22 distinct accounts and verify oldest 2 are pruned.
    const lruArea = memoryStorage();
    for (let i = 0; i < 22; i += 1) {
      const k = recentMeetingsAccountKey({
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        orgId: `org-${i}`,
        tokenId: `tok-${i}`,
      });
      await recordRecentMeeting(
        lruArea,
        k,
        { meetingId: ID_1, title: `Org ${i}`, recordedAtMs: now - (22 - i) * 1000, lengthSeconds: 30 },
        now,
      );
    }
    const oldestKey = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-0',
      tokenId: 'tok-0',
    });
    const newestKey = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-21',
      tokenId: 'tok-21',
    });
    expect(await loadRecentMeetings(lruArea, oldestKey, now)).toEqual([]);
    expect(await loadRecentMeetings(lruArea, newestKey, now)).toHaveLength(1);
  });

  it('sanitizes corrupt entries safely and rejects invalid IDs or timestamps', () => {
    const now = Date.parse('2026-12-14T10:00:00Z');
    expect(sanitizeRecentMeetingEntry(null, now)).toBeNull();
    expect(sanitizeRecentMeetingEntry({ meetingId: 'bad', recordedAtMs: now }, now)).toBeNull();
    expect(sanitizeRecentMeetingEntry({ meetingId: ID_1, recordedAtMs: -1 }, now)).toBeNull();
    expect(
      sanitizeRecentMeetingEntry(
        { meetingId: ID_1, title: '   ', recordedAtMs: now, lengthSeconds: -5, status: 'weird' },
        now,
      ),
    ).toEqual({
      meetingId: ID_1,
      title: 'Cuộc họp',
      recordedAtMs: now,
      lengthSeconds: 0,
      status: 'uploaded',
    });
  });
});

describe('status mapping & extensionMeetingStatus API (#8684)', () => {
  it('maps server statuses and classifies terminal states', () => {
    expect(mapServerStatusToRecent({ status: 'ready', hasAudio: true, hasVideo: false })).toBe('uploaded');
    expect(mapServerStatusToRecent({ status: 'processing', hasAudio: true, hasVideo: false })).toBe('processing');
    expect(mapServerStatusToRecent({ status: 'completed', hasAudio: true, hasVideo: false })).toBe('completed');
    expect(mapServerStatusToRecent({ status: 'error', hasAudio: true, hasVideo: false })).toBe('error');

    expect(isTerminalRecentStatus('uploaded')).toBe(false);
    expect(isTerminalRecentStatus('processing')).toBe(false);
    expect(isTerminalRecentStatus('completed')).toBe(true);
    expect(isTerminalRecentStatus('error')).toBe(true);
  });

  it('parses extensionMeetingStatus strictly and preserves extensionMeetingOwned compatibility', async () => {
    const makeClient = (statusCode: number, payload: unknown) =>
      createClient('https://api.ludy.vn', 'tok', async () =>
        new Response(JSON.stringify(payload), {
          status: statusCode,
          headers: { 'content-type': 'application/json' },
        }),
      );

    const found = await makeClient(200, {
      json: {
        meetingId: ID_1,
        status: 'processing',
        keepVideo: false,
        liveNotes: true,
        hasAudio: true,
        hasVideo: false,
        lengthSeconds: 184,
      },
    }).extensionMeetingStatus(ID_1);
    expect(found).toEqual({
      state: 'found',
      meetingId: ID_1,
      status: 'processing',
      keepVideo: false,
      liveNotes: true,
      hasAudio: true,
      hasVideo: false,
      lengthSeconds: 184,
    });

    expect(
      await makeClient(200, {
        json: {
          meetingId: ID_2,
          status: 'completed',
          keepVideo: false,
          liveNotes: false,
          hasAudio: true,
          hasVideo: false,
        },
      }).extensionMeetingStatus(ID_1),
    ).toEqual({ state: 'unknown' });

    expect(
      await makeClient(200, {
        json: {
          meetingId: ID_1,
          status: 'unknown_status',
          keepVideo: false,
          liveNotes: false,
          hasAudio: true,
          hasVideo: false,
        },
      }).extensionMeetingStatus(ID_1),
    ).toEqual({ state: 'unknown' });

    expect(await makeClient(404, { code: 'MEETING_NOT_FOUND' }).extensionMeetingStatus(ID_1)).toEqual({
      state: 'not_found',
    });
    expect(await makeClient(404, { code: 'MEETING_NOT_FOUND' }).extensionMeetingOwned(ID_1)).toBe('not_owned');
    expect(await makeClient(401, { code: 'UNAUTHORIZED' }).extensionMeetingStatus(ID_1)).toEqual({
      state: 'unauthorized',
    });
    expect(await makeClient(401, { code: 'UNAUTHORIZED' }).extensionMeetingOwned(ID_1)).toBe('unknown');
    expect(await createClient('https://api.ludy.vn', null, async () => new Response('{}', { status: 200 })).extensionMeetingStatus(ID_1)).toEqual({
      state: 'unauthorized',
    });
    expect(await createClient('https://api.ludy.vn', null, async () => new Response('{}', { status: 200 })).extensionMeetingOwned(ID_1)).toBe('unknown');
    expect(await makeClient(403, { code: 'FORBIDDEN' }).extensionMeetingStatus(ID_1)).toEqual({
      state: 'unknown',
    });
    expect(await makeClient(403, { code: 'FORBIDDEN' }).extensionMeetingOwned(ID_1)).toBe('unknown');
    expect(await makeClient(503, { code: 'BUSY' }).extensionMeetingStatus(ID_1)).toEqual({ state: 'unknown' });
    expect(await makeClient(503, { code: 'BUSY' }).extensionMeetingOwned(ID_1)).toBe('unknown');
  });

  it('keeps VI and EN recent-recordings copy in parity', () => {
    expect(VIETNAMESE.recentTitle).toBeTruthy();
    expect(ENGLISH.recentTitle).toBeTruthy();
    expect(Object.keys(VIETNAMESE.recentStatus).sort()).toEqual(Object.keys(ENGLISH.recentStatus).sort());
  });
});

describe('a finished meeting that was deleted or expired leaves the list (#8861)', () => {
  const NOW = Date.parse('2026-12-14T10:00:00Z');
  const key = recentMeetingsAccountKey({ appAddress: 'https://app.ludy.vn', apiAddress: 'https://api.ludy.vn', orgId: 'org-a', tokenId: 'tok-a' });
  const otherKey = recentMeetingsAccountKey({ appAddress: 'https://app.ludy.vn', apiAddress: 'https://api.ludy.vn', orgId: 'org-b', tokenId: 'tok-b' });
  const seed = async () => {
    const area = memoryStorage();
    const statuses = [
      [ID_1, 'completed'],
      [ID_2, 'error'],
      [ID_3, 'processing'],
      [ID_4, 'uploaded'],
    ] as const;
    for (const [i, [meetingId, status]] of statuses.entries()) {
      await recordRecentMeeting(area, key, { meetingId, title: `Họp ${i + 1}`, recordedAtMs: NOW - (i + 1) * 60_000, lengthSeconds: 60, status }, NOW);
    }
    return area;
  };
  const ids = async (area: StorageArea) => (await loadRecentMeetings(area, key, NOW)).map((entry) => entry.meetingId);
  const found = (status: 'ready' | 'processing' | 'completed' | 'error', lengthSeconds: number | null = 60) => ({ state: 'found' as const, status, hasAudio: true, hasVideo: false, lengthSeconds });

  it('asks about every entry that this popup has not asked about yet, finished ones included, and about all of them on Refresh', async () => {
    const area = await seed();
    const items = await loadRecentMeetings(area, key, NOW);
    expect(items.map((entry) => entry.status).sort()).toEqual(['completed', 'error', 'processing', 'uploaded']);
    // A new popup: nothing checked, so a finished entry is asked about too (it used to be skipped for the whole seven days).
    expect(recentMeetingsToCheck(items, key!, new Set(), false).map((entry) => entry.meetingId).sort()).toEqual([ID_1, ID_2, ID_3, ID_4]);
    // Once asked in this popup, an entry is not asked again by the automatic refresh, finished or not; the keys are per account.
    const checked = new Set([`${key}|${ID_1}`, `${key}|${ID_3}`, `${otherKey}|${ID_2}`]);
    expect(recentMeetingsToCheck(items, key!, checked, false).map((entry) => entry.meetingId).sort()).toEqual([ID_2, ID_4]);
    // Refresh asks about all, whatever was checked.
    expect(recentMeetingsToCheck(items, key!, checked, true)).toHaveLength(4);
    expect(recentMeetingsToCheck([], key!, new Set(), false)).toEqual([]);
  });

  it('removes a finished entry (completed or error) when the server answers 404, and keeps the others', async () => {
    const area = await seed();
    expect(await applyRecentMeetingServerStatus(area, key, ID_1, { state: 'not_found' }, NOW)).toBe(true);
    expect(await ids(area)).toEqual([ID_2, ID_3, ID_4]);
    expect(await applyRecentMeetingServerStatus(area, key, ID_2, { state: 'not_found' }, NOW)).toBe(true);
    expect(await ids(area)).toEqual([ID_3, ID_4]);
    // An entry already gone is no change; an unfinished one is removed by the same answer.
    expect(await applyRecentMeetingServerStatus(area, key, ID_1, { state: 'not_found' }, NOW)).toBe(false);
    expect(await applyRecentMeetingServerStatus(area, key, ID_3, { state: 'not_found' }, NOW)).toBe(true);
    expect(await ids(area)).toEqual([ID_4]);
    // The title is gone from storage, not only hidden: nothing of the removed entries is left in the stored envelope.
    const stored = JSON.stringify((await area.get(RECENT_MEETINGS_KEY))[RECENT_MEETINGS_KEY]);
    expect(stored).not.toContain('Họp 1');
    expect(stored).not.toContain('Họp 2');
    expect(stored).not.toContain('Họp 3');
    // Another account's list is untouched by a removal from this one.
    await recordRecentMeeting(area, otherKey, { meetingId: ID_1, title: 'Họp của org khác', recordedAtMs: NOW - 1000, lengthSeconds: 30, status: 'completed' }, NOW);
    expect(await applyRecentMeetingServerStatus(area, key, ID_4, { state: 'not_found' }, NOW)).toBe(true);
    expect((await loadRecentMeetings(area, otherKey, NOW)).map((entry) => entry.title)).toEqual(['Họp của org khác']);
  });

  it('keeps a finished entry when the answer is not a 404 (unauthorized, 403, offline, server error, bad reply), and updates one that is found (#9971)', async () => {
    const area = await seed();
    expect(await applyRecentMeetingServerStatus(area, key, ID_1, { state: 'unknown' }, NOW)).toBe(false);
    expect(await applyRecentMeetingServerStatus(area, key, ID_2, { state: 'unknown' }, NOW)).toBe(false);
    expect(await applyRecentMeetingServerStatus(area, key, ID_1, { state: 'unauthorized' }, NOW)).toBe(false);
    expect(await applyRecentMeetingServerStatus(area, key, ID_2, { state: 'unauthorized' }, NOW)).toBe(false);
    // End-to-end with createClient: transient 401 and 403 never wipe stored recent meetings.
    const status401 = await createClient('https://api.ludy.vn', 'tok', async () =>
      new Response(JSON.stringify({ code: 'UNAUTHORIZED' }), { status: 401 }),
    ).extensionMeetingStatus(ID_1);
    const status403 = await createClient('https://api.ludy.vn', 'tok', async () =>
      new Response(JSON.stringify({ code: 'FORBIDDEN' }), { status: 403 }),
    ).extensionMeetingStatus(ID_2);
    expect(status401).toEqual({ state: 'unauthorized' });
    expect(status403).toEqual({ state: 'unknown' });
    expect(await applyRecentMeetingServerStatus(area, key, ID_1, status401, NOW)).toBe(false);
    expect(await applyRecentMeetingServerStatus(area, key, ID_2, status403, NOW)).toBe(false);
    expect(await ids(area)).toEqual([ID_1, ID_2, ID_3, ID_4]);
    // Found and unchanged: nothing to write. Found with a new status or length: written.
    expect(await applyRecentMeetingServerStatus(area, key, ID_1, found('completed', 60), NOW)).toBe(false);
    expect(await applyRecentMeetingServerStatus(area, key, ID_3, found('completed', 125), NOW)).toBe(true);
    const items = await loadRecentMeetings(area, key, NOW);
    expect(items.find((entry) => entry.meetingId === ID_3)).toMatchObject({ status: 'completed', lengthSeconds: 125 });
    expect(items).toHaveLength(4);
  });

  it('does nothing without an account key or for an id that is not a meeting id', async () => {
    const area = await seed();
    expect(await applyRecentMeetingServerStatus(area, null, ID_1, { state: 'not_found' }, NOW)).toBe(false);
    expect(await applyRecentMeetingServerStatus(area, key, 'not-a-uuid', found('completed'), NOW)).toBe(false);
    expect(await ids(area)).toEqual([ID_1, ID_2, ID_3, ID_4]);
  });
});

describe('recent recordings triage status filters (#9708)', () => {
  const sample: RecentMeetingEntry[] = [
    { meetingId: ID_1, title: 'Họp xong', recordedAtMs: 4000, lengthSeconds: 120, status: 'completed' },
    { meetingId: ID_2, title: 'Đang dịch', recordedAtMs: 3000, lengthSeconds: 90, status: 'processing' },
    { meetingId: ID_3, title: 'Mới tải lên', recordedAtMs: 2000, lengthSeconds: 60, status: 'uploaded' },
    { meetingId: ID_4, title: 'Họp lỗi', recordedAtMs: 1000, lengthSeconds: 30, status: 'error' },
  ];

  it('categorizes statuses, counts buckets, and filters without mutating input', () => {
    expect(RECENT_MEETING_FILTER_IDS).toEqual(['all', 'ready', 'processing', 'error']);
    expect(categorizeRecentStatus('completed')).toBe('ready');
    expect(categorizeRecentStatus('uploaded')).toBe('processing');
    expect(categorizeRecentStatus('processing')).toBe('processing');
    expect(categorizeRecentStatus('error')).toBe('error');

    expect(countRecentMeetings(sample)).toEqual({ all: 4, ready: 1, processing: 2, error: 1 });
    expect(countRecentMeetings([])).toEqual({ all: 0, ready: 0, processing: 0, error: 0 });

    const allFiltered = filterRecentMeetings(sample, 'all');
    expect(allFiltered).toEqual(sample);
    expect(allFiltered).not.toBe(sample);
    expect(filterRecentMeetings(sample, 'ready').map((x) => x.meetingId)).toEqual([ID_1]);
    expect(filterRecentMeetings(sample, 'processing').map((x) => x.meetingId)).toEqual([ID_2, ID_3]);
    expect(filterRecentMeetings(sample, 'error').map((x) => x.meetingId)).toEqual([ID_4]);
  });

  interface FakeNode {
    tag: string;
    id: string;
    className: string;
    value: string;
    disabled: boolean;
    hidden: boolean;
    attributes: Record<string, string>;
    children: Array<FakeNode | string>;
    listeners: Map<string, Array<() => void>>;
    isConnected: boolean;
    textContent: string;
    setAttribute: (k: string, v: string) => void;
    removeAttribute: (k: string) => void;
    append: (...items: Array<FakeNode | string>) => void;
    replaceChildren: (...items: Array<FakeNode | string>) => void;
    addEventListener: (event: string, cb: () => void) => void;
    after: () => void;
    remove: () => void;
    focus: () => void;
    click: () => void;
    selectOption: (next: string) => void;
  }

  function makeFakeDom() {
    const idMap = new Map<string, FakeNode>();
    const rootRef: { current: FakeNode | null } = { current: null };
    const markConnected = (n: FakeNode, connected: boolean) => {
      n.isConnected = connected;
      for (const c of n.children) if (typeof c !== 'string') markConnected(c, connected);
    };
    const rebuild = () => {
      idMap.clear();
      const visit = (n: FakeNode) => {
        if (n.id) idMap.set(n.id, n);
        for (const c of n.children) if (typeof c !== 'string') visit(c);
      };
      if (rootRef.current) visit(rootRef.current);
    };
    const makeNode = (tag: string): FakeNode => {
      const node: FakeNode = {
        tag,
        id: '',
        className: '',
        value: '',
        disabled: false,
        hidden: false,
        attributes: {},
        children: [],
        listeners: new Map(),
        isConnected: false,
        get textContent() {
          return node.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
        },
        set textContent(next: string) {
          node.children = next ? [next] : [];
        },
        setAttribute(k, v) {
          node.attributes[k] = v;
          if (k === 'id') {
            node.id = v;
            idMap.set(v, node);
          } else if (k === 'class') {
            node.className = v;
          } else if (k === 'value') {
            node.value = v;
          }
        },
        removeAttribute(k) {
          delete node.attributes[k];
        },
        append(...items) {
          for (const item of items) {
            node.children.push(item);
            if (typeof item !== 'string') markConnected(item, node.isConnected);
          }
        },
        replaceChildren(...items) {
          for (const c of node.children) if (typeof c !== 'string') markConnected(c, false);
          node.children = [];
          node.append(...items);
          rebuild();
        },
        addEventListener(event, cb) {
          const list = node.listeners.get(event) ?? [];
          list.push(cb);
          node.listeners.set(event, list);
        },
        after() {},
        remove() {},
        focus() {},
        click() {
          for (const cb of node.listeners.get('click') ?? []) cb();
        },
        selectOption(next) {
          node.value = next;
          for (const cb of node.listeners.get('change') ?? []) cb();
        },
      };
      return node;
    };
    const root = makeNode('div');
    root.id = 'root';
    root.isConnected = true;
    rootRef.current = root;
    return { root, idMap, makeNode };
  }

  function findByClass(node: FakeNode, cls: string): FakeNode[] {
    const out: FakeNode[] = [];
    if (node.className.split(/\s+/).includes(cls)) out.push(node);
    for (const c of node.children) if (typeof c !== 'string') out.push(...findByClass(c, cls));
    return out;
  }

  async function mountRecentPopup(opts: {
    recentByOrg: Record<string, RecentMeetingEntry[]>;
    agendaEvents?: Array<{ id: string; title: string; startsAt: string; endsAt: string; joinHost: string | null }>;
    clipboardWriteText?: (text: string) => Promise<void>;
    orgSlugs?: Record<string, string>;
  }) {
    vi.resetModules();
    const { root, idMap, makeNode } = makeFakeDom();
    const now = Date.now();
    const copiedTexts: string[] = [];
    const accounts: Record<string, { orgId: string; orgSlug: string; orgName: string; token: string; tokenId: string; expiresAt: string }> = {};
    const recentAccounts: Record<string, RecentMeetingEntry[]> = {};
    for (const [orgId, list] of Object.entries(opts.recentByOrg)) {
      const tokenId = `tok-${orgId}`;
      accounts[orgId] = {
        orgId,
        orgSlug: opts.orgSlugs?.[orgId] ?? orgId,
        orgName: orgId.toUpperCase(),
        token: `crx_${orgId}_${'a'.repeat(35)}`,
        tokenId,
        expiresAt: '2028-01-01T00:00:00.000Z',
      };
      const key = recentMeetingsAccountKey({
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        orgId,
        tokenId,
      })!;
      recentAccounts[key] = list.map((item) => ({ ...item, recordedAtMs: now - item.recordedAtMs }));
    }
    const orgIds = Object.keys(accounts);
    const localData: Record<string, unknown> = {
      'ludy-extension-state': {
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        activeOrg: orgIds[0],
        accounts,
        enabled: { meetings: true },
      },
      [RECENT_MEETINGS_KEY]: { v: 1, accounts: recentAccounts },
    };

    vi.stubGlobal('document', {
      getElementById: (id: string) => (id === 'root' ? root : (idMap.get(id) ?? null)),
      createElement: (tag: string) => makeNode(tag),
    });
    vi.stubGlobal('IDBKeyRange', { bound: (lower: unknown, upper: unknown) => ({ lower, upper }) });
    vi.stubGlobal('indexedDB', {
      databases: async () => [],
      open: () => {
        const db = {
          objectStoreNames: { contains: () => true },
          onversionchange: null as null | (() => void),
          close: () => undefined,
          transaction: () => ({
            oncomplete: null as null | (() => void),
            onerror: null as null | (() => void),
            onabort: null as null | (() => void),
            error: null as null | Error,
            objectStore: () => ({
              getAll: () => {
                const req = { result: [] as unknown[], onsuccess: null as null | (() => void), onerror: null as null | (() => void) };
                queueMicrotask(() => req.onsuccess?.());
                return req;
              },
            }),
          }),
        };
        const openReq = { result: db, onsuccess: null as null | (() => void), onerror: null as null | (() => void), onupgradeneeded: null as null | (() => void) };
        queueMicrotask(() => openReq.onsuccess?.());
        return openReq;
      },
    });
    vi.stubGlobal('navigator', {
      language: 'vi',
      userAgent: 'Chrome',
      clipboard: {
        writeText: async (text: string) => {
          copiedTexts.push(text);
          if (opts.clipboardWriteText) return opts.clipboardWriteText(text);
        },
      },
    });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      const matched = Object.values(accounts).find((acc) => auth === `Bearer ${acc.token}`) ?? Object.values(accounts)[0]!;
      if (url.endsWith('/api/extension/me')) {
        return new Response(
          JSON.stringify({
            tokenId: matched.tokenId,
            orgId: matched.orgId,
            orgSlug: matched.orgSlug,
            orgName: matched.orgName,
            scopes: opts.agendaEvents ? ['meetings', 'agenda'] : ['meetings'],
            expiresAt: '2028-01-01T00:00:00.000Z',
            features: { meetings: true, agenda: Boolean(opts.agendaEvents), notes: false },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/rpc/meetings/agenda/next')) {
        return new Response(
          JSON.stringify({ json: { enabled: true, events: opts.agendaEvents ?? [] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/rpc/meetings/agenda/prep')) {
        return new Response(
          JSON.stringify({ json: { enabled: true, items: [] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/config')) {
        return new Response(JSON.stringify({ uploads: 'direct', modules: ['meetings'] }), { status: 200 });
      }
      return new Response('{}', { status: 503 });
    });
    vi.stubGlobal('chrome', {
      i18n: { getUILanguage: () => 'vi' },
      runtime: {
        getManifest: () => ({ web_accessible_resources: [] }),
        getURL: (p: string) => `chrome-extension://test/${p}`,
        sendMessage: async () => ({ ok: true }),
      },
      storage: {
        local: {
          get: async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.filter((k) => k in localData).map((k) => [k, localData[k]]));
          },
          set: async (items: Record<string, unknown>) => Object.assign(localData, items),
          remove: async (key: string) => {
            delete localData[key];
          },
        },
        session: { get: async () => ({}), set: async () => undefined, remove: async () => undefined },
      },
      permissions: { contains: async () => true, request: async () => true, remove: async () => true },
      tabs: { query: async () => [], create: async () => undefined },
    });

    await import('../src/popup.ts');
    await vi.waitFor(() => {
      expect(idMap.get('recent-meetings')).toBeDefined();
    });
    return { root, idMap, copiedTexts };
  }

  const settleRecent = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 15));
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  };

  it('hides #recent-filters when fewer than 2 items exist, renders live filter pills + countdown badge when >= 2, and resets on org switch (#9708)', async () => {
    try {
      const single = await mountRecentPopup({
        recentByOrg: {
          org1: [{ meetingId: ID_1, title: 'Một cuộc họp', recordedAtMs: 60_000, lengthSeconds: 60, status: 'completed' }],
        },
      });
      expect(single.idMap.get('recent-filters')).toBeUndefined();
      expect(findByClass(single.root, 'recent-item')).toHaveLength(1);
    } finally {
      await settleRecent();
      vi.unstubAllGlobals();
    }

    const now = Date.now();
    try {
      const multi = await mountRecentPopup({
        recentByOrg: {
          org1: [
            { meetingId: ID_1, title: 'Họp xong', recordedAtMs: 10_000, lengthSeconds: 120, status: 'completed' },
            { meetingId: ID_2, title: 'Đang xử lý', recordedAtMs: 20_000, lengthSeconds: 90, status: 'processing' },
            { meetingId: ID_3, title: 'Vừa tải lên', recordedAtMs: 30_000, lengthSeconds: 60, status: 'uploaded' },
          ],
          org2: [
            { meetingId: ID_4, title: 'Org 2 Xong', recordedAtMs: 10_000, lengthSeconds: 45, status: 'completed' },
            { meetingId: ID_5, title: 'Org 2 Lỗi', recordedAtMs: 20_000, lengthSeconds: 50, status: 'error' },
          ],
        },
        agendaEvents: [
          {
            id: ID_6,
            title: 'Họp giao ban',
            startsAt: new Date(now + 3 * 60_000).toISOString(),
            endsAt: new Date(now + 33 * 60_000).toISOString(),
            joinHost: 'meet.google.com',
          },
        ],
      });

      // Countdown badge renders inside .agenda-event.
      const countdownBadges = findByClass(multi.root, 'agenda-countdown');
      expect(countdownBadges).toHaveLength(1);
      expect(countdownBadges[0]?.attributes['data-tone']).toBe('imminent');
      expect(countdownBadges[0]?.textContent).toBe('Còn 3 phút');

      // Filter pills render with live counts inside #recent-meetings-body.
      expect(multi.idMap.get('recent-filters')).toBeDefined();
      expect(multi.idMap.get('recent-filter-all')?.attributes['aria-pressed']).toBe('true');
      expect(multi.idMap.get('recent-filter-all')?.textContent).toBe('Tất cả3');
      expect(multi.idMap.get('recent-filter-ready')?.textContent).toBe('Sẵn sàng1');
      expect(multi.idMap.get('recent-filter-processing')?.textContent).toBe('Đang xử lý2');
      expect(multi.idMap.get('recent-filter-error')?.textContent).toBe('Lỗi0');
      expect(findByClass(multi.root, 'recent-item')).toHaveLength(3);

      // Filter to Ready -> shows 1 item.
      multi.idMap.get('recent-filter-ready')!.click();
      expect(multi.idMap.get('recent-filter-ready')?.attributes['aria-pressed']).toBe('true');
      expect(multi.idMap.get('recent-filter-all')?.attributes['aria-pressed']).toBe('false');
      expect(findByClass(multi.root, 'recent-item')).toHaveLength(1);
      expect(multi.idMap.get('recent-empty')?.hidden).toBe(true);

      // Filter to Error (0 items) -> shows #recent-empty copy.
      multi.idMap.get('recent-filter-error')!.click();
      expect(findByClass(multi.root, 'recent-item')).toHaveLength(0);
      expect(multi.idMap.get('recent-list')?.hidden).toBe(true);
      expect(multi.idMap.get('recent-empty')?.hidden).toBe(false);
      expect(multi.idMap.get('recent-empty')?.textContent).toBe(VIETNAMESE.recentFilterEmpty.error);

      // Switching org resets filter back to 'all'.
      multi.idMap.get('org')!.selectOption('org2');
      await vi.waitFor(() => {
        expect(multi.idMap.get('recent-filter-all')?.textContent).toBe('Tất cả2');
      });
      expect(multi.idMap.get('recent-filter-all')?.attributes['aria-pressed']).toBe('true');
      expect(multi.idMap.get('recent-filter-error')?.attributes['aria-pressed']).toBe('false');
      expect(findByClass(multi.root, 'recent-item')).toHaveLength(2);

      // Selecting a non-default filter on org2 and signing out resets filter back to 'all' for remaining org1.
      multi.idMap.get('recent-filter-error')!.click();
      expect(multi.idMap.get('recent-filter-error')?.attributes['aria-pressed']).toBe('true');
      expect(findByClass(multi.root, 'recent-item')).toHaveLength(1);
      multi.idMap.get('sign-out')!.click();
      await vi.waitFor(() => {
        expect(multi.idMap.get('recent-filter-all')?.textContent).toBe('Tất cả3');
      });
      expect(multi.idMap.get('recent-filter-all')?.attributes['aria-pressed']).toBe('true');
      expect(multi.idMap.get('recent-filter-error')?.attributes['aria-pressed']).toBe('false');
      expect(findByClass(multi.root, 'recent-item')).toHaveLength(3);
    } finally {
      await settleRecent();
      vi.unstubAllGlobals();
    }
  });

  it('copies validated meetingWebUrl on 1-click Copy link beside Open with aria-live status and stale-async/org-switch guards (#9716)', async () => {
    let mode: 'ok' | 'fail' | 'defer' = 'ok';
    let releaseClip: (() => void) | null = null;
    try {
      const ui = await mountRecentPopup({
        recentByOrg: {
          org1: [
            { meetingId: ID_1, title: 'Họp chốt đơn', recordedAtMs: 10_000, lengthSeconds: 120, status: 'completed' },
            { meetingId: ID_2, title: 'Họp tuần', recordedAtMs: 20_000, lengthSeconds: 90, status: 'processing' },
          ],
          org2: [
            { meetingId: ID_4, title: 'Họp org 2', recordedAtMs: 10_000, lengthSeconds: 45, status: 'completed' },
          ],
        },
        clipboardWriteText: async () => {
          if (mode === 'fail') throw new Error('clipboard denied');
          if (mode === 'defer') {
            await new Promise<void>((resolve) => {
              releaseClip = resolve;
            });
          }
        },
      });

      const copyBtns = findByClass(ui.root, 'recent-copy-link');
      const openBtns = findByClass(ui.root, 'recent-open');
      expect(copyBtns).toHaveLength(2);
      expect(openBtns).toHaveLength(2);
      expect(copyBtns[0]?.textContent).toBe(VIETNAMESE.recentCopyLink);
      expect(copyBtns[0]?.attributes['aria-label']).toBe(`${VIETNAMESE.recentCopyLink}: Họp chốt đơn`);

      const statusEl = ui.idMap.get('recent-copy-status')!;
      expect(statusEl.attributes.role).toBe('status');
      expect(statusEl.attributes['aria-live']).toBe('polite');
      expect(statusEl.hidden).toBe(true);

      // 1. Copy succeeds and writes exact meetingWebUrl.
      copyBtns[0]!.click();
      await vi.waitFor(() => {
        expect(statusEl.hidden).toBe(false);
        expect(statusEl.textContent).toBe(VIETNAMESE.recentLinkCopied);
      });
      expect(ui.copiedTexts[0]).toBe(`https://app.ludy.vn/o/org1/meetings/${ID_1}`);

      // 2. Copy failure announces error status.
      mode = 'fail';
      copyBtns[1]!.click();
      await vi.waitFor(() => {
        expect(statusEl.textContent).toBe(VIETNAMESE.recentLinkCopyFailed);
        expect(statusEl.className).toContain('is-error');
      });

      // 3. Switching filter clears status.
      ui.idMap.get('recent-filter-ready')!.click();
      expect(statusEl.hidden).toBe(true);
      expect(statusEl.textContent).toBe('');

      // 4. Stale async guard on org switch: deferred copy from org1 must not leak status into org2.
      mode = 'defer';
      const filteredCopyBtns = findByClass(ui.root, 'recent-copy-link');
      filteredCopyBtns[0]!.click();
      await vi.waitFor(() => {
        expect(releaseClip).not.toBeNull();
      });
      ui.idMap.get('org')!.selectOption('org2');
      await vi.waitFor(() => {
        const nextStatus = ui.idMap.get('recent-copy-status');
        expect(nextStatus).toBeDefined();
        expect(nextStatus).not.toBe(statusEl);
      });
      releaseClip!();
      await Promise.resolve();
      await Promise.resolve();
      expect(statusEl.hidden).toBe(true);
      expect(ui.idMap.get('recent-copy-status')?.hidden).toBe(true);
    } finally {
      await settleRecent();
      vi.unstubAllGlobals();
    }

    // 5. Invalid org slug (meetingWebUrl -> null) hides both Copy link and Open buttons.
    try {
      const invalidSlugUi = await mountRecentPopup({
        recentByOrg: {
          org1: [{ meetingId: ID_1, title: 'Unsafe slug', recordedAtMs: 10_000, lengthSeconds: 60, status: 'completed' }],
        },
        orgSlugs: { org1: '../evil' },
      });
      expect(findByClass(invalidSlugUi.root, 'recent-copy-link')).toHaveLength(0);
      expect(findByClass(invalidSlugUi.root, 'recent-open')).toHaveLength(0);
    } finally {
      await settleRecent();
      vi.unstubAllGlobals();
    }
  });
});

describe('recent meetings disk-persisted pruning (#10081)', () => {
  const KEY = 'https://app.ludy.vn|https://api.ludy.vn|org-1|tok-1';
  const OTHER_KEY = 'https://app.ludy.vn|https://api.ludy.vn|org-2|tok-2';
  const ABSENT_KEY = 'https://app.ludy.vn|https://api.ludy.vn|org-absent|tok-absent';
  const NOW = 1_800_000_000_000;
  const stored = (accounts: Record<string, unknown>) => ({ v: 1, accounts });
  const entry = (
    id: string,
    recordedAtMs: number,
    extra: Partial<RecentMeetingEntry> = {},
  ): RecentMeetingEntry => ({
    meetingId: id,
    title: 'Meeting title',
    recordedAtMs,
    lengthSeconds: 60,
    status: 'completed',
    ...extra,
  });

  it('serializes loadRecentMeetings behind a queued clear and a queued record', async () => {
    const area = memoryStorage();
    await recordRecentMeeting(area, KEY, entry(ID_1, NOW - 1000), NOW);
    const clearing = clearRecentMeetingsForAccount(area, KEY, NOW);
    const loadAfterClear = loadRecentMeetings(area, KEY, NOW);
    const recording = recordRecentMeeting(area, KEY, entry(ID_2, NOW - 500), NOW);
    const loadAfterRecord = loadRecentMeetings(area, KEY, NOW);
    await clearing;
    expect(await loadAfterClear).toEqual([]);
    await recording;
    expect((await loadAfterRecord).map((e) => e.meetingId)).toEqual([ID_2]);
  });

  it('prunes expired, far-future, invalid-key, and empty accounts from disk on load and skips writes on clean reads', async () => {
    const area = memoryStorage();
    await area.set({
      [RECENT_MEETINGS_KEY]: stored({
        [KEY]: [
          entry(ID_1, NOW - RECENT_MEETING_MAX_AGE_MS - 10, { title: 'Expired secret' }),
          entry(ID_2, NOW - 1000, { title: 'Live meeting' }),
          entry(ID_3, NOW + RECENT_MEETING_MAX_FUTURE_SKEW_MS + 60_000, { title: 'Future spoof' }),
        ],
        [OTHER_KEY]: [],
        'malformed-key': [entry(ID_4, NOW - 1000)],
      }),
    });
    const setSpy = vi.spyOn(area, 'set');
    const removeSpy = vi.spyOn(area, 'remove');

    expect((await loadRecentMeetings(area, KEY, NOW)).map((e) => e.meetingId)).toEqual([ID_2]);
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledTimes(0);

    const raw = (await area.get(RECENT_MEETINGS_KEY))[RECENT_MEETINGS_KEY] as {
      accounts: Record<string, RecentMeetingEntry[]>;
    };
    expect(Object.keys(raw.accounts)).toEqual([KEY]);
    expect(raw.accounts[KEY]).toHaveLength(1);
    expect(JSON.stringify(raw)).not.toContain('Expired secret');
    expect(JSON.stringify(raw)).not.toContain('Future spoof');

    // Subsequent clean read writes nothing.
    expect((await loadRecentMeetings(area, KEY, NOW)).map((e) => e.meetingId)).toEqual([ID_2]);
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledTimes(0);

    // Loading after 7 days removes RECENT_MEETINGS_KEY completely from storage.
    expect(await loadRecentMeetings(area, KEY, NOW + RECENT_MEETING_MAX_AGE_MS + 10)).toEqual([]);
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(await area.get(RECENT_MEETINGS_KEY)).toEqual({});
  });

  it('prunes excess accounts beyond MAX_RECENT_ACCOUNTS and corrupt envelopes on load', async () => {
    const area = memoryStorage();
    const accounts: Record<string, unknown[]> = {};
    for (let i = 0; i < MAX_RECENT_ACCOUNTS + 2; i += 1) {
      const k = `https://app.ludy.vn|https://api.ludy.vn|org-${i}|tok-${i}`;
      accounts[k] = [entry(ID_1, NOW - (MAX_RECENT_ACCOUNTS + 2 - i) * 1000)];
    }
    await area.set({ [RECENT_MEETINGS_KEY]: stored(accounts) });
    const setSpy = vi.spyOn(area, 'set');
    const newestKey = `https://app.ludy.vn|https://api.ludy.vn|org-${MAX_RECENT_ACCOUNTS + 1}|tok-${MAX_RECENT_ACCOUNTS + 1}`;

    expect(await loadRecentMeetings(area, newestKey, NOW)).toHaveLength(1);
    expect(setSpy).toHaveBeenCalledTimes(1);
    const raw = (await area.get(RECENT_MEETINGS_KEY))[RECENT_MEETINGS_KEY] as { accounts: Record<string, unknown[]> };
    expect(Object.keys(raw.accounts)).toHaveLength(MAX_RECENT_ACCOUNTS);

    // Corrupt non-object envelope stored under RECENT_MEETINGS_KEY is removed on load.
    const corruptArea = memoryStorage();
    await corruptArea.set({ [RECENT_MEETINGS_KEY]: 'corrupt-envelope' });
    expect(await loadRecentMeetings(corruptArea, KEY, NOW)).toEqual([]);
    expect(await corruptArea.get(RECENT_MEETINGS_KEY)).toEqual({});
  });

  it('tolerates write-back errors or read-only storage areas during loadRecentMeetings pruning', async () => {
    const failingWriteArea: StorageArea = {
      async get() {
        return {
          [RECENT_MEETINGS_KEY]: stored({
            [KEY]: [entry(ID_1, NOW - RECENT_MEETING_MAX_AGE_MS - 10), entry(ID_2, NOW - 1000)],
          }),
        };
      },
      async set() {
        throw new Error('quota exceeded');
      },
      async remove() {
        throw new Error('quota exceeded');
      },
    };
    expect((await loadRecentMeetings(failingWriteArea, KEY, NOW)).map((e) => e.meetingId)).toEqual([ID_2]);

    const readOnlyArea = {
      async get() {
        return {
          [RECENT_MEETINGS_KEY]: stored({
            [KEY]: [entry(ID_1, NOW - RECENT_MEETING_MAX_AGE_MS - 10), entry(ID_2, NOW - 1000)],
          }),
        };
      },
    } as unknown as StorageArea;
    expect((await loadRecentMeetings(readOnlyArea, KEY, NOW)).map((e) => e.meetingId)).toEqual([ID_2]);
  });

  it('persists 7-day pruning on no-op mutator calls without rewriting clean storage', async () => {
    const seedExpired = async () => {
      const area = memoryStorage();
      await area.set({
        [RECENT_MEETINGS_KEY]: stored({
          [KEY]: [entry(ID_1, NOW - RECENT_MEETING_MAX_AGE_MS - 10, { title: 'Stale title' })],
        }),
      });
      return area;
    };

    // No-op recordRecentMeeting (rejected far-future item) still purges expired disk entries.
    const areaRecord = await seedExpired();
    expect(
      await recordRecentMeeting(
        areaRecord,
        KEY,
        entry(ID_2, NOW + RECENT_MEETING_MAX_FUTURE_SKEW_MS + 60_000),
        NOW,
      ),
    ).toEqual([]);
    expect(await areaRecord.get(RECENT_MEETINGS_KEY)).toEqual({});

    // No-op updateRecentMeetingStatus (target already expired) purges expired disk entries.
    const areaUpdate = await seedExpired();
    expect(await updateRecentMeetingStatus(areaUpdate, KEY, ID_1, 'completed', 60, NOW)).toEqual({
      changed: false,
      items: [],
    });
    expect(await areaUpdate.get(RECENT_MEETINGS_KEY)).toEqual({});

    // No-op removeRecentMeeting (target already expired) purges expired disk entries.
    const areaRemove = await seedExpired();
    expect(await removeRecentMeeting(areaRemove, KEY, ID_1, NOW)).toEqual({
      removed: false,
      items: [],
    });
    expect(await areaRemove.get(RECENT_MEETINGS_KEY)).toEqual({});

    // No-op clearRecentMeetingsForAccount / clearRecentMeetingsForOrg on unrelated account purges expired disk entries.
    const areaClearAcct = await seedExpired();
    await clearRecentMeetingsForAccount(areaClearAcct, ABSENT_KEY, NOW);
    expect(await areaClearAcct.get(RECENT_MEETINGS_KEY)).toEqual({});

    const areaClearOrg = await seedExpired();
    await clearRecentMeetingsForOrg(
      areaClearOrg,
      { appAddress: 'https://app.ludy.vn', apiAddress: 'https://api.ludy.vn', orgId: 'org-absent' },
      NOW,
    );
    expect(await areaClearOrg.get(RECENT_MEETINGS_KEY)).toEqual({});

    // Clean storage: no-op mutators perform zero writes.
    const cleanArea = memoryStorage();
    await recordRecentMeeting(cleanArea, KEY, entry(ID_2, NOW - 1000), NOW);
    const setSpy = vi.spyOn(cleanArea, 'set');
    const removeSpy = vi.spyOn(cleanArea, 'remove');
    await recordRecentMeeting(cleanArea, KEY, entry(ID_3, NOW + RECENT_MEETING_MAX_FUTURE_SKEW_MS + 60_000), NOW);
    await updateRecentMeetingStatus(cleanArea, KEY, ID_3, 'completed', 60, NOW);
    await removeRecentMeeting(cleanArea, KEY, ID_3, NOW);
    await clearRecentMeetingsForAccount(cleanArea, ABSENT_KEY, NOW);
    await clearRecentMeetingsForOrg(
      cleanArea,
      { appAddress: 'https://app.ludy.vn', apiAddress: 'https://api.ludy.vn', orgId: 'org-absent' },
      NOW,
    );
    expect(setSpy).not.toHaveBeenCalled();
    expect(removeSpy).not.toHaveBeenCalled();
  });
});
