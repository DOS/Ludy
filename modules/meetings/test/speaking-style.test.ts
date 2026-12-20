// SPDX-License-Identifier: AGPL-3.0-only
// How each speaker spoke (#4919): the counting, in code, from transcript lines. Vietnamese diacritics and case, word boundaries, the fixed filler list in mixed Vietnamese and English text,
// the pace, the stretch without a pause, and a zero-length line.
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
  type Transaction,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database } from '@ludy/db';
import { zSpeakerStyle } from '@ludy/kernel-contract';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import {
  FILLERS,
  PACE_MIN_SECONDS,
  SPEAKING_STYLE_SEGMENTS_MAX,
  clockNow,
  fillersIn,
  normalizeSpeakerLabel,
  speakingStyle,
  speakingStyleGet,
  wordsOf,
  type StyleLine,
} from '../src/speaking-style.ts';

const line = (speakerLabel: string, startSeconds: number, endSeconds: number, text: string): StyleLine => ({ speakerLabel, startSeconds, endSeconds, text });
const style = (lines: StyleLine[], speaker: string) => speakingStyle(lines).find((s) => s.speaker === speaker);

describe('words', () => {
  it('splits on anything that is not a letter, a mark or a digit, keeps diacritics and folds case', () => {
    expect(wordsOf('Chốt báo giá, 1.250.000 đồng!')).toEqual(['chốt', 'báo', 'giá', '1', '250', '000', 'đồng']);
    expect(wordsOf('ĐƯỢC rồi')).toEqual(['được', 'rồi']);
    expect(wordsOf("We don't know")).toEqual(['we', "don't", 'know']);
    expect(wordsOf('   ')).toEqual([]);
  });

  it('composes a decomposed letter, so a text typed either way matches', () => {
    const decomposed = 'à'; // "à" as a and a combining grave accent
    expect(wordsOf(decomposed)).toEqual(['à']);
    expect(wordsOf(decomposed)[0]).toBe('à');
  });
});

describe('filler words', () => {
  it('matches the list with Vietnamese diacritics and any case', () => {
    expect([...fillersIn(wordsOf('Ờ... ừm, À, ờm'))]).toEqual([
      ['ờ', 1],
      ['ừm', 1],
      ['à', 1],
      ['ờm', 1],
    ]);
    // A text typed with combining marks is the same word.
    expect(fillersIn(wordsOf('à ờ')).size).toBe(2);
  });

  it('keeps the diacritics: a letter without them, or with another one, is not a filler', () => {
    expect(fillersIn(wordsOf('a o u ạ ả ừ ơ')).size).toBe(0);
  });

  it('matches whole words only: "à" or "ờ" inside a word does not count', () => {
    expect(fillersIn(wordsOf('Bà ấy là giám đốc, còn bờ sông thì xa')).size).toBe(0);
    expect(fillersIn(wordsOf('um-hum, umbrella, uhh, thing')).get('um')).toBe(1);
    expect(fillersIn(wordsOf('chào anh à.')).get('à')).toBe(1);
  });

  it('finds phrases and single words in mixed Vietnamese and English text, each word used once', () => {
    const found = fillersIn(wordsOf('Kiểu như là, you know, thì là um we should uh kiểu như ship it, ờ, you know'));
    expect([...found].sort()).toEqual([
      ['kiểu như', 2],
      ['thì là', 1],
      ['um', 1],
      ['uh', 1],
      ['you know', 2],
      ['ờ', 1],
    ].sort());
    // A phrase is not split into its words: "you know" is not also counted for "you" or "know", and "thì là" does not count "là" by itself.
    expect(found.has('know')).toBe(false);
    expect(found.has('là')).toBe(false);
  });

  it('has a fixed list in code', () => {
    expect(FILLERS).toContain('kiểu như');
    expect(FILLERS).toContain('you know');
    expect(new Set(FILLERS).size).toBe(FILLERS.length);
  });
});

describe('speakingStyle', () => {
  it('gives each speaker their words, talk time, pace, fillers and longest stretch, most talk first', () => {
    // Lan: 20 s of talk, 40 words (two lines of 20 words), with an "ờ" and a "kiểu như". Hùng: 5 s.
    const twenty = (extra: string) => `${extra} ${Array.from({ length: 18 }, () => 'lời').join(' ')}`;
    const lines = [line('Lan', 0, 10, twenty('Ờ kiểu')), line('Hùng', 10, 15, 'Đồng ý với chị Lan'), line('Lan', 15, 25, twenty('như ừm'))];
    const result = speakingStyle(lines);
    expect(result.map((s) => s.speaker)).toEqual(['Lan', 'Hùng']);
    const lan = result[0];
    expect(lan).toMatchObject({ speaker: 'Lan', seconds: 20, words: 40 });
    // 40 words in 20 seconds: 120 words a minute.
    expect(lan?.wordsPerMinute).toBe(120);
    // "ờ", "ừm" and "kiểu như" (the phrase is split across the two lines, so it is not found): two single fillers of 40 words.
    expect(lan?.fillerWords).toBe(2);
    expect(lan?.fillerShare).toBeCloseTo(2 / 40, 6);
    expect(lan?.fillerTop).toEqual([
      { word: 'ờ', count: 1 },
      { word: 'ừm', count: 1 },
    ]);
    // Hùng talked 5 seconds: too little for a pace.
    expect(result[1]).toMatchObject({ speaker: 'Hùng', seconds: 5, words: 5, wordsPerMinute: null, fillerWords: 0, fillerShare: 0, fillerTop: [] });
  });

  it('ranks the three most used fillers, a tie by name, and counts a phrase as its words in the share', () => {
    const text = 'um um um uh uh ờ ờ ờ ờ à kiểu như kiểu như hôm nay họp';
    const lan = style([line('Lan', 0, 30, text)], 'Lan');
    expect(lan?.fillerTop).toEqual([
      { word: 'ờ', count: 4 },
      { word: 'um', count: 3 },
      { word: 'kiểu như', count: 2 },
    ]);
    // 3 + 2 + 4 + 1 single fillers and two two-word phrases = 14 filler words of 17.
    expect(lan?.words).toBe(17);
    expect(lan?.fillerWords).toBe(14);
  });

  it('measures the longest stretch without a pause: a gap of two seconds or more, or another speaker, ends it', () => {
    const lines = [
      line('Lan', 0, 5, 'một'),
      line('Lan', 6, 12, 'hai'), // 1 s after the first: same stretch, 0 to 12
      line('Lan', 20, 24, 'ba'), // 8 s gap: a new stretch of 4
      line('Hùng', 24, 26, 'bốn'),
      line('Lan', 26, 40, 'năm'), // another speaker in between: a new stretch of 14
    ];
    expect(style(lines, 'Lan')?.longestStretchSeconds).toBe(14);
    expect(style(lines, 'Hùng')?.longestStretchSeconds).toBe(2);
    // Exactly two seconds of pause is a pause.
    expect(style([line('Lan', 0, 5, 'a b'), line('Lan', 7, 9, 'c')], 'Lan')?.longestStretchSeconds).toBe(5);
    expect(style([line('Lan', 0, 5, 'a b'), line('Lan', 6.5, 9, 'c')], 'Lan')?.longestStretchSeconds).toBe(9);
  });

  it('finds a filler phrase inside one line only: the end of one line and the start of the next are not a phrase', () => {
    const lan = style([line('Lan', 0, 5, 'chúng ta làm kiểu'), line('Lan', 20, 25, 'như thế này, ờ')], 'Lan');
    expect(lan?.fillerWords).toBe(1);
    expect(lan?.fillerTop).toEqual([{ word: 'ờ', count: 1 }]);
    expect(lan?.words).toBe(8);
  });

  it('counts overlapping lines of one speaker once in the talk time', () => {
    const lan = style([line('Lan', 0, 10, 'một hai'), line('Lan', 5, 15, 'ba bốn')], 'Lan');
    expect(lan?.seconds).toBe(15);
    expect(lan?.words).toBe(4);
  });

  it('counts nothing for a zero-length line, a line with no text or a line with no valid times', () => {
    expect(speakingStyle([line('Lan', 5, 5, 'ờ ừm um'), line('Lan', 6, 3, 'ờ'), line('Hùng', 0, 4, '   '), line('Hùng', Number.NaN, 4, 'ờ')])).toEqual([]);
    const lan = style([line('Lan', 0, 12, 'một hai ba'), line('Lan', 12, 12, 'ờ ờ ờ')], 'Lan');
    expect(lan).toMatchObject({ seconds: 12, words: 3, fillerWords: 0 });
  });

  it('gives a pace only from the least talk time, and none for an empty transcript', () => {
    expect(style([line('Lan', 0, PACE_MIN_SECONDS - 0.5, 'một hai ba bốn')], 'Lan')?.wordsPerMinute).toBeNull();
    expect(style([line('Lan', 0, PACE_MIN_SECONDS, 'một hai ba bốn năm')], 'Lan')?.wordsPerMinute).toBe(30);
    expect(speakingStyle([])).toEqual([]);
  });

  it('counts two labels that are the same text as one speaker, and puts the larger talker first, a tie by name', () => {
    const result = speakingStyle([line('Mai', 0, 5, 'a'), line('An', 5, 10, 'b'), line('Mai', 10, 12, 'c')]);
    expect(result.map((s) => [s.speaker, s.seconds])).toEqual([['Mai', 7], ['An', 5]]);
    expect(speakingStyle([line('B', 0, 5, 'a'), line('A', 5, 10, 'b')]).map((s) => s.speaker)).toEqual(['A', 'B']);
  });

  it('never puts a line of text in the answer', () => {
    const secret = 'khach.hang@example.com đã nói số tài khoản bí mật';
    const all = JSON.stringify(speakingStyle([line('Lan', 0, 30, `${secret} ờ ừm`)]));
    expect(all).not.toContain('khach.hang');
    expect(all).not.toContain('bí mật');
  });

  it('strips zero-width and bidi format characters in wordsOf so Vietnamese fillers stay intact', () => {
    expect(wordsOf('ừ\u200Bm ờ\u202Em kiểu\u2060 như\uFEFF a\u200B\u0300')).toEqual(['ừm', 'ờm', 'kiểu', 'như', 'à']);
    const found = fillersIn(wordsOf('ừ\u200Bm, \u2066kiểu\u200C như\u2069, \u061Cờ\u200Fm'));
    expect([...found].sort()).toEqual(
      [
        ['kiểu như', 1],
        ['ờm', 1],
        ['ừm', 1],
      ].sort(),
    );
    // Lone surrogates are converted via toWellFormed without breaking tokenization.
    expect(wordsOf('chào\uD800bạn ừm')).toEqual(['chào', 'bạn', 'ừm']);
  });

  it('normalizes speaker labels (NFD/NFC, bidi/control/zero-width, whitespace, and 200 UTF-16 clamp)', () => {
    const nfd = 'Nguy\u0065\u0302\u0303n Ha\u0300';
    const nfc = 'Nguyễn Hà';
    expect(normalizeSpeakerLabel(nfd)).toBe(nfc);
    expect(normalizeSpeakerLabel(`  \u202E${nfd}\u200B\u0000\uFEFF  `)).toBe(nfc);
    expect(normalizeSpeakerLabel('Chị\tLan\n  (Kế toán)')).toBe('Chị Lan (Kế toán)');
    expect(normalizeSpeakerLabel('\u200B\u202E   ')).toBe('');
    // Clamping respects UTF-16 budget (200) without splitting a surrogate pair or leaving trailing space.
    const withAstral = `${'a'.repeat(199)}😀`;
    const clampedAstral = normalizeSpeakerLabel(withAstral);
    expect(clampedAstral.length).toBe(199);
    expect(clampedAstral).toBe('a'.repeat(199));
    expect(clampedAstral.isWellFormed()).toBe(true);
    const withSpaceBoundary = `${'a'.repeat(199)} b`;
    expect(normalizeSpeakerLabel(withSpaceBoundary)).toBe('a'.repeat(199));
  });

  it('merges NFD/NFC and bidi-padded Vietnamese speaker labels into one speaker and one stretch run', () => {
    const nfd = 'Nguy\u0065\u0302\u0303n Ha\u0300';
    const nfcPadded = '  \u202ENguyễn  Hà\u200B ';
    const result = speakingStyle([
      line(nfd, 0, 5, 'một hai ừ\u200Bm'),
      line(nfcPadded, 6, 12, 'ba bốn năm sáu'),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      speaker: 'Nguyễn Hà',
      seconds: 11,
      words: 7,
      fillerWords: 1,
      longestStretchSeconds: 12,
    });
    expect(result[0]?.fillerTop).toEqual([{ word: 'ừm', count: 1 }]);
  });

  it('rejects negative, NaN, Infinity, and invisible-only lines', () => {
    const hostile = [
      line('Lan', -10, 5, 'âm đầu'),
      line('Lan', -5, -1, 'âm cả hai'),
      line('Lan', Number.NaN, 10, 'nan'),
      line('Lan', 0, Number.POSITIVE_INFINITY, 'inf'),
      line('Lan', Number.NEGATIVE_INFINITY, 10, 'neg inf'),
      line('Lan', 0, 10, '\u200B\u202E\uFEFF'),
    ];
    expect(speakingStyle(hostile)).toEqual([]);
    const mixed = [...hostile, line('Lan', 2, 14, 'một hai ba bốn năm sáu')];
    const lan = style(mixed, 'Lan');
    expect(lan).toMatchObject({ seconds: 12, words: 6, wordsPerMinute: 30, longestStretchSeconds: 12 });
  });

  it('breaks equal startSeconds ties deterministically by endSeconds', () => {
    const orderA = [
      line('Lan', 0, 10, 'dài'),
      line('Hùng', 0, 4, 'ngắn'),
      line('Lan', 11, 15, 'tiếp'),
    ];
    const orderB = [
      line('Hùng', 0, 4, 'ngắn'),
      line('Lan', 0, 10, 'dài'),
      line('Lan', 11, 15, 'tiếp'),
    ];
    const resA = speakingStyle(orderA);
    const resB = speakingStyle(orderB);
    expect(resA).toEqual(resB);
    expect(resA.find((s) => s.speaker === 'Lan')?.longestStretchSeconds).toBe(15);
    expect(resA.find((s) => s.speaker === 'Hùng')?.longestStretchSeconds).toBe(4);
  });

  it('guards extreme finite spans and clamps fillerShare within [0, 1]', () => {
    const huge = speakingStyle([line('Lan', 0, 1e308, 'ờ ừm kiểu như')]);
    expect(huge).toHaveLength(1);
    const parsed = zSpeakerStyle.parse(huge[0]);
    expect(Number.isFinite(parsed.seconds)).toBe(true);
    expect(Number.isFinite(parsed.longestStretchSeconds)).toBe(true);
    expect(parsed.wordsPerMinute).toBe(0);
    expect(parsed.fillerShare).toBe(1);

    // Visible punctuation-only line has 0 words and fillerShare 0.
    const punct = speakingStyle([line('An', 0, 12, '...')]);
    expect(punct[0]).toMatchObject({ words: 0, fillerWords: 0, fillerShare: 0, wordsPerMinute: 0 });
  });
});

describe('meetings.speaking_style.get query hardening', () => {
  const ORG_ID = '00000000-0000-7000-8000-000000000001';
  const MEETING_ID = '00000000-0000-7000-8000-000000000101';
  const USER_ID = '00000000-0000-7000-8000-000000000201';

  interface MockSegmentRow {
    id: string;
    start_text: string;
    end_text: string;
    speaker_label: string;
    text: string;
    stage: 'draft' | 'published';
  }

  function createHarness(
    initial: { meeting: { id: string; text_day: string | null } | null; segments: MockSegmentRow[] },
    opts: { actorType?: 'user' | 'system'; now?: Date | undefined; onAfterDraftProbe?: () => void } = {},
  ) {
    const queries: CompiledQuery[] = [];
    const segments = initial.segments.slice();
    const conn: DatabaseConnection = {
      executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
        queries.push(compiled);
        const lower = compiled.sql.toLowerCase();
        if (lower.includes('from "ludy_meetings"."meeting"')) {
          return { rows: (initial.meeting ? [initial.meeting] : []) as R[] };
        }
        if (lower.includes('from "ludy_meetings"."transcript_segment"')) {
          let rows = segments.slice();
          const stageMatch = lower.match(/"stage"\s*=\s*\$(\d+)/);
          let matchedStage: unknown;
          if (stageMatch?.[1]) {
            matchedStage = compiled.parameters[Number(stageMatch[1]) - 1];
            rows = rows.filter((r) => r.stage === matchedStage);
          }
          const limitMatch = lower.match(/\blimit\s+\$(\d+)/);
          let matchedLimit: unknown;
          if (limitMatch?.[1]) {
            matchedLimit = compiled.parameters[Number(limitMatch[1]) - 1];
            if (typeof matchedLimit === 'number') rows = rows.slice(0, matchedLimit);
          }
          if (matchedStage === 'draft' && matchedLimit === 1 && rows.length > 0 && opts.onAfterDraftProbe) {
            opts.onAfterDraftProbe();
          }
          return { rows: rows as R[] };
        }
        return { rows: [] as R[] };
      },
      streamQuery: (() => {
        throw new Error('streamQuery not implemented');
      }) as DatabaseConnection['streamQuery'],
    };

    const baseDriver = new DummyDriver();
    const driver: Driver = {
      ...baseDriver,
      init: async () => undefined,
      acquireConnection: async () => conn,
      beginTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      releaseConnection: async () => undefined,
      destroy: async () => undefined,
    };

    const db = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createIntrospector: (k) => new PostgresIntrospector(k),
        createQueryCompiler: () => new PostgresQueryCompiler(),
        createDriver: () => driver,
      },
    });

    const actor =
      opts.actorType === 'system'
        ? { type: 'system' as const }
        : { type: 'user' as const, userId: USER_ID, aal: 'aal1' as const };

    const baseCtx: Record<string, unknown> = {
      orgId: ORG_ID,
      actor,
      trx: db as unknown as Transaction<Database>,
    };
    if ('now' in opts) baseCtx.now = opts.now;
    else baseCtx.now = new Date('2026-12-20T04:00:00.000Z');

    return {
      queries,
      segments,
      trx: db as unknown as Transaction<Database>,
      queryCtx: baseCtx as unknown as QueryContext,
    };
  }

  it('clockNow honors valid ctx.now and falls back for undefined, invalid, or out-of-range dates', () => {
    const fixed = new Date('2026-12-20T04:00:00.000Z');
    const h = createHarness({ meeting: null, segments: [] }, { now: fixed });
    expect(clockNow({ trx: h.trx, orgId: ORG_ID, now: fixed })).toBe(fixed);

    const before = Date.now();
    const fromUndefined = clockNow({ trx: h.trx, orgId: ORG_ID, now: undefined });
    const fromInvalid = clockNow({ trx: h.trx, orgId: ORG_ID, now: new Date('invalid') });
    const fromOverflow = clockNow({ trx: h.trx, orgId: ORG_ID, now: new Date('9999-12-31T17:00:00.000Z') });
    const after = Date.now();
    for (const d of [fromUndefined, fromInvalid, fromOverflow]) {
      expect(d.getTime()).toBeGreaterThanOrEqual(before);
      expect(d.getTime()).toBeLessThanOrEqual(after);
    }
  });

  it('honors ctx.now at the Vietnam midnight retention boundary without FOR SHARE locks', async () => {
    const meeting = { id: MEETING_ID, text_day: '2026-12-25' };
    const segments: MockSegmentRow[] = [
      { id: '00000000-0000-7000-8000-000000001001', start_text: '0', end_text: '12', speaker_label: 'Hà', text: 'một hai ba', stage: 'published' },
    ];

    // 1 ms before 2026-12-25 00:00:00+07:00 (still 2026-12-24 in Vietnam): allowed.
    const beforeMidnight = createHarness({ meeting, segments }, { now: new Date('2026-12-24T16:59:59.999Z') });
    const ok = await speakingStyleGet.handler(beforeMidnight.queryCtx, { meetingId: MEETING_ID });
    expect(ok.stage).toBe('published');
    expect(ok.speakers).toHaveLength(1);
    for (const q of beforeMidnight.queries) {
      expect(q.sql.toLowerCase()).not.toContain('for share');
      expect(q.sql.toLowerCase()).not.toContain('for update');
    }

    // Exactly 2026-12-25 00:00:00+07:00: expired -> 404 MEETING_NOT_FOUND.
    const atMidnight = createHarness({ meeting, segments }, { now: new Date('2026-12-24T17:00:00.000Z') });
    await expect(speakingStyleGet.handler(atMidnight.queryCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
  });

  it('probes readingStage then executes a single-stage bounded query ordered by numeric table columns', async () => {
    const segments: MockSegmentRow[] = [
      { id: '00000000-0000-7000-8000-000000001001', start_text: '0', end_text: '10', speaker_label: 'Hà', text: 'published text', stage: 'published' },
      { id: '00000000-0000-7000-8000-000000001002', start_text: '0', end_text: '12', speaker_label: 'Hà', text: 'ờ ừm draft text', stage: 'draft' },
    ];
    const h = createHarness({ meeting: { id: MEETING_ID, text_day: '2027-01-01' }, segments });
    const res = await speakingStyleGet.handler(h.queryCtx, { meetingId: MEETING_ID });
    expect(res.stage).toBe('draft');
    expect(res.speakers[0]).toMatchObject({ speaker: 'Hà', seconds: 12, words: 4, fillerWords: 2 });

    expect(h.queries).toHaveLength(3);
    const probe = h.queries[1]!;
    expect(probe.sql.toLowerCase()).toContain('"stage" = $');
    expect(probe.parameters).toContain('draft');
    expect(probe.parameters).toContain(1);

    const read = h.queries[2]!;
    const readSql = read.sql.toLowerCase();
    expect(readSql).toContain('"s"."org_id" = $');
    expect(readSql).toContain('"s"."meeting_id" = $');
    expect(readSql).toContain('"s"."stage" = $');
    expect(readSql).toContain('as "start_text"');
    expect(readSql).toContain('as "end_text"');
    expect(readSql).toContain('order by "s"."start_seconds", "s"."end_seconds", "s"."id"');
    expect(readSql).toContain('limit $');
    expect(read.parameters).toContain('draft');
    expect(read.parameters).toContain(SPEAKING_STYLE_SEGMENTS_MAX);
  });

  it('falls back once to published if a concurrent publish removes the draft after readingStage', async () => {
    const segments: MockSegmentRow[] = [
      { id: '00000000-0000-7000-8000-000000001001', start_text: '0', end_text: '12', speaker_label: 'Hà', text: 'một hai ba bốn', stage: 'draft' },
    ];
    let harnessRef: { segments: MockSegmentRow[] } | null = null;
    const h = createHarness(
      { meeting: { id: MEETING_ID, text_day: '2027-01-01' }, segments },
      {
        onAfterDraftProbe: () => {
          // Simulate transcript_publish promoting draft rows to published before the segment read runs.
          if (harnessRef) {
            for (const row of harnessRef.segments) row.stage = 'published';
          }
        },
      },
    );
    harnessRef = h;
    const res = await speakingStyleGet.handler(h.queryCtx, { meetingId: MEETING_ID });
    expect(res.stage).toBe('published');
    expect(res.speakers).toHaveLength(1);
    expect(res.speakers[0]).toMatchObject({ speaker: 'Hà', seconds: 12, words: 4 });
    expect(h.queries).toHaveLength(4);
    expect(h.queries[2]!.parameters).toContain('draft');
    expect(h.queries[3]!.parameters).toContain('published');
  });

  it('rejects non-user actors with 403 FORBIDDEN', async () => {
    const h = createHarness({ meeting: { id: MEETING_ID, text_day: '2027-01-01' }, segments: [] }, { actorType: 'system' });
    await expect(speakingStyleGet.handler(h.queryCtx, { meetingId: MEETING_ID })).rejects.toBeInstanceOf(DomainError);
    await expect(speakingStyleGet.handler(h.queryCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(h.queries).toHaveLength(0);
  });
});
