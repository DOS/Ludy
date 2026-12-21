// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/dy-bundle-source.ts and modules/meetings/src/pre-meeting-brief-source.ts (#11315):
//   1. Deterministic ctx.now clocks for publishedAt, heldOn fallback, and Vietnam-day text_retention_date checks
//   2. NULL started_at and expired text_retention_date filtering in preMeetingBriefVisibleForUserQuery
//   3. Case-insensitive UUID canonicalization (trim + lowercase) and deduplication before SQL, lock ordering, and map/set lookups
//   4. Hardened cut()/sanitizeBundleText() stripping lone surrogates, C0/C1 controls, BiDi overrides, and zero-width chars + NFC before holdsContactDetail()
//   5. Safe timestamp formatting guarding against Invalid Date / RangeError with safe fallbacks or row filtering
//   6. preMeetingBriefUpcomingQuery window validation (invalid or from > to -> []) and limit clamping (1..100),
//      plus helper batch ID capping (max 200) and defense-in-depth text_retention_date filtering in readPublishedMeetingSnapshots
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
import type { Database, MemberRole } from '@ludy/db';
import { MINUTES_PUBLISHED_EVENT } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';
import {
  canonicalUuid,
  canonicalizeUuidList,
  cut,
  dyBundleMeetingSourceQuery,
  dyBundleMeetingsVisibleForUserQuery,
  filterOrgPublishedMeetingIds,
  parseValidDate,
  readOrgPublishedMinutesVersionHash,
  readPublishedMeetingSnapshots,
  sanitizeBundleText,
  toSafeIsoTimestamp,
} from '../src/dy-bundle-source.ts';
import { preMeetingBriefUpcomingQuery, preMeetingBriefVisibleForUserQuery } from '../src/pre-meeting-brief-source.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000aa';
const USER_ID = '00000000-0000-7000-8000-000000000101';
const EVENT_ID = '00000000-0000-4000-8000-000000000199';
const MEETING_A = '00000000-0000-4000-8000-00000000020a';
const MEETING_B = '00000000-0000-4000-8000-00000000020b';
const DEAL_A = '00000000-0000-4000-8000-00000000030a';
const DEAL_B = '00000000-0000-4000-8000-00000000030b';
const PARTY_A = '00000000-0000-4000-8000-00000000040a';
const RESULT_A = '00000000-0000-4000-8000-00000000050a';
const RESULT_B = '00000000-0000-4000-8000-00000000050b';

const systemActor = (): QueryContext['actor'] => ({ type: 'system', component: 'worker' });
const userActor = (userId = USER_ID): QueryContext['actor'] => ({ type: 'user', userId, aal: 'aal1' });

interface MockDbState {
  readOnly?: 'on' | 'off';
  outboxEvent?: { type: string; payload: unknown } | null;
  dyBundleSourceRow?: Record<string, unknown> | null;
  readableMeetingIds?: string[];
  visibleMeetings?: Array<{
    meeting_id: string;
    meeting_title: string;
    meeting_updated_at: string;
    visibility: string;
    result_id: string;
    result_updated_at: string;
    action_items: unknown;
  }>;
  meetingLinks?: Array<{ meeting_id: string; deal_id: string }>;
  snapshots?: Array<{
    meeting_id: string;
    meeting_title: string;
    meeting_updated_at: string;
    result_id: string;
    result_updated_at: string;
    published_at: Date | string | null;
    action_items: unknown;
  }>;
  orgPublishedIds?: string[];
  orgVersionBytes?: Uint8Array | null;
  upcomingRows?: Array<{
    meeting_id: string;
    party_id: string | null;
    deal_id: string | null;
    starts_at: Date | string | null;
  }>;
  briefVisibleRows?: Array<{
    id: string;
    starts_at: Date | string | null;
  }>;
}

function createHarness(
  state: MockDbState = {},
  opts: {
    actor?: QueryContext['actor'];
    role?: MemberRole | null;
    now?: Date | undefined;
  } = {},
) {
  const queries: CompiledQuery[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await Promise.resolve();
        queries.push(compiled);
        const lower = compiled.sql.toLowerCase();

        if (lower.includes("current_setting('transaction_read_only'")) {
          return { rows: [{ ro: state.readOnly ?? 'off' }] as R[] };
        }
        if (lower.includes('pg_advisory_xact_lock')) {
          return { rows: [] as R[] };
        }
        if (lower.includes('outbox_event')) {
          return { rows: (state.outboxEvent ? [state.outboxEvent] : []) as R[] };
        }
        if (lower.includes('ludy_meetings.dy_bundle_meeting_source(')) {
          return { rows: (state.dyBundleSourceRow ? [{ minutes: state.dyBundleSourceRow }] : []) as R[] };
        }
        if (lower.includes('ludy_meetings.meeting_link')) {
          return { rows: (state.meetingLinks ?? []) as R[] };
        }
        if (lower.includes('ludy_meetings.is_org_minutes_meeting(')) {
          return { rows: (state.orgPublishedIds ?? []).map((id) => ({ id })) as R[] };
        }
        if (lower.includes('ludy_meetings.org_minutes_version_sha256(')) {
          return { rows: [{ version_bytes: state.orgVersionBytes ?? null }] as R[] };
        }
        if (lower.includes('ludy_meetings.pre_meeting_brief_upcoming(')) {
          return { rows: (state.upcomingRows ?? []) as R[] };
        }
        if (lower.includes('m.started_at as starts_at')) {
          return { rows: (state.briefVisibleRows ?? []) as R[] };
        }
        if (lower.includes('r.updated_at as published_at')) {
          return { rows: (state.snapshots ?? []) as R[] };
        }
        if (lower.includes('m.visibility') && lower.includes('ludy_meetings.meeting_result')) {
          return { rows: (state.visibleMeetings ?? []) as R[] };
        }
        if (lower.includes('select m.id') && lower.includes('from ludy_meetings.meeting m')) {
          return { rows: (state.readableMeetingIds ?? []).map((id) => ({ id })) as R[] };
        }
        return { rows: [] as R[] };
      } finally {
        inFlight -= 1;
      }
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

  const trx = db as unknown as Transaction<Database>;
  const ctxObj: Record<string, unknown> = {
    orgId: ORG_ID,
    actor: opts.actor ?? systemActor(),
    role: opts.role === undefined ? ('owner' as const) : opts.role,
    trx,
    query: async () => ({ status: 'not_installed' as const }),
    reviserOf: () => null,
    agent: null,
  };
  if (opts.now !== undefined) {
    ctxObj.now = opts.now;
  }

  return {
    ctx: ctxObj as unknown as QueryContext,
    trx,
    queries,
    getMaxInFlight: () => maxInFlight,
  };
}

describe('pure UUID, timestamp, and text hygiene helpers (#11315)', () => {
  it('canonicalizes, deduplicates preserving order, and caps UUID lists', () => {
    expect(canonicalUuid(`  ${MEETING_A.toUpperCase()}  `)).toBe(MEETING_A);
    expect(
      canonicalizeUuidList([
        ` ${MEETING_B.toUpperCase()} `,
        '',
        '   ',
        MEETING_A.toUpperCase(),
        MEETING_B,
        MEETING_A,
      ]),
    ).toEqual([MEETING_B, MEETING_A]);

    const many = Array.from({ length: 260 }, (_, idx) => {
      const tail = idx.toString(16).padStart(12, '0');
      return `00000000-0000-4000-8000-${tail}`.toUpperCase();
    });
    const capped = canonicalizeUuidList(many);
    expect(capped).toHaveLength(200);
    expect(capped[0]).toBe('00000000-0000-4000-8000-000000000000');
    expect(capped[199]).toBe(`00000000-0000-4000-8000-${(199).toString(16).padStart(12, '0')}`);
  });

  it('guards timestamp conversions against null, malformed, and out-of-range values', () => {
    expect(parseValidDate(null)).toBeNull();
    expect(parseValidDate(undefined)).toBeNull();
    expect(parseValidDate('')).toBeNull();
    expect(parseValidDate('not-a-date')).toBeNull();
    expect(parseValidDate(new Date('invalid'))).toBeNull();
    expect(parseValidDate(new Date('10000-01-01T00:00:00Z'))).toBeNull();
    expect(parseValidDate(new Date('9999-12-31T20:00:00.000Z'))).toBeNull();
    expect(toSafeIsoTimestamp(null)).toBeNull();
    expect(toSafeIsoTimestamp('invalid-ts')).toBeNull();
    expect(toSafeIsoTimestamp(new Date('2026-06-14T18:30:00.000Z'))).toBe('2026-06-14T18:30:00.000Z');
    expect(toSafeIsoTimestamp('2026-06-15T01:30:00+07:00')).toBe('2026-06-14T18:30:00.000Z');
  });

  it('strips lone surrogates, C0/C1 controls, BiDi overrides, zero-width chars and normalizes to NFC in cut()', () => {
    const dirty = `  Ho\u0323p\u200B \u202Eba\u0301o\u0007 gia\u0301\u0090 \uD800Q3\uDC00\n\tcho kha\u0301ch  `;
    expect(sanitizeBundleText(dirty)).toBe('Họp báo giá Q3 cho khách');
    expect(cut(dirty, 11)).toBe('Họp báo giá');
    // Code-point truncation never splits an astral pair into a lone surrogate.
    expect(cut('A😀B', 2)).toBe('A😀');
  });
});

describe('dyBundleMeetingSourceQuery hardening (#11315)', () => {
  // 2026-06-14T18:30:00Z is 2026-06-15 01:30 in Vietnam (UTC+7).
  const fixedNow = new Date('2026-06-14T18:30:00.000Z');

  it('uses ctx.now for publishedAt (meetingId mode) and heldOn fallback when timestamps are invalid', async () => {
    const h = createHarness(
      {
        dyBundleSourceRow: {
          meetingId: MEETING_A.toUpperCase(),
          title: 'Ho\u0323p\u200B \u202Ech\u0000o\u0302\u0301t\uD800 deal',
          startedAt: 'not-a-valid-date',
          createdAt: 'also-invalid',
          resultId: RESULT_A.toUpperCase(),
          resultUpdatedAt: '2026-06-14T18:00:00.000000Z',
          summary: 'To\u0301m ta\u0306\u0301t\u200C\u0090\u202E no\u0323\u0302i dung',
          decisions: ['Cho\u0302\u0301t gia\u0301\u200B go\u0301i na\u0306m'],
          actionItemTitles: ['Gu\u031b\u0309i ho\u031b\u0323p đo\u0302\u0300ng'],
          dealIds: [` ${DEAL_A.toUpperCase()} `, DEAL_A],
          publishedActionKeys: [['00000000-0000-4000-8000-00000000060A', 'Gửi hợp đồng']],
          snapshotStamp: { meetingUpdatedAt: '2026-06-14T18:00:00.000000Z' },
        },
      },
      { actor: systemActor(), now: fixedNow },
    );

    const out = await dyBundleMeetingSourceQuery.handler(h.ctx, { meetingId: MEETING_A.toUpperCase() });
    expect(out).not.toBeNull();
    expect(out?.meetingId).toBe(MEETING_A);
    expect(out?.publishedAt).toBe('2026-06-14T18:30:00.000Z');
    expect(out?.heldOn).toBe('2026-06-15');
    expect(out?.dealIds).toEqual([DEAL_A]);
    expect(out?.title).toBe('Họp chốt deal');
    expect(out?.summary).toBe('Tóm tắt nội dung');
    expect(out?.decisions).toEqual(['Chốt giá gói năm']);
    expect(out?.actionItems).toEqual(['Gửi hợp đồng']);
    expect(h.getMaxInFlight()).toBe(1);
  });

  it('rejects decisions and action items obfuscated with zero-width, BiDi, control, or lone-surrogate chars', async () => {
    const h = createHarness(
      {
        dyBundleSourceRow: {
          meetingId: MEETING_A,
          title: 'Họp triển khai',
          startedAt: '2026-06-14T10:00:00.000Z',
          createdAt: '2026-06-14T09:00:00.000Z',
          resultId: RESULT_A,
          resultUpdatedAt: '2026-06-14T10:30:00.000000Z',
          summary: 'Thống nhất lịch giao hàng',
          decisions: [
            'Gọi lại 091\u200B234\u200C567\u200D8 trước thứ Sáu',
            'Gửi báo giá tới \u202Esales\u200B@\u200Cexample.com\u202C',
            'Liên hệ số 0987\u00AD654\u034F321\uD800 ngay',
            'Gửi tài liệu cho a@example.com\u0000sớm',
            `${'Kế hoạch '.repeat(22)}0912345678`,
            'Chốt phạm vi giai đoạn 1',
          ],
          actionItemTitles: [
            'Nhắn 090\u2060123\uFEFF4567 xác nhận',
            'Email \u2066khach@example.com\u2069 hợp đồng',
            '\u200B\u202E\u0000\uD800',
            'Chuẩn bị bản trình bày tuần sau',
          ],
          dealIds: [DEAL_A],
          publishedActionKeys: [],
          snapshotStamp: { meetingUpdatedAt: '2026-06-14T10:30:00.000000Z' },
        },
      },
      { actor: systemActor(), now: fixedNow },
    );

    const out = await dyBundleMeetingSourceQuery.handler(h.ctx, { meetingId: MEETING_A });
    expect(out?.decisions).toEqual(['Chốt phạm vi giai đoạn 1']);
    expect(out?.actionItems).toEqual(['Chuẩn bị bản trình bày tuần sau']);
  });

  it('canonicalizes uppercase eventId and payload meetingId in eventId mode', async () => {
    const h = createHarness(
      {
        outboxEvent: {
          type: MINUTES_PUBLISHED_EVENT,
          payload: {
            meetingId: MEETING_A.toUpperCase(),
            publishedAt: '2026-06-14T19:00:00.000Z',
          },
        },
        dyBundleSourceRow: {
          meetingId: MEETING_A,
          title: 'Họp định kỳ',
          startedAt: null,
          createdAt: '2026-06-14T18:00:00.000Z',
          resultId: RESULT_A,
          resultUpdatedAt: '2026-06-14T19:00:00.000000Z',
          summary: 'Tóm tắt',
          decisions: [],
          actionItemTitles: [],
          dealIds: [DEAL_A],
          publishedActionKeys: [],
        },
      },
      { actor: systemActor(), now: fixedNow },
    );

    const out = await dyBundleMeetingSourceQuery.handler(h.ctx, { eventId: EVENT_ID.toUpperCase() });
    expect(out).not.toBeNull();
    expect(out?.meetingId).toBe(MEETING_A);
    expect(out?.publishedAt).toBe('2026-06-14T19:00:00.000Z');
    expect(out?.heldOn).toBe('2026-06-15');
    const outboxQuery = h.queries.find((q) => q.sql.toLowerCase().includes('outbox_event'));
    expect(outboxQuery?.parameters).toContain(EVENT_ID);
  });
});

describe('dyBundleMeetingsVisibleForUserQuery and helper hardening (#11315)', () => {
  const fixedNow = new Date('2026-06-14T18:30:00.000Z');
  const expectedVnDay = '2026-06-15';

  it('threads ctx.now retention date, canonicalizes uppercase UUIDs, and preserves canonical lock sort order', async () => {
    const h = createHarness(
      {
        readableMeetingIds: [MEETING_B.toUpperCase(), MEETING_A.toUpperCase()],
        visibleMeetings: [
          {
            meeting_id: MEETING_A,
            meeting_title: 'Meeting A',
            meeting_updated_at: '2026-06-14T10:00:00.000000Z',
            visibility: 'org',
            result_id: RESULT_A,
            result_updated_at: '2026-06-14T10:05:00.000000Z',
            action_items: [],
          },
          {
            meeting_id: MEETING_B,
            meeting_title: 'Meeting B',
            meeting_updated_at: '2026-06-14T11:00:00.000000Z',
            visibility: 'attendees',
            result_id: RESULT_B,
            result_updated_at: '2026-06-14T11:05:00.000000Z',
            action_items: [],
          },
        ],
        meetingLinks: [
          { meeting_id: MEETING_A, deal_id: DEAL_A },
          { meeting_id: MEETING_B, deal_id: DEAL_B },
        ],
      },
      { actor: userActor(), now: fixedNow },
    );

    const res = await dyBundleMeetingsVisibleForUserQuery.handler(h.ctx, {
      checks: [
        { meetingId: MEETING_B.toUpperCase(), dealId: DEAL_B.toUpperCase() },
        { meetingId: MEETING_A.toUpperCase(), dealId: DEAL_A.toUpperCase() },
        { meetingId: MEETING_A, dealId: DEAL_A },
      ],
      lockShare: true,
    });

    expect(res.visibleKeys).toEqual([`${MEETING_B}:${DEAL_B}`, `${MEETING_A}:${DEAL_A}`]);
    expect(res.restrictedKeys).toEqual([`${MEETING_B}:${DEAL_B}`]);
    expect(Object.keys(res.versionsByKey).sort()).toEqual([`${MEETING_A}:${DEAL_A}`, `${MEETING_B}:${DEAL_B}`]);

    const lockQueries = h.queries.filter((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock_shared'));
    expect(lockQueries).toHaveLength(2);
    expect(lockQueries[0]?.parameters[0]).toBe(`meetings.dy_bundle:${ORG_ID}:${MEETING_A}`);
    expect(lockQueries[1]?.parameters[0]).toBe(`meetings.dy_bundle:${ORG_ID}:${MEETING_B}`);

    const retentionQueries = h.queries.filter((q) => q.sql.includes('text_retention_date'));
    expect(retentionQueries.length).toBeGreaterThanOrEqual(2);
    for (const q of retentionQueries) {
      expect(q.parameters).toContain(expectedVnDay);
    }
    expect(h.getMaxInFlight()).toBe(1);
  });

  it('applies text_retention_date, UUID canonicalization, batch cap (200), and safe timestamps in readPublishedMeetingSnapshots', async () => {
    const h = createHarness({
      snapshots: [
        {
          meeting_id: MEETING_A.toUpperCase(),
          meeting_title: 'Snapshot A',
          meeting_updated_at: '2026-06-14T10:00:00.000000Z',
          result_id: RESULT_A.toUpperCase(),
          result_updated_at: '2026-06-14T10:05:00.000000Z',
          published_at: new Date('invalid'),
          action_items: [],
        },
        {
          meeting_id: MEETING_B,
          meeting_title: 'Snapshot B',
          meeting_updated_at: '2026-06-14T11:00:00.000000Z',
          result_id: RESULT_B,
          result_updated_at: 'not-a-timestamp',
          published_at: 'not-a-timestamp',
          action_items: [],
        },
      ],
    });

    const inputIds = [
      `  ${MEETING_B.toUpperCase()}  `,
      MEETING_A.toUpperCase(),
      MEETING_A,
      ...Array.from({ length: 220 }, (_, i) => `00000000-0000-4000-8000-${(i + 1000).toString(16).padStart(12, '0')}`),
    ];
    const snaps = await readPublishedMeetingSnapshots(h.trx, ORG_ID, inputIds, fixedNow);

    expect(h.queries).toHaveLength(1);
    expect(h.queries[0]?.sql).toContain('m.text_retention_date IS NULL OR m.text_retention_date >');
    expect(h.queries[0]?.parameters[1]).toHaveLength(200);
    expect(h.queries[0]?.parameters[2]).toBe(expectedVnDay);

    expect(snaps.get(MEETING_A)?.id).toBe(MEETING_A);
    // Falls back to SQL-formatted result_updated_at when published_at is Invalid Date.
    expect(snaps.get(MEETING_A)?.publishedAt).toBe('2026-06-14T10:05:00.000Z');
    // Never throws RangeError when both published_at and result_updated_at are invalid.
    expect(snaps.get(MEETING_B)?.publishedAt).toBe('');
  });

  it('canonicalizes, deduplicates, and caps batch IDs in filterOrgPublishedMeetingIds and readOrgPublishedMinutesVersionHash', async () => {
    const h = createHarness({
      orgPublishedIds: [MEETING_B.toUpperCase(), MEETING_A.toUpperCase()],
      orgVersionBytes: new Uint8Array([0xab, 0xcd]),
    });

    const ids = [
      ` ${MEETING_B.toUpperCase()} `,
      MEETING_A.toUpperCase(),
      MEETING_B,
      ...Array.from({ length: 220 }, (_, i) => `00000000-0000-4000-8000-${(i + 2000).toString(16).padStart(12, '0')}`),
    ];
    const filtered = await filterOrgPublishedMeetingIds(h.trx, ORG_ID, ids);
    expect(filtered).toEqual([MEETING_B, MEETING_A]);
    const filterParams = h.queries[0]?.parameters[0] as string[] | undefined;
    expect(filterParams).toHaveLength(200);
    expect(filterParams?.[0]).toBe(MEETING_B);
    expect(filterParams?.[1]).toBe(MEETING_A);

    const hash = await readOrgPublishedMinutesVersionHash(h.trx, ORG_ID, `  ${MEETING_A.toUpperCase()}  `);
    expect(hash).toBe('abcd');
    expect(h.queries[1]?.parameters[1]).toBe(MEETING_A);

    expect(await readOrgPublishedMinutesVersionHash(h.trx, ORG_ID, '   ')).toBeNull();
  });
});

describe('preMeetingBriefUpcomingQuery and preMeetingBriefVisibleForUserQuery hardening (#11315)', () => {
  const fixedNow = new Date('2026-06-14T18:30:00.000Z');
  const expectedVnDay = '2026-06-15';

  it('short-circuits preMeetingBriefUpcomingQuery to [] on inverted or invalid window without querying SQL', async () => {
    const h = createHarness({}, { actor: systemActor() });

    const inverted = await preMeetingBriefUpcomingQuery.handler(h.ctx, {
      from: '2026-06-15T10:00:00.000Z',
      to: '2026-06-15T09:00:00.000Z',
    });
    expect(inverted).toEqual([]);

    const badFrom = await preMeetingBriefUpcomingQuery.handler(h.ctx, {
      from: 'invalid-date',
      to: '2026-06-15T09:00:00.000Z',
    });
    expect(badFrom).toEqual([]);

    const badTo = await preMeetingBriefUpcomingQuery.handler(h.ctx, {
      from: '2026-06-15T09:00:00.000Z',
      to: 'invalid-date',
    });
    expect(badTo).toEqual([]);

    expect(h.queries).toHaveLength(0);
  });

  it('clamps limit to 1..100, canonicalizes IDs, and filters rows with invalid/null starts_at in preMeetingBriefUpcomingQuery', async () => {
    const h = createHarness(
      {
        upcomingRows: [
          {
            meeting_id: MEETING_A.toUpperCase(),
            party_id: PARTY_A.toUpperCase(),
            deal_id: DEAL_A.toUpperCase(),
            starts_at: '2026-06-15T08:00:00.000Z',
          },
          {
            meeting_id: MEETING_B,
            party_id: null,
            deal_id: null,
            starts_at: null,
          },
          {
            meeting_id: MEETING_B,
            party_id: null,
            deal_id: null,
            starts_at: new Date('invalid'),
          },
        ],
      },
      { actor: systemActor() },
    );

    const rowsHigh = await preMeetingBriefUpcomingQuery.handler(h.ctx, {
      from: '2026-06-15T00:00:00.000Z',
      to: '2026-06-16T00:00:00.000Z',
      limit: 500,
    });
    expect(rowsHigh).toEqual([
      {
        meetingId: MEETING_A,
        partyId: PARTY_A,
        dealId: DEAL_A,
        startsAt: '2026-06-15T08:00:00.000Z',
      },
    ]);
    expect(h.queries[0]?.parameters[3]).toBe(100);

    await preMeetingBriefUpcomingQuery.handler(h.ctx, {
      from: '2026-06-15T00:00:00.000Z',
      to: '2026-06-16T00:00:00.000Z',
      limit: 0,
    });
    expect(h.queries[1]?.parameters[3]).toBe(1);
  });

  it('requires non-null started_at and unexpired text_retention_date using ctx.now, canonicalizes UUIDs, and filters null/invalid starts_at in preMeetingBriefVisibleForUserQuery', async () => {
    const h = createHarness(
      {
        briefVisibleRows: [
          { id: MEETING_A.toUpperCase(), starts_at: new Date('2026-06-15T09:00:00.000Z') },
          { id: MEETING_B, starts_at: null },
          { id: MEETING_B, starts_at: 'not-a-timestamp' },
        ],
      },
      { actor: userActor(USER_ID.toUpperCase()), now: fixedNow },
    );

    const out = await preMeetingBriefVisibleForUserQuery.handler(h.ctx, {
      meetingIds: [` ${MEETING_A.toUpperCase()} `, MEETING_A, MEETING_B.toUpperCase()],
    });

    expect(out).toEqual({
      visible: [{ id: MEETING_A, startsAt: '2026-06-15T09:00:00.000Z' }],
    });
    expect(h.queries).toHaveLength(1);
    const q = h.queries[0]!;
    expect(q.sql).toContain('m.started_at IS NOT NULL');
    expect(q.sql).toContain('m.text_retention_date IS NULL OR m.text_retention_date >');
    expect(q.parameters[1]).toEqual([MEETING_A, MEETING_B]);
    expect(q.parameters[2]).toBe(expectedVnDay);
    expect(q.parameters[3]).toBe(USER_ID);
    expect(q.parameters[4]).toBe(USER_ID);
    expect(h.getMaxInFlight()).toBe(1);
  });
});
