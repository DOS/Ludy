// SPDX-License-Identifier: AGPL-3.0-only
// What code finds wrong with the reviewed text of a second-language version against the published original it sits beside (#4777): a figure the original does not hold, or a link, address or
// phone number it does not hold. Separators of figures (1.500.000 and 1,500,000) and leading zeros are not a different figure.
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
import { zMinutesVersionSegment } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  MINUTES_VERSIONS_READ_LIMIT,
  clockNow,
  formatPublishedAt,
  hasLoneSurrogate,
  minutesVersionGet,
  minutesVersionPublish,
  minutesVersionUnpublish,
  normalizeStoredSegments,
  segmentTextHygieneProblem,
  stripInvisibleForGuard,
  versionIncomplete,
  versionTextProblem,
} from '../src/minutes-version.ts';
import { translationHash } from '../src/translate-run.ts';

describe('versionTextProblem', () => {
  it('accepts the same figures written the other way and plain words', () => {
    expect(versionTextProblem('Chốt báo giá 1.250.000 cho khách A.', 'Quote of 1,250,000 agreed for customer A.')).toBeNull();
    expect(versionTextProblem('Họp lúc 09:30 ngày 5/12', 'Meeting at 9:30 on 5/12')).toBeNull();
    expect(versionTextProblem('Giữ giá cũ', 'Keep the old price')).toBeNull();
  });

  it('refuses a figure the original does not hold', () => {
    expect(versionTextProblem('Chốt báo giá 1.250.000', 'Quote of 1,350,000')).toBe('INVENTED_NUMBER');
    expect(versionTextProblem('Giữ giá cũ', 'Keep the old price of 500')).toBe('INVENTED_NUMBER');
  });

  it('refuses a link, an address or a phone number the original does not hold, and allows one the original has', () => {
    expect(versionTextProblem('Gửi báo giá', 'Send the quote to a@evil.example')).toBe('CONTACT_ADDED');
    expect(versionTextProblem('Gửi báo giá', 'See https://evil.example')).toBe('CONTACT_ADDED');
    expect(versionTextProblem('Gửi báo giá', 'Call 0212 345 678')).toBe('INVENTED_NUMBER');
    expect(versionTextProblem('Gọi 0212 345 678', 'Call 0212 345 678')).toBeNull();
    expect(versionTextProblem('Gửi tới a@b.example', 'Send to a@b.example')).toBeNull();
    // An original with a phone-like amount (1.250.000) does not let an address or a link through.
    expect(versionTextProblem('Chốt báo giá 1.250.000', 'Quote of 1,250,000. Write to a@evil.example')).toBe('CONTACT_ADDED');
    expect(versionTextProblem('Chốt báo giá 1.250.000', 'Quote of 1,250,000. See https://evil.example')).toBe('CONTACT_ADDED');
    expect(versionTextProblem('Chốt báo giá 1.250.000', 'Quote of 1,250,000')).toBeNull();
  });

  it('allows only the very address, link and number the original writes: another one of a kind the original holds is refused (the erasure finds a person in the original, never in a version)', () => {
    const original = 'Gửi tới alice@example.com, xem https://example.com/bao-gia hoặc gọi 0212 345 678';
    // The same ones, in any case and with other punctuation or spacing, are the original's own.
    expect(versionTextProblem(original, 'Send to (Alice@Example.com), see https://example.com/bao-gia, or call 0212-345-678.')).toBeNull();
    // Another address, link or number of a kind the original already holds is refused.
    expect(versionTextProblem(original, 'Send to bob@example.org')).toBe('CONTACT_ADDED');
    expect(versionTextProblem(original, 'See https://example.org/bao-gia')).toBe('CONTACT_ADDED');
    expect(versionTextProblem(original, 'Call 0212 987 654')).toBe('INVENTED_NUMBER');
    // A number built from digit runs the original writes apart is not the original's number.
    expect(versionTextProblem('Mã 0212 và 345 và 678, gọi 0212 345 678', 'Call 0212 678 345')).toBe('CONTACT_ADDED');
    // A figure written with other separators is the same figure.
    expect(versionTextProblem('Chốt báo giá 1.250.000', 'Quote of 1 250 000')).toBeNull();
  });

  it('keeps a figure in the statement it was written in: swapped figures between two statements are each refused (the check is per segment, against that segment\'s own original)', () => {
    expect(versionTextProblem('Chốt báo giá 1.250.000', 'Quote of 1,300,000')).toBe('INVENTED_NUMBER');
    expect(versionTextProblem('Giữ giá cũ 1.300.000', 'Keep the old price of 1,250,000')).toBe('INVENTED_NUMBER');
  });
});

describe('versionTextProblem: what the database pattern could find in a version, it finds in the original (ludy_kernel.text_mention_pattern)', () => {
  it('refuses a number that the database would find only in the version, whatever the separators', () => {
    expect(versionTextProblem('Mã 028, 382 và 9123', 'Call (028) 382-9123')).toBe('CONTACT_ADDED');
    expect(versionTextProblem('Mã 0912, 345 và 678', 'Call 0912 345 678')).toBe('CONTACT_ADDED');
    expect(versionTextProblem('Mã 0912, 345 và 678', 'Call 0912\r\n345\r\n678')).toBe('CONTACT_ADDED');
    expect(versionTextProblem('Mã 0912, 345 và 678', 'Call 0912 345 678')).toBe('CONTACT_ADDED');
    expect(versionTextProblem('Mã 0912, 345 và 678', 'Call 0912 345 678')).toBe('CONTACT_ADDED');
  });

  it('counts a number from 8 digits (the shortest probe) and keeps its leading zeros', () => {
    expect(versionTextProblem('Số 1234567', 'Account 01234567')).toBe('INVENTED_NUMBER');
    expect(versionTextProblem('Số 1234, 5678', 'Account 1234 5678')).toBe('CONTACT_ADDED');
    expect(versionTextProblem('Số 01234567', 'Account 01234567')).toBeNull();
    // A short figure keeps the old rule: "05" and "5" are one figure.
    expect(versionTextProblem('Họp 05 lần', 'Met 5 times')).toBeNull();
  });

  it('refuses an address that the database would find only in the version: the characters around an address are part of it', () => {
    expect(versionTextProblem('Gửi tới alice@example.com', 'Send to _alice@example.com')).toBe('CONTACT_ADDED');
    expect(versionTextProblem('Gửi tới alice@example.com', "Send to o'alice@example.com")).toBe('CONTACT_ADDED');
    expect(versionTextProblem('Gửi tới alice@example.com', 'Send to alice@example.com-x')).toBe('CONTACT_ADDED');
    expect(versionTextProblem('Gửi tới alice@example.com', 'Send to +alice@example.com')).toBe('CONTACT_ADDED');
    expect(versionTextProblem('Gửi tới alice@example.com', 'Send to alice@example.com.')).toBeNull();
    expect(versionTextProblem('Gửi tới alice@example.com', 'Send to <alice@example.com>, please')).toBeNull();
    expect(versionTextProblem('Gửi tới alice@example', 'Send to alice@example')).toBeNull();
    expect(versionTextProblem('Gửi báo giá', 'Send to a@b')).toBe('CONTACT_ADDED');
  });

  it('folds full-width characters before it looks (NFKC)', () => {
    expect(versionTextProblem('Gửi báo giá', 'Send to bob＠victim．example')).toBe('CONTACT_ADDED');
    expect(versionTextProblem('Gửi báo giá', 'Call ０９１２３４５６７８')).toBe('INVENTED_NUMBER');
    expect(versionTextProblem('Gọi 0912345678', 'Call ０９１２３４５６７８')).toBeNull();
  });

  it('still allows the original\'s own numbers written the other way, a landline in brackets and a large amount', () => {
    expect(versionTextProblem('Quote of 1,250,000 agreed.', 'Chốt báo giá 1.250.000.')).toBeNull();
    expect(versionTextProblem('Giá 1,250,000,000 đồng', 'Price 1.250.000.000 dong')).toBeNull();
    expect(versionTextProblem('Gọi (028) 3829 1234', 'Call 028 3829 1234')).toBeNull();
    // Brackets around the area code of a number the original writes without them make a sub-number the pattern finds (3829-1234: a space after a bracket does not glue it to the digits before): refused, the recorder writes the number as the original does.
    expect(versionTextProblem('Gọi 028 3829 1234', 'Call (028) 3829-1234')).toBe('CONTACT_ADDED');
    // Another number is refused, and so is Vietnam's +84 in place of the leading 0 (a different run of digits: the recorder writes the number as the original does).
    expect(versionTextProblem('Gọi 0912 345 678', 'Call 0912 345 679')).toBe('INVENTED_NUMBER');
    expect(versionTextProblem('Gọi 0912 345 678', 'Call +84 912 345 678')).toBe('INVENTED_NUMBER');
  });

  it('finds a number inside a longer written one, where the pattern does (a tab, a line break, a bracket or two separators part two numbers)', () => {
    const original = 'Ref 09123456789. Items 912, 345, 678, 9.';
    expect(versionTextProblem(original, 'Ref 0912 345 678  9.')).toBe('CONTACT_ADDED');
    expect(versionTextProblem(original, 'Ref 0912 345 678\n9.')).toBe('CONTACT_ADDED');
    expect(versionTextProblem(original, 'Ref 0912 345 678\t9.')).toBe('CONTACT_ADDED');
    expect(versionTextProblem(original, 'Ref 09123456789.')).toBeNull();
  });

  it('reads the texts as stored too: what the database sees is not their NFKC fold', () => {
    // Full-width digits and letters, a compatibility letter or digit and a decomposed letter in the original are not what the pattern finds once a version writes them plain.
    expect(versionTextProblem('Mã \uff10\uff19\uff11\uff12\uff13\uff14\uff15\uff16\uff17\uff18', 'Mã 0912345678')).not.toBeNull();
    expect(versionTextProblem('Gửi \uff41lice@example.com', 'Gửi alice@example.com')).not.toBeNull();
    expect(versionTextProblem('aalice@example.com', '\u00aaalice@example.com')).not.toBeNull();
    expect(versionTextProblem('Mã 20912345678', 'Mã \u00b20912345678')).not.toBeNull();
    expect(versionTextProblem('nguye\u0302\u0303n@example.com', 'nguy\u1ec5n@example.com')).not.toBeNull();
    expect(versionTextProblem('\u0130@example.com', 'i\u0307@example.com')).not.toBeNull();
    // Written the same in both, they are the original's own.
    expect(versionTextProblem('Mã \uff10\uff19\uff11\uff12\uff13\uff14\uff15\uff16\uff17\uff18', 'Code \uff10\uff19\uff11\uff12\uff13\uff14\uff15\uff16\uff17\uff18')).toBeNull();
  });

  it('accepts digits the original writes with commas, in any of the forms the pattern reads, and not a list of numbers joined into one', () => {
    expect(versionTextProblem('Số 1,250,000,000', 'Số 1 250 000 000')).toBeNull();
    expect(versionTextProblem('Số 0912,345,678', 'Số (0912) 345 678')).toBeNull();
    // A comma and a space between two numbers of a list is not a separator inside one number.
    expect(versionTextProblem('Số 1234, 5678', 'Account 1234 5678')).toBe('CONTACT_ADDED');
  });

  it('refuses what is known to be too strict, and says so here: a date written in another order, a range with a hyphen, a figure the original has not', () => {
    expect(versionTextProblem('Ngày 25-11-2026', 'On 2026-11-25')).toBe('CONTACT_ADDED');
    expect(versionTextProblem('1.250.000\u20132.500.000', '1.250.000 - 2.500.000')).toBe('CONTACT_ADDED');
    expect(versionTextProblem('Quý III', 'Q3')).toBe('INVENTED_NUMBER');
  });

  it('is linear: a long run of punctuation or digits is checked at once', () => {
    const noise = '!'.repeat(150_000);
    const started = Date.now();
    expect(versionTextProblem(`Gửi ${noise}`, `Send ${noise}`)).toBeNull();
    expect(versionTextProblem('Gửi', `Send (${noise}.`)).toBeNull();
    expect(versionTextProblem('Gửi', `Send ${'1 '.repeat(50_000)}`)).toBe('INVENTED_NUMBER');
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('zMinutesVersionSegment', () => {
  it('keeps the breaks of a summary and refuses a hidden character', () => {
    expect(zMinutesVersionSegment.safeParse({ key: 'summary', text: 'Line one.\r\nLine two.\n\tIndented.' }).success).toBe(true);
    expect(zMinutesVersionSegment.safeParse({ key: 'summary', text: 'Quote agreed\u202e.' }).success).toBe(false);
    expect(zMinutesVersionSegment.safeParse({ key: 'summary', text: 'Quote\u200b agreed.' }).success).toBe(false);
    expect(zMinutesVersionSegment.safeParse({ key: 'summary', text: 'Bell\u0007.' }).success).toBe(false);
    expect(zMinutesVersionSegment.safeParse({ key: 'summary', text: '   ' }).success).toBe(false);
  });
});

describe('stripInvisibleForGuard and invisible evasion hardening (#10638)', () => {
  it('strips all targeted zero-width, invisible, bidi, format, and Unicode tag characters', () => {
    const obfuscated =
      'a\u00adb\u034fc\u061cd\u200be\u200cf\u200dg\u200eh\u200fi\u202aj\u202ek\u2060l\u2066m\u206fn\ufeffo\u{e0001}\u{e0041}\u{e007f}p';
    expect(stripInvisibleForGuard(obfuscated)).toBe('abcdefghijklmnop');
  });

  it('rejects zero-width, soft-hyphen, CGJ, ALM, bidi, BOM, and tag-obfuscated links and emails', () => {
    const markers = [
      '\u00ad',
      '\u034f',
      '\u061c',
      '\u200b',
      '\u200c',
      '\u200d',
      '\u200e',
      '\u200f',
      '\u202a',
      '\u202e',
      '\u2060',
      '\u2066',
      '\u206f',
      '\ufeff',
      '\u{e0041}',
    ];
    for (const mark of markers) {
      expect(versionTextProblem('Gửi báo giá', `See ht${mark}tps://evil.example`), mark).toBe('CONTACT_ADDED');
      expect(versionTextProblem('Gửi báo giá', `See https:${mark}//evil.example`), mark).toBe('CONTACT_ADDED');
      expect(versionTextProblem('Gửi báo giá', `Visit w${mark}ww.evil.example`), mark).toBe('CONTACT_ADDED');
      expect(versionTextProblem('Gửi báo giá', `Write to a${mark}@evil.example`), mark).toBe('CONTACT_ADDED');
    }
    // Combined full-width NFKC + zero-width obfuscation.
    expect(versionTextProblem('Gửi báo giá', 'See \uff48\uff54\u200b\uff54\uff50\uff53://evil.example')).toBe('CONTACT_ADDED');
  });

  it('rejects invisible-obfuscated 8-20 digit phone/ID numbers built from separate original digit runs', () => {
    const original = 'Mã 0912, 345 và 678';
    expect(versionTextProblem(original, 'Call 0912\u200b345\u200b678')).toBe('INVENTED_NUMBER');
    expect(versionTextProblem(original, 'Call 0912\u00ad345\u00ad678')).toBe('INVENTED_NUMBER');
    expect(versionTextProblem(original, 'Call 0912\u034f345\u034f678')).toBe('INVENTED_NUMBER');
    expect(versionTextProblem(original, 'Call 0912\u202e345\u202c678')).toBe('INVENTED_NUMBER');
    expect(versionTextProblem(original, 'Call 0912\u2060345\u2060678')).toBe('INVENTED_NUMBER');
    // Single U+FEFF is already in SEPARATORS (caught in pass 1 as CONTACT_ADDED); 4+ U+FEFF exceeds the 3-separator gap and is caught by pass 3.
    expect(versionTextProblem(original, 'Call 0912\ufeff345\ufeff678')).toBe('CONTACT_ADDED');
    expect(versionTextProblem(original, 'Call 0912\ufeff\ufeff\ufeff\ufeff345\ufeff\ufeff\ufeff\ufeff678')).toBe('INVENTED_NUMBER');
    expect(versionTextProblem(original, 'Call 0912\u{e0041}345\u{e0042}678')).toBe('INVENTED_NUMBER');
    // Spaced runs split by zero-width marks are joined after stripping and caught as CONTACT_ADDED.
    expect(versionTextProblem(original, 'Call 0912\u200b 345\u200b 678')).toBe('CONTACT_ADDED');
    // Full-width + zero-width phone number.
    expect(versionTextProblem(original, 'Call \uff10\uff19\uff11\uff12\u200b\uff13\uff14\uff15\u200b\uff16\uff17\uff18')).toBe('INVENTED_NUMBER');
  });
});

describe('versionIncomplete empty-missing guard (#10638)', () => {
  it('never formats an empty "(first: )" placeholder when missing is empty or blank', () => {
    const empty = versionIncomplete([], 422);
    expect(empty).toBeInstanceOf(DomainError);
    expect(empty).toMatchObject({ code: 'MINUTES_VERSION_INCOMPLETE', status: 422 });
    expect(empty.message).not.toContain('(first: )');
    expect(empty.message).not.toContain('0 parts');

    const blankFirst = versionIncomplete([''], 409);
    expect(blankFirst).toMatchObject({ code: 'MINUTES_VERSION_INCOMPLETE', status: 409 });
    expect(blankFirst.message).not.toContain('(first: )');
  });
});

describe('segmentTextHygieneProblem and helpers (#10638)', () => {
  it('detects lone UTF-16 surrogates while allowing valid astral surrogate pairs', () => {
    expect(hasLoneSurrogate('Normal text 👍 𠀀')).toBe(false);
    expect(hasLoneSurrogate('Bad high \ud800 end')).toBe(true);
    expect(hasLoneSurrogate('Trailing high \ud83d')).toBe(true);
    expect(hasLoneSurrogate('Bad low \udc00 end')).toBe(true);
    expect(hasLoneSurrogate('Reversed \udc00\ud800')).toBe(true);

    expect(segmentTextHygieneProblem('Line one.\r\nLine two.\n\tIndented 👍')).toBeNull();
    expect(segmentTextHygieneProblem('Lone \ud800 surrogate')).toBe('LONE_SURROGATE');
    expect(segmentTextHygieneProblem('Lone \udc4d surrogate')).toBe('LONE_SURROGATE');
    expect(segmentTextHygieneProblem('Nul\u0000byte')).toBe('DISALLOWED_CONTROL');
    expect(segmentTextHygieneProblem('Bell\u0007control')).toBe('DISALLOWED_CONTROL');
    expect(segmentTextHygieneProblem('C1\u0085control')).toBe('DISALLOWED_CONTROL');
    expect(segmentTextHygieneProblem('Bidi\u202eoverride')).toBe('DISALLOWED_CONTROL');
    expect(segmentTextHygieneProblem('Zero\u200bwidth')).toBe('DISALLOWED_CONTROL');
    expect(segmentTextHygieneProblem('Tag\u{e0041}char')).toBe('DISALLOWED_CONTROL');
  });

  it('clockNow honors finite valid ctx.now and falls back on absent or invalid dates', () => {
    const fixed = new Date('2026-12-20T08:00:00.000Z');
    const stubTrx = {} as Transaction<Database>;
    expect(clockNow({ trx: stubTrx, orgId: 'org', now: fixed }).toISOString()).toBe('2026-12-20T08:00:00.000Z');
    expect(clockNow({ trx: stubTrx, orgId: 'org', now: new Date('invalid') }).getTime()).toBeGreaterThan(0);
    expect(clockNow({ trx: stubTrx, orgId: 'org', now: new Date('9999-12-31T23:59:59.000Z') }).getTime()).toBeLessThan(
      Date.parse('9999-12-31T16:59:59.999Z'),
    );
    expect(clockNow({ trx: stubTrx, orgId: 'org' }).getTime()).toBeGreaterThan(0);
  });

  it('formatPublishedAt handles Date, ISO strings, and invalid values without throwing', () => {
    const fallback = new Date('2026-12-20T09:00:00.000Z');
    expect(formatPublishedAt(new Date('2026-12-19T12:34:56.000Z'), fallback)).toBe('2026-12-19T12:34:56.000Z');
    expect(formatPublishedAt('2026-12-19T12:34:56.000Z', fallback)).toBe('2026-12-19T12:34:56.000Z');
    expect(formatPublishedAt(' 2026-12-19 12:34:56+00 ', fallback)).toBe('2026-12-19T12:34:56.000Z');
    expect(formatPublishedAt(new Date('invalid'), fallback)).toBe('2026-12-20T09:00:00.000Z');
    expect(formatPublishedAt('not-a-date', fallback)).toBe('2026-12-20T09:00:00.000Z');
    expect(formatPublishedAt(null, fallback)).toBe('2026-12-20T09:00:00.000Z');
  });

  it('normalizeStoredSegments validates arrays and JSON strings and rejects malformed payloads', () => {
    const valid = [{ key: 'summary', text: 'Agreed quote of 1,250,000.' }];
    expect(normalizeStoredSegments(valid)).toEqual(valid);
    expect(normalizeStoredSegments(JSON.stringify(valid))).toEqual(valid);
    expect(normalizeStoredSegments('not-json')).toBeNull();
    expect(normalizeStoredSegments({ key: 'summary', text: 'Not an array' })).toBeNull();
    expect(normalizeStoredSegments([])).toBeNull();
    expect(normalizeStoredSegments([{ key: 'summary', text: 'Bad \ud800 surrogate' }])).toBeNull();
    expect(normalizeStoredSegments([{ key: 'summary', text: 'Bad \u202e bidi' }])).toBeNull();
    expect(normalizeStoredSegments([{ key: 'bad:key', text: 'Invalid key' }])).toBeNull();
  });
});

describe('minutes-version handler hardening (#10638)', () => {
  const ORG_ID = '00000000-0000-7000-8000-000000000001';
  const MEETING_ID = '00000000-0000-7000-8000-000000000101';
  const RECORDER_ID = '00000000-0000-7000-8000-000000000201';
  const READER_ID = '00000000-0000-7000-8000-000000000202';

  interface MockMeeting {
    id: string;
    recorder_user_id: string;
    language: string;
    text_day: string | null;
  }

  interface MockState {
    lockRow: { id: string } | null;
    meeting: MockMeeting | null;
    result?: { summary: string; decisions: unknown } | null;
    items?: Array<{ id: string; title: string }>;
    versions?: Array<{ language: string; body: unknown; published_at: unknown }>;
    deletedRows?: bigint;
  }

  function createHarness(
    initial: MockState,
    opts: { userId?: string; now?: Date; onLock?: (state: MockState) => void } = {},
  ) {
    const state: MockState = { ...initial };
    const queries: CompiledQuery[] = [];
    const audits: Array<Record<string, unknown>> = [];

    const conn: DatabaseConnection = {
      executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
        queries.push(compiled);
        const lower = compiled.sql.toLowerCase();

        if (lower.includes('from "ludy_meetings"."meeting"')) {
          if (lower.includes('for no key update')) {
            opts.onLock?.(state);
            return { rows: (state.lockRow ? [state.lockRow] : []) as R[] };
          }
          return { rows: (state.meeting ? [state.meeting] : []) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting_result"')) {
          return { rows: (state.result ? [state.result] : []) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."action_item"')) {
          return { rows: (state.items ?? []) as R[] };
        }

        if (lower.includes('select') && lower.includes('from "ludy_meetings"."minutes_version"')) {
          return { rows: (state.versions ?? []) as R[] };
        }

        if (lower.includes('delete from "ludy_meetings"."minutes_version"')) {
          return { rows: [] as R[], numAffectedRows: state.deletedRows ?? 1n };
        }

        if (lower.includes('insert into "ludy_meetings"."minutes_version"')) {
          return { rows: [] as R[], numAffectedRows: 1n };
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

    const now = opts.now ?? new Date('2026-12-20T07:00:00.000Z');
    const baseCtx = {
      orgId: ORG_ID,
      actor: { type: 'user' as const, userId: opts.userId ?? RECORDER_ID, aal: 'aal1' as const },
      trx: db as unknown as Transaction<Database>,
      now,
      audit: (detail: Record<string, unknown>) => {
        audits.push(detail);
      },
    };

    return {
      state,
      queries,
      audits,
      commandCtx: baseCtx as unknown as CommandContext,
      queryCtx: baseCtx as unknown as QueryContext,
    };
  }

  it('minutesVersionPublish locks meeting BEFORE ownership/retention check and persists explicit ctx.now published_at', async () => {
    const fixedNow = new Date('2026-12-20T07:30:00.000Z');
    const summaryText = 'Chốt báo giá 1.250.000.';
    const hash = translationHash([{ key: 'summary', text: summaryText }]);
    const h = createHarness(
      {
        lockRow: { id: MEETING_ID },
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi', text_day: '2026-12-21' },
        result: { summary: summaryText, decisions: [] },
        items: [],
      },
      { now: fixedNow },
    );

    const out = await minutesVersionPublish.handler(h.commandCtx, {
      meetingId: MEETING_ID,
      language: 'en',
      hash,
      segments: [{ key: 'summary', text: 'Quote of 1,250,000 agreed.' }],
    });

    expect(out).toEqual({ meetingId: MEETING_ID, language: 'en', segments: 1 });
    // First query on ludy_meetings.meeting MUST be the FOR NO KEY UPDATE lock.
    const meetingQueries = h.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting"'));
    expect(meetingQueries.length).toBe(2);
    expect(meetingQueries[0]?.sql.toLowerCase()).toContain('for no key update');
    expect(meetingQueries[1]?.sql.toLowerCase()).not.toContain('for no key update');

    // INSERT must explicitly pass published_at = ctx.now.
    const insertQuery = h.queries.find((q) => q.sql.toLowerCase().includes('insert into "ludy_meetings"."minutes_version"'));
    expect(insertQuery).toBeDefined();
    expect(insertQuery?.sql.toLowerCase()).toContain('"published_at"');
    expect(insertQuery?.parameters).toContain(fixedNow);
  });

  it('minutesVersionPublish enforces ctx.now retention and distinguishes recorder transfer (403) from expiry (404)', async () => {
    const hash = translationHash([{ key: 'summary', text: 'Chốt báo giá.' }]);

    // Expired on ctx.now (text_day === vnDay(ctx.now)): 404 MEETING_NOT_FOUND under lock.
    const expired = createHarness(
      {
        lockRow: { id: MEETING_ID },
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi', text_day: '2026-12-20' },
        result: { summary: 'Chốt báo giá.', decisions: [] },
      },
      { now: new Date('2026-12-20T07:00:00.000Z') },
    );
    await expect(
      minutesVersionPublish.handler(expired.commandCtx, {
        meetingId: MEETING_ID,
        language: 'en',
        hash,
        segments: [{ key: 'summary', text: 'Quote agreed.' }],
      }),
    ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

    // Lock returns 0 rows due to concurrent recorder transfer while still readable & unexpired: 403 FORBIDDEN.
    const transferred = createHarness(
      {
        lockRow: null,
        meeting: { id: MEETING_ID, recorder_user_id: READER_ID, language: 'vi', text_day: '2026-12-25' },
        result: { summary: 'Chốt báo giá.', decisions: [] },
      },
      { userId: RECORDER_ID, now: new Date('2026-12-20T07:00:00.000Z') },
    );
    await expect(
      minutesVersionPublish.handler(transferred.commandCtx, {
        meetingId: MEETING_ID,
        language: 'en',
        hash,
        segments: [{ key: 'summary', text: 'Quote agreed.' }],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('minutesVersionPublish rejects lone UTF-16 surrogates and raw control/bidi/tag chars before writing JSONB', async () => {
    const hash = translationHash([{ key: 'summary', text: 'Chốt báo giá.' }]);
    for (const badText of ['Quote \ud800 agreed.', 'Quote \udc00 agreed.', 'Quote\u0007 agreed.', 'Quote\u202e agreed.', 'Quote\u{e0041} agreed.']) {
      const h = createHarness({
        lockRow: { id: MEETING_ID },
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi', text_day: '2026-12-25' },
        result: { summary: 'Chốt báo giá.', decisions: [] },
        items: [],
      });
      await expect(
        minutesVersionPublish.handler(h.commandCtx, {
          meetingId: MEETING_ID,
          language: 'en',
          hash,
          segments: [{ key: 'summary', text: badText }],
        }),
      ).rejects.toMatchObject({ code: 'MINUTES_VERSION_TEXT_REJECTED', status: 422 });
      expect(h.queries.some((q) => q.sql.toLowerCase().includes('insert into "ludy_meetings"."minutes_version"'))).toBe(false);
      expect(h.queries.some((q) => q.sql.toLowerCase().includes('delete from "ludy_meetings"."minutes_version"'))).toBe(false);
    }
  });

  it('minutesVersionUnpublish locks meeting BEFORE checking ownership and ctx.now retention', async () => {
    const h = createHarness(
      {
        lockRow: { id: MEETING_ID },
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi', text_day: '2026-12-21' },
        deletedRows: 1n,
      },
      { now: new Date('2026-12-20T07:00:00.000Z') },
    );
    const out = await minutesVersionUnpublish.handler(h.commandCtx, { meetingId: MEETING_ID, language: 'en' });
    expect(out).toEqual({ meetingId: MEETING_ID, language: 'en', removed: true });
    const meetingQueries = h.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting"'));
    expect(meetingQueries.length).toBe(2);
    expect(meetingQueries[0]?.sql.toLowerCase()).toContain('for no key update');

    // Expired on ctx.now -> 404 before any DELETE.
    const expired = createHarness(
      {
        lockRow: { id: MEETING_ID },
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi', text_day: '2026-12-20' },
      },
      { now: new Date('2026-12-20T07:00:00.000Z') },
    );
    await expect(minutesVersionUnpublish.handler(expired.commandCtx, { meetingId: MEETING_ID, language: 'en' })).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(expired.queries.some((q) => q.sql.toLowerCase().includes('delete from "ludy_meetings"."minutes_version"'))).toBe(false);
  });

  it('minutesVersionGet queries meeting once (no FOR SHARE), limits minutes_version to 16, and handles Date/string timestamps and malformed JSONB', async () => {
    const fixedNow = new Date('2026-12-20T07:00:00.000Z');
    const h = createHarness(
      {
        lockRow: null,
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi', text_day: '2026-12-21' },
        versions: [
          {
            language: 'en',
            body: [{ key: 'summary', text: 'English summary.' }],
            published_at: '2026-12-19T10:00:00.000Z',
          },
          {
            language: 'ja',
            body: JSON.stringify([{ key: 'summary', text: '日本語の要約。' }]),
            published_at: new Date('2026-12-19T11:00:00.000Z'),
          },
          {
            language: 'ko',
            body: 'not-valid-json',
            published_at: '2026-12-19T12:00:00.000Z',
          },
          {
            language: 'zh',
            body: [{ key: 'summary', text: 'Bad \ud800 surrogate' }],
            published_at: '2026-12-19T13:00:00.000Z',
          },
        ],
      },
      { userId: READER_ID, now: fixedNow },
    );

    const out = await minutesVersionGet.handler(h.queryCtx, { meetingId: MEETING_ID });
    expect(out).toEqual({
      meetingId: MEETING_ID,
      from: 'vi',
      versions: [
        { language: 'en', publishedAt: '2026-12-19T10:00:00.000Z', segments: [{ key: 'summary', text: 'English summary.' }] },
        { language: 'ja', publishedAt: '2026-12-19T11:00:00.000Z', segments: [{ key: 'summary', text: '日本語の要約。' }] },
      ],
    });

    // Exactly one query to ludy_meetings.meeting and NEVER FOR SHARE or FOR UPDATE.
    const meetingQueries = h.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting"'));
    expect(meetingQueries).toHaveLength(1);
    expect(meetingQueries[0]?.sql.toLowerCase()).not.toContain('for share');
    expect(meetingQueries[0]?.sql.toLowerCase()).not.toContain('for no key update');
    expect(meetingQueries[0]?.sql.toLowerCase()).not.toContain('for update');

    // minutes_version query carries defensive .limit(16).
    const versionQuery = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."minutes_version"'));
    expect(versionQuery?.sql.toLowerCase()).toContain('limit');
    expect(versionQuery?.parameters).toContain(MINUTES_VERSIONS_READ_LIMIT);
    expect(MINUTES_VERSIONS_READ_LIMIT).toBe(16);
  });
});
