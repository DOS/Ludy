// SPDX-License-Identifier: AGPL-3.0-only
// What the alert does with the counts the counting definer returns (#4873): the busiest words first, at most five, none for a word that does not come up. The counting itself is held to the Trackers card's
// (tracker-count.ts) by the database test, which runs the same fixtures through the SQL and through the TS.
import { describe, expect, it } from 'vitest';
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type QueryResult,
} from 'kysely';
import {
  encodeTrackerAlertTerms,
  parseTrackerAlertTerms,
  TRACKER_ALERT_EVENT,
  TRACKER_ALERT_TERMS_MAX,
  zTrackerAlertMail,
} from '@ludy/kernel-contract';
import {
  TRACKER_ALERT_MAX_PAGES,
  TRACKER_ALERT_PAGE,
  nextTrackerAlertCursor,
  topTrackerHits,
  trackerAlertNotice,
  trackerAlertSet,
  truncateOrgName,
} from '../src/tracker-alerts.ts';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

interface RecordedQuery {
  sql: string;
  parameters: readonly unknown[];
}

function makeMockTrx(responder: (query: RecordedQuery) => unknown[]) {
  const queries: RecordedQuery[] = [];
  const connection: DatabaseConnection = {
    async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
      const recorded: RecordedQuery = { sql: compiledQuery.sql, parameters: compiledQuery.parameters };
      queries.push(recorded);
      return { rows: responder(recorded) as R[] };
    },
    streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
      throw new Error('streamQuery not implemented in mock');
    },
  };
  const driver = new DummyDriver();
  driver.acquireConnection = async () => connection;
  const db = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { trx: db as unknown as Parameters<typeof trackerAlertNotice.handler>[0]['trx'], queries };
}

describe('the event type', () => {
  it('is the literal the publish emits (the job-egress analysis reads emits by their literal)', () => {
    expect(TRACKER_ALERT_EVENT).toBe('meetings.tracker.alert');
  });
});

describe('topTrackerHits', () => {
  it('orders the words by how often they came up, the busiest first', () => {
    expect(
      topTrackerHits([
        { term_id: id(2), hits: 2 },
        { term_id: id(1), hits: 3 },
        { term_id: id(3), hits: 1 },
      ]),
    ).toEqual([
      { termId: id(1), count: 3 },
      { termId: id(2), count: 2 },
      { termId: id(3), count: 1 },
    ]);
  });

  it('leaves out a word that did not come up', () => {
    expect(topTrackerHits([{ term_id: id(1), hits: 0 }, { term_id: id(2), hits: 4 }])).toEqual([{ termId: id(2), count: 4 }]);
  });

  it('breaks a tie by id and keeps at most five words', () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({ term_id: id(8 - i), hits: 1 }));
    const hits = topTrackerHits(rows);
    expect(hits).toHaveLength(TRACKER_ALERT_TERMS_MAX);
    expect(hits.map((h) => h.termId)).toEqual([id(1), id(2), id(3), id(4), id(5)]);
  });

  it('is empty when no word came up', () => {
    expect(topTrackerHits([])).toEqual([]);
  });

  it('ignores non-finite and non-positive hit rows and deduplicates by max hits per term_id', () => {
    expect(
      topTrackerHits([
        { term_id: id(1), hits: Number.NaN },
        { term_id: id(1), hits: Number.POSITIVE_INFINITY },
        { term_id: id(1), hits: Number.NEGATIVE_INFINITY },
        { term_id: id(1), hits: -2 },
        { term_id: id(1), hits: 0 },
        { term_id: id(2), hits: 2 },
        { term_id: id(2), hits: 5 },
        { term_id: id(2), hits: 3 },
        { term_id: id(3), hits: 4 },
        { term_id: id(3), hits: Number.POSITIVE_INFINITY },
        { term_id: id(4), hits: 4 },
      ]),
    ).toEqual([
      { termId: id(2), count: 5 },
      { termId: id(3), count: 4 },
      { termId: id(4), count: 4 },
    ]);
  });

  it('keeps deterministic tie-breaking across input permutations', () => {
    const forward = topTrackerHits([
      { term_id: id(1), hits: 2 },
      { term_id: id(2), hits: 2 },
      { term_id: id(3), hits: 2 },
    ]);
    const reversed = topTrackerHits([
      { term_id: id(3), hits: 2 },
      { term_id: id(2), hits: 2 },
      { term_id: id(1), hits: 2 },
    ]);
    expect(forward).toEqual([
      { termId: id(1), count: 2 },
      { termId: id(2), count: 2 },
      { termId: id(3), count: 2 },
    ]);
    expect(reversed).toEqual(forward);
  });
});

describe('truncateOrgName', () => {
  it('truncates on code-point boundaries without splitting surrogate pairs and satisfies zTrackerAlertMail', () => {
    const cases: Array<{ name: string; expected: string }> = [
      { name: `${'A'.repeat(199)}🎉`, expected: 'A'.repeat(199) },
      { name: `${'A'.repeat(198)}🎉B`, expected: `${'A'.repeat(198)}🎉` },
      { name: '🎉'.repeat(150), expected: '🎉'.repeat(100) },
      { name: `${'A'.repeat(198)} 🎉`, expected: 'A'.repeat(198) },
    ];
    for (const { name, expected } of cases) {
      const org = truncateOrgName(name, 'cong-ty');
      expect(org).toBe(expected);
      expect(org.length).toBeLessThanOrEqual(200);
      expect(LONE_SURROGATE_RE.test(org)).toBe(false);
      expect(
        zTrackerAlertMail.parse({
          lang: 'vi',
          org,
          words: 1,
          path: `/cong-ty/meetings/${id(1)}`,
        }).org,
      ).toBe(expected);
    }
  });

  it('strips lone surrogates and falls back to slug when name is blank or only lone surrogates', () => {
    expect(truncateOrgName('Công ty \uD83D Đại Việt', 'dai-viet')).toBe('Công ty  Đại Việt');
    expect(truncateOrgName('   ', 'dai-viet')).toBe('dai-viet');
    expect(truncateOrgName('\uD800\uDC00'.slice(0, 1), 'dai-viet')).toBe('dai-viet');
    expect(LONE_SURROGATE_RE.test(truncateOrgName('Công ty \uD83D', 'dai-viet'))).toBe(false);
  });
});

describe('nextTrackerAlertCursor', () => {
  it('advances only on full pages with strictly increasing cursor ids and exposes a bounded page cap', () => {
    expect(TRACKER_ALERT_MAX_PAGES).toBe(200);
    expect(nextTrackerAlertCursor(null, [], 2)).toBeNull();
    expect(nextTrackerAlertCursor(null, [{ user_id: id(1) }], 2)).toBeNull();
    expect(nextTrackerAlertCursor(null, [{ user_id: id(1) }, { user_id: id(2) }], 2)).toBe(id(2));
    // Stalled cursor (nextAfter === after) stops pagination.
    expect(nextTrackerAlertCursor(id(2), [{ user_id: id(1) }, { user_id: id(2) }], 2)).toBeNull();
    // Regressed cursor (nextAfter < after) also stops pagination.
    expect(nextTrackerAlertCursor(id(5), [{ user_id: id(1) }, { user_id: id(4) }], 2)).toBeNull();
  });
});

describe('trackerAlertSet and trackerAlertNotice hardening (#10402)', () => {
  const orgId = id(900);
  const userId = id(901);
  const meetingId = id(902);
  const eventId = id(903);
  const termId = id(904);
  const fixedNow = new Date('2026-12-20T05:00:00.000Z');

  it('acquires the per-user transaction advisory lock before DELETE/INSERT in trackerAlertSet', async () => {
    const { trx, queries } = makeMockTrx(() => []);
    const audits: unknown[] = [];
    const ctx = {
      trx,
      orgId,
      now: fixedNow,
      actor: { type: 'user' as const, userId, aal: 'aal1' as const },
      audit: (detail: unknown) => {
        audits.push(detail);
      },
    } as unknown as Parameters<typeof trackerAlertSet.handler>[0];

    const state = await trackerAlertSet.handler(ctx, { on: true, language: 'en' });
    expect(state).toEqual({ on: true });
    expect(audits).toEqual([{ on: true }]);
    expect(queries.length).toBeGreaterThanOrEqual(3);
    expect(queries[0]?.sql).toContain('pg_catalog.pg_advisory_xact_lock');
    expect(queries[0]?.sql).toContain('pg_catalog.hashtextextended');
    expect(queries[0]?.parameters).toEqual([`meetings.tracker_alert:${orgId}:${userId}`]);
    expect(queries[1]?.sql.toLowerCase()).toContain('delete from "ludy_meetings"."tracker_alert"');
    expect(queries[2]?.sql.toLowerCase()).toContain('insert into "ludy_meetings"."tracker_alert"');
  });

  it('returns zero counts cleanly on malformed outbox payload without acquiring lockFollowup or querying hits', async () => {
    const { trx, queries } = makeMockTrx((q) => {
      if (q.sql.includes('"ludy_kernel"."outbox_event"')) {
        return [{ id: eventId, type: TRACKER_ALERT_EVENT, payload: { meetingId: 'not-a-uuid' }, actor_type: 'system', actor_id: null }];
      }
      return [];
    });
    const audits: unknown[] = [];
    const ctx = {
      trx,
      orgId,
      now: fixedNow,
      actor: { type: 'system' as const, component: 'test' },
      audit: (detail: unknown) => {
        audits.push(detail);
      },
    } as unknown as Parameters<typeof trackerAlertNotice.handler>[0];

    const result = await trackerAlertNotice.handler(ctx, { eventId });
    expect(result).toEqual({ notified: 0, mailed: 0 });
    expect(audits).toEqual([]);
    expect(queries).toHaveLength(1);
  });

  it('audits eventId and meetingId and returns zero counts cleanly when the tenant row is missing (purged org)', async () => {
    const { trx, queries } = makeMockTrx((q) => {
      if (q.sql.includes('"ludy_kernel"."outbox_event"')) {
        return [{ id: eventId, type: TRACKER_ALERT_EVENT, payload: { meetingId }, actor_type: 'system', actor_id: null }];
      }
      if (q.sql.includes('ludy_meetings.tracker_alert_hits')) {
        return [{ term_id: termId, hits: 3 }];
      }
      if (q.sql.includes('"ludy_kernel"."tenant"')) {
        return [];
      }
      return [];
    });
    const audits: unknown[] = [];
    const ctx = {
      trx,
      orgId,
      now: fixedNow,
      actor: { type: 'system' as const, component: 'test' },
      audit: (detail: unknown) => {
        audits.push(detail);
      },
    } as unknown as Parameters<typeof trackerAlertNotice.handler>[0];

    const result = await trackerAlertNotice.handler(ctx, { eventId });
    expect(result).toEqual({ notified: 0, mailed: 0 });
    expect(audits).toEqual([{ eventId, meetingId }]);
    const hitsQuery = queries.find((q) => q.sql.includes('ludy_meetings.tracker_alert_hits'));
    expect(hitsQuery?.sql).not.toContain('pg_catalog.now()');
    expect(hitsQuery?.parameters).toEqual([orgId, meetingId, fixedNow]);
  });

  it('passes ctx.now to both definers, batches legal-entity lookup once per page, and stops on a stalled cursor', async () => {
    let recipientPagesCalled = 0;
    const fullPage = Array.from({ length: TRACKER_ALERT_PAGE }, (_, idx) => ({ user_id: id(idx + 1), english: false }));
    const { trx, queries } = makeMockTrx((q) => {
      if (q.sql.includes('"ludy_kernel"."outbox_event"')) {
        return [{ id: eventId, type: TRACKER_ALERT_EVENT, payload: { meetingId }, actor_type: 'system', actor_id: null }];
      }
      if (q.sql.includes('ludy_meetings.tracker_alert_hits')) {
        return [{ term_id: termId, hits: 2 }];
      }
      if (q.sql.includes('"ludy_kernel"."tenant"')) {
        return [{ slug: 'cong-ty', name: 'Công ty Thử Nghiệm' }];
      }
      if (q.sql.includes('ludy_meetings.tracker_alert_recipients')) {
        recipientPagesCalled += 1;
        // Page 1 advances from null -> id(500); page 2 stalls at id(500) so the guard must break immediately.
        return fullPage;
      }
      if (q.sql.includes('END AS entity')) {
        return fullPage.map((r) => ({ user_id: r.user_id, entity: null }));
      }
      // Return empty from notifyMembers's tenant_member lookup so no inserts/mails are needed for this pagination test.
      return [];
    });
    const audits: unknown[] = [];
    const ctx = {
      trx,
      orgId,
      now: fixedNow,
      actor: { type: 'system' as const, component: 'test' },
      audit: (detail: unknown) => {
        audits.push(detail);
      },
    } as unknown as Parameters<typeof trackerAlertNotice.handler>[0];

    const result = await trackerAlertNotice.handler(ctx, { eventId });
    expect(result).toEqual({ notified: 0, mailed: 0 });
    expect(audits).toEqual([{ eventId, meetingId }]);
    // Stopped right after page 2 returned the same trailing cursor id(500).
    expect(recipientPagesCalled).toBe(2);
    const recipientQueries = queries.filter((q) => q.sql.includes('ludy_meetings.tracker_alert_recipients'));
    expect(recipientQueries).toHaveLength(2);
    for (const q of recipientQueries) {
      expect(q.sql).not.toContain('pg_catalog.now()');
      expect(q.parameters[2]).toBe(fixedNow);
    }
    expect(recipientQueries[0]?.parameters[3]).toBeNull();
    expect(recipientQueries[1]?.parameters[3]).toBe(id(TRACKER_ALERT_PAGE));
    // Batched legal-entity lookup ran exactly once per recipient page (2 times total, not 2 * 500 = 1000).
    const entityQueries = queries.filter((q) => q.sql.includes('END AS entity'));
    expect(entityQueries).toHaveLength(2);
    expect(entityQueries[0]?.sql).toContain('ANY($2::uuid[])');
  });
});

describe('the notice detail', () => {
  it('writes ids and counts only, and reads back exactly what it wrote', () => {
    const terms = [{ termId: id(1), count: 3 }, { termId: id(2), count: 12 }];
    const detail = encodeTrackerAlertTerms(terms);
    expect(detail).toEqual({ terms: `${id(1)}:3,${id(2)}:12` });
    expect(parseTrackerAlertTerms(detail)).toEqual(terms);
  });

  it('drops a value that is not exactly that shape: never shown', () => {
    for (const bad of [undefined, '', 'giá:3', `${id(1)}:0`, `${id(1)}:3,x`, `${id(1)}:3 `, 7, 'a'.repeat(401)]) expect(parseTrackerAlertTerms({ terms: bad })).toEqual([]);
    expect(parseTrackerAlertTerms(null)).toEqual([]);
  });

  it('keeps at most five words', () => {
    const six = Array.from({ length: 6 }, (_, i) => ({ termId: id(i + 1), count: 1 }));
    expect(parseTrackerAlertTerms(encodeTrackerAlertTerms(six))).toHaveLength(TRACKER_ALERT_TERMS_MAX);
  });
});
