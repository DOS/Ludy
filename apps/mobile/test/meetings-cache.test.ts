// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { createMeetingsCache } from '../src/screens/meetings/cache.ts';
import type { MeetingDetail, MeetingListItem, MeetingResults } from '../src/screens/meetings/model.ts';
import { memoryStore, SERVER } from './helpers.ts';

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
    const cache = createMeetingsCache(store);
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
    const cache = createMeetingsCache(store);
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
    const cache = createMeetingsCache(store);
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
});
