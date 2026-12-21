// SPDX-License-Identifier: AGPL-3.0-only
// Security and reliability hardening tests for desktop recent meetings store and refresher (#10853).
import { describe, expect, it } from 'vitest';
import {
  createRecentMeetingsRefresher,
  createRecentMeetingsStore,
  MAX_FUTURE_SKEW_MS,
  MAX_RECENT_ACCOUNTS,
  MAX_RECENT_MEETINGS,
  MAX_RECENT_TITLE_CHARS,
  RECENT_MEETING_MAX_AGE_MS,
  RECENT_STATUS_POLL_MS,
  RECENT_TERMINAL_RECHECK_MS,
  recentMeetingsKeyFor,
  sanitizeRecentMeetingItem,
} from '../src/capture/recent-meetings.ts';
import type { DesktopMeetingStatusResult } from '../src/server-api.ts';
import type { FileIO, SecretBox } from '../src/token-store.ts';

const NOW = Date.parse('2026-12-20T10:00:00.000Z');
const BASE_URL = 'https://app.ludy.vn';
const TOKEN = `crx_${'a'.repeat(43)}`;

function uuidFor(n: number): string {
  const hex = n.toString(16).padStart(12, '0');
  return `11111111-1111-4111-8111-${hex}`;
}

function makeFakeBox(available = true): SecretBox {
  return {
    isAvailable: () => available,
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

describe('recent-meetings Unicode/bidi/surrogate/tokenId hardening (#10853)', () => {
  it('normalizes NFD titles to NFC and strips C0/C1, bidi, invisible fillers, Unicode Tags, and lone surrogates', () => {
    const nfdTitle = 'Cuo\u0323\u0302c ho\u0323p';
    const spoofed =
      `\u0000\u0007\u0080\u009F\u202A\u202E\u2066\u2069\u200E\u200F\u061C` +
      `${nfdTitle}\u200B\u200C\u200D\uFEFF\u00AD\u034F\u2800\u3164` +
      `\u{E0001}\u{E0041}\u{E007F}\uD800!\uDC00\r\nQ4`;
    const item = sanitizeRecentMeetingItem(
      {
        meetingId: uuidFor(1),
        title: spoofed,
        recordedAtMs: NOW - 10_000,
        lengthSeconds: 90,
        status: 'uploaded',
      },
      NOW,
    );
    expect(item).not.toBeNull();
    expect(item?.title).toBe('Cuộc họp! Q4');
    expect(item?.title).toBe(item?.title.normalize('NFC'));
  });

  it('truncates titles to MAX_RECENT_TITLE_CHARS without splitting surrogate pairs and falls back when empty', () => {
    const emoji = '\uD83D\uDE00';
    const boundaryStr = `${'a'.repeat(MAX_RECENT_TITLE_CHARS - 1)}${emoji}`;
    const truncated = sanitizeRecentMeetingItem(
      {
        meetingId: uuidFor(2),
        title: boundaryStr,
        recordedAtMs: NOW - 5_000,
        lengthSeconds: 60,
      },
      NOW,
    );
    expect(truncated?.title).toBe('a'.repeat(MAX_RECENT_TITLE_CHARS - 1));
    expect(truncated?.title.length).toBe(MAX_RECENT_TITLE_CHARS - 1);

    const exactFit = `${'b'.repeat(MAX_RECENT_TITLE_CHARS - 2)}${emoji}`;
    const kept = sanitizeRecentMeetingItem(
      {
        meetingId: uuidFor(3),
        title: exactFit,
        recordedAtMs: NOW - 5_000,
        lengthSeconds: 60,
      },
      NOW,
    );
    expect(kept?.title).toBe(exactFit);
    expect(kept?.title.length).toBe(MAX_RECENT_TITLE_CHARS);

    const invisibleOnly =
      '\u0007\u0085\u009F\u202E\u2066\u200E\u200F\u061C\u200B\u200C\u200D\uFEFF\u00AD\u034F\u2800\u3164\u{E0001}\uDC00\uD800';
    const fallback = sanitizeRecentMeetingItem(
      {
        meetingId: uuidFor(4),
        title: invisibleOnly,
        recordedAtMs: NOW - 5_000,
        lengthSeconds: 60,
      },
      NOW,
    );
    expect(fallback?.title).toBe('Cuộc họp');
  });

  it('rejects control, bidi, invisible, Unicode Tag, and lone-surrogate characters in tokenId', () => {
    const badTokens = [
      'tok-1\n',
      'tok-1\r\n',
      'tok-1\u0000',
      'tok-1\u0085',
      'tok-1\u202E',
      'tok-1\u2066',
      'tok-1\u200B',
      '\uFEFFtok-1',
      'tok-1\u00AD',
      'tok-1\u034F',
      'tok-1\u2800',
      'tok-1\u3164',
      'tok-1\u{E0041}',
      'tok-1\uD800',
      '\uDC00tok-1',
    ];
    for (const tokenId of badTokens) {
      const item = sanitizeRecentMeetingItem(
        {
          meetingId: uuidFor(5),
          title: 'Valid title',
          recordedAtMs: NOW - 1_000,
          lengthSeconds: 30,
          tokenId,
        },
        NOW,
      );
      expect(item).not.toBeNull();
      expect(item?.tokenId).toBeUndefined();
    }

    const valid = sanitizeRecentMeetingItem(
      {
        meetingId: uuidFor(5),
        title: 'Valid title',
        recordedAtMs: NOW - 1_000,
        lengthSeconds: 30,
        tokenId: 'tok-1',
      },
      NOW,
    );
    expect(valid?.tokenId).toBe('tok-1');
  });
});

describe('recent-meetings retention clock, future skew, getter/prototype safety, and disk bounds (#10853)', () => {
  it('requires finite positive nowMs and rejects items beyond MAX_FUTURE_SKEW_MS', async () => {
    const baseItem = {
      meetingId: uuidFor(10),
      title: 'Meeting',
      recordedAtMs: NOW - 1_000,
      lengthSeconds: 60,
    };
    expect(sanitizeRecentMeetingItem(baseItem, Number.NaN)).toBeNull();
    expect(sanitizeRecentMeetingItem(baseItem, Number.POSITIVE_INFINITY)).toBeNull();
    expect(sanitizeRecentMeetingItem(baseItem, Number.NEGATIVE_INFINITY)).toBeNull();
    expect(sanitizeRecentMeetingItem(baseItem, 0)).toBeNull();
    expect(sanitizeRecentMeetingItem(baseItem, -1_000)).toBeNull();

    // Within future skew tolerance -> accepted.
    expect(
      sanitizeRecentMeetingItem({ ...baseItem, recordedAtMs: NOW + MAX_FUTURE_SKEW_MS }, NOW),
    ).not.toBeNull();

    // Beyond future skew tolerance -> rejected.
    expect(
      sanitizeRecentMeetingItem({ ...baseItem, recordedAtMs: NOW + MAX_FUTURE_SKEW_MS + 1 }, NOW),
    ).toBeNull();

    // Store with broken clock (NaN / <= 0) never bypasses 7-day expiry.
    const mem = makeMemoryIo();
    const box = makeFakeBox(true);
    let clock = NOW;
    const store = createRecentMeetingsStore({ file: '/tmp/clock-guard.bin', box, io: mem.io, now: () => clock });
    const key = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-a', userId: 'u1' })!;
    await store.record(key, baseItem);

    clock = Number.NaN;
    expect(await store.list(key)).toEqual([]);
    clock = 0;
    expect(await store.list(key)).toEqual([]);
    clock = NOW + RECENT_MEETING_MAX_AGE_MS + 10_000;
    expect(await store.list(key)).toEqual([]);
  });

  it('prevents future-dated entries from pinning at index 0 or evicting other accounts', async () => {
    const mem = makeMemoryIo();
    const box = makeFakeBox(true);
    const store = createRecentMeetingsStore({ file: '/tmp/future-evict.bin', box, io: mem.io, now: () => NOW });

    // Fill 20 legitimate accounts.
    const realKeys: string[] = [];
    for (let i = 0; i < MAX_RECENT_ACCOUNTS; i += 1) {
      const k = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: `org-${i}`, userId: 'u1' })!;
      realKeys.push(k);
      await store.record(k, {
        meetingId: uuidFor(100 + i),
        title: `Real ${i}`,
        recordedAtMs: NOW - (MAX_RECENT_ACCOUNTS - i) * 1_000,
        lengthSeconds: 60,
      });
    }

    // Attempt to poison a 21st account with a far-future timestamp.
    const attackerKey = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-future', userId: 'u9' })!;
    const attackerList = await store.record(attackerKey, {
      meetingId: uuidFor(999),
      title: 'Far future poison',
      recordedAtMs: NOW + 365 * 24 * 60 * 60 * 1000,
      lengthSeconds: 60,
    });
    expect(attackerList).toEqual([]);
    expect(await store.list(attackerKey)).toEqual([]);
    // Oldest real account must remain intact.
    expect(await store.list(realKeys[0]!)).toHaveLength(1);
  });

  it('ignores inherited prototype properties and catches throwing getters safely', () => {
    const proto = {
      meetingId: uuidFor(20),
      title: 'Inherited title',
      recordedAtMs: NOW - 1_000,
      lengthSeconds: 60,
      status: 'completed',
      tokenId: 'tok-inherited',
    };
    const inheritedOnly = Object.create(proto) as Record<string, unknown>;
    expect(sanitizeRecentMeetingItem(inheritedOnly, NOW)).toBeNull();

    // Own meetingId/recordedAtMs with inherited title/tokenId must ignore inherited fields.
    const partial = Object.create(proto) as Record<string, unknown>;
    partial.meetingId = uuidFor(21);
    partial.recordedAtMs = NOW - 1_000;
    const sanitizedPartial = sanitizeRecentMeetingItem(partial, NOW);
    expect(sanitizedPartial).not.toBeNull();
    expect(sanitizedPartial?.title).toBe('Cuộc họp');
    expect(sanitizedPartial?.tokenId).toBeUndefined();

    // Throwing getter on any field must return null instead of throwing.
    const throwingObj: Record<string, unknown> = {
      meetingId: uuidFor(22),
      recordedAtMs: NOW - 1_000,
      lengthSeconds: 60,
    };
    Object.defineProperty(throwingObj, 'title', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });
    expect(sanitizeRecentMeetingItem(throwingObj, NOW)).toBeNull();
  });

  it('handles non-string decrypt outputs and bounds iterations on oversized disk payloads', async () => {
    const mem = makeMemoryIo();
    const key = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-a', userId: 'u1' })!;
    await mem.io.write('/tmp/non-string.bin', new Uint8Array([1, 2, 3]));

    const badDecryptBox: SecretBox = {
      isAvailable: () => true,
      encrypt: (plain) => Uint8Array.from(Buffer.from(plain, 'utf8')),
      decrypt: () => ({ not: 'a string' }) as unknown as string,
    };
    const storeBadDecrypt = createRecentMeetingsStore({
      file: '/tmp/non-string.bin',
      box: badDecryptBox,
      io: mem.io,
      now: () => NOW,
    });
    expect(await storeBadDecrypt.list(key)).toEqual([]);

    // Oversized disk payload: 250 accounts and 250 items in one account.
    const accounts: Record<string, unknown[]> = {};
    const manyItems: unknown[] = [];
    for (let i = 0; i < 250; i += 1) {
      manyItems.push({
        meetingId: uuidFor(1000 + i),
        title: `Item ${i}`,
        recordedAtMs: NOW - (250 - i) * 1_000,
        lengthSeconds: 30,
        status: 'uploaded',
      });
    }
    accounts[key] = manyItems;
    for (let a = 0; a < 250; a += 1) {
      const k = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: `bulk-${a}`, userId: 'u1' })!;
      accounts[k] = [
        {
          meetingId: uuidFor(2000 + a),
          title: `Bulk ${a}`,
          recordedAtMs: NOW - 500_000,
          lengthSeconds: 10,
          status: 'uploaded',
        },
      ];
    }
    const box = makeFakeBox(true);
    await mem.io.write('/tmp/huge.bin', box.encrypt(JSON.stringify({ v: 1, accounts })));
    const storeHuge = createRecentMeetingsStore({ file: '/tmp/huge.bin', box, io: mem.io, now: () => NOW });
    const list = await storeHuge.list(key);
    expect(list).toHaveLength(MAX_RECENT_MEETINGS);
    // Bounded scan reads only the first 100 entries (indices 0..99), so uuidFor(1099) is newest and index 249 is ignored.
    expect(list[0]?.meetingId).toBe(uuidFor(1099));
    expect(list.every((item) => item.meetingId !== uuidFor(1249))).toBe(true);
  });
});

describe('recentMeetingsKeyFor delimiter and character validation (#10853)', () => {
  it('preserves exact key format for valid inputs and rejects blank fields, pipe delimiters, and unsafe chars', () => {
    expect(recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-1', userId: 'u1' })).toBe(
      `${BASE_URL}|${BASE_URL}|org-1|u1`,
    );
    expect(
      recentMeetingsKeyFor({ ludyUrl: BASE_URL, apiUrl: 'https://api.ludy.vn', orgId: 'org-1', userId: null }),
    ).toBe(`${BASE_URL}|https://api.ludy.vn|org-1|`);

    // Blank/whitespace-only ludyUrl, orgId, or explicit apiUrl -> null.
    expect(recentMeetingsKeyFor({ ludyUrl: '', orgId: 'org-1', userId: 'u1' })).toBeNull();
    expect(recentMeetingsKeyFor({ ludyUrl: '   ', orgId: 'org-1', userId: 'u1' })).toBeNull();
    expect(recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: '   ', userId: 'u1' })).toBeNull();
    expect(recentMeetingsKeyFor({ ludyUrl: BASE_URL, apiUrl: '   ', orgId: 'org-1', userId: 'u1' })).toBeNull();

    // Delimiter collision attempts across all 4 segments -> null.
    expect(recentMeetingsKeyFor({ ludyUrl: `${BASE_URL}|x`, orgId: 'org-1', userId: 'u1' })).toBeNull();
    expect(recentMeetingsKeyFor({ ludyUrl: BASE_URL, apiUrl: `${BASE_URL}|org-1`, orgId: 'org-1', userId: 'u1' })).toBeNull();
    expect(recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-a|u1', userId: '' })).toBeNull();
    expect(recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-a', userId: 'u1|extra' })).toBeNull();

    // Control, C1, bidi, invisible filler, Unicode Tag, and lone surrogate chars -> null.
    expect(recentMeetingsKeyFor({ ludyUrl: `${BASE_URL}\n`, orgId: 'org-1', userId: 'u1' })).toBeNull();
    expect(recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-1\u202E', userId: 'u1' })).toBeNull();
    expect(recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-1', userId: 'u1\u200B' })).toBeNull();
    expect(recentMeetingsKeyFor({ ludyUrl: BASE_URL, apiUrl: `${BASE_URL}\u0085`, orgId: 'org-1', userId: 'u1' })).toBeNull();
    expect(recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-1\u2800', userId: 'u1' })).toBeNull();
    expect(recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-1\u{E0001}', userId: 'u1' })).toBeNull();
    expect(recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-1\uD800', userId: 'u1' })).toBeNull();

    // Throwing getter on identity returns null cleanly.
    const hostileIdentity = {
      ludyUrl: BASE_URL,
      get orgId(): string {
        throw new Error('boom');
      },
    };
    expect(recentMeetingsKeyFor(hostileIdentity)).toBeNull();
  });
});

describe('createRecentMeetingsRefresher hardening (#10853)', () => {
  it('clamps NaN/zero/negative/huge numeric options to safe finite positive ranges', async () => {
    const mem = makeMemoryIo();
    const store = createRecentMeetingsStore({ file: '/tmp/clamp.bin', box: makeFakeBox(true), io: mem.io, now: () => NOW });
    const key = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-a', userId: 'u1' })!;
    await store.record(key, {
      meetingId: uuidFor(30),
      title: 'Pending',
      recordedAtMs: NOW - 1_000,
      lengthSeconds: 60,
      status: 'uploaded',
      tokenId: 'tok-1',
    });

    const recordedIntervals: number[] = [];
    const fetched: string[] = [];
    let tick: (() => void) | null = null;
    const refresher = createRecentMeetingsRefresher({
      store,
      getSession: () => ({ key, apiUrl: BASE_URL, token: TOKEN, tokenId: 'tok-1', meetingsEnabled: true }),
      isHomeVisible: () => true,
      pollIntervalMs: Number.NaN,
      maxAutoPolls: Number.NaN,
      terminalRecheckMs: -100,
      concurrency: Number.NaN,
      now: () => NOW,
      fetchStatus: async (_apiUrl, _token, meetingId) => {
        fetched.push(meetingId);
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
      onUpdate: () => undefined,
      setInterval: (cb, ms) => {
        recordedIntervals.push(ms);
        tick = cb;
        return 1;
      },
      clearInterval: () => {
        tick = null;
      },
    });

    // Workers MUST run even when concurrency was NaN.
    await refresher.onHomeOpened();
    expect(fetched).toEqual([uuidFor(30)]);
    // Poll interval must fall back to RECENT_STATUS_POLL_MS (never NaN or 0).
    expect(recordedIntervals).toEqual([RECENT_STATUS_POLL_MS]);
    expect(tick).not.toBeNull();
    refresher.stop();

    // Zero or tiny pollIntervalMs clamps to >= 1000ms (never 0ms spin).
    const clampedIntervals: number[] = [];
    const refresherTiny = createRecentMeetingsRefresher({
      store,
      getSession: () => ({ key, apiUrl: BASE_URL, token: TOKEN, tokenId: 'tok-1', meetingsEnabled: true }),
      isHomeVisible: () => true,
      pollIntervalMs: 5,
      concurrency: 0,
      now: () => NOW,
      fetchStatus: async (_apiUrl, _token, meetingId) => ({
        state: 'found',
        meetingId,
        status: 'processing',
        keepVideo: false,
        liveNotes: false,
        hasAudio: true,
        hasVideo: false,
        lengthSeconds: 60,
      }),
      onUpdate: () => undefined,
      setInterval: (_cb, ms) => {
        clampedIntervals.push(ms);
        return 2;
      },
      clearInterval: () => undefined,
    });
    await refresherTiny.onHomeOpened();
    expect(clampedIntervals).toEqual([1_000]);
    refresherTiny.stop();
  });

  it('recovers terminal rechecks on backward clock jumps and prunes stale checkedAt entries when meetings drop off', async () => {
    let clock = NOW;
    const mem = makeMemoryIo();
    const store = createRecentMeetingsStore({ file: '/tmp/clock-jump.bin', box: makeFakeBox(true), io: mem.io, now: () => clock });
    const key = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-a', userId: 'u1' })!;

    await store.record(key, {
      meetingId: uuidFor(40),
      title: 'Completed 1',
      recordedAtMs: clock - 10_000,
      lengthSeconds: 60,
      status: 'completed',
      tokenId: 'tok-1',
    });

    const fetched: string[] = [];
    const refresher = createRecentMeetingsRefresher({
      store,
      getSession: () => ({ key, apiUrl: BASE_URL, token: TOKEN, tokenId: 'tok-1', meetingsEnabled: true }),
      isHomeVisible: () => true,
      now: () => clock,
      terminalRecheckMs: RECENT_TERMINAL_RECHECK_MS,
      fetchStatus: async (_apiUrl, _token, meetingId) => {
        fetched.push(meetingId);
        return {
          state: 'found',
          meetingId,
          status: 'completed',
          keepVideo: false,
          liveNotes: false,
          hasAudio: true,
          hasVideo: false,
          lengthSeconds: 60,
        };
      },
      onUpdate: () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    await refresher.onHomeOpened();
    expect(fetched).toEqual([uuidFor(40)]);

    // Within TTL without clock jump -> skipped.
    clock += 1_000;
    await refresher.onHomeVisible();
    expect(fetched).toEqual([uuidFor(40)]);

    // Backward system clock jump -> must re-check terminal meeting rather than suppress indefinitely.
    clock -= 120_000;
    await refresher.onHomeVisible();
    expect(fetched).toEqual([uuidFor(40), uuidFor(40)]);

    // Advance clock slightly (still within terminal recheck TTL of NOW - 119_000: 120s < 300s) and evict uuidFor(40)
    // by recording 5 genuinely newer meetings, refresh to prune stale checkedAt entry, then re-record uuidFor(40).
    clock = NOW + 1_000;
    for (let i = 1; i <= MAX_RECENT_MEETINGS; i += 1) {
      await store.record(key, {
        meetingId: uuidFor(40 + i),
        title: `Newer ${i}`,
        recordedAtMs: clock - (MAX_RECENT_MEETINGS - i) * 100,
        lengthSeconds: 60,
        status: 'completed',
        tokenId: 'tok-1',
      });
    }
    expect((await store.list(key)).some((m) => m.meetingId === uuidFor(40))).toBe(false);
    await refresher.onHomeVisible();
    fetched.length = 0;

    // Re-add uuidFor(40) as newest without advancing past TTL; because stale checkedAt was pruned, it is checked immediately.
    await store.record(key, {
      meetingId: uuidFor(40),
      title: 'Returned',
      recordedAtMs: clock + 50,
      lengthSeconds: 60,
      status: 'completed',
      tokenId: 'tok-1',
    });
    await refresher.onHomeVisible();
    expect(fetched).toContain(uuidFor(40));

    refresher.stop();
  });

  it('guards throwing callbacks without wedging refreshing, skips no syncTimer, and sanitizes logged errors', async () => {
    const mem = makeMemoryIo();
    const store = createRecentMeetingsStore({ file: '/tmp/callbacks.bin', box: makeFakeBox(true), io: mem.io, now: () => NOW });
    const key = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-a', userId: 'u1' })!;
    await store.record(key, {
      meetingId: uuidFor(50),
      title: 'Active',
      recordedAtMs: NOW - 5_000,
      lengthSeconds: 60,
      status: 'uploaded',
      tokenId: 'tok-1',
    });

    const logs: string[] = [];
    let timerArmed = false;
    let updateCalls = 0;
    let mode: 'throw-update' | 'throw-fetch-and-401' | 'throw-session' = 'throw-update';

    const refresher = createRecentMeetingsRefresher({
      store,
      getSession: () => {
        if (mode === 'throw-session') {
          throw new Error('session fail\r\nFAKE_LINE\u202E\u001B[31m');
        }
        return { key, apiUrl: BASE_URL, token: TOKEN, tokenId: 'tok-1', meetingsEnabled: true };
      },
      isHomeVisible: () => true,
      now: () => NOW,
      fetchStatus: async (_apiUrl, _token, meetingId): Promise<DesktopMeetingStatusResult> => {
        if (mode === 'throw-fetch-and-401') {
          return { state: 'unauthorized' };
        }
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
      onUpdate: (_k, _items, isRef) => {
        updateCalls += 1;
        if (mode === 'throw-update') {
          throw new Error(`ui fail (${String(isRef)})\r\nINJECTED\u202E\u0007`);
        }
      },
      onUnauthorized: () => {
        throw new Error('unauth fail\nSECOND_LINE\u2066');
      },
      setInterval: () => {
        timerArmed = true;
        return 1;
      },
      clearInterval: () => {
        timerArmed = false;
      },
      log: (msg) => logs.push(msg),
    });

    // Throwing onUpdate on refreshing=true AND refreshing=false must NOT wedge refreshing or skip syncTimer.
    const items = await refresher.refreshNow(true);
    expect(items).toHaveLength(1);
    expect(updateCalls).toBeGreaterThanOrEqual(2);
    expect(refresher.isRefreshing()).toBe(false);
    expect(timerArmed).toBe(true);

    // Throwing onUnauthorized must not reject refreshNow.
    mode = 'throw-fetch-and-401';
    await expect(refresher.refreshNow(true)).resolves.toHaveLength(1);
    expect(refresher.isRefreshing()).toBe(false);
    expect(timerArmed).toBe(false);

    // Throwing getSession must not throw synchronously from syncSession or reject refreshNow.
    mode = 'throw-session';
    expect(() => refresher.syncSession()).not.toThrow();
    await expect(refresher.refreshNow(true)).resolves.toEqual([]);

    // Every log line must be single-line with zero control/bidi/format chars.
    expect(logs.length).toBeGreaterThan(0);
    for (const line of logs) {
      expect(line).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    }
    expect(logs.some((l) => l.includes('ui fail (true) INJECTED'))).toBe(true);
    expect(logs.some((l) => l.includes('unauth fail SECOND_LINE'))).toBe(true);
    expect(logs.some((l) => l.includes('session fail FAKE_LINE'))).toBe(true);

    refresher.stop();

    // Throwing isHomeVisible() and log() must never throw or wedge polling.
    const throwingVisRefresher = createRecentMeetingsRefresher({
      store,
      getSession: () => ({ key, apiUrl: BASE_URL, token: TOKEN, tokenId: 'tok-1', meetingsEnabled: true }),
      isHomeVisible: () => {
        throw new Error('visibility boom\nLINE2');
      },
      fetchStatus: async () => ({ state: 'unknown' }),
      onUpdate: () => undefined,
      log: () => {
        throw new Error('logger boom');
      },
      setInterval: () => 1,
      clearInterval: () => undefined,
    });
    await expect(throwingVisRefresher.onHomeVisible()).resolves.toEqual([]);
    expect(() => throwingVisRefresher.resume()).not.toThrow();
    expect(throwingVisRefresher.isRefreshing()).toBe(false);
    throwingVisRefresher.stop();
  });

  it('latches stop() permanently so subsequent lifecycle calls are safe no-ops', async () => {
    const mem = makeMemoryIo();
    const store = createRecentMeetingsStore({ file: '/tmp/stop-latch.bin', box: makeFakeBox(true), io: mem.io, now: () => NOW });
    const key = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-a', userId: 'u1' })!;
    await store.record(key, {
      meetingId: uuidFor(60),
      title: 'Pending',
      recordedAtMs: NOW - 5_000,
      lengthSeconds: 60,
      status: 'uploaded',
      tokenId: 'tok-1',
    });

    let fetchCalls = 0;
    let updateCalls = 0;
    let timerCount = 0;
    const refresher = createRecentMeetingsRefresher({
      store,
      getSession: () => ({ key, apiUrl: BASE_URL, token: TOKEN, tokenId: 'tok-1', meetingsEnabled: true }),
      isHomeVisible: () => true,
      now: () => NOW,
      fetchStatus: async () => {
        fetchCalls += 1;
        return { state: 'unknown' };
      },
      onUpdate: () => {
        updateCalls += 1;
      },
      setInterval: () => {
        timerCount += 1;
        return timerCount;
      },
      clearInterval: () => undefined,
    });

    refresher.stop();

    expect(refresher.syncSession()).toEqual({ becameActive: false, tokenChanged: false });
    expect(await refresher.onHomeOpened()).toEqual([]);
    expect(await refresher.onHomeVisible()).toEqual([]);
    expect(await refresher.refreshNow(true)).toEqual([]);
    refresher.onMeetingRecorded(key, uuidFor(60));
    refresher.resume();
    refresher.onHomeHidden();
    refresher.onHomeClosed();

    expect(fetchCalls).toBe(0);
    expect(updateCalls).toBe(0);
    expect(timerCount).toBe(0);
    expect(refresher.isRefreshing()).toBe(false);
  });
});
