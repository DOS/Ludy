// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for hardened meetings.minutes_docx.download and helpers (#10585):
//   1. Single-query meeting load with deterministic retention clock and 404 fail-closed (no FOR SHARE, no NoResultError 500)
//   2. Bounded action_item (500) and meeting_reader (500) SQL reads preserving published stage parity (no dismissed filter),
//      case-insensitive recorder-first people deduplication, and 200-UUID chunked member_profiles queries
//   3. Safe JSON/Zod parsing of minutes_version.body failing closed with 409 MINUTES_VERSION_INCOMPLETE
//   4. Filtering whitespace-only translated segments and deterministic duplicate-key handling before missingVersionKeys
//   5. Prototype-safe EN_SECTION_TITLES lookup guarded by Object.hasOwn for both template and key
//   6. Finite timestamp validation (started_at -> created_at -> clockNow(ctx)) and non-inverted ended_at ranges
import { inflateRawSync } from 'node:zlib';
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
import { MINUTES_DOCX_MIME } from '@ludy/kernel-contract';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import {
  DOCX_ACTION_ITEMS_MAX,
  DOCX_MEMBER_PROFILES_BATCH,
  DOCX_READERS_MAX,
  buildVersionSegmentMap,
  clockNow,
  dedupeUserIds,
  loadMemberDisplayNames,
  minutesDocxDownload,
  parseMinutesVersionSegments,
  readMinutesDocxMeeting,
  resolveMeetingMoments,
  sectionHeadingTitle,
} from '../src/minutes-docx.ts';
import { sourceSegments } from '../src/minutes-segments.ts';
import { missingVersionKeys, versionIncomplete } from '../src/minutes-version.ts';

const ORG_ID = '00000000-0000-7000-8000-000000000001';
const MEETING_ID = '00000000-0000-7000-8000-000000000101';
const RECORDER_ID = '00000000-0000-7000-8000-000000000201';
const READER_A_ID = '00000000-0000-7000-8000-000000000202';
const READER_B_ID = '00000000-0000-7000-8000-000000000203';
const OWNER_C_ID = '00000000-0000-7000-8000-000000000204';
const ITEM_1_ID = '00000000-0000-7000-8000-000000000301';

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  text_day: string | null;
  title: string;
  language: string;
  visibility: string;
  started_at: Date | string | null;
  created_at: Date | string;
  ended_at: Date | string | null;
  summary_template: string;
  minutes_template_sections: unknown;
}

interface MockResultRow {
  summary: string;
  decisions: unknown;
}

interface MockActionItemRow {
  id: string;
  title: string;
  who_parsed: string | null;
  when_parsed: string | null;
}

interface MockVersionRow {
  language: string;
  body: unknown;
}

interface MockDbState {
  meeting: MockMeetingRow | null;
  result: MockResultRow | null;
  items: MockActionItemRow[];
  version?: MockVersionRow | null;
  readers?: Array<{ user_id: string }>;
  profiles?: Array<{ user_id: string; display_name: string | null }>;
  companyName?: string | null;
}

function makeUuid(n: number): string {
  return `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

function unzipDocumentXml(base64: string): string {
  const buf = Buffer.from(base64, 'base64');
  const end = buf.length - 22;
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  for (let i = 0; i < count; i += 1) {
    const packed = buf.readUInt32LE(at + 20);
    const nameLength = buf.readUInt16LE(at + 28);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    if (name === 'word/document.xml') {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      return inflateRawSync(buf.subarray(start, start + packed)).toString('utf8');
    }
    at += 46 + nameLength;
  }
  throw new Error('word/document.xml not found in docx archive');
}

function createHarness(
  initial: MockDbState,
  opts: { actorType?: 'user' | 'system'; userId?: string; now?: Date | undefined } = {},
) {
  const state: MockDbState = { ...initial };
  const queries: CompiledQuery[] = [];
  const profileChunks: string[][] = [];

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const lower = compiled.sql.toLowerCase();

      if (lower.includes('from "ludy_meetings"."meeting"')) {
        return { rows: (state.meeting ? [state.meeting] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting_result"')) {
        return { rows: (state.result ? [state.result] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."action_item"')) {
        const limitMatch = lower.match(/\blimit\s+\$(\d+)/);
        let rows = state.items;
        if (limitMatch?.[1]) {
          const limitParam = compiled.parameters[Number(limitMatch[1]) - 1];
          if (typeof limitParam === 'number') {
            rows = rows.slice(0, limitParam);
          }
        }
        return { rows: rows as R[] };
      }

      if (lower.includes('from "ludy_meetings"."minutes_version"')) {
        return { rows: (state.version ? [state.version] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting_reader"')) {
        const limitMatch = lower.match(/\blimit\s+\$(\d+)/);
        let rows = state.readers ?? [];
        if (limitMatch?.[1]) {
          const limitParam = compiled.parameters[Number(limitMatch[1]) - 1];
          if (typeof limitParam === 'number') {
            rows = rows.slice(0, limitParam);
          }
        }
        return { rows: rows as R[] };
      }

      if (lower.includes('ludy_kernel.member_profiles')) {
        const param = compiled.parameters[0];
        const chunk = Array.isArray(param) ? param.map((v) => String(v)) : [];
        profileChunks.push(chunk);
        const wanted = new Set(chunk.map((id) => id.trim().toLowerCase()));
        const rows = (state.profiles ?? []).filter((p) => wanted.has(p.user_id.trim().toLowerCase()));
        return { rows: rows as R[] };
      }

      if (lower.includes('from "ludy_kernel"."tenant"')) {
        const name = state.companyName === undefined ? 'Cong ty TNHH Ludy' : state.companyName;
        return { rows: (name !== null ? [{ name }] : []) as R[] };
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
      : { type: 'user' as const, userId: opts.userId ?? RECORDER_ID, aal: 'aal1' as const };

  const baseCtx: Record<string, unknown> = {
    orgId: ORG_ID,
    actor,
    trx: db as unknown as Transaction<Database>,
  };
  if ('now' in opts) {
    baseCtx.now = opts.now;
  } else {
    baseCtx.now = new Date('2026-12-19T10:00:00.000Z');
  }

  return {
    state,
    queries,
    profileChunks,
    trx: db as unknown as Transaction<Database>,
    queryCtx: baseCtx as unknown as QueryContext,
  };
}

const defaultMeeting = (over: Partial<MockMeetingRow> = {}): MockMeetingRow => ({
  id: MEETING_ID,
  recorder_user_id: RECORDER_ID,
  text_day: '2026-12-31',
  title: 'Hop giao ban tuan',
  language: 'vi',
  visibility: 'attendees',
  started_at: new Date('2026-12-19T02:00:00.000Z'),
  created_at: new Date('2026-12-19T01:30:00.000Z'),
  ended_at: new Date('2026-12-19T03:00:00.000Z'),
  summary_template: 'general',
  minutes_template_sections: null,
  ...over,
});

const defaultResult = (over: Partial<MockResultRow> = {}): MockResultRow => ({
  summary: 'Chot ke hoach trien khai quy 1.',
  decisions: ['Giu lich phat hanh tuan sau.'],
  ...over,
});

const defaultItems = (): MockActionItemRow[] => [
  { id: ITEM_1_ID, title: 'Gui bao gia cho khach hang', who_parsed: OWNER_C_ID, when_parsed: '2026-12-25' },
];

async function catchDomainError(fn: () => Promise<unknown>): Promise<DomainError> {
  try {
    await fn();
  } catch (error: unknown) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error('Expected DomainError to be thrown');
}

describe('minutes-docx hardening (#10585)', () => {
  describe('1. single-query meeting load, deterministic retention clock, and 404 fail-closed', () => {
    it('loads the meeting in a single tenant-scoped query without FOR SHARE and rejects non-user actors', async () => {
      const h = createHarness({
        meeting: defaultMeeting(),
        result: defaultResult(),
        items: defaultItems(),
        profiles: [
          { user_id: RECORDER_ID, display_name: 'Nguyen Van A' },
          { user_id: OWNER_C_ID, display_name: 'Tran Thi C' },
        ],
      });

      const out = await minutesDocxDownload.handler(h.queryCtx, { meetingId: MEETING_ID, place: 'Phong A' });
      expect(out.mimeType).toBe(MINUTES_DOCX_MIME);
      expect(out.bytes).toBeGreaterThan(0);

      const meetingQueries = h.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting"'));
      expect(meetingQueries).toHaveLength(1);
      const sqlLower = (meetingQueries[0]?.sql ?? '').toLowerCase();
      expect(sqlLower).not.toContain('for share');
      expect(sqlLower).not.toContain('for no key update');
      expect(sqlLower).toContain('text_retention_date::text');
      expect(meetingQueries[0]?.parameters).toEqual([ORG_ID, MEETING_ID]);

      const sysHarness = createHarness({ meeting: defaultMeeting(), result: defaultResult(), items: [] }, { actorType: 'system' });
      const err = await catchDomainError(() => minutesDocxDownload.handler(sysHarness.queryCtx, { meetingId: MEETING_ID, place: '' }));
      expect(err.code).toBe('FORBIDDEN');
      expect(err.status).toBe(403);
      expect(sysHarness.queries).toHaveLength(0);
    });

    it('fails closed with 404 MEETING_NOT_FOUND when meeting is missing instead of raw NoResultError (500)', async () => {
      const h = createHarness({ meeting: null, result: null, items: [] });
      const err = await catchDomainError(() => minutesDocxDownload.handler(h.queryCtx, { meetingId: MEETING_ID, place: '' }));
      expect(err.code).toBe('MEETING_NOT_FOUND');
      expect(err.status).toBe(404);
      expect(h.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting"'))).toHaveLength(1);
    });

    it('evaluates text_retention_date deterministically against vnDay(clockNow(ctx)) at the UTC+7 boundary', async () => {
      // 2026-12-19T17:00:00Z is 2026-12-20 00:00:00 in Asia/Ho_Chi_Minh -> expired for text_day 2026-12-20.
      const expired = createHarness(
        { meeting: defaultMeeting({ text_day: '2026-12-20' }), result: defaultResult(), items: [] },
        { now: new Date('2026-12-19T17:00:00.000Z') },
      );
      const err = await catchDomainError(() => readMinutesDocxMeeting({ trx: expired.trx, orgId: ORG_ID, now: new Date('2026-12-19T17:00:00.000Z') }, MEETING_ID));
      expect(err.code).toBe('MEETING_NOT_FOUND');
      expect(err.status).toBe(404);

      // 1 second earlier: 2026-12-19T16:59:59Z is 2026-12-19 23:59:59 in Asia/Ho_Chi_Minh -> still readable.
      const stillValid = createHarness(
        { meeting: defaultMeeting({ text_day: '2026-12-20' }), result: defaultResult(), items: [] },
        { now: new Date('2026-12-19T16:59:59.000Z') },
      );
      const row = await readMinutesDocxMeeting({ trx: stillValid.trx, orgId: ORG_ID, now: new Date('2026-12-19T16:59:59.000Z') }, MEETING_ID);
      expect(row.id).toBe(MEETING_ID);

      // null text_retention_date never expires.
      const perpetual = createHarness({ meeting: defaultMeeting({ text_day: null }), result: defaultResult(), items: [] });
      const perpetualRow = await readMinutesDocxMeeting({ trx: perpetual.trx, orgId: ORG_ID, now: new Date('2099-01-01T00:00:00.000Z') }, MEETING_ID);
      expect(perpetualRow.id).toBe(MEETING_ID);
    });

    it('clockNow honors finite ctx.now and falls back safely when missing or invalid', () => {
      const h = createHarness({ meeting: null, result: null, items: [] });
      const fixed = new Date('2026-12-20T01:23:45.000Z');
      expect(clockNow({ trx: h.trx, orgId: ORG_ID, now: fixed }).getTime()).toBe(fixed.getTime());

      const before = Date.now();
      const missingClock = clockNow({ trx: h.trx, orgId: ORG_ID });
      const invalidClock = clockNow({ trx: h.trx, orgId: ORG_ID, now: new Date('not-a-date') });
      const after = Date.now();
      expect(missingClock.getTime()).toBeGreaterThanOrEqual(before);
      expect(missingClock.getTime()).toBeLessThanOrEqual(after);
      expect(Number.isFinite(invalidClock.getTime())).toBe(true);
    });
  });

  describe('2. bounded SQL reads, case-insensitive people dedupe, and chunked member_profiles', () => {
    it('bounds action_item (500) and meeting_reader (500) queries while preserving published stage parity (no dismissed filter)', async () => {
      const h = createHarness({
        meeting: defaultMeeting(),
        result: defaultResult(),
        items: defaultItems(),
        readers: [{ user_id: READER_A_ID }],
        profiles: [
          { user_id: RECORDER_ID, display_name: 'Recorder' },
          { user_id: READER_A_ID, display_name: 'Reader A' },
          { user_id: OWNER_C_ID, display_name: 'Owner C' },
        ],
      });

      await minutesDocxDownload.handler(h.queryCtx, { meetingId: MEETING_ID, place: '' });

      const itemQuery = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."action_item"'));
      expect(itemQuery).toBeDefined();
      const itemSql = (itemQuery?.sql ?? '').toLowerCase();
      expect(itemSql).toContain('limit');
      expect(itemSql).not.toContain('dismissed');
      expect(itemQuery?.parameters).toContain('published');
      expect(itemQuery?.parameters).toContain(DOCX_ACTION_ITEMS_MAX + 1);

      const readerQuery = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting_reader"'));
      expect(readerQuery).toBeDefined();
      expect((readerQuery?.sql ?? '').toLowerCase()).toContain('limit');
      expect(readerQuery?.parameters).toContain(DOCX_READERS_MAX + 1);
    });

    it('fails closed with 409 MINUTES_TOO_LARGE when published action items exceed DOCX_ACTION_ITEMS_MAX', async () => {
      const overCapItems: MockActionItemRow[] = [];
      for (let i = 1; i <= DOCX_ACTION_ITEMS_MAX + 1; i += 1) {
        overCapItems.push({ id: makeUuid(10_000 + i), title: `Action ${i}`, who_parsed: null, when_parsed: null });
      }
      const h = createHarness({
        meeting: defaultMeeting(),
        result: defaultResult(),
        items: overCapItems,
      });

      const err = await catchDomainError(() => minutesDocxDownload.handler(h.queryCtx, { meetingId: MEETING_ID, place: '' }));
      expect(err.code).toBe('MINUTES_TOO_LARGE');
      expect(err.status).toBe(409);
    });

    it('caps readers at DOCX_READERS_MAX and sets otherAttendees when more than 500 reader rows exist', async () => {
      const readers: Array<{ user_id: string }> = [];
      const profiles: Array<{ user_id: string; display_name: string | null }> = [
        { user_id: RECORDER_ID, display_name: 'Recorder' },
      ];
      for (let i = 1; i <= DOCX_READERS_MAX + 1; i += 1) {
        const id = makeUuid(20_000 + i);
        readers.push({ user_id: id });
        profiles.push({ user_id: id, display_name: `Reader ${i}` });
      }
      const h = createHarness({
        meeting: defaultMeeting({ visibility: 'attendees' }),
        result: defaultResult(),
        items: [],
        readers,
        profiles,
      });

      const out = await minutesDocxDownload.handler(h.queryCtx, { meetingId: MEETING_ID, place: '' });
      const xml = unzipDocumentXml(out.contentBase64);
      expect(xml).toContain('Reader 500');
      expect(xml).not.toContain('Reader 501');
      expect(xml).toContain('Thành phần khác');
      // 1 recorder + 500 bounded readers = 501 unique IDs -> 3 batches of 200, 200, 101.
      expect(h.profileChunks.map((c) => c.length)).toEqual([200, 200, 101]);
    });

    it('deduplicates people case-insensitively while preserving recorder-first order and org-wide otherAttendees flag', async () => {
      expect(
        dedupeUserIds(RECORDER_ID, [
          RECORDER_ID.toUpperCase(),
          READER_A_ID,
          READER_A_ID.toUpperCase(),
          '  ',
          READER_B_ID.toUpperCase(),
          READER_B_ID,
        ]),
      ).toEqual([RECORDER_ID, READER_A_ID, READER_B_ID.toUpperCase()]);

      // Org-wide meeting where the only reader row is an uppercase duplicate of recorder_user_id.
      const h = createHarness({
        meeting: defaultMeeting({ visibility: 'org' }),
        result: defaultResult(),
        items: [],
        readers: [{ user_id: RECORDER_ID.toUpperCase() }],
        profiles: [{ user_id: RECORDER_ID, display_name: 'Nguyen  Van\n  A' }],
      });

      const out = await minutesDocxDownload.handler(h.queryCtx, { meetingId: MEETING_ID, place: '' });
      const xml = unzipDocumentXml(out.contentBase64);
      expect(xml).toContain('Nguyen Van A (Người ghi biên bản)');
      expect(xml).toContain('Thành phần khác');
      // Only one lookup with one UUID (no duplicate recorder sent to member_profiles).
      expect(h.profileChunks).toEqual([[RECORDER_ID]]);
    });

    it('chunks ludy_kernel.member_profiles queries into 200-UUID batches and resolves case-insensitive IDs', async () => {
      const ids: string[] = [];
      const profiles: Array<{ user_id: string; display_name: string | null }> = [];
      for (let i = 1; i <= 450; i += 1) {
        const id = makeUuid(i);
        ids.push(i % 2 === 0 ? id.toUpperCase() : id);
        profiles.push({ user_id: id, display_name: `Member ${i}` });
      }
      // Append case-variant duplicates that must be deduped before chunking.
      ids.push(makeUuid(1).toUpperCase(), makeUuid(2).toLowerCase());

      const h = createHarness({ meeting: null, result: null, items: [], profiles });
      const names = await loadMemberDisplayNames(h.trx, ids);

      expect(h.profileChunks.map((c) => c.length)).toEqual([DOCX_MEMBER_PROFILES_BATCH, DOCX_MEMBER_PROFILES_BATCH, 50]);
      expect(names.size).toBe(450);
      expect(names.get(makeUuid(1))).toBe('Member 1');
      expect(names.get(makeUuid(450))).toBe('Member 450');
    });
  });

  describe('3. safe JSON/Zod parsing of version.body', () => {
    it('parses valid JSON strings and arrays, and fails closed with 409 MINUTES_VERSION_INCOMPLETE on malformed payloads', () => {
      const fromString = parseMinutesVersionSegments(JSON.stringify([{ key: 'summary', text: 'English summary' }]));
      expect(fromString).toEqual([{ key: 'summary', text: 'English summary' }]);

      const fromArray = parseMinutesVersionSegments([{ key: 'decision:0', text: 'Keep release date.' }]);
      expect(fromArray).toEqual([{ key: 'decision:0', text: 'Keep release date.' }]);

      const invalidPayloads: unknown[] = [
        '{broken-json',
        '{}',
        '[]',
        null,
        undefined,
        123,
        [],
        [{ key: 'invalid_key', text: 'Bad key' }],
        [{ key: 'summary', text: '   ' }],
        [{ key: 'summary', text: 'Hidden\u200Bchar' }],
      ];

      for (const payload of invalidPayloads) {
        let caught: unknown;
        try {
          parseMinutesVersionSegments(payload);
        } catch (error: unknown) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(DomainError);
        const domainErr = caught as DomainError;
        expect(domainErr.code).toBe('MINUTES_VERSION_INCOMPLETE');
        expect(domainErr.status).toBe(409);
      }
    });

    it('fails closed with 409 MINUTES_VERSION_INCOMPLETE in minutesDocxDownload when minutes_version.body is malformed', async () => {
      const h = createHarness({
        meeting: defaultMeeting({ language: 'vi' }),
        result: defaultResult(),
        items: defaultItems(),
        version: { language: 'en', body: '{not-valid-json' },
      });

      const err = await catchDomainError(() =>
        minutesDocxDownload.handler(h.queryCtx, { meetingId: MEETING_ID, place: '', bilingual: true }),
      );
      expect(err.code).toBe('MINUTES_VERSION_INCOMPLETE');
      expect(err.status).toBe(409);
    });
  });

  describe('4. blank-segment filtering and deterministic duplicate keys before missingVersionKeys', () => {
    it('drops whitespace-only segments before missingVersionKeys and keeps first non-blank on duplicate keys', () => {
      const map = buildVersionSegmentMap([
        { key: 'summary', text: '   \n\t  ' },
        { key: 'decision:0', text: '  First decision  ' },
        { key: 'decision:0', text: '   ' },
        { key: 'decision:0', text: 'Second decision' },
        { key: `item:${ITEM_1_ID}`, text: '   ' },
        { key: `item:${ITEM_1_ID}`, text: 'Send quote to customer' },
      ]);

      expect(map.has('summary')).toBe(false);
      expect(map.get('decision:0')).toBe('First decision');
      expect(map.get(`item:${ITEM_1_ID}`)).toBe('Send quote to customer');

      const required = sourceSegments(defaultResult(), defaultItems());
      const missing = missingVersionKeys(required, new Set(map.keys()));
      expect(missing).toEqual(['summary']);
      const err = versionIncomplete(missing, 409);
      expect(err.code).toBe('MINUTES_VERSION_INCOMPLETE');
      expect(err.status).toBe(409);
    });

    it('rejects blank translation segments with 409 and handles duplicate keys deterministically in bilingual export', async () => {
      // Blank decision translation in version.body must fail closed with 409, never render an empty bilingual cell.
      const blankHarness = createHarness({
        meeting: defaultMeeting({ language: 'vi' }),
        result: defaultResult(),
        items: defaultItems(),
        version: {
          language: 'en',
          body: [
            { key: 'summary', text: 'Q1 launch plan finalized.' },
            { key: 'decision:0', text: '   ' },
            { key: `item:${ITEM_1_ID}`, text: 'Send quote to customer' },
          ],
        },
      });
      const blankErr = await catchDomainError(() =>
        minutesDocxDownload.handler(blankHarness.queryCtx, { meetingId: MEETING_ID, place: '', bilingual: true }),
      );
      expect(blankErr.code).toBe('MINUTES_VERSION_INCOMPLETE');
      expect(blankErr.status).toBe(409);

      // Duplicate keys pick the first non-blank deterministically; blank original decisions stay aligned.
      const dupHarness = createHarness({
        meeting: defaultMeeting({ language: 'vi' }),
        result: {
          summary: 'Chot ke hoach quy 1.',
          decisions: ['Quyet dinh mot.', '   ', 'Quyet dinh ba.'],
        },
        items: defaultItems(),
        version: {
          language: 'en',
          body: JSON.stringify([
            { key: 'summary', text: 'First EN summary.' },
            { key: 'summary', text: 'Second EN summary.' },
            { key: 'decision:0', text: 'Decision one.' },
            { key: 'decision:1', text: 'Orphan blank decision.' },
            { key: 'decision:2', text: 'Decision three.' },
            { key: `item:${ITEM_1_ID}`, text: 'Send quote to customer' },
          ]),
        },
        profiles: [
          { user_id: RECORDER_ID, display_name: 'Recorder' },
          { user_id: OWNER_C_ID, display_name: 'Owner C' },
        ],
      });

      const out = await minutesDocxDownload.handler(dupHarness.queryCtx, { meetingId: MEETING_ID, place: '', bilingual: true });
      const xml = unzipDocumentXml(out.contentBase64);
      expect(xml).toContain('First EN summary.');
      expect(xml).not.toContain('Second EN summary.');
      expect(xml).toContain('Decision one.');
      expect(xml).toContain('Decision three.');
      expect(xml).not.toContain('Orphan blank decision.');
      expect(xml).toContain('Send quote to customer');
    });

    it('renders single-language translated export end-to-end and ignores orphan summary when original summary is blank', async () => {
      const h = createHarness({
        meeting: defaultMeeting({ language: 'vi' }),
        result: { summary: '   ', decisions: ['Quyet dinh mot.'] },
        items: defaultItems(),
        version: {
          language: 'en',
          body: [
            { key: 'summary', text: 'Orphan EN summary.' },
            { key: 'decision:0', text: 'Decision one EN.' },
            { key: `item:${ITEM_1_ID}`, text: 'Send quote EN' },
          ],
        },
        profiles: [
          { user_id: RECORDER_ID, display_name: 'Recorder' },
          { user_id: OWNER_C_ID, display_name: 'Owner C' },
        ],
      });

      const out = await minutesDocxDownload.handler(h.queryCtx, { meetingId: MEETING_ID, place: '', language: 'en' });
      const xml = unzipDocumentXml(out.contentBase64);
      expect(xml).toContain('MEETING MINUTES');
      expect(xml).not.toContain('Orphan EN summary.');
      expect(xml).toContain('Decision one EN.');
      expect(xml).toContain('Send quote EN');
    });
  });

  describe('5. prototype-safe EN_SECTION_TITLES lookup', () => {
    it('resolves known built-in English titles while blocking prototype keys on both template and key', () => {
      expect(sectionHeadingTitle('briefing', 'en', 'progress', [])).toBe('Results since the last meeting');
      expect(sectionHeadingTitle('briefing', 'en', 'constructor', [])).toBe('constructor');
      expect(sectionHeadingTitle('briefing', 'en', 'toString', [])).toBe('toString');
      expect(sectionHeadingTitle('constructor', 'en', 'toString', [])).toBe('toString');
      expect(sectionHeadingTitle('__proto__', 'en', 'valueOf', [])).toBe('valueOf');
      expect(sectionHeadingTitle('briefing', 'en', 'constructor', [{ key: 'constructor', title: 'Custom Heading' }])).toBe('Custom Heading');
      expect(sectionHeadingTitle('custom', 'en', 'progress', [{ key: 'progress', title: 'Org Progress' }])).toBe('Org Progress');
      expect(sectionHeadingTitle('briefing', 'vi', 'progress', [{ key: 'progress', title: 'Ket qua' }])).toBe('Ket qua');
    });
  });

  describe('6. finite timestamps and non-inverted ranges', () => {
    it('falls back started_at -> created_at -> fallbackNow and emits to: null when ended_at is missing, invalid, or inverted', () => {
      const fallback = new Date('2026-12-20T05:00:00.000Z'); // 12:00 VN

      // Valid range (started_at < ended_at)
      const normal = resolveMeetingMoments(
        {
          started_at: new Date('2026-12-19T02:00:00.000Z'), // 09:00 VN
          created_at: new Date('2026-12-19T01:00:00.000Z'),
          ended_at: new Date('2026-12-19T03:30:00.000Z'), // 10:30 VN
        },
        fallback,
      );
      expect(normal.from).toEqual({ day: '19', month: '12', year: '2026', time: '09:00' });
      expect(normal.to).toEqual({ day: '19', month: '12', year: '2026', time: '10:30' });

      // Equal timestamps (non-inverted)
      const equal = resolveMeetingMoments(
        {
          started_at: '2026-12-19T02:00:00.000Z',
          created_at: '2026-12-19T01:00:00.000Z',
          ended_at: '2026-12-19T02:00:00.000Z',
        },
        fallback,
      );
      expect(equal.to).toEqual({ day: '19', month: '12', year: '2026', time: '09:00' });

      // Invalid started_at falls back to created_at; inverted ended_at emits to: null
      const fallbackCreated = resolveMeetingMoments(
        {
          started_at: 'not-a-date',
          created_at: '2026-12-19T04:00:00.000Z', // 11:00 VN
          ended_at: '2026-12-19T03:00:00.000Z', // earlier than created_at
        },
        fallback,
      );
      expect(fallbackCreated.from).toEqual({ day: '19', month: '12', year: '2026', time: '11:00' });
      expect(fallbackCreated.to).toBeNull();

      // Both started_at and created_at invalid falls back to fallbackNow; invalid ended_at emits to: null
      const fallbackClock = resolveMeetingMoments(
        {
          started_at: new Date('invalid'),
          created_at: '',
          ended_at: 'also-invalid',
        },
        fallback,
      );
      expect(fallbackClock.from).toEqual({ day: '20', month: '12', year: '2026', time: '12:00' });
      expect(fallbackClock.to).toBeNull();
    });

    it('renders valid docx header without throwing when started_at is invalid and ended_at is inverted', async () => {
      const h = createHarness(
        {
          meeting: defaultMeeting({
            started_at: 'invalid-date',
            created_at: 'also-invalid',
            ended_at: new Date('2026-12-18T00:00:00.000Z'),
          }),
          result: defaultResult(),
          items: [],
          profiles: [{ user_id: RECORDER_ID, display_name: 'Recorder' }],
        },
        { now: new Date('2026-12-19T08:15:00.000Z') }, // 15:15 VN
      );

      const out = await minutesDocxDownload.handler(h.queryCtx, { meetingId: MEETING_ID, place: '' });
      const xml = unzipDocumentXml(out.contentBase64);
      expect(xml).toContain('Từ 15:15, ngày 19 tháng 12 năm 2026');
      expect(xml).not.toContain('Từ 15:15 đến');
      expect(out.filename).toContain('2026-12-19.docx');
    });
  });
});
