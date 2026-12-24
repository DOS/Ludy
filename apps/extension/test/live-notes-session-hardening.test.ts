// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for live-notes-session hardening (#10838): quick-tag lang guard and invisible-char
// stripping, Vietnamese NFD-to-NFC normalization and grapheme-safe truncation, case-insensitive meetingId
// matching, prototype-safe record reads, malformed entry guard, and strict stamp/savedAt/copy bounds.
import { describe, expect, it } from 'vitest';
import {
  LIVE_NOTE_TEXT_MAX,
  LIVE_NOTES_SESSION_KEY,
  LIVE_NOTES_SESSION_MAX,
  appendSessionLiveNote,
  applyLiveNoteQuickTagPrefix,
  cleanQuickNoteText,
  detectLiveNoteQuickTagId,
  formatElapsedStamp,
  formatMomentBookmarkPayload,
  formatSessionLiveNotesForCopy,
  loadSessionLiveNotes,
  readSessionLiveNotes,
  type LiveNoteQuickTagLang,
  type LiveNoteSessionEntry,
  type LiveNoteSessionStore,
  type SessionStorageLike,
} from '../src/live-notes-session.ts';

const MEETING_LOWER = '11111111-1111-4111-8111-11111111111a';
const MEETING_UPPER = '11111111-1111-4111-8111-11111111111A';
const MEETING_PADDED = '  11111111-1111-4111-8111-11111111111A \t ';
const OTHER_MEETING = '22222222-2222-4222-8222-22222222222b';
const VALID_SAVED_AT = '2026-12-20T16:00:00.000Z';

const hasLoneSurrogate = (value: string): boolean =>
  /[\uD800-\uDFFF]/.test(value.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''));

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

describe('live-notes-session quick-tag lang validation and invisible-char stripping (#10838)', () => {
  it('defaults invalid runtime lang values and prototype keys to vi in applyLiveNoteQuickTagPrefix', () => {
    const badLangs: unknown[] = ['fr', 'toString', 'constructor', '__proto__', 'valueOf', '', null, 123, undefined];
    for (const badLang of badLangs) {
      const result = applyLiveNoteQuickTagPrefix('Chốt giá 15tr', 'decision', badLang as LiveNoteQuickTagLang);
      expect(result).toBe('[Quyết định] Chốt giá 15tr');
      expect(result).not.toContain('undefined');
      expect(result).not.toContain('function');
    }

    expect(applyLiveNoteQuickTagPrefix('Key milestone', 'important', 'en')).toBe('[Important] Key milestone');
    expect(applyLiveNoteQuickTagPrefix('Finalize quote', 'decision', 'en')).toBe('[Decision] Finalize quote');
    expect(applyLiveNoteQuickTagPrefix('Send invoice', 'action', 'en')).toBe('[Action] Send invoice');
    expect(applyLiveNoteQuickTagPrefix('15M/month', 'pricing', 'en')).toBe('[Pricing/Deal] 15M/month');
    expect(formatMomentBookmarkPayload('pricing', 'en')).toBe('[Pricing/Deal]');
    expect(formatMomentBookmarkPayload('important', 'fr' as LiveNoteQuickTagLang)).toBe('[Quan trọng]');
    expect(formatMomentBookmarkPayload('important', 'vi', '[Quan trọng] Điểm nhấn')).toBe('Điểm nhấn');
  });

  it('strips Cc, Cf/bidi, invisible fillers, and lone surrogates from quick-tag body', () => {
    const dirtyBody =
      'Chốt\u0000\u0007\n\r\t\u007F\u009F \u202Egiá\u202C \u206615tr\u2069\u200B\uFEFF\u061C\u034F\u2800\u3164\u115F\u1160\uFFA0\uDC00\uD800 😀';
    const tagged = applyLiveNoteQuickTagPrefix(dirtyBody, 'decision', 'vi');
    expect(tagged).toBe('[Quyết định] Chốt giá 15tr 😀');
    expect(hasLoneSurrogate(tagged)).toBe(false);
  });

  it('recognizes bracketed tags containing invisible Cf, control chars, fillers, or lone surrogates without stacking', () => {
    const obfuscatedInputs = [
      '[\u200BQuyết định] Chốt giá',
      '[\u202EQuyết\u0007 định\uD800] Chốt giá',
      '[\u034F\u2800Quyết\uFEFF định\uDC00] Chốt giá',
      `[\u200B${'Quyết định'.normalize('NFD')}] ${'Chốt giá'.normalize('NFD')}`,
      '\u0007\uD800\u2800[\u200BDecision\u202E] Chốt giá',
    ];

    for (const input of obfuscatedInputs) {
      expect(detectLiveNoteQuickTagId(input, 'vi')).toBe('decision');
      expect(applyLiveNoteQuickTagPrefix(input, 'decision', 'vi')).toBe('[Quyết định] Chốt giá');
      expect(applyLiveNoteQuickTagPrefix(input, 'action', 'vi')).toBe('[Việc cần làm] Chốt giá');
    }

    // Still requires whitespace or end-of-string after closing bracket.
    expect(detectLiveNoteQuickTagId('[\u200BQuyết định]\u0007Chốt', 'vi')).toBeNull();
    expect(applyLiveNoteQuickTagPrefix('[Sprint 12] Chốt giá', 'pricing', 'vi')).toBe(
      '[Giá/Chốt] [Sprint 12] Chốt giá',
    );
    // Legacy [Câu hỏi] / [Question] prefixes strip cleanly when applying a canonical Moment Tag.
    expect(applyLiveNoteQuickTagPrefix('[\u200BCâu hỏi] Khi nào giao?', 'important', 'vi')).toBe(
      '[Quan trọng] Khi nào giao?',
    );
    expect(formatMomentBookmarkPayload('decision', 'en', '[Question] Timeline?')).toBe('[Decision] Timeline?');
  });
});

describe('live-notes-session Vietnamese NFD-to-NFC hygiene and grapheme-safe truncation (#10838)', () => {
  it('normalizes NFD Vietnamese to NFC before enforcing LIVE_NOTE_TEXT_MAX so full budget is preserved', () => {
    const nfdFull = 'ệ'.repeat(LIVE_NOTE_TEXT_MAX).normalize('NFD');
    expect(Array.from(nfdFull).length).toBe(LIVE_NOTE_TEXT_MAX * 3);

    const cleaned = cleanQuickNoteText(nfdFull);
    expect(cleaned).toBe('ệ'.repeat(LIVE_NOTE_TEXT_MAX));
    expect(Array.from(cleaned)).toHaveLength(LIVE_NOTE_TEXT_MAX);

    const nfdOver = 'ệ'.repeat(LIVE_NOTE_TEXT_MAX + 50).normalize('NFD');
    const clamped = cleanQuickNoteText(nfdOver);
    expect(clamped).toBe('ệ'.repeat(LIVE_NOTE_TEXT_MAX));
    expect(Array.from(clamped)).toHaveLength(LIVE_NOTE_TEXT_MAX);

    const taggedNfd = applyLiveNoteQuickTagPrefix(nfdFull, 'decision', 'vi');
    const prefixLen = Array.from('[Quyết định] ').length;
    expect(taggedNfd).toBe(`[Quyết định] ${'ệ'.repeat(LIVE_NOTE_TEXT_MAX - prefixLen)}`);
    expect(Array.from(taggedNfd)).toHaveLength(LIVE_NOTE_TEXT_MAX);
  });

  it('backs off trailing combining marks and trims exposed trailing space on truncation', () => {
    // Non-composing combining marks at the truncation boundary must be backed off cleanly.
    const trailingMarks = `${'a'.repeat(LIVE_NOTE_TEXT_MAX - 2)}x\u0301\u0323`;
    const cleaned = cleanQuickNoteText(trailingMarks);
    expect(cleaned).toBe(`${'a'.repeat(LIVE_NOTE_TEXT_MAX - 2)}x`);
    expect(/\p{M}$/u.test(cleaned)).toBe(false);

    // Astral combining mark (U+1D165, Musical Symbol Combining Stem) at truncation boundary.
    const astralMarks = `${'a'.repeat(LIVE_NOTE_TEXT_MAX - 2)}x\uD834\uDD65\u0301`;
    const cleanedAstral = cleanQuickNoteText(astralMarks);
    expect(cleanedAstral).toBe(`${'a'.repeat(LIVE_NOTE_TEXT_MAX - 2)}x`);
    expect(hasLoneSurrogate(cleanedAstral)).toBe(false);
    expect(/\p{M}$/u.test(cleanedAstral)).toBe(false);

    // Backing off combining marks after a space must not leave a trailing space.
    const spaceBeforeMarks = `${'a'.repeat(LIVE_NOTE_TEXT_MAX - 2)} \u0301\u0323`;
    const cleanedTrimmed = cleanQuickNoteText(spaceBeforeMarks);
    expect(cleanedTrimmed).toBe('a'.repeat(LIVE_NOTE_TEXT_MAX - 2));
    expect(cleanedTrimmed.endsWith(' ')).toBe(false);

    // applyLiveNoteQuickTagPrefix also avoids trailing combining marks when truncating.
    const prefixLen = Array.from('[Action] ').length;
    const bodyWithMarks = `${'b'.repeat(LIVE_NOTE_TEXT_MAX - prefixLen - 2)}x\u0301\u0323`;
    const tagged = applyLiveNoteQuickTagPrefix(bodyWithMarks, 'action', 'en');
    expect(tagged).toBe(`[Action] ${'b'.repeat(LIVE_NOTE_TEXT_MAX - prefixLen - 2)}x`);
    expect(/\p{M}$/u.test(tagged)).toBe(false);
  });

  it('strips invisible filler code points and keeps huge adversarial strings O(1)-bounded', () => {
    expect(cleanQuickNoteText('Chốt\u034F \u2800giá\u3164\u115F\u1160\uFFA0 15tr')).toBe('Chốt giá 15tr');
    expect(cleanQuickNoteText('\u034F\u2800\u3164\u115F\u1160\uFFA0')).toBe('');

    const hugeFillers = '\u200B'.repeat(250_000) + 'hello';
    expect(cleanQuickNoteText(hugeFillers)).toBe('');

    const hugeNfd = 'ệ'.repeat(50_000).normalize('NFD');
    const cleanedHugeNfd = cleanQuickNoteText(hugeNfd);
    expect(cleanedHugeNfd).toBe('ệ'.repeat(LIVE_NOTE_TEXT_MAX));
    expect(hasLoneSurrogate(cleanedHugeNfd)).toBe(false);
  });
});

describe('live-notes-session meetingId normalization, prototype safety, and malformed entry guard (#10838)', () => {
  it('matches mixed-case and whitespace-padded meetingIds without dropping existing notes and persists normalized id', async () => {
    const session = makeSessionArea();
    await appendSessionLiveNote(session, MEETING_UPPER, {
      elapsedSeconds: 10,
      stamp: '[00:10]',
      text: 'Ghi chú 1',
      isBookmark: false,
      savedAt: VALID_SAVED_AT,
    });

    const persisted1 = session.data[LIVE_NOTES_SESSION_KEY] as LiveNoteSessionStore;
    expect(persisted1.meetingId).toBe(MEETING_LOWER);

    // Appending with lowercase or padded mixed-case meetingId preserves existing entries.
    const afterSecond = await appendSessionLiveNote(session, MEETING_PADDED, {
      elapsedSeconds: 20,
      stamp: '[00:20]',
      text: 'Ghi chú 2',
      isBookmark: false,
      savedAt: VALID_SAVED_AT,
    });
    expect(afterSecond.map((e) => e.text)).toEqual(['Ghi chú 1', 'Ghi chú 2']);
    expect((session.data[LIVE_NOTES_SESSION_KEY] as LiveNoteSessionStore).meetingId).toBe(MEETING_LOWER);

    // Reading with any case/padding variant returns the same notes.
    expect((await loadSessionLiveNotes(session, MEETING_LOWER)).map((e) => e.text)).toEqual([
      'Ghi chú 1',
      'Ghi chú 2',
    ]);
    expect((await loadSessionLiveNotes(session, MEETING_UPPER)).map((e) => e.text)).toEqual([
      'Ghi chú 1',
      'Ghi chú 2',
    ]);
    expect(
      readSessionLiveNotes(
        {
          meetingId: `  ${MEETING_UPPER}  `,
          entries: [
            { elapsedSeconds: 5, stamp: '[00:05]', text: 'Legacy mixed-case', isBookmark: false, savedAt: VALID_SAVED_AT },
          ],
        },
        MEETING_LOWER,
      ).map((e) => e.text),
    ).toEqual(['Legacy mixed-case']);

    // Tenancy isolation: another meetingId never sees notes.
    expect(await loadSessionLiveNotes(session, OTHER_MEETING)).toEqual([]);
  });

  it('rejects non-plain prototype records, ignores inherited prototype properties, and accepts null-prototype records', async () => {
    // Null-prototype record is accepted safely via Object.hasOwn.
    const nullProtoEntry = Object.assign(Object.create(null) as Record<string, unknown>, {
      elapsedSeconds: 15,
      stamp: '[00:15]',
      text: 'Null proto note',
      isBookmark: false,
      savedAt: VALID_SAVED_AT,
    });
    const nullProtoStore = Object.assign(Object.create(null) as Record<string, unknown>, {
      meetingId: MEETING_LOWER,
      entries: [nullProtoEntry],
    });
    expect(readSessionLiveNotes(nullProtoStore, MEETING_LOWER)).toEqual([
      {
        elapsedSeconds: 15,
        stamp: '[00:15]',
        text: 'Null proto note',
        isBookmark: false,
        savedAt: VALID_SAVED_AT,
      },
    ]);

    // Custom prototype / built-in instances are rejected.
    class FakeEntry {
      elapsedSeconds = 10;
      stamp = '[00:10]';
      text = 'Class instance';
      isBookmark = false;
      savedAt = VALID_SAVED_AT;
    }
    const inheritedStore = Object.create({
      meetingId: MEETING_LOWER,
      entries: [{ elapsedSeconds: 10, stamp: '[00:10]', text: 'Inherited', isBookmark: false, savedAt: VALID_SAVED_AT }],
    });
    expect(readSessionLiveNotes(inheritedStore, MEETING_LOWER)).toEqual([]);
    expect(
      readSessionLiveNotes(
        {
          meetingId: MEETING_LOWER,
          entries: [new FakeEntry(), new Date(), new Map(), /re/, Object.create({ elapsedSeconds: 1, stamp: '[00:01]', text: 'x', isBookmark: false, savedAt: '' })],
        },
        MEETING_LOWER,
      ),
    ).toEqual([]);
    expect(formatSessionLiveNotesForCopy([new FakeEntry() as unknown as LiveNoteSessionEntry])).toBe('');

    // Prototype-chain pollution on Object.prototype is ignored across storage and entry property reads.
    const proto = Object.prototype as Record<string, unknown>;
    Object.defineProperty(proto, LIVE_NOTES_SESSION_KEY, {
      value: {
        meetingId: MEETING_LOWER,
        entries: [{ elapsedSeconds: 5, stamp: '[00:05]', text: 'Polluted store', isBookmark: false, savedAt: VALID_SAVED_AT }],
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(proto, 'stamp', {
      value: '[99:99]',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(proto, 'text', {
      value: 'Polluted text',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(proto, 'savedAt', {
      value: VALID_SAVED_AT,
      configurable: true,
      writable: true,
    });
    try {
      const emptySession = makeSessionArea();
      expect(await loadSessionLiveNotes(emptySession, MEETING_LOWER)).toEqual([]);

      // Entry missing own stamp/text/savedAt must not inherit polluted prototype values.
      const partialEntry = { elapsedSeconds: 42, isBookmark: false } as unknown as LiveNoteSessionEntry;
      expect(readSessionLiveNotes({ meetingId: MEETING_LOWER, entries: [partialEntry] }, MEETING_LOWER)).toEqual([]);
      expect(formatSessionLiveNotesForCopy([partialEntry])).toBe('[00:42]');
      const appended = await appendSessionLiveNote(emptySession, MEETING_LOWER, partialEntry);
      expect(appended).toEqual([
        {
          elapsedSeconds: 42,
          stamp: '[00:42]',
          text: '',
          isBookmark: false,
          savedAt: '',
        },
      ]);
    } finally {
      delete proto[LIVE_NOTES_SESSION_KEY];
      delete proto.stamp;
      delete proto.text;
      delete proto.savedAt;
    }
  });

  it('guards appendSessionLiveNote against non-object or null entries without throwing or mutating storage', async () => {
    const session = makeSessionArea();
    await appendSessionLiveNote(session, MEETING_LOWER, {
      elapsedSeconds: 5,
      stamp: '[00:05]',
      text: 'Existing note',
      isBookmark: false,
      savedAt: VALID_SAVED_AT,
    });
    expect(session.setCalls).toBe(1);

    const malformedInputs: unknown[] = [null, undefined, 'bad', 42, true, [], new Date(), Object.create({ text: 'proto' })];
    for (const badEntry of malformedInputs) {
      const res = await appendSessionLiveNote(session, MEETING_LOWER, badEntry as LiveNoteSessionEntry);
      expect(res.map((e) => e.text)).toEqual(['Existing note']);
      expect(await appendSessionLiveNote(null, MEETING_LOWER, badEntry as LiveNoteSessionEntry)).toEqual([]);
      expect(await appendSessionLiveNote(session, '   ', badEntry as LiveNoteSessionEntry)).toEqual([]);
    }
    expect(session.setCalls).toBe(1);
  });
});

describe('live-notes-session stamp, savedAt, and bounded copy validation (#10838)', () => {
  it('validates stamp format in parseEntry, sanitizeEntry, and formatSessionLiveNotesForCopy with elapsedSeconds fallback', async () => {
    const spoofedStamps = [
      '[ADMIN]',
      '[00:05] injected',
      '00:05',
      '[00: 05]',
      '[9999:00:00]',
      '[0:5]',
      '[ab:cd]',
      'not-a-stamp',
    ];

    for (const badStamp of spoofedStamps) {
      const parsed = readSessionLiveNotes(
        {
          meetingId: MEETING_LOWER,
          entries: [{ elapsedSeconds: 65, stamp: badStamp, text: 'note', isBookmark: false, savedAt: VALID_SAVED_AT }],
        },
        MEETING_LOWER,
      );
      expect(parsed[0]?.stamp).toBe('[01:05]');

      const session = makeSessionArea();
      const appended = await appendSessionLiveNote(session, MEETING_LOWER, {
        elapsedSeconds: 3_661,
        stamp: badStamp,
        text: 'note',
        isBookmark: false,
        savedAt: VALID_SAVED_AT,
      });
      expect(appended[0]?.stamp).toBe('[1:01:01]');

      const copied = formatSessionLiveNotesForCopy([
        { elapsedSeconds: 125, stamp: badStamp, text: 'note', isBookmark: false, savedAt: VALID_SAVED_AT },
      ]);
      expect(copied).toBe('[02:05] note');
    }

    // Valid [mm:ss] and [h:mm:ss] stamps (up to 3-digit hours/minutes) are accepted.
    const validStamps = ['[00:00]', '[01:05]', '[1:02:03]', '[999:59:59]', '\u200B[02:30]\uD800'];
    const parsedValid = readSessionLiveNotes(
      {
        meetingId: MEETING_LOWER,
        entries: validStamps.map((stamp, idx) => ({
          elapsedSeconds: idx,
          stamp,
          text: `n${idx}`,
          isBookmark: false,
          savedAt: VALID_SAVED_AT,
        })),
      },
      MEETING_LOWER,
    );
    expect(parsedValid.map((e) => e.stamp)).toEqual(['[00:00]', '[01:05]', '[1:02:03]', '[999:59:59]', '[02:30]']);
  });

  it('validates savedAt as real Gregorian ISO-8601 timestamps and normalizes impossible dates or garbage to empty string', async () => {
    const validTimestamps = [
      '2026-12-20T16:00:00.000Z',
      '2026-12-20T16:00:00Z',
      '2026-12-20T23:00:00+07:00',
      '2026-12-20T16:00:00.123456-05:30',
      '2024-02-29T23:59:59.999Z',
      '2000-02-29T00:00:00Z',
    ];
    for (const ts of validTimestamps) {
      const parsed = readSessionLiveNotes(
        {
          meetingId: MEETING_LOWER,
          entries: [{ elapsedSeconds: 10, stamp: '[00:10]', text: 'ok', isBookmark: false, savedAt: ts }],
        },
        MEETING_LOWER,
      );
      expect(parsed[0]?.savedAt).toBe(ts);
    }

    const invalidTimestamps = [
      '2026-02-30T10:00:00.000Z',
      '2026-02-29T00:00:00.000Z',
      '1900-02-29T00:00:00.000Z',
      '2026-04-31T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '2026-00-10T00:00:00Z',
      '2026-01-00T00:00:00Z',
      '2026-12-20T24:00:00Z',
      '2026-12-20T10:60:00Z',
      '2026-12-20T10:00:60Z',
      '2026-12-20T10:00:00+24:00',
      '2026-12-20T10:00:00+07:60',
      '2026-12-20',
      '2026-12-20 10:00:00Z',
      '2026-12-20T10:00:00',
      'garbage-date',
    ];

    for (const badTs of invalidTimestamps) {
      const parsed = readSessionLiveNotes(
        {
          meetingId: MEETING_LOWER,
          entries: [{ elapsedSeconds: 10, stamp: '[00:10]', text: 'keep note', isBookmark: false, savedAt: badTs }],
        },
        MEETING_LOWER,
      );
      expect(parsed).toHaveLength(1);
      expect(parsed[0]?.text).toBe('keep note');
      expect(parsed[0]?.savedAt).toBe('');

      const session = makeSessionArea();
      const appended = await appendSessionLiveNote(session, MEETING_LOWER, {
        elapsedSeconds: 10,
        stamp: '[00:10]',
        text: 'keep note',
        isBookmark: false,
        savedAt: badTs,
      });
      expect(appended[0]?.savedAt).toBe('');
    }
  });

  it('bounds formatSessionLiveNotesForCopy to at most the trailing LIVE_NOTES_SESSION_MAX valid entries', () => {
    const validTarget: LiveNoteSessionEntry[] = Array.from({ length: 50_000 }, (_, i) => ({
      elapsedSeconds: i,
      stamp: formatElapsedStamp(i),
      text: `note-${i}`,
      isBookmark: false,
      savedAt: VALID_SAVED_AT,
    }));
    let validIndexReads = 0;
    const validProxy = new Proxy(validTarget, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) validIndexReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });

    const copied = formatSessionLiveNotesForCopy(validProxy);
    const lines = copied.split('\n');
    expect(lines).toHaveLength(LIVE_NOTES_SESSION_MAX);
    expect(lines[0]).toContain(`note-${50_000 - LIVE_NOTES_SESSION_MAX}`);
    expect(lines.at(-1)).toContain('note-49999');
    expect(validIndexReads).toBe(LIVE_NOTES_SESSION_MAX);

    // Oversized invalid array stops after bounded scan window.
    const invalidTarget = Array.from({ length: 50_000 }, () => null as unknown as LiveNoteSessionEntry);
    let invalidIndexReads = 0;
    const invalidProxy = new Proxy(invalidTarget, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) invalidIndexReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    expect(formatSessionLiveNotesForCopy(invalidProxy)).toBe('');
    expect(invalidIndexReads).toBeLessThanOrEqual(LIVE_NOTES_SESSION_MAX * 5);
  });
});
