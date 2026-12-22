// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #11556: live-notes-session and offscreen getter/Proxy safety, WeakMap guard,
// variation-selector and filler hygiene, stamp/meetingId bounds, deep-frozen quick tags,
// bounded sanitizeLostTitle, and untrusted done/running reply extraction.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LIVE_NOTE_QUICK_TAGS,
  LIVE_NOTE_TEXT_MAX,
  LIVE_NOTES_SESSION_KEY,
  appendSessionLiveNote,
  applyLiveNoteQuickTagPrefix,
  cleanQuickNoteText,
  clearSessionLiveNotes,
  detectLiveNoteQuickTagId,
  formatSessionLiveNotesForCopy,
  loadSessionLiveNotes,
  readSessionLiveNotes,
  type LiveNoteQuickTagId,
  type LiveNoteSessionEntry,
  type SessionStorageLike,
} from '../src/live-notes-session.ts';

const MEETING_ID = '11556000-0000-4000-8000-000000000001';
const MEETING_ID_2 = '11556000-0000-4000-8000-000000000002';
const VALID_SAVED_AT = '2026-12-22T04:00:00.000Z';

type RuntimeListener = (raw: unknown, sender: unknown, respond: (res?: unknown) => void) => boolean | undefined;

async function flushMicrotasks(turns = 24): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await flushMicrotasks(24);
}

function makeSessionArea(
  initial: Record<string, unknown> = {},
): SessionStorageLike & { data: Record<string, unknown>; setCalls: number } {
  const data: Record<string, unknown> = { ...initial };
  const area = {
    data,
    setCalls: 0,
    async get(key: string) {
      return Object.hasOwn(data, key) ? { [key]: data[key] } : {};
    },
    async set(items: Record<string, unknown>) {
      area.setCalls += 1;
      Object.assign(data, items);
    },
    async remove(key: string) {
      delete data[key];
    },
  };
  return area;
}

const baseCaptureStart = (overrides: Record<string, unknown> = {}) => ({
  target: 'offscreen' as const,
  type: 'capture-start' as const,
  address: 'https://api.ludy.vn',
  token: 'crx_test',
  orgId: 'org-1',
  uploads: 'direct' as const,
  title: 'Weekly Sync',
  consentMethod: 'told_at_start' as const,
  consentAgreed: true,
  keepVideo: false,
  liveNotes: false,
  streamId: 'stream-1',
  ...overrides,
});

function createSendOffscreen(listener: RuntimeListener, senderId = 'ext-offscreen') {
  return (msg: unknown) =>
    new Promise<unknown>((resolve) => {
      let resolved = false;
      const respond = (reply?: unknown) => {
        resolved = true;
        resolve(reply);
      };
      const handled = listener(msg, { id: senderId }, respond);
      if (!handled && !resolved) resolve(undefined);
    });
}

describe('live-notes-session hardening (#11556)', () => {
  it('fails closed on hostile Proxies, revoked Proxies, and throwing getters across read/copy/append helpers', async () => {
    const throwingProtoProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('hostile getPrototypeOf');
        },
      },
    );
    const throwingOwnProxy = new Proxy(
      { meetingId: MEETING_ID, entries: [] },
      {
        getOwnPropertyDescriptor() {
          throw new Error('hostile getOwnPropertyDescriptor');
        },
      },
    );
    const throwingEntryGetter: Record<string, unknown> = {
      stamp: '[00:05]',
      text: 'ok',
      isBookmark: false,
      savedAt: VALID_SAVED_AT,
    };
    Object.defineProperty(throwingEntryGetter, 'elapsedSeconds', {
      enumerable: true,
      get() {
        throw new Error('hostile elapsedSeconds getter');
      },
    });
    const throwingTextEntry: Record<string, unknown> = {
      elapsedSeconds: 12,
      stamp: '[00:12]',
      isBookmark: false,
      savedAt: VALID_SAVED_AT,
    };
    Object.defineProperty(throwingTextEntry, 'text', {
      enumerable: true,
      get() {
        throw new Error('hostile text getter');
      },
    });

    expect(() => readSessionLiveNotes(throwingProtoProxy, MEETING_ID)).not.toThrow();
    expect(readSessionLiveNotes(throwingProtoProxy, MEETING_ID)).toEqual([]);
    expect(() => readSessionLiveNotes(throwingOwnProxy, MEETING_ID)).not.toThrow();
    expect(readSessionLiveNotes(throwingOwnProxy, MEETING_ID)).toEqual([]);

    // Hostile array Proxy: throwing index reads skip bad slots without dropping healthy entries.
    const validEntry = {
      elapsedSeconds: 20,
      stamp: '[00:20]',
      text: 'Healthy entry',
      isBookmark: false,
      savedAt: VALID_SAVED_AT,
    };
    const throwingArrayProxy = new Proxy([validEntry, null, throwingEntryGetter], {
      get(target, prop, receiver) {
        if (prop === '1') throw new Error('hostile array index getter');
        return Reflect.get(target, prop, receiver);
      },
    });
    expect(readSessionLiveNotes({ meetingId: MEETING_ID, entries: throwingArrayProxy }, MEETING_ID)).toEqual([validEntry]);

    // Revoked array Proxy fails closed in both readSessionLiveNotes and formatSessionLiveNotesForCopy.
    const { proxy: revokedArray, revoke } = Proxy.revocable<LiveNoteSessionEntry[]>([validEntry], {});
    revoke();
    expect(() => readSessionLiveNotes({ meetingId: MEETING_ID, entries: revokedArray }, MEETING_ID)).not.toThrow();
    expect(readSessionLiveNotes({ meetingId: MEETING_ID, entries: revokedArray }, MEETING_ID)).toEqual([]);
    expect(() => formatSessionLiveNotesForCopy(revokedArray)).not.toThrow();
    expect(formatSessionLiveNotesForCopy(revokedArray)).toBe('');

    // Hostile array Proxies returning unsafe/non-Uint32 length (> 0xffff_ffff, e.g. 1e20) fail closed without looping.
    for (const badLength of [1e20, Number.MAX_SAFE_INTEGER + 2, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const badLenProxy = new Proxy([] as LiveNoteSessionEntry[], {
        get(target, prop, receiver) {
          if (prop === 'length') return badLength;
          return Reflect.get(target, prop, receiver);
        },
      });
      expect(readSessionLiveNotes({ meetingId: MEETING_ID, entries: badLenProxy }, MEETING_ID)).toEqual([]);
      expect(formatSessionLiveNotesForCopy(badLenProxy)).toBe('');
    }

    // formatSessionLiveNotesForCopy snapshots elapsedSeconds once before sorting and tolerates throwing getters.
    let elapsedReads = 0;
    const toctouEntry = {
      stamp: '',
      text: 'TOCTOU note',
      isBookmark: false,
      savedAt: VALID_SAVED_AT,
    } as Record<string, unknown>;
    Object.defineProperty(toctouEntry, 'elapsedSeconds', {
      enumerable: true,
      get() {
        elapsedReads += 1;
        return elapsedReads === 1 ? 30 : 999;
      },
    });

    const copied = formatSessionLiveNotesForCopy([
      throwingProtoProxy as unknown as LiveNoteSessionEntry,
      throwingTextEntry as unknown as LiveNoteSessionEntry,
      toctouEntry as unknown as LiveNoteSessionEntry,
      validEntry,
    ]);
    expect(elapsedReads).toBe(1);
    expect(copied).toBe('[00:12]\n[00:20] Healthy entry\n[00:30] TOCTOU note');

    // Throwing getters inside appendSessionLiveNote entry fail closed without throwing.
    const session = makeSessionArea();
    const appended = await appendSessionLiveNote(
      session,
      MEETING_ID,
      throwingEntryGetter as unknown as LiveNoteSessionEntry,
    );
    expect(appended).toEqual([
      {
        elapsedSeconds: 0,
        stamp: '[00:05]',
        text: 'ok',
        isBookmark: false,
        savedAt: VALID_SAVED_AT,
      },
    ]);
    expect(
      await appendSessionLiveNote(session, MEETING_ID, throwingProtoProxy as unknown as LiveNoteSessionEntry),
    ).toEqual(appended);
  });

  it('guards WeakMap session queues against non-object sessionArea values without throwing TypeError', async () => {
    const validEntry: LiveNoteSessionEntry = {
      elapsedSeconds: 10,
      stamp: '[00:10]',
      text: 'Safe note',
      isBookmark: false,
      savedAt: VALID_SAVED_AT,
    };
    const badAreas: unknown[] = [null, undefined, true, false, 42, 'session', Symbol.for('session')];
    for (const badArea of badAreas) {
      await expect(loadSessionLiveNotes(badArea as SessionStorageLike, MEETING_ID)).resolves.toEqual([]);
      await expect(appendSessionLiveNote(badArea as SessionStorageLike, MEETING_ID, validEntry)).resolves.toEqual([
        validEntry,
      ]);
      await expect(clearSessionLiveNotes(badArea as SessionStorageLike)).resolves.toBeUndefined();
    }
  });

  it('strips Unicode variation selectors so variation-selector-only notes are empty and cannot stack quick tags', () => {
    const vsOnly = '\u180B\u180C\u180D\u180F\uFE00\uFE0E\uFE0F\u{E0100}\u{E01EF}';
    expect(cleanQuickNoteText(vsOnly)).toBe('');
    expect(cleanQuickNoteText(`Chốt\uFE0F giá\u180B\u180F 15tr\u{E0100}`)).toBe('Chốt giá 15tr');

    // Variation selectors around or inside quick tags must still match and replace without stacking.
    const obfuscated = [
      '\uFE0F[Decision]\uFE0F Finalize scope',
      '\u{E0100}[\u180BDecision\u180F\uFE00]\u{E01EF} Finalize scope',
      '[Quyết\uFE0F định]\u180C Finalize scope',
      '[Decision]\uFE0F',
      '[Decision]\u{E0100}',
      '[Decision]\u180F',
    ];
    for (const input of obfuscated.slice(0, 3)) {
      expect(detectLiveNoteQuickTagId(input, 'en')).toBe('decision');
      expect(applyLiveNoteQuickTagPrefix(input, 'action', 'en')).toBe('[Action] Finalize scope');
    }
    for (const bareTag of obfuscated.slice(3)) {
      expect(detectLiveNoteQuickTagId(bareTag, 'en')).toBe('decision');
      expect(applyLiveNoteQuickTagPrefix(bareTag, 'action', 'en')).toBe('[Action] ');
    }
  });

  it('bounds and sanitizes normalizeMeetingId, deep-freezes LIVE_NOTE_QUICK_TAGS, validates mm/ss 00..59, and sanitizes fallback tags', async () => {
    // Deep-frozen quick tag metadata.
    expect(Object.isFrozen(LIVE_NOTE_QUICK_TAGS)).toBe(true);
    for (const tag of LIVE_NOTE_QUICK_TAGS) {
      expect(Object.isFrozen(tag)).toBe(true);
      expect(Object.isFrozen(tag.labels)).toBe(true);
      expect(Object.isFrozen(tag.prefixes)).toBe(true);
    }

    // Overlong, whitespace-bearing, or control/BiDi/invisible-bearing meeting IDs are rejected.
    const badMeetingIds = [
      'a'.repeat(257),
      'meeting with space',
      'meeting\twith-tab',
      '\n11556000-0000-4000-8000-000000000001',
      '11556000-0000-4000-8000-000000000001\r',
      '\u00A011556000-0000-4000-8000-000000000001',
      '11556000-0000-4000-8000-000000000001\u0000',
      '11556000-0000-4000-8000-000000000001\u202E',
      '\uFEFF11556000-0000-4000-8000-000000000001',
      '11556000-0000-4000-8000-000000000001\u200B',
      '11556000-0000-4000-8000-000000000001\u2800',
      '11556000-0000-4000-8000-000000000001\uFE0F',
      '11556000-0000-4000-8000-000000000001\u{E0100}',
      '11556000-0000-4000-8000-000000000001\uD800',
    ];
    const session = makeSessionArea();
    for (const badId of badMeetingIds) {
      expect(
        readSessionLiveNotes(
          {
            meetingId: badId,
            entries: [{ elapsedSeconds: 5, stamp: '[00:05]', text: 'x', isBookmark: false, savedAt: VALID_SAVED_AT }],
          },
          badId,
        ),
      ).toEqual([]);
      expect(await loadSessionLiveNotes(session, badId)).toEqual([]);
      await appendSessionLiveNote(session, badId, {
        elapsedSeconds: 5,
        stamp: '[00:05]',
        text: 'x',
        isBookmark: false,
        savedAt: VALID_SAVED_AT,
      });
      expect(session.data[LIVE_NOTES_SESSION_KEY]).toBeUndefined();
    }

    // Invalid mm/ss (>= 60) and 3-digit two-part stamps fall back to formatElapsedStamp(elapsedSeconds).
    const invalidStamps = ['[60:00]', '[00:60]', '[99:99]', '[100:00]', '[1:60:00]', '[1:00:60]', '[999:99:99]'];
    for (const badStamp of invalidStamps) {
      const parsed = readSessionLiveNotes(
        {
          meetingId: MEETING_ID,
          entries: [{ elapsedSeconds: 75, stamp: badStamp, text: 'note', isBookmark: false, savedAt: VALID_SAVED_AT }],
        },
        MEETING_ID,
      );
      expect(parsed[0]?.stamp).toBe('[01:15]');
      expect(
        formatSessionLiveNotesForCopy([
          { elapsedSeconds: 3_665, stamp: badStamp, text: 'note', isBookmark: false, savedAt: VALID_SAVED_AT },
        ]),
      ).toBe('[1:01:05] note');
    }

    // Unknown tagId fallback sanitizes control, BiDi, variation selector, lone surrogate, and overlong text.
    const dirtyFallback = `  Chốt\u0007\u202E\uFE0F\u{E0100}\uD800\n giá ${'x'.repeat(LIVE_NOTE_TEXT_MAX + 50)} `;
    const fallbackOut = applyLiveNoteQuickTagPrefix(dirtyFallback, 'invalid' as LiveNoteQuickTagId, 'vi');
    expect(fallbackOut.startsWith('Chốt giá ')).toBe(true);
    expect(Array.from(fallbackOut)).toHaveLength(LIVE_NOTE_TEXT_MAX);
    expect(/(?:[\p{Cc}\p{Cf}\p{Cs}]|\p{Variation_Selector})/u.test(fallbackOut)).toBe(false);
  });
});

describe('offscreen hardening (#11556)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock('../src/capture-run.ts');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('caps raw lost-title length before normalization and strips Hangul, Braille, and variation-selector fillers', async () => {
    vi.resetModules();
    vi.doMock('../src/capture-run.ts', () => ({
      startCapture: async () => ({ ok: false, reason: 'setup' }),
    }));
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-offscreen',
        sendMessage: async () => undefined,
        onMessage: { addListener: () => undefined },
      },
    });

    const { sanitizeLostTitle } = await import('../src/offscreen.ts');

    // Fillers-only titles collapse to empty string.
    expect(sanitizeLostTitle('\u115F\u1160\u2800\u3164\uFFA0\u180B\u180C\u180D\uFE00\uFE0F\u{E0100}\u{E01EF}')).toBe('');
    expect(sanitizeLostTitle('Họp\u115F\u2800 \u3164\uFFA0\u180B\uFE0Ftuần\u{E0100}')).toBe('Họp tuần');

    // Oversized raw title (250k invisible fillers + suffix) is bounded before regex/NFC and returns empty string.
    expect(sanitizeLostTitle(`${'\u200B'.repeat(250_000)}late-suffix`)).toBe('');

    // Boundary surrogate pair at raw cap (4096) never produces a lone surrogate or U+FFFD.
    const splitAtCap = `${'\u200B'.repeat(4095)}\uD83D\uDE80tail`;
    const cappedSplit = sanitizeLostTitle(splitAtCap);
    expect(cappedSplit).toBe('');
    expect(cappedSplit.isWellFormed()).toBe(true);

    const intactAtCap = `${'\u200B'.repeat(4094)}\uD83D\uDE80tail`;
    const cappedIntact = sanitizeLostTitle(intactAtCap);
    expect(cappedIntact).toBe('\uD83D\uDE80');
    expect(cappedIntact.isWellFormed()).toBe(true);
  });

  it('validates onLost reason, protects capture-status/start/stop from throwing getters, and never spreads untrusted done objects', async () => {
    vi.resetModules();
    const listeners: RuntimeListener[] = [];
    const sentMessages: unknown[] = [];
    const lostHolder: { cb: ((reason: unknown) => void) | null } = { cb: null };
    let startAttempt = 0;

    vi.doMock('../src/capture-run.ts', () => ({
      startCapture: async () => {
        startAttempt += 1;
        if (startAttempt === 1) {
          // Capture 1: running has throwing getters on optional fields + hostile untrusted done on onLost.
          const running: Record<string, unknown> = {
            meetingId: MEETING_ID,
            elapsedMs: () => 2_000,
            onLost: (cb: (reason: unknown) => void) => {
              lostHolder.cb = cb;
            },
            stop: async () => {
              const hostileDone: Record<string, unknown> = {
                ok: false,
                uploaded: true,
                meetingId: MEETING_ID,
                message: 'Saved locally',
                leaked: 'secret',
              };
              Object.defineProperty(hostileDone, 'boom', {
                enumerable: true,
                get() {
                  throw new Error('spread boom getter');
                },
              });
              return hostileDone;
            },
          };
          Object.defineProperty(running, 'startedAt', {
            enumerable: true,
            get() {
              throw new Error('startedAt getter boom');
            },
          });
          Object.defineProperty(running, 'micMissing', {
            enumerable: true,
            get() {
              throw new Error('micMissing getter boom');
            },
          });
          Object.defineProperty(running, 'videoMissing', {
            enumerable: true,
            get() {
              throw new Error('videoMissing getter boom');
            },
          });
          return { ok: true, running };
        }

        // Capture 2: throwing meetingId getter in capture-status + hostile done on capture-stop.
        let meetingIdThrows = false;
        const running2: Record<string, unknown> = {
          startedAt: 1_700_000_000_000,
          micMissing: false,
          elapsedMs: () => 3_000,
          onLost: () => undefined,
          stop: async () => {
            const hostileStopDone: Record<string, unknown> = {
              ok: false,
              uploaded: true,
              meetingId: MEETING_ID_2,
              extra: 'should-not-leak',
            };
            Object.defineProperty(hostileStopDone, 'evilGetter', {
              enumerable: true,
              get() {
                throw new Error('evil stop spread getter');
              },
            });
            return hostileStopDone;
          },
        };
        Object.defineProperty(running2, 'meetingId', {
          enumerable: true,
          get() {
            if (meetingIdThrows) throw new Error('meetingId getter boom');
            meetingIdThrows = true;
            return MEETING_ID_2;
          },
        });
        return { ok: true, running: running2 };
      },
    }));

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-offscreen',
        sendMessage: async (msg: unknown) => {
          sentMessages.push(msg);
          return undefined;
        },
        onMessage: {
          addListener: (fn: RuntimeListener) => listeners.push(fn),
        },
      },
    });

    await import('../src/offscreen.ts');
    const listener = listeners[0]!;
    const sendOffscreen = createSendOffscreen(listener);

    // 1. capture-start tolerates throwing getters on startedAt/micMissing/videoMissing.
    const start1 = await sendOffscreen(baseCaptureStart({ title: 'Họp\u2800\uFE0F Q4' }));
    expect(start1).toEqual({
      ok: true,
      meetingId: MEETING_ID,
      startedAt: 0,
      micMissing: false,
    });

    // Trigger onLost with an invalid reason: must normalize to 'unknown' and not crash on hostile done.
    lostHolder.cb?.('invalid_reason_xyz');
    await settle();

    expect(sentMessages).toContainEqual({
      type: 'lost',
      reason: 'unknown',
      meetingId: MEETING_ID,
      title: 'Họp Q4',
      uploaded: true,
    });

    // 2. capture-start #2 succeeds, then capture-status tolerates throwing meetingId getter.
    const start2 = await sendOffscreen(baseCaptureStart({ streamId: 'stream-2' }));
    expect(start2).toEqual({
      ok: true,
      meetingId: MEETING_ID_2,
      startedAt: 1_700_000_000_000,
      micMissing: false,
    });

    let statusReply: unknown;
    expect(() =>
      listener({ target: 'offscreen', type: 'capture-status' }, { id: 'ext-offscreen' }, (res) => {
        statusReply = res;
      }),
    ).not.toThrow();
    expect(statusReply).toEqual({ active: true, meetingId: '', paused: false });

    // 3. capture-stop extracts only whitelisted fields without spreading hostile done or clobbering ok: true.
    const stop2 = await sendOffscreen({ target: 'offscreen', type: 'capture-stop' });
    expect(stop2).toEqual({
      ok: true,
      uploaded: true,
      meetingId: MEETING_ID_2,
    });
  });
});
