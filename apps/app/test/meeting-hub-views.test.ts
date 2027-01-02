// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { HIGHLIGHT_REEL_MEETING_IDS_MAX, type MeetingListItem } from '@ludy/kernel-contract';
import { EMPTY_MEETING_FILTER } from '../src/lib/meetings-list.ts';
import {
  MEETING_HUB_SAVED_VIEWS_MAX,
  MEETING_HUB_VIEWS_COPY,
  MEETING_HUB_VIEWS_STORAGE_PREFIX,
  MEETING_SMART_CHIPS,
  applySavedViewFilters,
  buildFilteredReelSelection,
  buildMeetingHubViewsStorageKey,
  clearAllMeetingHubSavedViews,
  computeSmartChipCounts,
  deleteMeetingHubSavedView,
  filterMeetingsBySmartChip,
  groupMeetingsForHub,
  matchesMeetingSmartChip,
  readMeetingHubSavedViews,
  resolveHubViewsLocale,
  sanitizeHubViewScopeSegment,
  saveMeetingHubView,
  subscribeMeetingHubViewsSignOut,
  type HubViewsStorageLike,
} from '../src/lib/meeting-hub-views.ts';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const PARTY_ID = '00000000-0000-4000-8000-0000000000a1';
const DEAL_ID = '00000000-0000-4000-8000-0000000000d1';
const PROJECT_ID = '00000000-0000-4000-8000-0000000000b1';

// 2026-12-23T18:00:00Z is 2026-12-24 01:00:00+07:00 in Vietnam (Asia/Ho_Chi_Minh).
const FIXED_NOW = new Date('2026-12-23T18:00:00.000Z');

function makeUuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function makeMeeting(over: Partial<MeetingListItem> = {}): MeetingListItem {
  return {
    id: makeUuid(1),
    title: 'Họp giao ban tuần',
    language: 'vi',
    visibility: 'org',
    status: 'ready',
    recorderUserId: USER_A,
    startedAt: '2026-12-23T20:00:00.000Z', // 2026-12-24 03:00 VN (today)
    endedAt: '2026-12-23T20:30:00.000Z',
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2027-01-20',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: 'meet',
    readersCount: 2,
    createdAt: '2026-12-23T20:00:00.000Z',
    updatedAt: '2026-12-23T20:30:00.000Z',
    labels: [],
    links: [],
    openActionCount: 0,
    ...over,
  };
}

function createMemoryStorage(): HubViewsStorageLike & { dump: () => Record<string, string> } {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
    removeItem(key: string) {
      map.delete(key);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

describe('meeting-hub-views smart chips & O(N) live counts (#12523)', () => {
  it('computes all 9 smart chip counts accurately in a single pass and filters consistently', () => {
    const items: MeetingListItem[] = [
      // #1: Mine, open_actions (3 -> high_priority_followup), linked CRM (party), expiring today (2026-12-24)
      makeMeeting({
        id: makeUuid(1),
        recorderUserId: USER_A,
        openActionCount: 3,
        links: [{ kind: 'party', id: PARTY_ID, name: 'Công ty Hoa Sen' }],
        audioRetentionDate: '2026-12-24',
        hasAudio: true,
      }),
      // #2: Other user, open_actions (1), unlinked -> needs_attention, expiring +7d (2026-12-31)
      makeMeeting({
        id: makeUuid(2),
        recorderUserId: USER_B,
        openActionCount: 1,
        links: [],
        audioRetentionDate: '2026-12-31',
        hasAudio: true,
      }),
      // #3: Mine, error status -> needs_attention, linked project, audio already expired yesterday (2026-12-23)
      makeMeeting({
        id: makeUuid(3),
        recorderUserId: USER_A,
        status: 'error',
        openActionCount: 0,
        links: [{ kind: 'project', id: PROJECT_ID, name: 'Triển khai ERP' }],
        audioRetentionDate: '2026-12-23',
        hasAudio: true,
      }),
      // #4: Other user, linked deal (CRM) + project, no open actions, audio expires +8d (2027-01-01)
      makeMeeting({
        id: makeUuid(4),
        recorderUserId: USER_B,
        openActionCount: 0,
        links: [
          { kind: 'deal', id: DEAL_ID, name: 'Gói năm 2027' },
          { kind: 'project', id: PROJECT_ID, name: 'Triển khai ERP' },
        ],
        audioRetentionDate: '2027-01-01',
        hasAudio: true,
      }),
      // #5: Transcript-only (hasAudio: false) with audioRetentionDate within 7d -> must NOT match expiring_audio
      makeMeeting({
        id: makeUuid(5),
        recorderUserId: USER_B,
        openActionCount: 0,
        links: undefined,
        audioRetentionDate: '2026-12-26',
        hasAudio: false,
      }),
    ];

    const opts = { currentUserId: USER_A, now: FIXED_NOW };
    const counts = computeSmartChipCounts(items, opts);

    expect(counts).toEqual({
      all: 5,
      mine: 2,
      open_actions: 2,
      high_priority_followup: 1,
      needs_attention: 2,
      linked_crm: 2,
      linked_project: 2,
      unlinked: 2,
      expiring_audio: 2,
    });

    for (const chip of MEETING_SMART_CHIPS) {
      const filtered = filterMeetingsBySmartChip(items, chip, opts);
      expect(filtered).toHaveLength(counts[chip]);
      for (const m of filtered) {
        expect(matchesMeetingSmartChip(m, chip, opts)).toBe(true);
      }
    }

    expect(filterMeetingsBySmartChip(items, 'expiring_audio', opts).map((m) => m.id)).toEqual([
      makeUuid(1),
      makeUuid(2),
    ]);
    expect(filterMeetingsBySmartChip(items, 'needs_attention', opts).map((m) => m.id)).toEqual([
      makeUuid(2),
      makeUuid(3),
    ]);
  });

  it('guards mine chip when currentUserId is absent and handles defensive status/openActionCount values', () => {
    const mError = makeMeeting({ id: makeUuid(1), recorderUserId: USER_A, status: 'error' });
    const mStalled = makeMeeting({
      id: makeUuid(2),
      recorderUserId: USER_A,
      status: 'stalled' as unknown as MeetingListItem['status'],
    });
    const mNan = makeMeeting({
      id: makeUuid(3),
      recorderUserId: USER_A,
      openActionCount: Number.NaN,
      audioRetentionDate: '2026-02-30', // invalid calendar date
    });

    const counts = computeSmartChipCounts([mError, mStalled, mNan], {
      currentUserId: null,
      now: FIXED_NOW,
    });
    expect(counts.mine).toBe(0);
    expect(counts.needs_attention).toBe(2);
    expect(counts.open_actions).toBe(0);
    expect(counts.expiring_audio).toBe(0);
    expect(computeSmartChipCounts(undefined)).toEqual({
      all: 0,
      mine: 0,
      open_actions: 0,
      high_priority_followup: 0,
      needs_attention: 0,
      linked_crm: 0,
      linked_project: 0,
      unlinked: 0,
      expiring_audio: 0,
    });
  });

  it('handles Vietnam timezone year-end and leap-year boundaries for expiring_audio', () => {
    // 2024-02-25T10:00:00Z is 2024-02-25 17:00 VN -> +7d is 2024-03-03 (leap year Feb has 29 days).
    const leapNow = new Date('2024-02-25T10:00:00.000Z');
    const inLeap = makeMeeting({ id: makeUuid(1), audioRetentionDate: '2024-02-29', hasAudio: true });
    const onBoundary = makeMeeting({ id: makeUuid(2), audioRetentionDate: '2024-03-03', hasAudio: true });
    const afterBoundary = makeMeeting({ id: makeUuid(3), audioRetentionDate: '2024-03-04', hasAudio: true });

    expect(
      filterMeetingsBySmartChip([inLeap, onBoundary, afterBoundary], 'expiring_audio', { now: leapNow }).map(
        (m) => m.id,
      ),
    ).toEqual([makeUuid(1), makeUuid(2)]);
  });

  it('reads aggregate hasCrmLink / hasProjectLink beyond the 10-badge cap and falls back cleanly to links (#12554)', () => {
    const tenPartyLinks = Array.from({ length: 10 }, (_, i) => ({
      kind: 'party' as const,
      id: makeUuid(100 + i),
      name: `Khách ${i + 1}`,
    }));
    const projectBeyondCap = makeMeeting({
      id: makeUuid(1),
      links: tenPartyLinks,
      hasCrmLink: true,
      hasProjectLink: true,
      openActionCount: 0,
    });
    const crmBeyondCap = makeMeeting({
      id: makeUuid(2),
      links: [{ kind: 'project', id: PROJECT_ID, name: 'Dự án A' }],
      hasCrmLink: true,
      hasProjectLink: true,
      openActionCount: 0,
    });
    const legacyFallback = makeMeeting({
      id: makeUuid(3),
      links: [{ kind: 'deal', id: DEAL_ID, name: 'Deal cũ' }],
      hasCrmLink: undefined,
      hasProjectLink: undefined,
      openActionCount: 0,
    });
    const explicitFalse = makeMeeting({
      id: makeUuid(4),
      links: [{ kind: 'party', id: PARTY_ID, name: 'Khách stale' }],
      hasCrmLink: false,
      hasProjectLink: false,
      openActionCount: 2,
    });

    const items = [projectBeyondCap, crmBeyondCap, legacyFallback, explicitFalse];
    const opts = { currentUserId: USER_A, now: FIXED_NOW };

    expect(filterMeetingsBySmartChip(items, 'linked_project', opts).map((m) => m.id)).toEqual([
      makeUuid(1),
      makeUuid(2),
    ]);
    expect(filterMeetingsBySmartChip(items, 'linked_crm', opts).map((m) => m.id)).toEqual([
      makeUuid(1),
      makeUuid(2),
      makeUuid(3),
    ]);
    expect(filterMeetingsBySmartChip(items, 'unlinked', opts).map((m) => m.id)).toEqual([makeUuid(4)]);
    expect(filterMeetingsBySmartChip(items, 'needs_attention', opts).map((m) => m.id)).toEqual([makeUuid(4)]);

    const counts = computeSmartChipCounts(items, opts);
    expect(counts.linked_crm).toBe(3);
    expect(counts.linked_project).toBe(2);
    expect(counts.unlinked).toBe(1);
    expect(counts.needs_attention).toBe(1);

    expect(groupMeetingsForHub(items, 'link_status').map((g) => [g.key, g.items.map((m) => m.id)])).toEqual([
      ['linked', [makeUuid(1), makeUuid(2), makeUuid(3)]],
      ['unlinked', [makeUuid(4)]],
    ]);
  });
});

describe('meeting-hub-views grouping (#12523)', () => {
  it('groups by Vietnam calendar date_bucket and preserves relative order inside each bucket', () => {
    // FIXED_NOW = 2026-12-24 01:00 VN
    // today = 2026-12-24, last_7_days = 2026-12-18..2026-12-23, this_month = 2026-12-01..2026-12-17, earlier < 2026-12-01
    const items = [
      makeMeeting({ id: makeUuid(1), startedAt: '2026-12-23T17:05:00.000Z' }), // 2026-12-24 00:05 VN -> today
      makeMeeting({ id: makeUuid(2), startedAt: '2026-12-17T17:00:00.000Z' }), // 2026-12-18 00:00 VN -> last_7_days
      makeMeeting({ id: makeUuid(3), startedAt: '2026-12-17T16:59:59.000Z' }), // 2026-12-17 23:59 VN -> this_month
      makeMeeting({ id: makeUuid(4), startedAt: null, createdAt: '2026-11-30T10:00:00.000Z' }), // earlier
      makeMeeting({ id: makeUuid(5), startedAt: null, createdAt: 'invalid-date' }), // earlier
    ];

    const groups = groupMeetingsForHub(items, 'date_bucket', { now: FIXED_NOW });
    expect(groups.map((g) => [g.key, g.items.map((m) => m.id)])).toEqual([
      ['today', [makeUuid(1)]],
      ['last_7_days', [makeUuid(2)]],
      ['this_month', [makeUuid(3)]],
      ['earlier', [makeUuid(4), makeUuid(5)]],
    ]);
  });

  it('groups by link_status and omits empty groups', () => {
    const linked = makeMeeting({
      id: makeUuid(1),
      links: [{ kind: 'party', id: PARTY_ID, name: 'Khách A' }],
    });
    const unlinked = makeMeeting({ id: makeUuid(2), links: [] });

    expect(groupMeetingsForHub([unlinked, linked], 'link_status').map((g) => [g.key, g.items.map((m) => m.id)])).toEqual([
      ['linked', [makeUuid(1)]],
      ['unlinked', [makeUuid(2)]],
    ]);
    expect(groupMeetingsForHub([linked], 'link_status').map((g) => g.key)).toEqual(['linked']);
    expect(groupMeetingsForHub([], 'date_bucket')).toEqual([]);
    expect(groupMeetingsForHub([linked], 'none').map((g) => g.key)).toEqual(['all']);
  });
});

describe('meeting-hub-views Saved Views storage, cap of 8 & sign-out eviction (#12523)', () => {
  it('sanitizes org and user scope segments safely and rejects missing scope', () => {
    expect(sanitizeHubViewScopeSegment('acme/../../evil:\u202e')).toBe('acme_.._.._evil');
    expect(buildMeetingHubViewsStorageKey('acme', USER_A)).toBe(
      `${MEETING_HUB_VIEWS_STORAGE_PREFIX}acme:${USER_A}`,
    );
    expect(buildMeetingHubViewsStorageKey('', USER_A)).toBeNull();
    expect(buildMeetingHubViewsStorageKey('acme', null)).toBeNull();
    expect(buildMeetingHubViewsStorageKey('   ', '   ')).toBeNull();
  });

  it('persists, isolates per org+user, enforces cap of 8, rejects duplicates/empty names, and deletes cleanly', () => {
    const store = createMemoryStorage();

    expect(
      saveMeetingHubView({
        orgSlug: 'acme',
        userId: USER_A,
        name: '   ',
        chip: 'open_actions',
        groupBy: 'date_bucket',
        filter: EMPTY_MEETING_FILTER,
        sort: 'started_desc',
        storage: store,
      }),
    ).toMatchObject({ ok: false, reason: 'empty_name' });

    for (let i = 1; i <= MEETING_HUB_SAVED_VIEWS_MAX; i += 1) {
      const res = saveMeetingHubView({
        orgSlug: 'acme',
        userId: USER_A,
        name: `Góc nhìn ${i}`,
        chip: i === 1 ? 'linked_crm' : 'open_actions',
        groupBy: i === 1 ? 'link_status' : 'date_bucket',
        filter: { ...EMPTY_MEETING_FILTER, label: 'VIP', status: 'ready', platform: 'meet' },
        sort: 'title_asc',
        now: FIXED_NOW,
        storage: store,
      });
      expect(res.ok).toBe(true);
    }

    // Duplicate check (case-insensitive)
    const dup = saveMeetingHubView({
      orgSlug: 'acme',
      userId: USER_A,
      name: 'góc nhìn 1',
      chip: 'all',
      groupBy: 'none',
      filter: EMPTY_MEETING_FILTER,
      sort: 'started_desc',
      storage: store,
    });
    expect(dup).toMatchObject({ ok: false, reason: 'duplicate_name' });

    // Cap of 8 check
    const ninth = saveMeetingHubView({
      orgSlug: 'acme',
      userId: USER_A,
      name: 'Góc nhìn 9',
      chip: 'all',
      groupBy: 'none',
      filter: EMPTY_MEETING_FILTER,
      sort: 'started_desc',
      storage: store,
    });
    expect(ninth).toMatchObject({ ok: false, reason: 'limit_reached' });

    // Isolated by org and user
    const acmeUserA = readMeetingHubSavedViews('acme', USER_A, store);
    expect(acmeUserA).toHaveLength(8);
    expect(readMeetingHubSavedViews('beta', USER_A, store)).toEqual([]);
    expect(readMeetingHubSavedViews('acme', USER_B, store)).toEqual([]);

    // Round-trip filter snapshot
    const restored = applySavedViewFilters(acmeUserA[0]?.filters);
    expect(restored.label).toBe('VIP');
    expect(restored.status).toBe('ready');
    expect(restored.platform).toBe('meet');

    // Delete one view frees a slot
    const afterDelete = deleteMeetingHubSavedView('acme', USER_A, acmeUserA[0]!.id, store);
    expect(afterDelete.ok).toBe(true);
    expect(afterDelete.views).toHaveLength(7);

    // Failed delete write keeps existing list intact
    const readOnlyStore: HubViewsStorageLike = {
      getItem: (k) => store.getItem(k),
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };
    const failedDelete = deleteMeetingHubSavedView('acme', USER_A, afterDelete.views[0]!.id, readOnlyStore);
    expect(failedDelete).toMatchObject({ ok: false, reason: 'storage_unavailable' });
    expect(failedDelete.views).toHaveLength(7);

    const addedAfterDelete = saveMeetingHubView({
      orgSlug: 'acme',
      userId: USER_A,
      name: 'Góc nhìn mới',
      chip: 'expiring_audio',
      groupBy: 'none',
      filter: EMPTY_MEETING_FILTER,
      sort: 'started_desc',
      storage: store,
    });
    expect(addedAfterDelete.ok).toBe(true);
  });

  it('validates corrupt localStorage payloads defensively and tolerates throwing storage', () => {
    const store = createMemoryStorage();
    const key = buildMeetingHubViewsStorageKey('acme', USER_A)!;

    store.setItem(key, '{bad json');
    expect(readMeetingHubSavedViews('acme', USER_A, store)).toEqual([]);

    store.setItem(key, JSON.stringify({ not: 'an-array' }));
    expect(readMeetingHubSavedViews('acme', USER_A, store)).toEqual([]);

    store.setItem(
      key,
      JSON.stringify([
        { id: 'v1', name: 'Hợp lệ', chip: 'needs_attention', groupBy: 'date_bucket', filters: { status: 'bogus', platform: 'zoom' }, createdAt: '2026-12-24T00:00:00.000Z' },
        { id: 'v2', name: 'Bad chip', chip: 'nonexistent', groupBy: 'none', filters: {}, createdAt: '2026-12-24T00:00:00.000Z' },
        { id: 'v3', name: 'Bad group', chip: 'all', groupBy: 'invalid', filters: {}, createdAt: '2026-12-24T00:00:00.000Z' },
        null,
      ]),
    );
    const parsed = readMeetingHubSavedViews('acme', USER_A, store);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.name).toBe('Hợp lệ');
    expect(parsed[0]?.filters.status).toBeUndefined();
    expect(parsed[0]?.filters.platform).toBe('zoom');

    const throwingStore: HubViewsStorageLike = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(readMeetingHubSavedViews('acme', USER_A, throwingStore)).toEqual([]);
    expect(
      saveMeetingHubView({
        orgSlug: 'acme',
        userId: USER_A,
        name: 'Test',
        chip: 'all',
        groupBy: 'none',
        filter: EMPTY_MEETING_FILTER,
        sort: 'started_desc',
        storage: throwingStore,
      }),
    ).toMatchObject({ ok: false, reason: 'storage_unavailable' });
  });

  it('evicts all ludy:meetings:hub-views:* keys on sign-out while leaving unrelated keys intact', () => {
    const store = createMemoryStorage();
    store.setItem('unrelated:key', 'keep-me');

    saveMeetingHubView({
      orgSlug: 'acme',
      userId: USER_A,
      name: 'View A',
      chip: 'mine',
      groupBy: 'none',
      filter: EMPTY_MEETING_FILTER,
      sort: 'started_desc',
      storage: store,
    });
    saveMeetingHubView({
      orgSlug: 'beta',
      userId: USER_B,
      name: 'View B',
      chip: 'unlinked',
      groupBy: 'link_status',
      filter: EMPTY_MEETING_FILTER,
      sort: 'started_desc',
      storage: store,
    });

    let triggerSignOut: (() => void) | null = null;
    const onStateCleared = vi.fn();
    const unsub = subscribeMeetingHubViewsSignOut(onStateCleared, {
      storage: store,
      subscribeSignedOut: (cb) => {
        triggerSignOut = cb;
        return () => {
          triggerSignOut = null;
        };
      },
    });

    const trigger = triggerSignOut as (() => void) | null;
    expect(trigger).not.toBeNull();
    trigger?.();

    expect(onStateCleared).toHaveBeenCalledTimes(1);
    expect(readMeetingHubSavedViews('acme', USER_A, store)).toEqual([]);
    expect(readMeetingHubSavedViews('beta', USER_B, store)).toEqual([]);
    expect(store.getItem('unrelated:key')).toBe('keep-me');
    expect(clearAllMeetingHubSavedViews(store)).toBe(0);
    unsub();
  });

  it('evicts saved views via ceremony-boot defaultSignedOutCleanup even when MeetingsPage was never opened (cold reload)', async () => {
    const store = createMemoryStorage();
    const key = buildMeetingHubViewsStorageKey('acme', USER_A)!;
    store.setItem(
      key,
      JSON.stringify([
        {
          id: 'cold-view',
          name: 'Khách VIP',
          chip: 'linked_crm',
          groupBy: 'none',
          filters: {},
          createdAt: '2026-12-24T00:00:00.000Z',
        },
      ]),
    );
    store.setItem('unrelated:key', 'keep-me');

    const sessionStore = createMemoryStorage();
    const url = new URL('https://app.ludy.vn/acme/overview');
    vi.stubGlobal('window', {
      location: url,
      localStorage: store,
      sessionStorage: sessionStore,
      isSecureContext: false,
    });
    vi.stubGlobal('document', {});
    vi.stubGlobal('localStorage', store);
    vi.stubGlobal('sessionStorage', sessionStore);
    try {
      vi.resetModules();
      const { ensureSignedOutListener } = await import('../src/lib/ceremony-boot.ts');
      let authCallback: ((event: string) => void) | null = null;
      const attached = ensureSignedOutListener({
        isIsolated: () => false,
        subscribeAuthState: (cb) => {
          authCallback = cb;
        },
      });
      const cb = authCallback as ((event: string) => void) | null;
      expect(attached).toBe(true);
      expect(cb).not.toBeNull();
      cb?.('SIGNED_OUT');

      expect(store.getItem(key)).toBeNull();
      expect(store.getItem('unrelated:key')).toBe('keep-me');
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe('meeting-hub-views Filtered Reel selection & copy invariants (#12523)', () => {
  it('deduplicates UUIDs, rejects invalid IDs, and caps at HIGHLIGHT_REEL_MEETING_IDS_MAX (50)', () => {
    const many = Array.from({ length: 65 }, (_, i) => makeMeeting({ id: makeUuid(i + 1) }));
    const withDupAndBad = [
      makeMeeting({ id: makeUuid(1).toUpperCase() }),
      makeMeeting({ id: 'not-a-uuid' }),
      ...many,
    ];

    const selection = buildFilteredReelSelection(withDupAndBad);
    expect(HIGHLIGHT_REEL_MEETING_IDS_MAX).toBe(50);
    expect(selection.meetingIds).toHaveLength(50);
    expect(selection.totalMatching).toBe(65);
    expect(selection.capped).toBe(true);
    expect(selection.meetingIds[0]).toBe(makeUuid(1));
    expect(selection.meetingIdsParam.split(',')).toHaveLength(50);

    const empty = buildFilteredReelSelection([]);
    expect(empty).toEqual({ meetingIds: [], meetingIdsParam: '', totalMatching: 0, capped: false });
  });

  it('uses full Vietnamese diacritics and zero em dashes in both VI and EN copy maps', () => {
    expect(resolveHubViewsLocale('vi-VN')).toBe('vi');
    expect(resolveHubViewsLocale('en-US')).toBe('en');
    expect(resolveHubViewsLocale(undefined)).toBe('vi');

    for (const locale of ['vi', 'en'] as const) {
      const copy = MEETING_HUB_VIEWS_COPY[locale];
      const flatStrings = [
        copy.regionLabel,
        copy.smartChipsGroupLabel,
        copy.groupByLabel,
        copy.savedViewsLabel,
        copy.saveViewTitle,
        copy.saveViewNameLabel,
        copy.saveViewNamePlaceholder,
        copy.saveViewSubmit,
        copy.saveViewSignInRequired,
        copy.saveViewEmptyList,
        copy.compileReelEmptyLabel,
        copy.saveViewTrigger(2, 8),
        copy.saveViewCounter(2, 8),
        copy.saveViewLimitHint(8),
        copy.savedSuccess('Test'),
        copy.deletedSuccess('Test'),
        copy.deleteSavedViewAria('Test'),
        copy.applySavedViewAria('Test'),
        copy.compileReelLabel(10, 10, false),
        copy.compileReelLabel(50, 72, true),
        copy.compileReelAria(50, 72, true),
        copy.groupCountSuffix(3),
        ...Object.values(copy.chips),
        ...Object.values(copy.groupModes),
        ...Object.values(copy.groupHeadings),
        ...Object.values(copy.saveErrors),
      ];
      for (const s of flatStrings) {
        expect(s).not.toContain('\u2014');
        expect(s.trim().length).toBeGreaterThan(0);
      }
    }
  });
});
