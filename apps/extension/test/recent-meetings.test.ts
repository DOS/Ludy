// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for per-account recent recorded meetings history, status mapping, URL safety, and API parsing (#8684).
import { describe, expect, it } from 'vitest';
import { createClient } from '../src/api.ts';
import {
  applyRecentMeetingServerStatus,
  clearRecentMeetingsForAccount,
  clearRecentMeetingsForOrg,
  isTerminalRecentStatus,
  loadRecentMeetings,
  mapServerStatusToRecent,
  MAX_RECENT_MEETINGS,
  meetingWebUrl,
  RECENT_MEETING_MAX_AGE_MS,
  RECENT_MEETINGS_KEY,
  recentMeetingsAccountKey,
  recentMeetingsToCheck,
  recordRecentMeeting,
  removeRecentMeeting,
  sanitizeRecentMeetingEntry,
  updateRecentMeetingStatus,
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

    // Retention pruning after > 7 days.
    expect(await loadRecentMeetings(area, keyA, now + RECENT_MEETING_MAX_AGE_MS + 60_000)).toEqual([]);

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

  it('keeps a finished entry when the answer is not a 404 (offline, server error, bad reply), and updates one that is found', async () => {
    const area = await seed();
    expect(await applyRecentMeetingServerStatus(area, key, ID_1, { state: 'unknown' }, NOW)).toBe(false);
    expect(await applyRecentMeetingServerStatus(area, key, ID_2, { state: 'unknown' }, NOW)).toBe(false);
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
