// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/minutes-link.ts and modules/meetings/src/next-meeting.ts (#11576):
//   1. One server clock (clockNow(ctx) from ./transcript.ts) across the Vietnam midnight, in commands and queries
//   2. Bounded calendar block reads, impossible days and unreadable instants refused with NEXT_MEETING_DATE_INVALID
//   3. A recorder change while the click waits for the meeting is 403, a deleted or expired meeting 404
//   4. Ids compared without case, a link count that cannot be read makes no link, safe timestamps, views and titles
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
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@ludy/db';
import { MINUTES_LINKS_MAX } from '@ludy/kernel-contract';
import type { CommandContext, QueryContext } from '@ludy/kernel-runtime';
import {
  MINUTES_LINK_LIST_MAX,
  meetingMinutesLinkCreate,
  meetingMinutesLinkList,
  meetingMinutesLinkOrgList,
  meetingMinutesLinkRevoke,
} from '../src/minutes-link.ts';
import { NEXT_MEETING_BLOCKS_READ_MAX, nextMeetingConfirm, nextMeetingStatus } from '../src/next-meeting.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000aa';
const RECORDER_ID = '00000000-0000-7000-8000-000000000abc';
const OTHER_ID = '00000000-0000-7000-8000-000000000def';
const MEETING_ID = '00000000-0000-4000-8000-000000000301';
const LINK_ID = '00000000-0000-4000-8000-000000000401';
const EVENT_ID = '00000000-0000-4000-8000-000000000501';

// 17:30Z on 20 December is 00:30 on 21 December in Vietnam (UTC+7); 16:30Z is still 23:30 on the 20th.
const AFTER_MIDNIGHT = new Date('2026-12-20T17:30:00.000Z');
const BEFORE_MIDNIGHT = new Date('2026-12-20T16:30:00.000Z');
const BIDI = String.fromCharCode(0x202e);
const ZERO_WIDTH = String.fromCharCode(0x200b);

type Row = Record<string, unknown>;
type Rows = Row[] | ((sql: string, call: number) => Row[]);

// The first rule whose text is in the statement answers it; `call` counts the statements a rule has answered.
function harness(rules: ReadonlyArray<readonly [string, Rows]>, opts: { now?: Date; userId?: string } = {}) {
  const queries: Array<{ sql: string; parameters: readonly unknown[] }> = [];
  const audits: Row[] = [];
  const runs: Array<{ name: string; input: Row }> = [];
  const calls = new Map<string, number>();
  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      const text = compiled.sql.toLowerCase().replaceAll('"', '').replace(/\s+/g, ' ');
      queries.push({ sql: text, parameters: compiled.parameters });
      const rule = rules.find(([part]) => text.includes(part));
      if (!rule) return { rows: [] };
      const call = calls.get(rule[0]) ?? 0;
      calls.set(rule[0], call + 1);
      const rows = typeof rule[1] === 'function' ? rule[1](text, call) : rule[1];
      return { rows: rows as R[], numAffectedRows: BigInt(rows.length) };
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented');
    }) as DatabaseConnection['streamQuery'],
  };
  const driver: Driver = {
    ...new DummyDriver(),
    init: async () => undefined,
    acquireConnection: async () => conn,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  };
  const trx = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => driver,
    },
  }) as unknown as Transaction<Database>;
  const ctx: Row = {
    orgId: ORG_ID,
    actor: { type: 'user', userId: opts.userId ?? RECORDER_ID, aal: 'aal1' },
    role: 'member',
    trx,
    run: async (name: string, input: Row) => {
      runs.push({ name, input });
      return { id: EVENT_ID, startsAt: input['startsAt'], endsAt: input['endsAt'] };
    },
    audit: (facts: Row) => {
      audits.push(facts);
    },
  };
  if (opts.now) ctx['now'] = opts.now;
  return { commandCtx: ctx as unknown as CommandContext, queryCtx: ctx as unknown as QueryContext, queries, audits, runs };
}

const LOCK = 'for no key update';
const MEETING = 'from ludy_meetings.meeting where';
const ITEMS = 'from ludy_meetings.action_item';
const BLOCKS = 'from ludy_meetings.next_meeting_block';
const CALENDAR_INSERT = 'insert into ludy_kernel.calendar_event';
const held: Row[] = [{ id: MEETING_ID }];

afterEach(() => {
  vi.useRealTimers();
});

describe('minutes links', () => {
  const create = (over: { meeting?: Row; count?: unknown; held?: Row[]; now?: Date } = {}) =>
    harness(
      [
        [LOCK, over.held ?? held],
        ['meeting_minutes_link', [{ meeting_minutes_link: true }]],
        [MEETING, [{ id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: null, ...over.meeting }]],
        ['from ludy_meetings.meeting_result', [{ id: LINK_ID }]],
        ['count(*)', [{ n: 'count' in over ? over.count : '0' }]],
        ['insert into ludy_meetings.minutes_link', [{ id: LINK_ID }]],
      ],
      { now: over.now ?? AFTER_MIDNIGHT },
    );

  it('ends the text period on the Vietnam day of the server clock', async () => {
    await expect(meetingMinutesLinkCreate.handler(create({ meeting: { text_day: '2026-12-21' } }).commandCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    const made = await meetingMinutesLinkCreate.handler(create({ meeting: { text_day: '2026-12-21' }, now: BEFORE_MIDNIGHT }).commandCtx, { meetingId: MEETING_ID });
    expect(made.linkId).toBe(LINK_ID);
    expect(Date.parse(made.expiresAt)).toBe(BEFORE_MIDNIGHT.getTime() + 30 * 86_400_000 - 60_000);
  });

  it('treats a text day that is not on the calendar as ended', async () => {
    await expect(meetingMinutesLinkCreate.handler(create({ meeting: { text_day: '2027-02-31' } }).commandCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND' });
  });

  it.each([['not a number', 'x'], ['NaN', Number.NaN], ['infinite', Number.POSITIVE_INFINITY], ['blank', ''], ['missing', null], ['at the limit', String(MINUTES_LINKS_MAX)]])(
    'makes no link when the count of live links is %s',
    async (_name, count) => {
      const h = create({ count });
      await expect(meetingMinutesLinkCreate.handler(h.commandCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({ code: 'MINUTES_LINK_LIMIT', status: 409 });
      expect(h.queries.some((q) => q.sql.startsWith('insert'))).toBe(false);
    },
  );

  it('knows the recorder whatever the case of the id, on create and revoke', async () => {
    const recorder = { recorder_user_id: RECORDER_ID.toUpperCase() };
    await expect(meetingMinutesLinkCreate.handler(create({ meeting: recorder }).commandCtx, { meetingId: MEETING_ID })).resolves.toMatchObject({ linkId: LINK_ID });
    const h = harness(
      [
        ['for update', [{ id: LINK_ID, revoked_at: null }]],
        [MEETING, [recorder]],
        ['update ludy_meetings.minutes_link', [{}]],
      ],
      { now: AFTER_MIDNIGHT },
    );
    await expect(meetingMinutesLinkRevoke.handler(h.commandCtx, { meetingId: MEETING_ID, linkId: LINK_ID })).resolves.toEqual({ linkId: LINK_ID, revoked: true });
    expect(h.queries.find((q) => q.sql.startsWith('update'))?.parameters).toContain(AFTER_MIDNIGHT);
    expect(h.queries.some((q) => q.sql.includes('tenant_member'))).toBe(false);
  });

  it('answers 403 when the lock finds no row but another recorder\'s meeting is still readable, and 404 once it has expired', async () => {
    const other = { recorder_user_id: OTHER_ID };
    await expect(meetingMinutesLinkCreate.handler(create({ held: [], meeting: other }).commandCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(meetingMinutesLinkCreate.handler(create({ held: [], meeting: { ...other, text_day: '2026-12-21' } }).commandCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND' });
  });

  it('lists links with unreadable timestamps and counts instead of failing, and reads a bounded page', async () => {
    const link = { id: LINK_ID, created_at: AFTER_MIDNIGHT, expires_at: new Date('2026-12-30T00:00:00Z'), revoked_at: null, views: 3, first_viewed_at: null };
    const h = harness(
      [
        ['from ludy_meetings.minutes_link', [
          link,
          { ...link, created_at: new Date(Number.NaN), expires_at: 'infinity', first_viewed_at: 'nonsense', views: Number.NaN },
          { ...link, expires_at: AFTER_MIDNIGHT, views: -2 },
          { ...link, revoked_at: 'nonsense', views: 2.9 },
        ]],
        ['meeting_minutes_link', [{ meeting_minutes_link: true }]],
        [MEETING, [{ recorder_user_id: RECORDER_ID.toUpperCase() }]],
      ],
      { now: AFTER_MIDNIGHT },
    );
    const { items } = await meetingMinutesLinkList.handler(h.queryCtx, { meetingId: MEETING_ID });
    expect(items.map((i) => [i.state, i.views])).toEqual([['live', 3], ['live', 0], ['expired', 0], ['revoked', 2]]);
    expect(items[0]?.createdAt).toBe(AFTER_MIDNIGHT.toISOString());
    expect(items[1]).toMatchObject({ createdAt: '', expiresAt: '', firstViewedAt: null });
    expect(items[3]?.revokedAt).toBeNull();
    expect(h.queries.find((q) => q.sql.includes('from ludy_meetings.minutes_link'))?.parameters).toContain(MINUTES_LINK_LIST_MAX);
  });

  it('gives an owner the clean title and the creator\'s name whatever the case of the ids, and hides an ended meeting', async () => {
    const row = {
      id: LINK_ID,
      meeting_id: MEETING_ID,
      created_by: RECORDER_ID.toUpperCase(),
      created_at: AFTER_MIDNIGHT,
      expires_at: 'nonsense',
      views: Number.NaN,
      first_viewed_at: 'nonsense',
      readable_meeting_id: MEETING_ID,
      meeting_title: `Họp${BIDI} tuần${ZERO_WIDTH}`,
      meeting_text_day: null,
    };
    const h = harness(
      [
        ['from ludy_kernel.tenant_member', [{ role: 'owner' }]],
        ['from ludy_meetings.minutes_link', [row, { ...row, meeting_text_day: '2026-12-21' }, { ...row, meeting_text_day: 'infinity' }, { ...row, meeting_title: ZERO_WIDTH }]],
        ['member_profiles', [{ user_id: RECORDER_ID, display_name: 'Lan' }]],
      ],
      { now: AFTER_MIDNIGHT },
    );
    const { items } = await meetingMinutesLinkOrgList.handler(h.queryCtx, {});
    expect(items[0]).toMatchObject({ meetingTitle: 'Họp tuần', canOpenMeeting: true, createdByName: 'Lan', expiresAt: '', views: 0, firstViewedAt: null });
    expect(items[1]).toMatchObject({ meetingTitle: null, canOpenMeeting: false, views: null });
    expect(items[2]).toMatchObject({ meetingTitle: null, canOpenMeeting: false, views: null });
    expect(items[3]).toMatchObject({ meetingTitle: '...', canOpenMeeting: true });
  });
});

describe('next meeting', () => {
  const DAY = '2026-12-24';
  const facts: Row = { title: 'Họp tuần', visibility: 'org', language: 'vi', started_at: AFTER_MIDNIGHT, length_seconds: 3600, recorder_user_id: RECORDER_ID.toUpperCase(), text_day: null };
  // One row answers both reads of the items: the days (publishedItemsOf) and the open items of the agenda (series.ts).
  const item: Row = {
    meeting_id: MEETING_ID,
    id: LINK_ID,
    title: `Họp lại${BIDI} với khách${ZERO_WIDTH}`,
    who_drafted: '',
    who_parsed: null,
    when_drafted: '',
    when_parsed: DAY,
    status: 'accepted',
    task_id: null,
    task_status: null,
    task_due: null,
    seat_title: null,
    seat_holder: null,
  };
  const items: Row[] = [item, { ...item, title: ZERO_WIDTH }];
  const input = { meetingId: MEETING_ID, day: DAY, startMinute: 540, lengthMinutes: 60, confirmed: true as const };
  const START = new Date('2026-12-24T02:00:00.000Z');
  const END = new Date('2026-12-24T03:00:00.000Z');
  const next = (over: { facts?: Rows; items?: Row[]; blocks?: Row[]; held?: Row[]; now?: Date } = {}) =>
    harness(
      [
        [LOCK, over.held ?? held],
        [BLOCKS, over.blocks ?? []],
        [ITEMS, over.items ?? items],
        [MEETING, over.facts ?? [facts]],
        [CALENDAR_INSERT, [{ id: EVENT_ID, starts_at: START, ends_at: END }]],
      ],
      { now: over.now ?? AFTER_MIDNIGHT },
    );

  it('reads the clock of the context in the status, not the wall clock', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2030-01-01T00:00:00Z') });
    const status = await nextMeetingStatus.handler(next({ blocks: [{ id: EVENT_ID, starts_at: START, ends_at: END }] }).queryCtx, { meetingId: MEETING_ID });
    expect(status.candidates).toEqual([{ day: DAY, itemTitle: 'Họp lại với khách', added: true }]);
    // The agenda is clean text, and an item with nothing visible is not a line of it.
    expect(status.agenda).toEqual(['Họp lại với khách']);
    await expect(nextMeetingStatus.handler(next({ facts: [{ ...facts, text_day: '2026-12-21' }] }).queryCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND' });
    await expect(nextMeetingStatus.handler(next({ facts: [{ ...facts, text_day: '2026-12-21' }], now: BEFORE_MIDNIGHT }).queryCtx, { meetingId: MEETING_ID })).resolves.toMatchObject({ meetingId: MEETING_ID });
  });

  it('shows dots for an item whose title has nothing visible and whose "when" words name the meeting', async () => {
    const status = await nextMeetingStatus.handler(next({ items: [{ ...item, title: ZERO_WIDTH, when_drafted: 'họp lại thứ Năm' }] }).queryCtx, { meetingId: MEETING_ID });
    expect(status.candidates).toEqual([{ day: DAY, itemTitle: '...', added: false }]);
    expect(status.agenda).toEqual([]);
  });

  it('adds one block, and finds it again by its exact start in a bounded read', async () => {
    const first = next();
    await expect(nextMeetingConfirm.handler(first.commandCtx, input)).resolves.toMatchObject({ eventId: EVENT_ID, startsAt: START.toISOString(), endsAt: END.toISOString(), alreadyAdded: false });
    expect(first.runs).toEqual([]);
    expect(first.queries.filter((q) => q.sql.includes(CALENDAR_INSERT))).toHaveLength(1);
    const read = first.queries.find((q) => q.sql.includes(BLOCKS));
    expect(read?.sql).toContain('order by e.starts_at, e.id limit');
    expect(read?.parameters).toContain(NEXT_MEETING_BLOCKS_READ_MAX);
    expect(read?.parameters).toContainEqual(START);

    const again = next({ blocks: [{ id: EVENT_ID, starts_at: START, ends_at: END }] });
    await expect(nextMeetingConfirm.handler(again.commandCtx, input)).resolves.toMatchObject({ eventId: EVENT_ID, alreadyAdded: true });
    expect(again.runs).toEqual([]);
    expect(again.queries.filter((q) => q.sql.includes(CALENDAR_INSERT))).toHaveLength(0);
  });

  it('refuses a day that is not on the calendar, whether typed or read from an item', async () => {
    const h = next({ items: [{ ...item, when_parsed: '2027-02-31' }] });
    await expect(nextMeetingConfirm.handler(h.commandCtx, { ...input, day: '2027-02-31' })).rejects.toMatchObject({ code: 'NEXT_MEETING_DATE_INVALID', status: 422 });
    expect(h.runs).toEqual([]);
    expect(h.queries.filter((q) => q.sql.includes(CALENDAR_INSERT))).toHaveLength(0);
  });

  it('skips an unreadable block start in status while refusing unreadable instants on start, confirm blocks and chosen end', async () => {
    const invalid = { code: 'NEXT_MEETING_DATE_INVALID', status: 422 };
    const NAN = new Date(Number.NaN);
    const statusWithBadBlock = await nextMeetingStatus.handler(
      next({ blocks: [{ id: EVENT_ID, starts_at: NAN, ends_at: END }] }).queryCtx,
      { meetingId: MEETING_ID },
    );
    expect(statusWithBadBlock.candidates).toEqual([{ day: DAY, itemTitle: 'Họp lại với khách', added: false }]);
    const statusWithMixedBlocks = await nextMeetingStatus.handler(
      next({
        blocks: [
          { id: EVENT_ID, starts_at: NAN, ends_at: END },
          { id: LINK_ID, starts_at: START, ends_at: END },
        ],
      }).queryCtx,
      { meetingId: MEETING_ID },
    );
    expect(statusWithMixedBlocks.candidates).toEqual([{ day: DAY, itemTitle: 'Họp lại với khách', added: true }]);
    await expect(nextMeetingStatus.handler(next({ facts: [{ ...facts, started_at: NAN }] }).queryCtx, { meetingId: MEETING_ID })).rejects.toMatchObject(invalid);
    for (const [ctx, asked] of [
      [next({ blocks: [{ id: EVENT_ID, starts_at: NAN, ends_at: END }] }), input],
      [next({ blocks: [{ id: EVENT_ID, starts_at: START, ends_at: NAN }] }), input],
      [next(), { ...input, lengthMinutes: Number.NaN }],
    ] as const) {
      await expect(nextMeetingConfirm.handler(ctx.commandCtx, asked)).rejects.toMatchObject(invalid);
      expect(ctx.runs).toEqual([]);
      expect(ctx.queries.filter((q) => q.sql.includes(CALENDAR_INSERT))).toHaveLength(0);
    }
  });

  it('answers 403 when the recorder changed while the click waited, and 404 when the meeting went or expired', async () => {
    const after = (row: Row[]): Rows => (_sql, call) => (call === 0 ? [facts] : row);
    const other = { ...facts, recorder_user_id: OTHER_ID };
    const forbidden = next({ held: [], facts: after([other]) });
    await expect(nextMeetingConfirm.handler(forbidden.commandCtx, input)).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(forbidden.queries.some((q) => q.sql.includes('for share'))).toBe(false);
    await expect(nextMeetingConfirm.handler(next({ held: [], facts: after([]) }).commandCtx, input)).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    await expect(nextMeetingConfirm.handler(next({ held: [], facts: after([{ ...other, text_day: '2026-12-21' }]) }).commandCtx, input)).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND' });
  });
});
