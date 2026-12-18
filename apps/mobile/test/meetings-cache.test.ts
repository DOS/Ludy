// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { createMeetingsCache, MAX_DETAIL_AGE_MS } from '../src/screens/meetings/cache.ts';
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
});
