// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { createMeetingsCache, MAX_DETAIL_AGE_MS, truncateText } from '../src/screens/meetings/cache.ts';
import type { MeetingDetail, MeetingListItem, MeetingResults } from '../src/screens/meetings/model.ts';
import { MEETINGS_PAGE_LIMIT } from '../src/screens/meetings/model.ts';
import { memoryStore, SERVER } from './helpers.ts';

// The clock of the cache in these tests: a little after the fixed save times below, so no copy is old.
const NOW = 1_764_500_100_000;
const scope = { serverUrl: SERVER, orgSlug: 'org-alpha', userId: 'user-1' } as const;

function makeMeetingListItem(index: number): MeetingListItem {
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    title: `Cuộc họp số ${index}`,
    language: 'vi',
    visibility: 'attendees',
    status: 'completed',
    recorderUserId: '00000000-0000-4000-8000-000000000901',
    startedAt: '2026-12-01T08:00:00.000Z',
    endedAt: '2026-12-01T08:30:00.000Z',
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: 'Phòng A',
    audioRetentionDate: '2026-12-31',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: null,
    readersCount: 2,
    createdAt: '2026-12-01T07:55:00.000Z',
    updatedAt: '2026-12-01T08:35:00.000Z',
    labels: ['Kinh doanh'],
  };
}

function makeMeetingDetail(item: MeetingListItem): MeetingDetail {
  return {
    ...item,
    consentMethod: 'told_at_start',
    consentConfirmedBy: item.recorderUserId,
    consentConfirmedAt: '2026-12-01T08:00:00.000Z',
    consentNoticeVersion: '2026-11-v1',
    recordingStopReason: null,
    platformTranscriptCut: false,
    readers: [item.recorderUserId],
    videoRetentionDate: null,
    isRecorder: false,
    minutesTemplate: null,
  };
}

function makeResults(meetingId: string): MeetingResults {
  return {
    meetingId,
    isRecorder: false,
    draft: null,
    published: {
      id: '00000000-0000-4000-8000-000000000701',
      feature: 'manual',
      stage: 'published',
      summary: 'Chốt tiến độ giao hàng tháng 12.',
      decisions: ['Giao hàng đợt 1 ngày 10/12'],
      tainted: false,
    },
    items: [
      {
        id: '00000000-0000-4000-8000-000000000801',
        stage: 'published',
        status: 'suggested',
        title: 'Gửi hợp đồng bản mềm',
        who: 'Lan',
        whoUserId: '00000000-0000-4000-8000-000000000902',
        when: '03/12/2026',
        whenDate: '2026-12-03',
        transcriptSeconds: 90,
        flags: [],
        tainted: false,
        taskId: null,
        positions: [{ id: '00000000-0000-4000-8000-000000000601', title: 'Nhân viên kinh doanh' }],
        clean: true,
        suggestion: null,
      },
    ],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
  };
}

describe('meetings persisted tenant-scoped read cache', () => {
  it('isolates cached meetings and minutes strictly by (serverUrl, orgSlug, userId)', async () => {
    const store = memoryStore();
    const cache = createMeetingsCache(store, { now: () => NOW });
    const m1 = makeMeetingListItem(1);

    await cache.upsertList({
      serverUrl: SERVER,
      orgSlug: 'org-alpha',
      userId: 'user-1',
      savedAt: 1_764_500_000_000,
      items: [m1],
    });
    await cache.upsertDetail({
      serverUrl: SERVER,
      orgSlug: 'org-alpha',
      userId: 'user-1',
      savedAt: 1_764_500_001_000,
      meeting: makeMeetingDetail(m1),
      results: makeResults(m1.id),
    });

    const loaded = await cache.load(SERVER, 'org-alpha', 'user-1');
    expect(loaded?.meetings.map((m) => m.id)).toEqual([m1.id]);
    expect(loaded?.details[m1.id]?.results?.published?.summary).toBe('Chốt tiến độ giao hàng tháng 12.');

    expect(await cache.load(SERVER, 'org-beta', 'user-1')).toBeNull();
    expect(await cache.load(SERVER, 'org-alpha', 'user-2')).toBeNull();
    expect(await cache.load('https://other.example.test', 'org-alpha', 'user-1')).toBeNull();
    expect(await cache.load(SERVER, 'org-alpha', null)).toBeNull();
  });

  it('clears all keys on sign-out/org-switch and rejects stale writes across clearEpoch', async () => {
    const store = memoryStore();
    const cache = createMeetingsCache(store, { now: () => NOW });
    const m1 = makeMeetingListItem(1);
    const startEpoch = cache.epoch();

    await cache.upsertList({
      serverUrl: SERVER,
      orgSlug: 'org-alpha',
      userId: 'user-1',
      savedAt: 1_764_500_000_000,
      items: [m1],
      expectedEpoch: startEpoch,
    });
    expect(store.data.size).toBeGreaterThan(0);

    await cache.clear();
    expect(store.data.size).toBe(0);
    expect(cache.epoch()).toBeGreaterThan(startEpoch);

    const staleWrite = await cache.upsertList({
      serverUrl: SERVER,
      orgSlug: 'org-alpha',
      userId: 'user-1',
      savedAt: 1_764_500_002_000,
      items: [m1],
      expectedEpoch: startEpoch,
    });
    expect(staleWrite).toBeNull();
    expect(await cache.load(SERVER, 'org-alpha', 'user-1')).toBeNull();
  });

  it('updates cached action item status when accepted and supports evicting a single meeting', async () => {
    const store = memoryStore();
    const cache = createMeetingsCache(store, { now: () => NOW });
    const m1 = makeMeetingListItem(1);
    const m2 = makeMeetingListItem(2);

    await cache.upsertList({
      serverUrl: SERVER,
      orgSlug: 'org-alpha',
      userId: 'user-1',
      savedAt: 1_764_500_000_000,
      items: [m1, m2],
    });
    await cache.upsertDetail({
      serverUrl: SERVER,
      orgSlug: 'org-alpha',
      userId: 'user-1',
      savedAt: 1_764_500_001_000,
      meeting: makeMeetingDetail(m1),
      results: makeResults(m1.id),
    });

    const taskId = '00000000-0000-4000-8000-000000000999';
    const updated = await cache.markActionItemAccepted({
      serverUrl: SERVER,
      orgSlug: 'org-alpha',
      userId: 'user-1',
      savedAt: 1_764_500_002_000,
      meetingId: m1.id,
      itemId: '00000000-0000-4000-8000-000000000801',
      taskId,
    });
    expect(updated?.details[m1.id]?.results?.items[0]?.status).toBe('accepted');
    expect(updated?.details[m1.id]?.results?.items[0]?.taskId).toBe(taskId);

    await cache.evictMeeting({
      serverUrl: SERVER,
      orgSlug: 'org-alpha',
      userId: 'user-1',
      meetingId: m1.id,
    });
    const afterEvict = await cache.load(SERVER, 'org-alpha', 'user-1');
    expect(afterEvict?.meetings.map((m) => m.id)).toEqual([m2.id]);
    expect(afterEvict?.details[m1.id]).toBeUndefined();
  });

  it('does not load a minutes copy older than the maximum age and removes it from the store, whatever the clock does', async () => {
    const store = memoryStore();
    const m1 = makeMeetingListItem(1);
    const savedAt = 1_764_500_000_000;
    const writer = createMeetingsCache(store, { now: () => savedAt });
    await writer.upsertList({ ...scope, savedAt, items: [m1] });
    await writer.upsertDetail({ ...scope, savedAt, meeting: makeMeetingDetail(m1), results: makeResults(m1.id) });

    // At the limit the copy is still shown.
    const atLimit = createMeetingsCache(store, { now: () => savedAt + MAX_DETAIL_AGE_MS });
    expect((await atLimit.load(SERVER, 'org-alpha', 'user-1'))?.details[m1.id]).toBeDefined();

    // One millisecond past it, the copy is not returned, the list stays, and the time of the list refresh is kept.
    const pastLimit = createMeetingsCache(store, { now: () => savedAt + MAX_DETAIL_AGE_MS + 1 });
    const aged = await pastLimit.load(SERVER, 'org-alpha', 'user-1');
    expect(aged?.details).toEqual({});
    expect(aged?.meetings.map((m) => m.id)).toEqual([m1.id]);
    expect(aged?.savedAt).toBe(savedAt);

    // It was rewritten without the copy: a reader whose clock is back at the save time does not find it either.
    const earlier = createMeetingsCache(store, { now: () => savedAt });
    const again = await earlier.load(SERVER, 'org-alpha', 'user-1');
    expect(again?.details).toEqual({});
    expect(again?.meetings.map((m) => m.id)).toEqual([m1.id]);
  });

  it('treats a copy dated too far in the future (a clock set back) like an old one', async () => {
    const store = memoryStore();
    const m1 = makeMeetingListItem(1);
    const savedAt = 1_764_500_000_000;
    const writer = createMeetingsCache(store, { now: () => savedAt });
    await writer.upsertList({ ...scope, savedAt, items: [m1] });
    await writer.upsertDetail({ ...scope, savedAt, meeting: makeMeetingDetail(m1), results: makeResults(m1.id) });
    const setBack = createMeetingsCache(store, { now: () => savedAt - MAX_DETAIL_AGE_MS - 1 });
    expect((await setBack.load(SERVER, 'org-alpha', 'user-1'))?.details).toEqual({});
  });

  it('drops the details of meetings that left the list when the list is the whole list (fewer than a page)', async () => {
    const store = memoryStore();
    const cache = createMeetingsCache(store, { now: () => NOW });
    const m1 = makeMeetingListItem(1);
    const m2 = makeMeetingListItem(2);
    await cache.upsertList({ ...scope, savedAt: NOW, items: [m1, m2] });
    for (const m of [m1, m2]) await cache.upsertDetail({ ...scope, savedAt: NOW, meeting: makeMeetingDetail(m), results: makeResults(m.id) });
    expect(Object.keys((await cache.load(SERVER, 'org-alpha', 'user-1'))?.details ?? {}).sort()).toEqual([m1.id, m2.id]);

    const refreshed = await cache.upsertList({ ...scope, savedAt: NOW + 1, items: [m2] });
    expect(Object.keys(refreshed?.details ?? {})).toEqual([m2.id]);
    expect(Object.keys((await cache.load(SERVER, 'org-alpha', 'user-1'))?.details ?? {})).toEqual([m2.id]);

    // An empty list (the member can read nothing now) leaves no detail.
    const emptied = await cache.upsertList({ ...scope, savedAt: NOW + 2, items: [] });
    expect(emptied?.details).toEqual({});
  });

  it('on a full first page drops only the details that would be on it: newer than its last meeting, equal to it, or of unknown time', async () => {
    const store = memoryStore();
    const cache = createMeetingsCache(store, { now: () => NOW });
    const day = (n: number) => `2026-12-${String(n).padStart(2, '0')}T08:00:00.000Z`;
    // A full page, newest first: meetings 1..20 on 20 down to 1 December.
    const page = Array.from({ length: MEETINGS_PAGE_LIMIT }, (_, i) => ({ ...makeMeetingListItem(i + 1), startedAt: day(20 - i) }));
    const last = page[page.length - 1] as MeetingListItem;
    const on = page[0] as MeetingListItem;
    const newer = { ...makeMeetingListItem(101), startedAt: day(25) };
    const same = { ...makeMeetingListItem(102), startedAt: last.startedAt };
    const older = { ...makeMeetingListItem(103), startedAt: '2026-11-15T08:00:00.000Z' };
    const unknown = { ...makeMeetingListItem(104), startedAt: null, createdAt: 'not a date' };
    await cache.upsertList({ ...scope, savedAt: NOW, items: [on] });
    for (const m of [on, newer, same, older, unknown]) await cache.upsertDetail({ ...scope, savedAt: NOW, meeting: makeMeetingDetail(m), results: makeResults(m.id) });
    expect(Object.keys((await cache.load(SERVER, 'org-alpha', 'user-1'))?.details ?? {}).sort()).toEqual([on.id, newer.id, same.id, older.id, unknown.id].sort());

    const refreshed = await cache.upsertList({ ...scope, savedAt: NOW + 1, items: page });
    // Kept: the one on the page and the one older than the page (it may be beyond it). Dropped: newer, equal, unknown.
    expect(Object.keys(refreshed?.details ?? {}).sort()).toEqual([on.id, older.id].sort());
  });

  // #9994: a sign-out (clear) or an org leave (clearScope) while a load that prunes an old copy is in flight wins: the load returns nothing and writes nothing back.
  for (const how of ['clear', 'clearScope'] as const) {
    it(`returns nothing and writes nothing back when ${how}() runs while a pruning load is in flight`, async () => {
      const store = memoryStore();
      const m1 = makeMeetingListItem(1);
      const savedAt = 1_764_500_000_000;
      const writer = createMeetingsCache(store, { now: () => savedAt });
      await writer.upsertList({ ...scope, savedAt, items: [m1] });
      await writer.upsertDetail({ ...scope, savedAt, meeting: makeMeetingDetail(m1), results: makeResults(m1.id) });

      const cache = createMeetingsCache(store, { now: () => savedAt + MAX_DETAIL_AGE_MS + 1 });
      const realGet = store.get.bind(store);
      let cleared = null as Promise<void> | null;
      // The clear lands after the load has read the copy and before it writes the pruned one back.
      store.get = async (key: string) => {
        const value = await realGet(key);
        if (cleared === null && key === 'ludy.meetings.cache.meta.v1') cleared = how === 'clear' ? cache.clear() : cache.clearScope(scope);
        return value;
      };
      const loaded = await cache.load(SERVER, 'org-alpha', 'user-1');
      await cleared;
      expect(cleared).not.toBeNull();
      expect(loaded).toBeNull();
      expect(store.data.get('ludy.meetings.cache.meta.v1')).toBeUndefined();
      expect([...store.data.keys()].filter((key) => key.startsWith('ludy.meetings.cache.'))).toEqual([]);
    });
  }

  it('aborts META_KEY commit and rolls back staged chunks when signal aborts or session deactivates during CLEANUP_KEY write (#10389)', async () => {
    for (const mode of ['abort', 'session-inactive'] as const) {
      const store = memoryStore();
      const cache = createMeetingsCache(store, { now: () => NOW });
      const m1 = makeMeetingListItem(1);
      const m2 = makeMeetingListItem(2);

      const first = await cache.upsertList({ ...scope, savedAt: NOW, items: [m1] });
      expect(first?.meetings.map((m) => m.id)).toEqual([m1.id]);
      const originalMeta = store.data.get('ludy.meetings.cache.meta.v1');
      expect(originalMeta).toBeDefined();

      const controller = new AbortController();
      let sessionActive = true;
      const realSet = store.set.bind(store);
      let intercepted = false;
      store.set = async (key: string, value: string) => {
        await realSet(key, value);
        if (!intercepted && key === 'ludy.meetings.cache.cleanup.v1') {
          intercepted = true;
          if (mode === 'abort') controller.abort();
          else sessionActive = false;
        }
      };

      const second = await cache.upsertList({
        ...scope,
        savedAt: NOW + 1000,
        items: [m2],
        signal: controller.signal,
        isSessionStillActive: () => sessionActive,
      });

      expect(intercepted).toBe(true);
      expect(second).toBeNull();
      expect(store.data.get('ludy.meetings.cache.meta.v1')).toBe(originalMeta);
      expect(store.data.get('ludy.meetings.cache.stage.v1')).toBeUndefined();
      expect(store.data.get('ludy.meetings.cache.cleanup.v1')).toBeUndefined();
      expect([...store.data.keys()].filter((key) => key.startsWith('ludy.meetings.cache.v1.2.'))).toEqual([]);

      store.set = realSet;
      const loaded = await cache.load(SERVER, 'org-alpha', 'user-1');
      expect(loaded?.meetings.map((m) => m.id)).toEqual([m1.id]);
    }
  });

  it('fails closed on corrupt KeyStore payloads without throwing in load(), upsertList(), or evictMeeting() (#10389)', async () => {
    const m1 = makeMeetingListItem(1);
    const m2 = makeMeetingListItem(2);
    const d1 = makeMeetingDetail(m1);

    const corruptPayloads: unknown[] = [
      { meetings: [], details: [] },
      { meetings: [null], details: {} },
      { meetings: [{ ...m1, id: 123 }], details: {} },
      { meetings: [{ ...m1, labels: null }], details: {} },
      { meetings: [{ ...m1, labels: [42] }], details: {} },
      { meetings: [], details: { [m1.id]: null } },
      { meetings: [], details: { [m1.id]: { meetingId: m1.id, cachedAt: 'bad', meeting: d1, results: null } } },
      { meetings: [], details: { [m1.id]: { meetingId: m1.id, cachedAt: NOW, meeting: null, results: null } } },
      { meetings: [], details: { [m1.id]: { meetingId: m2.id, cachedAt: NOW, meeting: makeMeetingDetail(m2), results: null } } },
      {
        meetings: [],
        details: {
          [m1.id]: {
            meetingId: m1.id,
            cachedAt: NOW,
            meeting: d1,
            results: { draft: null, published: { summary: 'ok', decisions: null }, items: [] },
          },
        },
      },
      {
        meetings: [],
        details: {
          [m1.id]: {
            meetingId: m1.id,
            cachedAt: NOW,
            meeting: d1,
            results: {
              draft: null,
              published: null,
              items: [{ id: 'item-1', title: 'T', who: 'W', when: 'D', flags: [], positions: null, suggestion: null }],
            },
          },
        },
      },
      {
        meetings: [],
        details: {
          [m1.id]: {
            meetingId: m1.id,
            cachedAt: NOW,
            meeting: d1,
            results: {
              draft: null,
              published: null,
              items: [{ id: 'item-1', title: 'T', who: 'W', when: 'D', flags: null, positions: [], suggestion: null }],
            },
          },
        },
      },
      {
        meetings: [],
        details: {
          __PROTO__: {
            meetingId: '__proto__',
            cachedAt: NOW,
            meeting: { ...d1, id: '__proto__' },
            results: null,
          },
        },
      },
    ];

    for (const payload of corruptPayloads) {
      const store = memoryStore();
      const cache = createMeetingsCache(store, { now: () => NOW });
      store.data.set(
        'ludy.meetings.cache.meta.v1',
        JSON.stringify({
          v: 1,
          gen: 1,
          serverUrl: SERVER,
          orgSlug: 'org-alpha',
          userId: 'user-1',
          savedAt: NOW,
          chunks: 1,
        }),
      );
      store.data.set('ludy.meetings.cache.v1.1.0', JSON.stringify(payload));

      expect(await cache.load(SERVER, 'org-alpha', 'user-1')).toBeNull();
      await expect(cache.evictMeeting({ ...scope, meetingId: m1.id })).resolves.toBeUndefined();
      const recovered = await cache.upsertList({ ...scope, savedAt: NOW + 100, items: [m1] });
      expect(recovered?.meetings.map((m) => m.id)).toEqual([m1.id]);
      expect(recovered?.details).toEqual({});
    }
  });

  it('normalizes mixed-case UUIDs across operations, preserves 7-day detail TTL in markActionItemAccepted, and skips no-op writes (#10389)', async () => {
    const store = memoryStore();
    let clock = 1_764_500_000_000;
    const cache = createMeetingsCache(store, { now: () => clock });
    const lowerId = '00000000-0000-4000-8000-00000000abcd';
    const upperId = lowerId.toUpperCase();
    const itemLowerId = '00000000-0000-4000-8000-00000000ef01';
    const itemUpperId = itemLowerId.toUpperCase();

    const mLower: MeetingListItem = { ...makeMeetingListItem(1), id: lowerId, labels: ['Khách hàng'] };
    const mUpper: MeetingListItem = { ...mLower, id: upperId };
    const resultsLower = makeResults(lowerId);
    const firstItem = resultsLower.items[0];
    if (!firstItem) throw new Error('expected fixture action item');
    resultsLower.items = [{ ...firstItem, id: itemLowerId }];

    const initialSavedAt = clock;
    await cache.upsertList({ ...scope, savedAt: initialSavedAt, items: [mLower] });
    // Upserting detail with uppercase UUID must update in place without duplicating list or detail entries.
    const afterUpperDetail = await cache.upsertDetail({
      ...scope,
      savedAt: initialSavedAt,
      meeting: makeMeetingDetail(mUpper),
      results: resultsLower,
    });
    expect(afterUpperDetail?.meetings).toHaveLength(1);
    expect(afterUpperDetail?.meetings[0]?.labels).toEqual(['Khách hàng']);
    expect(Object.keys(afterUpperDetail?.details ?? {})).toEqual([upperId]);

    // Upserting detail again with lowercase UUID replaces the uppercase key without leaving duplicates.
    const afterLowerDetail = await cache.upsertDetail({
      ...scope,
      savedAt: initialSavedAt,
      meeting: makeMeetingDetail(mLower),
      results: resultsLower,
    });
    expect(afterLowerDetail?.meetings).toHaveLength(1);
    expect(Object.keys(afterLowerDetail?.details ?? {})).toEqual([lowerId]);

    // List refresh with uppercase UUID preserves the lowercase-keyed cached detail.
    const afterRefresh = await cache.upsertList({ ...scope, savedAt: initialSavedAt + 1000, items: [mUpper] });
    expect(Object.keys(afterRefresh?.details ?? {})).toEqual([lowerId]);

    // Rename with uppercase UUID updates both list item and cached detail without duplicates or TTL reset.
    clock += 3 * 24 * 60 * 60 * 1000;
    const renamed = await cache.renameMeeting({
      ...scope,
      savedAt: clock,
      meetingId: upperId,
      title: 'Cuộc họp đã đổi tên',
    });
    expect(renamed?.meetings).toHaveLength(1);
    expect(renamed?.meetings[0]?.title).toBe('Cuộc họp đã đổi tên');
    expect(Object.keys(renamed?.details ?? {})).toEqual([lowerId]);
    expect(renamed?.details[lowerId]?.meeting.title).toBe('Cuộc họp đã đổi tên');
    expect(renamed?.details[lowerId]?.cachedAt).toBe(initialSavedAt);

    // Accepting action item with uppercase UUIDs updates the item and preserves cachedAt (no #5828 TTL extension).
    clock += 2 * 24 * 60 * 60 * 1000;
    const taskId = '00000000-0000-4000-8000-000000009999';
    const accepted = await cache.markActionItemAccepted({
      ...scope,
      savedAt: clock,
      meetingId: upperId,
      itemId: itemUpperId,
      taskId,
    });
    expect(Object.keys(accepted?.details ?? {})).toEqual([lowerId]);
    expect(accepted?.details[lowerId]?.results?.items[0]?.status).toBe('accepted');
    expect(accepted?.details[lowerId]?.results?.items[0]?.taskId).toBe(taskId);
    expect(accepted?.details[lowerId]?.cachedAt).toBe(initialSavedAt);

    // No-op markActionItemAccepted (absent itemId) and renameMeeting (absent meetingId) skip KeyStore writes.
    let setCalls = 0;
    const realSet = store.set.bind(store);
    store.set = async (key: string, value: string) => {
      setCalls += 1;
      await realSet(key, value);
    };
    const noopAccept = await cache.markActionItemAccepted({
      ...scope,
      savedAt: clock + 1000,
      meetingId: upperId,
      itemId: '00000000-0000-4000-8000-00000000dead',
      taskId,
    });
    expect(noopAccept?.details[lowerId]?.cachedAt).toBe(initialSavedAt);
    expect(setCalls).toBe(0);

    const noopRename = await cache.renameMeeting({
      ...scope,
      savedAt: clock + 2000,
      meetingId: '00000000-0000-4000-8000-00000000beef',
      title: 'Không tồn tại',
    });
    expect(noopRename?.meetings[0]?.title).toBe('Cuộc họp đã đổi tên');
    expect(setCalls).toBe(0);
    store.set = realSet;

    // Advancing past initialSavedAt + MAX_DETAIL_AGE_MS prunes the detail, confirming markActionItemAccepted did not reset TTL.
    clock = initialSavedAt + MAX_DETAIL_AGE_MS + 1;
    const expired = await cache.load(SERVER, 'org-alpha', 'user-1');
    expect(expired?.details).toEqual({});
  });

  it('bounds truncateText output to <= max code units and never splits UTF-16 surrogate pairs (#10389)', async () => {
    expect(truncateText(null, 10)).toBe('');
    expect(truncateText('abcdef', 0)).toBe('');
    expect(truncateText('abcdef', -5)).toBe('');
    expect(truncateText('abcdef', Number.NaN)).toBe('');
    expect(truncateText('abcdef', 1)).toBe('a');
    expect(truncateText('abcdef', 2)).toBe('ab');
    expect(truncateText('abcdef', 3)).toBe('abc');
    expect(truncateText('abcdef', 4)).toBe('a...');
    expect(truncateText('abcdefghijklmno', 10)).toBe('abcdefg...');

    for (const [input, max, expected] of [
      ['🎉abc', 1, ''],
      ['a🎉b', 2, 'a'],
      ['a🎉b', 3, 'a🎉'],
      ['🎉bcde', 4, '...'],
      ['a🎉bcde', 5, 'a...'],
    ] as const) {
      const out = truncateText(input, max);
      expect(out).toBe(expected);
      expect(out.length).toBeLessThanOrEqual(max);
      expect(out.isWellFormed()).toBe(true);
    }

    const store = memoryStore();
    const cache = createMeetingsCache(store, { now: () => NOW });
    const m1 = makeMeetingListItem(1);
    await cache.upsertList({ ...scope, savedAt: NOW, items: [m1] });
    // Place an emoji (2 UTF-16 code units) right across the 197-char ellipsis boundary for max=200.
    const emojiTitle = `${'a'.repeat(196)}🎉zzzzz`;
    const renamed = await cache.renameMeeting({ ...scope, savedAt: NOW + 1, meetingId: m1.id, title: emojiTitle });
    const savedTitle = renamed?.meetings[0]?.title ?? '';
    expect(savedTitle.length).toBeLessThanOrEqual(200);
    expect(savedTitle.endsWith('...')).toBe(true);
    expect(savedTitle.isWellFormed()).toBe(true);
  });

  it('does not reject committed writes when post-commit cleanup fails and retries pending cleanup on the next write (#10389)', async () => {
    const store = memoryStore();
    const cache = createMeetingsCache(store, { now: () => NOW });
    const m1 = makeMeetingListItem(1);
    const m2 = makeMeetingListItem(2);
    const m3 = makeMeetingListItem(3);

    await cache.upsertList({ ...scope, savedAt: NOW, items: [m1] });

    const realRemove = store.remove.bind(store);
    store.remove = async (key: string) => {
      if (key.startsWith('ludy.meetings.cache.v1.1.')) {
        throw new Error('transient keystore remove error');
      }
      await realRemove(key);
    };

    const second = await cache.upsertList({ ...scope, savedAt: NOW + 1000, items: [m2] });
    expect(second?.meetings.map((m) => m.id)).toEqual([m2.id]);
    expect(store.data.get('ludy.meetings.cache.cleanup.v1')).toBeDefined();
    expect((await cache.load(SERVER, 'org-alpha', 'user-1'))?.meetings.map((m) => m.id)).toEqual([m2.id]);

    // Once keystore removes succeed again, the next write flushes both gen 1 and gen 2 chunks.
    store.remove = realRemove;
    const third = await cache.upsertList({ ...scope, savedAt: NOW + 2000, items: [m3] });
    expect(third?.meetings.map((m) => m.id)).toEqual([m3.id]);
    expect(store.data.get('ludy.meetings.cache.cleanup.v1')).toBeUndefined();
    expect([...store.data.keys()].filter((key) => key.startsWith('ludy.meetings.cache.v1.1.'))).toEqual([]);
    expect([...store.data.keys()].filter((key) => key.startsWith('ludy.meetings.cache.v1.2.'))).toEqual([]);
  });

  it('removes META_KEY, STAGE_KEY, and CLEANUP_KEY fail-closed on full clear() even when KeyStore reads throw (#10389)', async () => {
    const store = memoryStore();
    const cache = createMeetingsCache(store, { now: () => NOW });
    const m1 = makeMeetingListItem(1);

    await cache.upsertList({ ...scope, savedAt: NOW, items: [m1] });
    store.data.set('ludy.meetings.cache.stage.v1', JSON.stringify({ v: 1, gen: 2, chunks: 1 }));
    store.data.set('ludy.meetings.cache.cleanup.v1', JSON.stringify([{ gen: 1, chunks: 1 }]));

    store.failGet = true;
    await expect(cache.clear()).resolves.toBeUndefined();

    expect(store.data.get('ludy.meetings.cache.meta.v1')).toBeUndefined();
    expect(store.data.get('ludy.meetings.cache.stage.v1')).toBeUndefined();
    expect(store.data.get('ludy.meetings.cache.cleanup.v1')).toBeUndefined();
    expect([...store.data.keys()].filter((key) => key.startsWith('ludy.meetings.cache.'))).toEqual([]);

    store.failGet = false;
    expect(await cache.load(SERVER, 'org-alpha', 'user-1')).toBeNull();

    // Also verify a cold-start cache instance (no in-memory gen tracking) still removes metadata keys fail-closed when reads throw.
    await cache.upsertList({ ...scope, savedAt: NOW + 1, items: [m1] });
    store.data.set('ludy.meetings.cache.stage.v1', JSON.stringify({ v: 1, gen: 9, chunks: 1 }));
    store.data.set('ludy.meetings.cache.cleanup.v1', JSON.stringify([{ gen: 8, chunks: 1 }]));
    const coldCache = createMeetingsCache(store, { now: () => NOW + 1 });
    store.failGet = true;
    await expect(coldCache.clear()).resolves.toBeUndefined();
    expect(store.data.get('ludy.meetings.cache.meta.v1')).toBeUndefined();
    expect(store.data.get('ludy.meetings.cache.stage.v1')).toBeUndefined();
    expect(store.data.get('ludy.meetings.cache.cleanup.v1')).toBeUndefined();
    store.failGet = false;
    expect(await coldCache.load(SERVER, 'org-alpha', 'user-1')).toBeNull();
  });

  it('restores prior CLEANUP_KEY entries when a late-staleness abort rolls back a staged write (#10389)', async () => {
    const store = memoryStore();
    const cache = createMeetingsCache(store, { now: () => NOW });
    const m1 = makeMeetingListItem(1);
    const m2 = makeMeetingListItem(2);

    await cache.upsertList({ ...scope, savedAt: NOW, items: [m1] });
    const priorCleanup = JSON.stringify([{ gen: 99, chunks: 1 }]);
    store.data.set('ludy.meetings.cache.cleanup.v1', priorCleanup);

    const controller = new AbortController();
    const realSet = store.set.bind(store);
    let aborted = false;
    store.set = async (key: string, value: string) => {
      await realSet(key, value);
      if (!aborted && key === 'ludy.meetings.cache.cleanup.v1') {
        aborted = true;
        controller.abort();
      }
    };

    const result = await cache.upsertList({
      ...scope,
      savedAt: NOW + 1000,
      items: [m2],
      signal: controller.signal,
    });
    expect(aborted).toBe(true);
    expect(result).toBeNull();
    expect(store.data.get('ludy.meetings.cache.cleanup.v1')).toBe(priorCleanup);
    expect(store.data.get('ludy.meetings.cache.stage.v1')).toBeUndefined();
    store.set = realSet;
    expect((await cache.load(SERVER, 'org-alpha', 'user-1'))?.meetings.map((m) => m.id)).toEqual([m1.id]);
  });

  it('returns null instead of a pre-clear snapshot on no-op markActionItemAccepted or renameMeeting when clear() runs mid-read (#10389)', async () => {
    for (const op of ['accept', 'rename'] as const) {
      const store = memoryStore();
      const cache = createMeetingsCache(store, { now: () => NOW });
      const m1 = makeMeetingListItem(1);
      await cache.upsertList({ ...scope, savedAt: NOW, items: [m1] });
      await cache.upsertDetail({ ...scope, savedAt: NOW, meeting: makeMeetingDetail(m1), results: makeResults(m1.id) });

      const startEpoch = cache.epoch();
      const realGet = store.get.bind(store);
      let cleared: Promise<void> | null = null;
      store.get = async (key: string) => {
        const value = await realGet(key);
        if (cleared === null && key === 'ludy.meetings.cache.meta.v1') {
          cleared = cache.clear();
        }
        return value;
      };

      const res =
        op === 'accept'
          ? await cache.markActionItemAccepted({
              ...scope,
              savedAt: NOW + 1000,
              meetingId: m1.id,
              itemId: '00000000-0000-4000-8000-00000000dead',
              taskId: '00000000-0000-4000-8000-000000009999',
              expectedEpoch: startEpoch,
            })
          : await cache.renameMeeting({
              ...scope,
              savedAt: NOW + 1000,
              meetingId: '00000000-0000-4000-8000-00000000beef',
              title: 'Không tồn tại',
              expectedEpoch: startEpoch,
            });
      await cleared;
      expect(cleared).not.toBeNull();
      expect(res).toBeNull();
    }
  });

  it('preserves sanitized links and openActionCount across upsertDetail refreshes (#12602)', async () => {
    const store = memoryStore();
    const cache = createMeetingsCache(store, { now: () => NOW });
    const base = makeMeetingListItem(1);
    const partyId = '00000000-0000-4000-8000-00000000a101';
    const dealId = '00000000-0000-4000-8000-00000000a102';
    const projectId = '00000000-0000-4000-8000-00000000a103';
    const m1: MeetingListItem = {
      ...base,
      links: [
        { kind: 'party', id: partyId, name: 'Minh Anh Co.' },
        { kind: 'deal', id: dealId, name: 'Annual Package' },
        { kind: 'project', id: projectId, name: 'Q1 Rollout' },
      ],
      openActionCount: 4,
    };

    await cache.upsertList({ ...scope, savedAt: NOW, items: [m1] });

    // Upsert detail with uppercase UUID to verify case-insensitive match preserves links and openActionCount.
    const refreshed = await cache.upsertDetail({
      ...scope,
      savedAt: NOW + 1000,
      meeting: makeMeetingDetail({ ...base, id: base.id.toUpperCase(), title: 'Updated title' }),
      results: makeResults(base.id),
    });

    expect(refreshed?.meetings).toHaveLength(1);
    expect(refreshed?.meetings[0]?.title).toBe('Updated title');
    expect(refreshed?.meetings[0]?.links).toEqual([
      { kind: 'party', id: partyId, name: 'Minh Anh Co.' },
      { kind: 'deal', id: dealId, name: 'Annual Package' },
      { kind: 'project', id: projectId, name: 'Q1 Rollout' },
    ]);
    expect(refreshed?.meetings[0]?.openActionCount).toBe(4);

    const loaded = await cache.load(SERVER, 'org-alpha', 'user-1');
    expect(loaded?.meetings[0]?.links).toEqual(refreshed?.meetings[0]?.links);
    expect(loaded?.meetings[0]?.openActionCount).toBe(4);
  });

  it('sanitizes list links (max 10, valid kind, name <= 120 chars) and clamps openActionCount (#12602)', async () => {
    const store = memoryStore();
    const cache = createMeetingsCache(store, { now: () => NOW });
    const longEmojiName = `${'x'.repeat(116)}🎉zzzzzz`;
    const twelveLinks = Array.from({ length: 12 }, (_, idx) => ({
      kind: (idx % 3 === 0 ? 'party' : idx % 3 === 1 ? 'deal' : 'project') as 'party' | 'deal' | 'project',
      id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
      name: idx === 0 ? longEmojiName : `Entity ${idx + 1}`,
    }));
    const dirtyItem = {
      ...makeMeetingListItem(2),
      links: [
        { kind: 'calendar_event', id: '00000000-0000-4000-8000-00000000dead', name: 'Ignored kind' },
        { kind: 'party', id: '   ', name: 'Blank id' },
        ...twelveLinks,
      ],
      openActionCount: 3.8,
    } as unknown as MeetingListItem;

    const negativeCountItem: MeetingListItem = {
      ...makeMeetingListItem(3),
      openActionCount: -5,
    };

    const saved = await cache.upsertList({
      ...scope,
      savedAt: NOW,
      items: [dirtyItem, negativeCountItem],
    });

    const first = saved?.meetings[0];
    expect(first?.links).toHaveLength(10);
    expect(first?.links?.[0]?.name.length).toBeLessThanOrEqual(120);
    expect(first?.links?.[0]?.name.isWellFormed()).toBe(true);
    expect(first?.links?.every((l) => l.kind === 'party' || l.kind === 'deal' || l.kind === 'project')).toBe(true);
    expect(first?.openActionCount).toBe(3);

    expect(saved?.meetings[1]?.openActionCount).toBe(0);
  });

  it('keeps older cached snapshots without links/openActionCount valid and fails closed on corrupt links/openActionCount (#12602)', async () => {
    const m1 = makeMeetingListItem(1);
    // Legacy snapshot omitting links and openActionCount loads cleanly.
    const legacyStore = memoryStore();
    const legacyCache = createMeetingsCache(legacyStore, { now: () => NOW });
    legacyStore.data.set(
      'ludy.meetings.cache.meta.v1',
      JSON.stringify({
        v: 1,
        gen: 1,
        serverUrl: SERVER,
        orgSlug: 'org-alpha',
        userId: 'user-1',
        savedAt: NOW,
        chunks: 1,
      }),
    );
    legacyStore.data.set('ludy.meetings.cache.v1.1.0', JSON.stringify({ meetings: [m1], details: {} }));
    const loadedLegacy = await legacyCache.load(SERVER, 'org-alpha', 'user-1');
    expect(loadedLegacy?.meetings).toHaveLength(1);
    expect(loadedLegacy?.meetings[0]?.links).toBeUndefined();
    expect(loadedLegacy?.meetings[0]?.openActionCount).toBeUndefined();

    const corruptPayloads: unknown[] = [
      { meetings: [{ ...m1, links: 'bad' }], details: {} },
      { meetings: [{ ...m1, links: [{ kind: 'calendar_event', id: 'id-1', name: 'Bad kind' }] }], details: {} },
      { meetings: [{ ...m1, links: [{ kind: 'party', id: '', name: 'Empty id' }] }], details: {} },
      {
        meetings: [
          {
            ...m1,
            links: Array.from({ length: 11 }, (_, idx) => ({ kind: 'party', id: `id-${idx}`, name: `P${idx}` })),
          },
        ],
        details: {},
      },
      { meetings: [{ ...m1, openActionCount: -1 }], details: {} },
      { meetings: [{ ...m1, openActionCount: 1.5 }], details: {} },
      { meetings: [{ ...m1, openActionCount: '2' }], details: {} },
    ];

    for (const payload of corruptPayloads) {
      const store = memoryStore();
      const cache = createMeetingsCache(store, { now: () => NOW });
      store.data.set(
        'ludy.meetings.cache.meta.v1',
        JSON.stringify({
          v: 1,
          gen: 1,
          serverUrl: SERVER,
          orgSlug: 'org-alpha',
          userId: 'user-1',
          savedAt: NOW,
          chunks: 1,
        }),
      );
      store.data.set('ludy.meetings.cache.v1.1.0', JSON.stringify(payload));
      expect(await cache.load(SERVER, 'org-alpha', 'user-1')).toBeNull();
    }
  });
});
