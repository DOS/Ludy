// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for recent-meetings clock skew, Unicode/NFC titles, storage races, null-safe reads, and input validation (#11081).
import { describe, expect, it } from 'vitest';
import {
  applyRecentMeetingServerStatus,
  clearRecentMeetingsForAccount,
  clearRecentMeetingsForOrg,
  loadRecentMeetings,
  MAX_RECENT_ACCOUNTS,
  MAX_RECENT_ORG_SLUG_CHARS,
  MAX_RECENT_TITLE_CHARS,
  meetingWebUrl,
  RECENT_MEETING_MAX_AGE_MS,
  RECENT_MEETING_MAX_FUTURE_SKEW_MS,
  RECENT_MEETINGS_KEY,
  recentMeetingsAccountKey,
  recordRecentMeeting,
  removeRecentMeeting,
  sanitizeRecentMeetingEntry,
  updateRecentMeetingStatus,
  type RecentMeetingEntry,
  type RecentMeetingStatus,
} from '../src/recent-meetings.ts';
import type { StorageArea } from '../src/state.ts';

function memoryStorage(initial?: Record<string, unknown>): StorageArea {
  const data = new Map<string, unknown>(Object.entries(initial ?? {}));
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

const NOW = Date.parse('2026-12-21T09:00:00Z');
const ID_1 = '11111111-1111-4111-8111-111111111111';
const ID_2 = '22222222-2222-4222-8222-222222222222';
const ID_3 = '33333333-3333-4333-8333-333333333333';

describe('recent-meetings clock skew & finite time hardening (#11081)', () => {
  it('rejects non-finite, zero, negative, or non-number nowMs in sanitizeRecentMeetingEntry', () => {
    const validRaw = { meetingId: ID_1, title: 'Họp tuần', recordedAtMs: NOW, lengthSeconds: 60, status: 'uploaded' };
    expect(sanitizeRecentMeetingEntry(validRaw, Number.NaN)).toBeNull();
    expect(sanitizeRecentMeetingEntry(validRaw, Number.POSITIVE_INFINITY)).toBeNull();
    expect(sanitizeRecentMeetingEntry(validRaw, Number.NEGATIVE_INFINITY)).toBeNull();
    expect(sanitizeRecentMeetingEntry(validRaw, 0)).toBeNull();
    expect(sanitizeRecentMeetingEntry(validRaw, -1000)).toBeNull();
    expect(sanitizeRecentMeetingEntry(validRaw, '2026-12-21' as unknown as number)).toBeNull();
  });

  it('accepts recordedAtMs within the 5-minute future skew window and rejects entries beyond it', () => {
    const atBoundary = sanitizeRecentMeetingEntry(
      { meetingId: ID_1, title: 'Slight clock drift', recordedAtMs: NOW + RECENT_MEETING_MAX_FUTURE_SKEW_MS, lengthSeconds: 60, status: 'uploaded' },
      NOW,
    );
    expect(atBoundary).toMatchObject({
      meetingId: ID_1,
      recordedAtMs: NOW + RECENT_MEETING_MAX_FUTURE_SKEW_MS,
    });

    const pastSkew = sanitizeRecentMeetingEntry(
      { meetingId: ID_1, title: 'Future spoof', recordedAtMs: NOW + RECENT_MEETING_MAX_FUTURE_SKEW_MS + 1, lengthSeconds: 60, status: 'uploaded' },
      NOW,
    );
    expect(pastSkew).toBeNull();

    const farFuture = sanitizeRecentMeetingEntry(
      { meetingId: ID_1, title: 'Year 2099', recordedAtMs: Date.parse('2099-01-01T00:00:00Z'), lengthSeconds: 60, status: 'completed' },
      NOW,
    );
    expect(farFuture).toBeNull();

    const atRetentionBoundary = sanitizeRecentMeetingEntry(
      { meetingId: ID_2, title: 'Exact 7d', recordedAtMs: NOW - RECENT_MEETING_MAX_AGE_MS, lengthSeconds: 30, status: 'completed' },
      NOW,
    );
    expect(atRetentionBoundary).not.toBeNull();

    const pastRetention = sanitizeRecentMeetingEntry(
      { meetingId: ID_2, title: 'Expired', recordedAtMs: NOW - RECENT_MEETING_MAX_AGE_MS - 1, lengthSeconds: 30, status: 'completed' },
      NOW,
    );
    expect(pastRetention).toBeNull();
  });

  it('prevents future-skewed entries from pinning slot #1 or evicting valid accounts in pruneAccounts', async () => {
    const area = memoryStorage();
    const attackerKey = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-future',
      tokenId: 'tok-future',
    })!;

    // Seed storage directly with a poisoned far-future entry alongside 20 legitimate accounts.
    const accounts: Record<string, RecentMeetingEntry[]> = {
      [attackerKey]: [
        {
          meetingId: ID_1,
          title: 'Pinned forever',
          recordedAtMs: NOW + 365 * 24 * 60 * 60 * 1000,
          lengthSeconds: 120,
          status: 'completed',
        },
      ],
    };
    const legitKeys: string[] = [];
    for (let i = 0; i < MAX_RECENT_ACCOUNTS; i += 1) {
      const k = recentMeetingsAccountKey({
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        orgId: `org-legit-${i}`,
        tokenId: `tok-legit-${i}`,
      })!;
      legitKeys.push(k);
      accounts[k] = [
        {
          meetingId: ID_2,
          title: `Org ${i}`,
          recordedAtMs: NOW - (MAX_RECENT_ACCOUNTS - i) * 1000,
          lengthSeconds: 45,
          status: 'completed',
        },
      ];
    }
    await area.set({ [RECENT_MEETINGS_KEY]: { v: 1, accounts } });

    expect(await loadRecentMeetings(area, attackerKey, NOW)).toEqual([]);
    // Oldest legitimate account (index 0) must NOT be evicted by the poisoned future account.
    expect(await loadRecentMeetings(area, legitKeys[0]!, NOW)).toHaveLength(1);

    // Trying to record a future-skewed entry does not pin slot #1 or overwrite valid items.
    const afterReject = await recordRecentMeeting(
      area,
      legitKeys[0]!,
      {
        meetingId: ID_3,
        title: 'Future attempt',
        recordedAtMs: NOW + RECENT_MEETING_MAX_FUTURE_SKEW_MS + 60_000,
        lengthSeconds: 30,
      },
      NOW,
    );
    expect(afterReject.map((x) => x.meetingId)).toEqual([ID_2]);
  });

  it('does not corrupt storage when storage helpers receive invalid nowMs', async () => {
    const area = memoryStorage();
    const key = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-1',
      tokenId: 'tok-1',
    })!;
    await recordRecentMeeting(
      area,
      key,
      { meetingId: ID_1, title: 'Valid meeting', recordedAtMs: NOW, lengthSeconds: 60 },
      NOW,
    );

    expect(await loadRecentMeetings(area, key, Number.NaN)).toEqual([]);
    expect(await recordRecentMeeting(area, key, { meetingId: ID_2, title: 'X', recordedAtMs: NOW, lengthSeconds: 10 }, -1)).toEqual([]);
    expect(await updateRecentMeetingStatus(area, key, ID_1, 'completed', 90, Number.POSITIVE_INFINITY)).toEqual({ changed: false, items: [] });
    expect(await removeRecentMeeting(area, key, ID_1, 0)).toEqual({ removed: false, items: [] });

    // Existing valid meeting remains intact in storage.
    expect((await loadRecentMeetings(area, key, NOW)).map((x) => x.meetingId)).toEqual([ID_1]);
  });
});

describe('recent-meetings Unicode & NFC title sanitization (#11081)', () => {
  it('normalizes NFD Vietnamese titles to NFC and strips C0/C1, bidi overrides, zero-width fillers, and lone surrogates', () => {
    // NFD decomposed "Họp tuần quý"
    const nfdTitle = 'Ho\u0323p tua\u0302\u0300n quy\u0301';
    const nfcExpected = 'Họp tuần quý'.normalize('NFC');
    const entry = sanitizeRecentMeetingEntry(
      {
        meetingId: ID_1,
        title: `\u0000\u001F\u0085\u009F\u202E\u2066\u200E\u200B\u200C\u200D\uFEFF\u00AD\uD800${nfdTitle}\uDC00\u200F\u2069\u202C`,
        recordedAtMs: NOW,
        lengthSeconds: 60,
        status: 'uploaded',
      },
      NOW,
    );
    expect(entry?.title).toBe(nfcExpected);
    expect(entry?.title).toBe(entry?.title.normalize('NFC'));
  });

  it('strips every required bidi override, isolate, directional mark, and zero-width filler code point', () => {
    const poisoned =
      'A' +
      '\u202A\u202B\u202C\u202D\u202E' +
      '\u2066\u2067\u2068\u2069' +
      '\u200E\u200F' +
      '\u200B\u200C\u200D\uFEFF\u00AD' +
      '\u0007\u007F\u0080\u009F' +
      'B';
    const entry = sanitizeRecentMeetingEntry(
      { meetingId: ID_1, title: poisoned, recordedAtMs: NOW, lengthSeconds: 10, status: 'uploaded' },
      NOW,
    );
    expect(entry?.title).toBe('AB');
  });

  it('falls back to Cuộc họp when title becomes empty after scrubbing invisible chars and lone surrogates', () => {
    const blankCases = [
      '\u200B\u200C\u200D\uFEFF\u00AD',
      '\u202E\u2066\u200E\u200F\u2069\u202C',
      '\u0000\u0009\u000A\u007F\u0085\u009F',
      '\uDC00\uD800',
      '   \u200B  \uFEFF  ',
    ];
    for (const title of blankCases) {
      const entry = sanitizeRecentMeetingEntry(
        { meetingId: ID_1, title, recordedAtMs: NOW, lengthSeconds: 10, status: 'uploaded' },
        NOW,
      );
      expect(entry?.title).toBe('Cuộc họp');
    }
  });

  it('truncates by Unicode code points (<= 160) without splitting surrogate pairs', () => {
    // 159 ASCII chars + 1 supplementary emoji = 160 code points (161 UTF-16 code units).
    const exact160 = `${'a'.repeat(MAX_RECENT_TITLE_CHARS - 1)}🎉`;
    const entryExact = sanitizeRecentMeetingEntry(
      { meetingId: ID_1, title: exact160, recordedAtMs: NOW, lengthSeconds: 10, status: 'uploaded' },
      NOW,
    );
    expect(entryExact?.title).toBe(exact160);
    expect(Array.from(entryExact!.title)).toHaveLength(MAX_RECENT_TITLE_CHARS);
    expect(entryExact!.title.isWellFormed()).toBe(true);

    // 165 emoji code points (330 UTF-16 code units) must truncate cleanly to 160 intact emojis.
    const manyEmoji = '🎉'.repeat(MAX_RECENT_TITLE_CHARS + 5);
    const entryEmoji = sanitizeRecentMeetingEntry(
      { meetingId: ID_2, title: manyEmoji, recordedAtMs: NOW, lengthSeconds: 10, status: 'uploaded' },
      NOW,
    );
    expect(Array.from(entryEmoji!.title)).toHaveLength(MAX_RECENT_TITLE_CHARS);
    expect(entryEmoji!.title).toBe('🎉'.repeat(MAX_RECENT_TITLE_CHARS));
    expect(entryEmoji!.title.isWellFormed()).toBe(true);

    // Oversized raw title (>16 KB) is bounded safely without splitting surrogates.
    const hugeTitle = 'H'.repeat(20_000);
    const entryHuge = sanitizeRecentMeetingEntry(
      { meetingId: ID_3, title: hugeTitle, recordedAtMs: NOW, lengthSeconds: 10, status: 'uploaded' },
      NOW,
    );
    expect(entryHuge?.title).toBe('H'.repeat(MAX_RECENT_TITLE_CHARS));
  });
});

describe('recent-meetings storage race serialization & null-safe reads (#11081)', () => {
  it('serializes loadRecentMeetings behind an in-flight clearRecentMeetingsForOrg sign-out', async () => {
    const raw = memoryStorage();
    const key = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-signout',
      tokenId: 'tok-signout',
    })!;
    await recordRecentMeeting(
      raw,
      key,
      { meetingId: ID_1, title: 'Confidential meeting', recordedAtMs: NOW, lengthSeconds: 120 },
      NOW,
    );

    let releaseClearRead!: () => void;
    let clearReadStarted!: () => void;
    const clearReadGate = new Promise<void>((resolve) => {
      releaseClearRead = resolve;
    });
    const clearStartedPromise = new Promise<void>((resolve) => {
      clearReadStarted = resolve;
    });

    let getCount = 0;
    const slowArea: StorageArea = {
      async get(keys) {
        getCount += 1;
        const res = await raw.get(keys);
        if (getCount === 1) {
          clearReadStarted();
          await clearReadGate;
        }
        return res;
      },
      set: (items) => raw.set(items),
      remove: (keys) => raw.remove(keys),
    };

    const clearPromise = clearRecentMeetingsForOrg(
      slowArea,
      { appAddress: 'https://app.ludy.vn', apiAddress: 'https://api.ludy.vn', orgId: 'org-signout' },
      NOW,
    );
    await clearStartedPromise;

    // Popup read starts while sign-out clear is suspended mid-flight.
    const loadPromise = loadRecentMeetings(slowArea, key, NOW);
    releaseClearRead();

    const [, loaded] = await Promise.all([clearPromise, loadPromise]);
    expect(loaded).toEqual([]);
  });

  it('survives null, undefined, primitive, and array responses from area.get without throwing TypeError', async () => {
    const key = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-null',
      tokenId: 'tok-null',
    })!;
    const badGetResponses: unknown[] = [null, undefined, 'corrupt', 42, true, []];

    for (const badResponse of badGetResponses) {
      const saved: Array<Record<string, unknown>> = [];
      const weirdArea: StorageArea = {
        get: async () => badResponse as Record<string, unknown>,
        set: async (items) => {
          saved.push(items);
        },
        remove: async () => undefined,
      };

      expect(await loadRecentMeetings(weirdArea, key, NOW)).toEqual([]);
      expect(await updateRecentMeetingStatus(weirdArea, key, ID_1, 'completed', 60, NOW)).toEqual({
        changed: false,
        items: [],
      });
      expect(await removeRecentMeeting(weirdArea, key, ID_1, NOW)).toEqual({
        removed: false,
        items: [],
      });
      await expect(clearRecentMeetingsForAccount(weirdArea, key, NOW)).resolves.toBeUndefined();
      await expect(
        clearRecentMeetingsForOrg(
          weirdArea,
          { appAddress: 'https://app.ludy.vn', apiAddress: 'https://api.ludy.vn', orgId: 'org-null' },
          NOW,
        ),
      ).resolves.toBeUndefined();

      const recorded = await recordRecentMeeting(
        weirdArea,
        key,
        { meetingId: ID_1, title: 'Fresh start', recordedAtMs: NOW, lengthSeconds: 45 },
        NOW,
      );
      expect(recorded).toHaveLength(1);
      expect(saved).toHaveLength(1);
    }
  });

  it('physically purges expired and future-skewed raw entries from storage on sign-out clear', async () => {
    const keyOrgA = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-a',
      tokenId: 'tok-a',
    })!;
    const keyOrgB = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-b',
      tokenId: 'tok-b',
    })!;

    const area = memoryStorage({
      [RECENT_MEETINGS_KEY]: {
        v: 1,
        accounts: {
          [keyOrgA]: [
            {
              meetingId: ID_1,
              title: 'Secret Expired Title',
              recordedAtMs: NOW - RECENT_MEETING_MAX_AGE_MS - 60_000,
              lengthSeconds: 60,
              status: 'completed',
            },
            {
              meetingId: ID_2,
              title: 'Secret Future Title',
              recordedAtMs: NOW + RECENT_MEETING_MAX_FUTURE_SKEW_MS + 60_000,
              lengthSeconds: 60,
              status: 'completed',
            },
          ],
          [keyOrgB]: [
            {
              meetingId: ID_3,
              title: 'Org B Active',
              recordedAtMs: NOW - 10_000,
              lengthSeconds: 45,
              status: 'completed',
            },
          ],
        },
      },
    });

    await clearRecentMeetingsForOrg(
      area,
      { appAddress: 'https://app.ludy.vn', apiAddress: 'https://api.ludy.vn', orgId: 'org-a' },
      NOW,
    );

    const rawAfterOrgClear = JSON.stringify((await area.get(RECENT_MEETINGS_KEY))[RECENT_MEETINGS_KEY]);
    expect(rawAfterOrgClear).not.toContain('Secret Expired Title');
    expect(rawAfterOrgClear).not.toContain('Secret Future Title');
    expect(rawAfterOrgClear).toContain('Org B Active');

    // Also test clearRecentMeetingsForAccount purging an expired-only final account removes the key completely.
    const singleExpiredArea = memoryStorage({
      [RECENT_MEETINGS_KEY]: {
        v: 1,
        accounts: {
          [keyOrgA]: [
            {
              meetingId: ID_1,
              title: 'Sole Expired Title',
              recordedAtMs: NOW - RECENT_MEETING_MAX_AGE_MS - 1000,
              lengthSeconds: 30,
              status: 'completed',
            },
          ],
        },
      },
    });
    await clearRecentMeetingsForAccount(singleExpiredArea, keyOrgA, NOW);
    expect(await singleExpiredArea.get(RECENT_MEETINGS_KEY)).toEqual({});
  });

  it('recovers the mutation queue cleanly after a rejected storage operation', async () => {
    const raw = memoryStorage();
    const key = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-recover',
      tokenId: 'tok-recover',
    })!;
    await recordRecentMeeting(
      raw,
      key,
      { meetingId: ID_1, title: 'Persisted', recordedAtMs: NOW, lengthSeconds: 60 },
      NOW,
    );

    let failOnce = true;
    const flakyArea: StorageArea = {
      async get(keys) {
        if (failOnce) {
          failOnce = false;
          throw new Error('storage read failed');
        }
        return raw.get(keys);
      },
      set: (items) => raw.set(items),
      remove: (keys) => raw.remove(keys),
    };

    await expect(loadRecentMeetings(flakyArea, key, NOW)).rejects.toThrow('storage read failed');
    const recovered = await loadRecentMeetings(flakyArea, key, NOW);
    expect(recovered.map((x) => x.meetingId)).toEqual([ID_1]);
  });
});

describe('recent-meetings runtime input validation (#11081)', () => {
  it('validates recentMeetingsAccountKey against non-objects, non-strings, pipe delimiters, and control chars', () => {
    expect(recentMeetingsAccountKey(null as unknown as Parameters<typeof recentMeetingsAccountKey>[0])).toBeNull();
    expect(recentMeetingsAccountKey(undefined as unknown as Parameters<typeof recentMeetingsAccountKey>[0])).toBeNull();
    expect(
      recentMeetingsAccountKey({
        appAddress: 123 as unknown as string,
        apiAddress: 'https://api.ludy.vn',
        orgId: 'org-1',
        tokenId: 'tok-1',
      }),
    ).toBeNull();
    expect(
      recentMeetingsAccountKey({
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        orgId: 'org-1|tok-1',
        tokenId: 'tok-2',
      }),
    ).toBeNull();
    expect(
      recentMeetingsAccountKey({
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        orgId: 'org-1',
        tokenId: 'tok-1|extra',
      }),
    ).toBeNull();
    expect(
      recentMeetingsAccountKey({
        appAddress: 'https://app.ludy.vn\n',
        apiAddress: 'https://api.ludy.vn',
        orgId: 'org-1',
        tokenId: 'tok-1',
      }),
    ).toBeNull();
    expect(
      recentMeetingsAccountKey({
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        orgId: '   ',
        tokenId: 'tok-1',
      }),
    ).toBeNull();
  });

  it('guards clearRecentMeetingsForOrg against malformed identities and delimiter prefix spoofing', async () => {
    const area = memoryStorage();
    const keyA = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-a',
      tokenId: 'tok-a',
    })!;
    await recordRecentMeeting(
      area,
      keyA,
      { meetingId: ID_1, title: 'Keep me', recordedAtMs: NOW, lengthSeconds: 60 },
      NOW,
    );

    await clearRecentMeetingsForOrg(area, null as unknown as Parameters<typeof clearRecentMeetingsForOrg>[1], NOW);
    await clearRecentMeetingsForOrg(
      area,
      { appAddress: undefined as unknown as string, apiAddress: 'https://api.ludy.vn', orgId: 'org-a' },
      NOW,
    );
    await clearRecentMeetingsForOrg(
      area,
      { appAddress: 'https://app.ludy.vn', apiAddress: 'https://api.ludy.vn', orgId: 'org-a|tok-a' },
      NOW,
    );
    await clearRecentMeetingsForOrg(
      area,
      { appAddress: 'https://app.ludy.vn', apiAddress: 'https://api.ludy.vn', orgId: 'org-a\x00' },
      NOW,
    );

    // None of the malformed clears touched org-a.
    expect((await loadRecentMeetings(area, keyA, NOW)).map((x) => x.meetingId)).toEqual([ID_1]);
  });

  it('rejects non-4-segment account keys across storage reads, writes, and envelope parsing', async () => {
    const validKey = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-valid',
      tokenId: 'tok-valid',
    })!;
    const badKeys = [
      'toString',
      'https://app.ludy.vn|https://api.ludy.vn|org-a',
      'https://app.ludy.vn|https://api.ludy.vn|org-a|',
      'https://app.ludy.vn|https://api.ludy.vn|org-a|tok-a|extra',
      'https://app.ludy.vn|https://api.ludy.vn| org-a |tok-a',
    ];

    const area = memoryStorage({
      [RECENT_MEETINGS_KEY]: {
        v: 1,
        accounts: {
          [validKey]: [
            { meetingId: ID_1, title: 'Valid', recordedAtMs: NOW, lengthSeconds: 30, status: 'completed' },
          ],
          'https://app.ludy.vn|https://api.ludy.vn|org-a|tok-a|extra': [
            { meetingId: ID_2, title: 'Malformed 5-part', recordedAtMs: NOW, lengthSeconds: 30, status: 'completed' },
          ],
        },
      },
    });

    for (const badKey of badKeys) {
      expect(await loadRecentMeetings(area, badKey, NOW)).toEqual([]);
      expect(
        await recordRecentMeeting(area, badKey, { meetingId: ID_3, title: 'Nope', recordedAtMs: NOW, lengthSeconds: 10 }, NOW),
      ).toEqual([]);
      expect(await updateRecentMeetingStatus(area, badKey, ID_1, 'completed', 60, NOW)).toEqual({
        changed: false,
        items: [],
      });
      expect(await removeRecentMeeting(area, badKey, ID_1, NOW)).toEqual({
        removed: false,
        items: [],
      });
    }

    // Valid account remains readable while malformed 5-segment account is ignored and dropped on next save.
    expect((await loadRecentMeetings(area, validKey, NOW)).map((x) => x.meetingId)).toEqual([ID_1]);
  });

  it('hardens meetingWebUrl against non-strings, delimiters, controls, query/fragment, lone surrogates, and oversized slugs while preserving /o/<slug>/meetings/<id>', () => {
    // Valid URL preserves /o/<slug>/meetings/<id> and normalizes UUID case.
    expect(meetingWebUrl('https://app.ludy.vn', 'cong-ty-dos', `  ${ID_1.toUpperCase()}  `)).toBe(
      `https://app.ludy.vn/o/cong-ty-dos/meetings/${ID_1}`,
    );
    expect(meetingWebUrl('https://app.ludy.vn', 'a'.repeat(MAX_RECENT_ORG_SLUG_CHARS), ID_1)).toBe(
      `https://app.ludy.vn/o/${'a'.repeat(MAX_RECENT_ORG_SLUG_CHARS)}/meetings/${ID_1}`,
    );

    // Non-string inputs do not throw.
    expect(meetingWebUrl(null as unknown as string, 'dos', ID_1)).toBeNull();
    expect(meetingWebUrl('https://app.ludy.vn', undefined as unknown as string, ID_1)).toBeNull();
    expect(meetingWebUrl('https://app.ludy.vn', 'dos', 123 as unknown as string)).toBeNull();

    // Reject delimiters, controls, query, fragment, percent, whitespace, lone surrogates, and oversized slugs.
    expect(meetingWebUrl('https://app.ludy.vn', 'org|other', ID_1)).toBeNull();
    expect(meetingWebUrl('https://app.ludy.vn', 'org?admin=1', ID_1)).toBeNull();
    expect(meetingWebUrl('https://app.ludy.vn', 'org#frag', ID_1)).toBeNull();
    expect(meetingWebUrl('https://app.ludy.vn', 'org\nnext', ID_1)).toBeNull();
    expect(meetingWebUrl('https://app.ludy.vn', '\norg', ID_1)).toBeNull();
    expect(meetingWebUrl('https://app.ludy.vn', 'org\u0085', ID_1)).toBeNull();
    expect(meetingWebUrl('https://app.ludy.vn', 'org%2fother', ID_1)).toBeNull();
    expect(meetingWebUrl('https://app.ludy.vn', 'org name', ID_1)).toBeNull();
    expect(meetingWebUrl('https://app.ludy.vn', 'org\uD800', ID_1)).toBeNull();
    expect(meetingWebUrl('https://app.ludy.vn', 'a'.repeat(MAX_RECENT_ORG_SLUG_CHARS + 1), ID_1)).toBeNull();
    expect(meetingWebUrl('https://app.ludy.vn', 'dos', `${ID_1}\n`)).toBeNull();
  });

  it('rejects non-string IDs, non-UUIDs, and invalid runtime statuses in updateRecentMeetingStatus and removeRecentMeeting', async () => {
    const area = memoryStorage();
    const key = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-val',
      tokenId: 'tok-val',
    })!;
    await recordRecentMeeting(
      area,
      key,
      { meetingId: ID_1, title: 'Họp duyệt ngân sách', recordedAtMs: NOW, lengthSeconds: 60, status: 'uploaded' },
      NOW,
    );

    // Invalid runtime statuses must be rejected and not written.
    expect(await updateRecentMeetingStatus(area, key, ID_1, 'hacked' as RecentMeetingStatus, 100, NOW)).toEqual({
      changed: false,
      items: [],
    });
    expect(await updateRecentMeetingStatus(area, key, ID_1, undefined as unknown as RecentMeetingStatus, 100, NOW)).toEqual({
      changed: false,
      items: [],
    });

    // Non-string and invalid UUID inputs do not throw.
    expect(await updateRecentMeetingStatus(area, key, null as unknown as string, 'completed', 100, NOW)).toEqual({
      changed: false,
      items: [],
    });
    expect(await updateRecentMeetingStatus(area, key, `${ID_1}\n`, 'completed', 100, NOW)).toEqual({
      changed: false,
      items: [],
    });
    expect(await removeRecentMeeting(area, key, null as unknown as string, NOW)).toEqual({
      removed: false,
      items: [],
    });
    expect(await removeRecentMeeting(area, key, 'not-a-uuid', NOW)).toEqual({
      removed: false,
      items: [],
    });
    expect(await removeRecentMeeting(area, key, `${ID_1}\r`, NOW)).toEqual({
      removed: false,
      items: [],
    });
    expect(
      await applyRecentMeetingServerStatus(area, key, ID_1, null as unknown as Parameters<typeof applyRecentMeetingServerStatus>[3], NOW),
    ).toBe(false);

    // Valid uppercase padded UUID updates and removes cleanly.
    const updated = await updateRecentMeetingStatus(area, key, `  ${ID_1.toUpperCase()}  `, 'completed', 180, NOW);
    expect(updated.changed).toBe(true);
    expect(updated.items[0]).toMatchObject({ meetingId: ID_1, status: 'completed', lengthSeconds: 180 });

    const removed = await removeRecentMeeting(area, key, `  ${ID_1.toUpperCase()}  `, NOW);
    expect(removed.removed).toBe(true);
    expect(removed.items).toEqual([]);
  });
});
