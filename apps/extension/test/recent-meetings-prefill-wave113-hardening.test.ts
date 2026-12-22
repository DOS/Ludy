// SPDX-License-Identifier: AGPL-3.0-only
// Wave 113 hardening tests for recent-meetings and meeting-prefill: getter/Proxy snapshots,
// Unicode tags/variation selectors/fillers, grapheme-safe truncation, scan bounds,
// collection/StorageArea guards, and cross-realm Date handling (#11708).
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import type { DetectedMeeting } from '../src/meeting-detect.ts';
import {
  clearLastConsentMethod,
  clearLastSummaryTemplate,
  fallbackMeetingTitle,
  formatMeetingStamp,
  LAST_CONSENT_METHOD_KEY,
  LAST_SUMMARY_TEMPLATE_KEY,
  loadLastConsentMethod,
  loadLastSummaryTemplate,
  quickMeetingTitle,
  resolveLiveBannerDetail,
  resolveRedetectTitle,
  saveLastConsentMethod,
  saveLastSummaryTemplate,
} from '../src/meeting-prefill.ts';
import {
  applyRecentMeetingServerStatus,
  clearRecentMeetingsForAccount,
  clearRecentMeetingsForOrg,
  countRecentMeetings,
  filterRecentMeetings,
  loadRecentMeetings,
  mapServerStatusToRecent,
  MAX_RECENT_TITLE_CHARS,
  meetingWebUrl,
  RECENT_MEETINGS_KEY,
  recentMeetingsAccountKey,
  recentMeetingsToCheck,
  recordRecentMeeting,
  removeRecentMeeting,
  sanitizeRecentMeetingEntry,
  updateRecentMeetingStatus,
  type MeetingServerStatus,
  type RecentMeetingEntry,
  type RecentMeetingFilterId,
  type RecentMeetingStatus,
  type RecentServerAnswer,
} from '../src/recent-meetings.ts';
import type { StorageArea } from '../src/state.ts';

const NOW = Date.parse('2026-12-22T09:00:00Z');
const ID_1 = '11111111-1111-4111-8111-111111111111';
const ID_2 = '22222222-2222-4222-8222-222222222222';
const ID_3 = '33333333-3333-4333-8333-333333333333';

function memoryStorage(initial?: Record<string, unknown>): StorageArea & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>(Object.entries(initial ?? {}));
  return {
    data,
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

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe('recent-meetings Unicode tags, variation selectors, fillers, and grapheme-safe truncation (#11708)', () => {
  it('strips Unicode Tags, Supplemental/BMP Variation Selectors, and invisible fillers before NFC normalization', () => {
    const nfdTitle = 'Ho\u0323p tua\u0302\u0300n';
    const poisoned =
      '\u{E0000}\u{E0041}\u{E007F}' +
      '\u{E0100}\u{E01EF}' +
      '\uFE00\uFE0F\u180B\u180C\u180D\u180E\u180F' +
      '\u034F\u115F\u1160\u17B4\u17B5' +
      '\u2060\u2061\u2065\u206A\u206F' +
      '\u2800\u3164\uFFA0\uFFF9\uFFFA\uFFFB' +
      nfdTitle +
      '\u{E0020}\u{E0101}\uFE0E\u17B4\uFFFB';

    const entry = sanitizeRecentMeetingEntry(
      { meetingId: ID_1, title: poisoned, recordedAtMs: NOW, lengthSeconds: 60, status: 'uploaded' },
      NOW,
    );
    expect(entry?.title).toBe('Họp tuần'.normalize('NFC'));

    // Visible supplementary emoji stays intact while adjacent tags and variation selectors are stripped.
    const withEmoji = sanitizeRecentMeetingEntry(
      { meetingId: ID_2, title: 'Họp 🎉\uFE0F\u{E0041}\u{E0100} Q4', recordedAtMs: NOW, lengthSeconds: 30 },
      NOW,
    );
    expect(withEmoji?.title).toBe('Họp 🎉 Q4');

    // Invisible-only titles composed solely of tags, variation selectors, and fillers fall back to default.
    const invisibleOnly =
      '\u{E0000}\u{E007F}\u{E0100}\u{E01EF}\uFE00\uFE0F\u180B\u180F\u034F\u115F\u1160\u17B4\u17B5\u180E\u2060\u2065\u206A\u206F\u2800\u3164\uFFA0\uFFF9\uFFFB';
    const blank = sanitizeRecentMeetingEntry(
      { meetingId: ID_3, title: invisibleOnly, recordedAtMs: NOW, lengthSeconds: 30 },
      NOW,
    );
    expect(blank?.title).toBe('Cuộc họp');
  });

  it('preserves C0/C1 non-whitespace control stripping and guards 160-code-point truncation against splitting combining marks', () => {
    const controls = sanitizeRecentMeetingEntry(
      { meetingId: ID_1, title: 'A\u0007\u007F\u0080\u009FB', recordedAtMs: NOW, lengthSeconds: 10 },
      NOW,
    );
    expect(controls?.title).toBe('AB');

    const whitespaceControls = sanitizeRecentMeetingEntry(
      { meetingId: ID_1, title: 'Meeting\n\t #6', recordedAtMs: NOW, lengthSeconds: 10 },
      NOW,
    );
    expect(whitespaceControls?.title).toBe('Meeting #6');

    // Base + combining mark split across boundary 160 backs off cleanly so no base loses its mark.
    const splitSingleMark = `${'a'.repeat(MAX_RECENT_TITLE_CHARS - 1)}x\u0301`;
    const entrySingle = sanitizeRecentMeetingEntry(
      { meetingId: ID_1, title: splitSingleMark, recordedAtMs: NOW, lengthSeconds: 10 },
      NOW,
    );
    expect(entrySingle?.title).toBe('a'.repeat(MAX_RECENT_TITLE_CHARS - 1));

    const splitMultiMark = `${'a'.repeat(MAX_RECENT_TITLE_CHARS - 2)}x\u0301\u0323`;
    const entryMulti = sanitizeRecentMeetingEntry(
      { meetingId: ID_2, title: splitMultiMark, recordedAtMs: NOW, lengthSeconds: 10 },
      NOW,
    );
    expect(entryMulti?.title).toBe('a'.repeat(MAX_RECENT_TITLE_CHARS - 2));

    // A combining cluster ending right at 160 stays intact when followed by a plain character.
    const intactAtBoundary = `${'a'.repeat(MAX_RECENT_TITLE_CHARS - 2)}x\u0301z`;
    const entryIntact = sanitizeRecentMeetingEntry(
      { meetingId: ID_3, title: intactAtBoundary, recordedAtMs: NOW, lengthSeconds: 10 },
      NOW,
    );
    expect(entryIntact?.title).toBe(`${'a'.repeat(MAX_RECENT_TITLE_CHARS - 2)}x\u0301`);
    expect(Array.from(entryIntact!.title)).toHaveLength(MAX_RECENT_TITLE_CHARS);

    // Combining-mark-only oversized string backs off completely to default title.
    const marksOnly = sanitizeRecentMeetingEntry(
      { meetingId: ID_1, title: '\u0301'.repeat(MAX_RECENT_TITLE_CHARS + 20), recordedAtMs: NOW, lengthSeconds: 10 },
      NOW,
    );
    expect(marksOnly?.title).toBe('Cuộc họp');
  });
});

describe('recent-meetings getter/Proxy single-snapshot reads and segment validation (#11708)', () => {
  it('snapshots identity properties once in recentMeetingsAccountKey and rejects arrays and throwing Proxies', () => {
    let appReads = 0;
    let apiReads = 0;
    let orgReads = 0;
    let tokReads = 0;
    const toctouIdentity = {
      get appAddress() {
        appReads += 1;
        return appReads === 1 ? 'https://app.ludy.vn' : 'https://evil.example';
      },
      get apiAddress() {
        apiReads += 1;
        return apiReads === 1 ? 'https://api.ludy.vn' : 'https://evil.example';
      },
      get orgId() {
        orgReads += 1;
        return orgReads === 1 ? 'org-1' : 'org-spoofed';
      },
      get tokenId() {
        tokReads += 1;
        return tokReads === 1 ? 'tok-1' : 'tok-spoofed';
      },
    };

    expect(recentMeetingsAccountKey(toctouIdentity)).toBe('https://app.ludy.vn|https://api.ludy.vn|org-1|tok-1');
    expect({ appReads, apiReads, orgReads, tokReads }).toEqual({
      appReads: 1,
      apiReads: 1,
      orgReads: 1,
      tokReads: 1,
    });

    // Arrays, revoked Proxies, and throwing getters return null safely.
    expect(recentMeetingsAccountKey([] as unknown as Parameters<typeof recentMeetingsAccountKey>[0])).toBeNull();
    expect(
      recentMeetingsAccountKey(
        makeRevokedProxy({ appAddress: 'https://app.ludy.vn', apiAddress: 'https://api.ludy.vn', orgId: 'o', tokenId: 't' }),
      ),
    ).toBeNull();
    expect(
      recentMeetingsAccountKey({
        get appAddress(): string {
          throw new Error('boom');
        },
        apiAddress: 'https://api.ludy.vn',
        orgId: 'org-1',
        tokenId: 'tok-1',
      }),
    ).toBeNull();
  });

  it('snapshots identity once in clearRecentMeetingsForOrg so TOCTOU getters cannot clear another org', async () => {
    const area = memoryStorage();
    const keyOrg1 = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-1',
      tokenId: 'tok-1',
    })!;
    const keyOrg2 = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-2',
      tokenId: 'tok-2',
    })!;
    await recordRecentMeeting(area, keyOrg1, { meetingId: ID_1, title: 'Org 1', recordedAtMs: NOW, lengthSeconds: 60 }, NOW);
    await recordRecentMeeting(area, keyOrg2, { meetingId: ID_2, title: 'Org 2', recordedAtMs: NOW, lengthSeconds: 60 }, NOW);

    let orgReads = 0;
    await clearRecentMeetingsForOrg(
      area,
      {
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        get orgId() {
          orgReads += 1;
          return orgReads === 1 ? 'org-1' : 'org-2';
        },
      },
      NOW,
    );

    expect(orgReads).toBe(1);
    expect(await loadRecentMeetings(area, keyOrg1, NOW)).toEqual([]);
    expect((await loadRecentMeetings(area, keyOrg2, NOW)).map((x) => x.meetingId)).toEqual([ID_2]);

    // Array and revoked Proxy identities are no-ops.
    await clearRecentMeetingsForOrg(area, [] as unknown as Parameters<typeof clearRecentMeetingsForOrg>[1], NOW);
    await clearRecentMeetingsForOrg(
      area,
      makeRevokedProxy({ appAddress: 'https://app.ludy.vn', apiAddress: 'https://api.ludy.vn', orgId: 'org-2' }),
      NOW,
    );
    expect((await loadRecentMeetings(area, keyOrg2, NOW)).map((x) => x.meetingId)).toEqual([ID_2]);
  });

  it('rejects invisible BiDi, format, variation-selector, tag chars, and oversized segments in account keys and meetingWebUrl', () => {
    const badChars = [
      '\u202E',
      '\u2066',
      '\u200B',
      '\uFEFF',
      '\uFE0F',
      '\u180B',
      '\u17B4',
      '\u3164',
      '\uFFF9',
      '\u{E0041}',
      '\u{E0100}',
    ];
    for (const ch of badChars) {
      expect(
        recentMeetingsAccountKey({
          appAddress: 'https://app.ludy.vn',
          apiAddress: 'https://api.ludy.vn',
          orgId: `org${ch}1`,
          tokenId: 'tok-1',
        }),
      ).toBeNull();
      expect(meetingWebUrl('https://app.ludy.vn', `slug${ch}x`, ID_1)).toBeNull();
    }

    // Oversized account key segments (> 256 chars) are rejected.
    expect(
      recentMeetingsAccountKey({
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        orgId: 'o'.repeat(257),
        tokenId: 'tok-1',
      }),
    ).toBeNull();
    expect(
      recentMeetingsAccountKey({
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        orgId: 'o'.repeat(256),
        tokenId: 'tok-1',
      }),
    ).not.toBeNull();
  });

  it('guards sanitizeRecentMeetingEntry, recordRecentMeeting, mapServerStatusToRecent, applyRecentMeetingServerStatus, and envelope reads against throwing getters and Proxies', async () => {
    // sanitizeRecentMeetingEntry reads each property once and survives throwing getters / revoked Proxies.
    expect(sanitizeRecentMeetingEntry(makeRevokedProxy({ meetingId: ID_1, recordedAtMs: NOW }), NOW)).toBeNull();
    const partialThrow = {
      meetingId: ID_1,
      recordedAtMs: NOW,
      get title(): string {
        throw new Error('title boom');
      },
      get lengthSeconds(): number {
        throw new Error('length boom');
      },
      get status(): string {
        throw new Error('status boom');
      },
    };
    expect(sanitizeRecentMeetingEntry(partialThrow, NOW)).toEqual({
      meetingId: ID_1,
      title: 'Cuộc họp',
      recordedAtMs: NOW,
      lengthSeconds: 0,
      status: 'uploaded',
    });

    // recordRecentMeeting does not spread hostile item objects or throw on extra throwing getters.
    const area = memoryStorage();
    const key = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-g',
      tokenId: 'tok-g',
    })!;
    let statusReads = 0;
    const itemWithHostileExtra = {
      meetingId: ID_1,
      title: 'Safe meeting',
      recordedAtMs: NOW,
      lengthSeconds: 45,
      get status(): RecentMeetingStatus {
        statusReads += 1;
        return statusReads === 1 ? 'processing' : 'error';
      },
      get unrelatedBoom(): never {
        throw new Error('should never be read');
      },
    };
    const recorded = await recordRecentMeeting(area, key, itemWithHostileExtra, NOW);
    expect(statusReads).toBe(1);
    expect(recorded[0]).toMatchObject({ meetingId: ID_1, status: 'processing', title: 'Safe meeting' });

    const hostileProxyItem = new Proxy(
      {},
      {
        get() {
          throw new Error('proxy get boom');
        },
        ownKeys() {
          throw new Error('proxy ownKeys boom');
        },
      },
    ) as unknown as Parameters<typeof recordRecentMeeting>[2];
    const unchanged = await recordRecentMeeting(area, key, hostileProxyItem, NOW);
    expect(unchanged.map((x) => x.meetingId)).toEqual([ID_1]);

    // mapServerStatusToRecent and applyRecentMeetingServerStatus survive throwing getters and Proxies.
    expect(mapServerStatusToRecent(null as unknown as Parameters<typeof mapServerStatusToRecent>[0])).toBe('uploaded');
    expect(
      mapServerStatusToRecent(
        makeRevokedProxy({ status: 'completed' as MeetingServerStatus, hasAudio: true, hasVideo: false }),
      ),
    ).toBe('uploaded');
    expect(
      mapServerStatusToRecent({
        get status(): MeetingServerStatus {
          throw new Error('status boom');
        },
        hasAudio: true,
        hasVideo: false,
      }),
    ).toBe('uploaded');

    expect(
      await applyRecentMeetingServerStatus(
        area,
        key,
        ID_1,
        makeRevokedProxy({ state: 'not_found' }) as unknown as RecentServerAnswer,
        NOW,
      ),
    ).toBe(false);

    let stateReads = 0;
    let serverStatusReads = 0;
    const toctouAnswer = {
      get state(): 'found' {
        stateReads += 1;
        return (stateReads === 1 ? 'found' : 'not_found') as 'found';
      },
      get status(): MeetingServerStatus {
        serverStatusReads += 1;
        return serverStatusReads === 1 ? 'completed' : 'error';
      },
      hasAudio: true,
      hasVideo: false,
      lengthSeconds: 120,
    };
    expect(await applyRecentMeetingServerStatus(area, key, ID_1, toctouAnswer, NOW)).toBe(true);
    expect(stateReads).toBe(1);
    expect(serverStatusReads).toBe(1);
    expect((await loadRecentMeetings(area, key, NOW))[0]).toMatchObject({ status: 'completed', lengthSeconds: 120 });

    // Hostile envelope returned from area.get fails safely without throwing.
    const hostileGetArea: StorageArea = {
      get: async () =>
        ({
          get [RECENT_MEETINGS_KEY]() {
            throw new Error('envelope getter boom');
          },
        }) as Record<string, unknown>,
      set: async () => undefined,
      remove: async () => undefined,
    };
    expect(await loadRecentMeetings(hostileGetArea, key, NOW)).toEqual([]);

    const hostileAccountsArea: StorageArea = {
      get: async () => ({
        [RECENT_MEETINGS_KEY]: {
          v: 1,
          accounts: {
            [key]: [{ meetingId: ID_1, title: 'Valid', recordedAtMs: NOW, lengthSeconds: 30, status: 'completed' }],
            get 'https://app.ludy.vn|https://api.ludy.vn|org-bad|tok-bad'(): never {
              throw new Error('corrupt account getter boom');
            },
          },
        },
      }),
      set: async () => undefined,
      remove: async () => undefined,
    };
    expect((await loadRecentMeetings(hostileAccountsArea, key, NOW)).map((x) => x.meetingId)).toEqual([ID_1]);
  });
});

describe('recent-meetings StorageArea guards, scan bounds, and collection input guards (#11708)', () => {
  it('returns safe defaults on invalid StorageArea inputs and snapshots methods once inside the queued op', async () => {
    const key = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-s',
      tokenId: 'tok-s',
    })!;
    const throwingArea = {
      get get(): never {
        throw new Error('get getter boom');
      },
      get set(): never {
        throw new Error('set getter boom');
      },
      get remove(): never {
        throw new Error('remove getter boom');
      },
    };
    const invalidAreas: unknown[] = [
      null,
      undefined,
      'area',
      42,
      [],
      {},
      { get: 'bad', set: null, remove: undefined },
      throwingArea,
      makeRevokedProxy({ get: async () => ({}), set: async () => undefined, remove: async () => undefined }),
    ];

    for (const bad of invalidAreas) {
      const area = bad as StorageArea;
      expect(await loadRecentMeetings(area, key, NOW)).toEqual([]);
      expect(
        await recordRecentMeeting(area, key, { meetingId: ID_1, title: 'T', recordedAtMs: NOW, lengthSeconds: 10 }, NOW),
      ).toEqual([]);
      expect(await updateRecentMeetingStatus(area, key, ID_1, 'completed', 60, NOW)).toEqual({
        changed: false,
        items: [],
      });
      expect(await removeRecentMeeting(area, key, ID_1, NOW)).toEqual({ removed: false, items: [] });
      expect(await applyRecentMeetingServerStatus(area, key, ID_1, { state: 'not_found' }, NOW)).toBe(false);
      await expect(clearRecentMeetingsForAccount(area, key, NOW)).resolves.toBeUndefined();
      await expect(
        clearRecentMeetingsForOrg(
          area,
          { appAddress: 'https://app.ludy.vn', apiAddress: 'https://api.ludy.vn', orgId: 'org-s' },
          NOW,
        ),
      ).resolves.toBeUndefined();
    }

    // Method getter is read once per queued op even if subsequent reads flip to non-function.
    const backing = memoryStorage();
    let getReads = 0;
    let setReads = 0;
    let removeReads = 0;
    const toctouArea = {
      get get() {
        getReads += 1;
        return getReads <= 2 ? backing.get.bind(backing) : ('bad' as unknown as StorageArea['get']);
      },
      get set() {
        setReads += 1;
        return setReads === 1 ? backing.set.bind(backing) : ('bad' as unknown as StorageArea['set']);
      },
      get remove() {
        removeReads += 1;
        return removeReads === 1 ? backing.remove.bind(backing) : ('bad' as unknown as StorageArea['remove']);
      },
    } as unknown as StorageArea;

    const saved = await recordRecentMeeting(
      toctouArea,
      key,
      { meetingId: ID_1, title: 'Snapshot once', recordedAtMs: NOW, lengthSeconds: 60 },
      NOW,
    );
    expect(saved).toHaveLength(1);
    expect({ getReads, setReads, removeReads }).toEqual({ getReads: 1, setReads: 1, removeReads: 1 });

    const loaded = await loadRecentMeetings(toctouArea, key, NOW);
    expect(loaded).toHaveLength(1);
    expect(getReads).toBe(2);
  });

  it('bounds raw account-key iteration and raw item iteration to 200 entries on corrupted envelopes', async () => {
    const accounts: Record<string, unknown> = {};
    let readBeyondKeyBound = false;
    for (let i = 0; i < 240; i += 1) {
      const k = `https://app.ludy.vn|https://api.ludy.vn|org-${i}|tok-${i}`;
      if (i < 200) {
        accounts[k] = [];
      } else {
        Object.defineProperty(accounts, k, {
          enumerable: true,
          get() {
            readBeyondKeyBound = true;
            return [{ meetingId: ID_1, title: 'Past 200 keys', recordedAtMs: NOW, lengthSeconds: 10, status: 'completed' }];
          },
        });
      }
    }
    const targetKey = 'https://app.ludy.vn|https://api.ludy.vn|org-210|tok-210';
    const keyBoundedArea: StorageArea = {
      get: async () => ({ [RECENT_MEETINGS_KEY]: { v: 1, accounts } }),
      set: async () => undefined,
      remove: async () => undefined,
    };

    expect(await loadRecentMeetings(keyBoundedArea, targetKey, NOW)).toEqual([]);
    expect(readBeyondKeyBound).toBe(false);

    // Clear on a key past 200 raw keys does not scan beyond 200 keys or trigger writes.
    let wrote = false;
    const clearBoundedArea: StorageArea = {
      get: async () => ({ [RECENT_MEETINGS_KEY]: { v: 1, accounts } }),
      set: async () => {
        wrote = true;
      },
      remove: async () => {
        wrote = true;
      },
    };
    await clearRecentMeetingsForAccount(clearBoundedArea, targetKey, NOW);
    expect(readBeyondKeyBound).toBe(false);
    expect(wrote).toBe(false);

    // Raw item array with > 200 entries stops scanning at 200.
    let readBeyondItemBound = false;
    const validKey = 'https://app.ludy.vn|https://api.ludy.vn|org-items|tok-items';
    const rawItems: unknown[] = Array.from({ length: 250 }, (): unknown => null);
    Object.defineProperty(rawItems, 200, {
      enumerable: true,
      get() {
        readBeyondItemBound = true;
        return { meetingId: ID_1, title: 'Past 200 items', recordedAtMs: NOW, lengthSeconds: 10, status: 'completed' };
      },
    });
    const itemBoundedArea: StorageArea = {
      get: async () => ({ [RECENT_MEETINGS_KEY]: { v: 1, accounts: { [validKey]: rawItems } } }),
      set: async () => undefined,
      remove: async () => undefined,
    };

    expect(await loadRecentMeetings(itemBoundedArea, validKey, NOW)).toEqual([]);
    expect(readBeyondItemBound).toBe(false);
  });

  it('guards countRecentMeetings, filterRecentMeetings, and recentMeetingsToCheck against hostile collections and non-Set checked', () => {
    const goodReady: RecentMeetingEntry = {
      meetingId: ID_1,
      title: 'Ready',
      recordedAtMs: NOW,
      lengthSeconds: 60,
      status: 'completed',
    };
    const goodError: RecentMeetingEntry = {
      meetingId: ID_2,
      title: 'Error',
      recordedAtMs: NOW - 1000,
      lengthSeconds: 30,
      status: 'error',
    };
    const throwingItem = {
      get meetingId(): string {
        throw new Error('meetingId boom');
      },
      get status(): RecentMeetingEntry['status'] {
        throw new Error('status boom');
      },
    } as unknown as RecentMeetingEntry;

    // Non-array items return empty defaults without throwing.
    for (const nonArray of [null, undefined, 'items', 123, {}, makeRevokedProxy([])]) {
      const badItems = nonArray as unknown as RecentMeetingEntry[];
      expect(countRecentMeetings(badItems)).toEqual({ all: 0, ready: 0, processing: 0, error: 0 });
      expect(filterRecentMeetings(badItems, 'all')).toEqual([]);
      expect(recentMeetingsToCheck(badItems, 'acct', new Set(), false)).toEqual([]);
    }

    const mixed = [goodReady, null as unknown as RecentMeetingEntry, throwingItem, goodError];
    expect(countRecentMeetings(mixed)).toEqual({ all: 2, ready: 1, processing: 0, error: 1 });
    expect(filterRecentMeetings(mixed, 'all')).toEqual([goodReady, goodError]);
    expect(filterRecentMeetings(mixed, 'ready')).toEqual([goodReady]);
    expect(filterRecentMeetings(mixed, 'error')).toEqual([goodError]);
    expect(filterRecentMeetings(mixed, 'bogus' as RecentMeetingFilterId)).toEqual([]);
    expect(filterRecentMeetings(mixed, null as unknown as RecentMeetingFilterId)).toEqual([]);

    // Non-Set checked values fail safely instead of throwing TypeError; cross-realm Set works.
    for (const badSet of [null, undefined, {}, [], new Map([['acct|' + ID_1, true]]), makeRevokedProxy(new Set())]) {
      expect(
        recentMeetingsToCheck(mixed, 'acct', badSet as unknown as ReadonlySet<string>, false).map((x) => x.meetingId),
      ).toEqual([ID_1, ID_2]);
    }

    const crossRealmSet = vm.runInNewContext(`new Set(["acct|${ID_1}"])`) as ReadonlySet<string>;
    expect(recentMeetingsToCheck(mixed, 'acct', crossRealmSet, false).map((x) => x.meetingId)).toEqual([ID_2]);
    expect(recentMeetingsToCheck(mixed, 'acct', crossRealmSet, true).map((x) => x.meetingId)).toEqual([ID_1, ID_2]);
  });
});

describe('meeting-prefill Wave 113 hardening: Khmer/interlinear fillers, scan bounds, cross-realm Date, and storage snapshots (#11708)', () => {
  const meetTab = { url: 'https://meet.google.com/upq-uhaz-ibm', title: 'Meet - upq-uhaz-ibm' };
  const makeDetected = (roomCode: string | null): DetectedMeeting => ({
    platform: 'google_meet',
    roomCode,
    url: 'https://meet.google.com/upq-uhaz-ibm',
  });

  it('strips Khmer invisible vowel fillers and interlinear annotation anchors and bounds raw text scanning to 16,384 chars', () => {
    const invisibleOnly = '\u17B4\u17B5\uFFF9\uFFFA\uFFFB';
    expect(resolveLiveBannerDetail(makeDetected(invisibleOnly), 'Meet - upq-uhaz-ibm', null)).toBeNull();
    expect(resolveLiveBannerDetail(makeDetected(`upq\u17B4-uhaz\u17B5-\uFFF9ibm\uFFFB`), 'Meet - upq-uhaz-ibm', null)).toBe(
      'upq-uhaz-ibm',
    );

    expect(
      resolveRedetectTitle({
        currentTitle: invisibleOnly,
        titleEditedByUser: true,
        extractedRoomTitle: 'Họp tuần',
        tab: meetTab,
        now: new Date(2026, 11, 22, 9, 30, 0),
        lang: 'vi',
      }),
    ).toEqual({ status: 'updated', title: 'Họp tuần', isFallback: false });

    // Content hidden past 16,384 raw chars is never scanned.
    const pastScanBound = `${'\u200B'.repeat(16_384)}HiddenTitle`;
    expect(resolveLiveBannerDetail(makeDetected(pastScanBound), 'Meet - upq-uhaz-ibm', null)).toBeNull();

    // A surrogate pair straddling the 16,384 boundary is dropped cleanly (no lone surrogate / U+FFFD).
    const straddlingPair = `${' '.repeat(16_383)}😀tail`;
    expect(resolveLiveBannerDetail(makeDetected(straddlingPair), 'Meet - upq-uhaz-ibm', null)).toBeNull();

    // A surrogate pair ending exactly at 16,384 stays intact and well-formed.
    const intactPairAtBound = `${' '.repeat(16_382)}😀tail`;
    const kept = resolveLiveBannerDetail(makeDetected(intactPairAtBound), 'Meet - upq-uhaz-ibm', null);
    expect(kept).toBe('😀');
    expect(kept!.isWellFormed()).toBe(true);
  });

  it('handles cross-realm Date instances and hostile Date subclasses/Proxies in formatMeetingStamp', () => {
    const crossRealmDate = vm.runInNewContext('new Date(2026, 11, 10, 12, 1, 0)') as Date;
    expect(crossRealmDate instanceof Date).toBe(false);
    expect(formatMeetingStamp(crossRealmDate)).toBe('12:01 10/12');
    expect(quickMeetingTitle(crossRealmDate, 'vi')).toBe('Cuộc họp 12:01 10/12');
    expect(fallbackMeetingTitle('google_meet', crossRealmDate, 'en')).toBe('Google Meet 12:01 10/12');

    // Cross-realm Invalid Date falls back cleanly to current local time.
    const crossRealmInvalid = vm.runInNewContext('new Date(NaN)') as Date;
    expect(formatMeetingStamp(crossRealmInvalid)).toMatch(/^\d{2}:\d{2} \d{2}\/\d{2}$/);

    // Hostile Date Proxy cannot throw.
    const hostileDateProxy = new Proxy(new Date(2026, 11, 10, 12, 1, 0), {
      get() {
        throw new Error('proxy date boom');
      },
    });
    expect(formatMeetingStamp(hostileDateProxy)).toMatch(/^\d{2}:\d{2} \d{2}\/\d{2}$/);

    // Subclass with throwing overridden getTime/getHours still reads real [[DateValue]] via Date.prototype.getTime.call.
    class HostileDate extends Date {
      getTime(): number {
        throw new Error('getTime boom');
      }
      getHours(): number {
        throw new Error('getHours boom');
      }
    }
    const hostileSub = new HostileDate(2026, 11, 10, 12, 1, 0);
    expect(formatMeetingStamp(hostileSub)).toBe('12:01 10/12');
  });

  it('snapshots bound storage methods once inside enqueueStorageOp and reads stored keys safely with readProp', async () => {
    const backing = memoryStorage();
    let getReads = 0;
    let setReads = 0;
    let removeReads = 0;
    const toctouArea = {
      get get() {
        getReads += 1;
        return getReads <= 2 ? backing.get.bind(backing) : ('bad' as unknown as StorageArea['get']);
      },
      get set() {
        setReads += 1;
        return setReads <= 2 ? backing.set.bind(backing) : ('bad' as unknown as StorageArea['set']);
      },
      get remove() {
        removeReads += 1;
        return removeReads <= 2 ? backing.remove.bind(backing) : ('bad' as unknown as StorageArea['remove']);
      },
    } as unknown as StorageArea;

    await saveLastConsentMethod(toctouArea, 'in_call_chat');
    expect(setReads).toBe(1);
    expect(await loadLastConsentMethod(toctouArea)).toBe('in_call_chat');
    expect(getReads).toBe(1);
    await clearLastConsentMethod(toctouArea);
    expect(removeReads).toBe(1);

    await saveLastSummaryTemplate(toctouArea, 'customer');
    expect(setReads).toBe(2);
    expect(await loadLastSummaryTemplate(toctouArea)).toBe('customer');
    expect(getReads).toBe(2);
    await clearLastSummaryTemplate(toctouArea);
    expect(removeReads).toBe(2);

    // Revoked Proxy area fails safely across all 6 helpers.
    const revokedArea = makeRevokedProxy(memoryStorage());
    expect(await loadLastConsentMethod(revokedArea)).toBe('');
    expect(await loadLastSummaryTemplate(revokedArea)).toBe('general');
    await expect(saveLastConsentMethod(revokedArea, 'in_call_chat')).resolves.toBeUndefined();
    await expect(clearLastConsentMethod(revokedArea)).resolves.toBeUndefined();
    await expect(saveLastSummaryTemplate(revokedArea, 'customer')).resolves.toBeUndefined();
    await expect(clearLastSummaryTemplate(revokedArea)).resolves.toBeUndefined();

    // Throwing getters on stored result keys fail safely via readProp.
    const throwingStoredArea: StorageArea = {
      get: async () =>
        ({
          get [LAST_CONSENT_METHOD_KEY]() {
            throw new Error('consent key boom');
          },
          get [LAST_SUMMARY_TEMPLATE_KEY]() {
            throw new Error('template key boom');
          },
        }) as Record<string, unknown>,
      set: async () => undefined,
      remove: async () => undefined,
    };
    expect(await loadLastConsentMethod(throwingStoredArea)).toBe('');
    expect(await loadLastSummaryTemplate(throwingStoredArea)).toBe('general');
  });
});
