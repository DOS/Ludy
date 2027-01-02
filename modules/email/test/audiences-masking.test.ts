// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #14447 items 4 & 7:
// - Item 4: skip SQL COUNT(DISTINCT ...) on non-masking callers (computeAudienceCounts) and ordinary segments.
// - Item 7: unify MCP k-anonymity masking on distinct canonical party count across both loyalty and behaviour segments.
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
import { EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE, type EmailSegmentFilter } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';
import {
  computeAudienceCounts,
  computeAudienceStats,
  hasLoyaltySegmentFilter,
  requiresMcpSegmentPrivacyMask,
  type AudienceQueryContext,
  type AudienceRow,
} from '../src/audiences.ts';
import { maskMcpAudienceMemberCount, mcpEmailAudiences, mcpEmailSegmentPresets } from '../src/mcp.ts';

const ORG_ID = '00000000-0000-7000-8000-000000000001';
const TOPIC_ID = '00000000-0000-7000-8000-000000000010';
const PARTY_A = '00000000-0000-7000-8000-000000000101';
const PARTY_B = '00000000-0000-7000-8000-000000000102';
const NOW = new Date('2027-01-02T09:00:00.000Z');

function makeAudienceRow(overrides: Partial<AudienceRow> & Pick<AudienceRow, 'id' | 'kind' | 'name'>): AudienceRow {
  return {
    description: null,
    filter: {},
    archived_at: null,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function createMockTrx(responder: (compiled: CompiledQuery) => unknown[]) {
  const queries: CompiledQuery[] = [];
  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      return { rows: responder(compiled) as R[] };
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
  return { trx: db as unknown as Transaction<Database>, queries };
}

function makeAudienceCtx(
  trx: Transaction<Database>,
  queryImpl?: AudienceQueryContext['query'],
): AudienceQueryContext {
  return {
    orgId: ORG_ID,
    trx,
    installed: (mod) => mod === 'crm',
    appEnabled: async () => true,
    query:
      queryImpl ??
      (async (name) => {
        if (name === 'crm.segment.behaviour_parties') {
          return { status: 'ok', value: { partyIds: [PARTY_A, PARTY_B] } } as never;
        }
        if (name === 'crm.segment.loyalty_parties') {
          return { status: 'ok', value: { partyIds: [PARTY_A, PARTY_B], nextAfterPartyId: null } } as never;
        }
        return { status: 'ok', value: { partyIds: [] } } as never;
      }),
  };
}

describe('Email segment privacy-mask predicates & masking policy (#14447 item 7)', () => {
  it('identifies loyalty filters and privacy-masked segments accurately', () => {
    const ordinaryFilters: EmailSegmentFilter[] = [
      {},
      { partyKind: 'person' },
      { topicId: TOPIC_ID, verifiedOnly: true, sourceTrust: 'user' },
      { hasTaxCode: true, dealStatus: 'open', createdWithinDays: 30 },
    ];
    for (const f of ordinaryFilters) {
      expect(hasLoyaltySegmentFilter(f)).toBe(false);
      expect(requiresMcpSegmentPrivacyMask(f)).toBe(false);
    }

    const loyaltyFilters: EmailSegmentFilter[] = [
      { loyaltyTiers: ['gold'] },
      { minLtv: '5000000' },
      { repeatBuyer: true },
      { repeatBuyer: false },
    ];
    for (const f of loyaltyFilters) {
      expect(hasLoyaltySegmentFilter(f)).toBe(true);
      expect(requiresMcpSegmentPrivacyMask(f)).toBe(true);
    }

    const behaviourFilter: EmailSegmentFilter = { behaviour: { preset: 'bought', withinDays: 90 } };
    expect(hasLoyaltySegmentFilter(behaviourFilter)).toBe(false);
    expect(requiresMcpSegmentPrivacyMask(behaviourFilter)).toBe(true);

    const combinedFilter: EmailSegmentFilter = {
      behaviour: { preset: 'quoted', withinDays: 30 },
      loyaltyTiers: ['vip'],
    };
    expect(hasLoyaltySegmentFilter(combinedFilter)).toBe(true);
    expect(requiresMcpSegmentPrivacyMask(combinedFilter)).toBe(true);
  });

  it('masks both behaviour and loyalty segments on distinctPartyCount and fails closed when null', () => {
    const ordinary: EmailSegmentFilter = { partyKind: 'person' };
    expect(maskMcpAudienceMemberCount(ordinary, { memberCount: 3, distinctPartyCount: null })).toBe(3);
    expect(maskMcpAudienceMemberCount(ordinary, { memberCount: 0, distinctPartyCount: null })).toBe(0);

    const maskedFilters: EmailSegmentFilter[] = [
      { behaviour: { preset: 'bought', withinDays: 90 } },
      { loyaltyTiers: ['gold'] },
      { minLtv: '10000000' },
      { repeatBuyer: true },
    ];
    for (const f of maskedFilters) {
      // Multi-email / merged-duplicate bypass attempt: >= 10 contact points across only 9 canonical parties -> masked to 0.
      expect(
        maskMcpAudienceMemberCount(f, {
          memberCount: EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE,
          distinctPartyCount: EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE - 1,
        }),
      ).toBe(0);
      expect(
        maskMcpAudienceMemberCount(f, {
          memberCount: EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE + 5,
          distinctPartyCount: EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE - 1,
        }),
      ).toBe(0);
      // Exact threshold: 10 distinct canonical parties -> returns raw memberCount.
      expect(
        maskMcpAudienceMemberCount(f, {
          memberCount: EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE,
          distinctPartyCount: EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE,
        }),
      ).toBe(EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE);
      expect(
        maskMcpAudienceMemberCount(f, {
          memberCount: EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE + 4,
          distinctPartyCount: EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE,
        }),
      ).toBe(EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE + 4);
      // Fail closed if distinctPartyCount was omitted (null).
      expect(
        maskMcpAudienceMemberCount(f, {
          memberCount: EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE + 2,
          distinctPartyCount: null,
        }),
      ).toBe(0);
    }
  });
});

describe('computeAudienceCounts & computeAudienceStats SQL COUNT(DISTINCT) scoping (#14447 item 4)', () => {
  const listAud = makeAudienceRow({ id: '00000000-0000-7000-8000-000000000201', kind: 'list', name: 'Static List' });
  const ordinarySeg = makeAudienceRow({
    id: '00000000-0000-7000-8000-000000000202',
    kind: 'segment',
    name: 'Ordinary Person Segment',
    filter: { partyKind: 'person' },
  });
  const loyaltySeg = makeAudienceRow({
    id: '00000000-0000-7000-8000-000000000203',
    kind: 'segment',
    name: 'Gold Loyalty Segment',
    filter: { loyaltyTiers: ['gold'] },
  });
  const behaviourSeg = makeAudienceRow({
    id: '00000000-0000-7000-8000-000000000204',
    kind: 'segment',
    name: 'Bought 90d Segment',
    filter: { behaviour: { preset: 'bought', withinDays: 90 } },
  });
  const mixedAudiences: readonly AudienceRow[] = [listAud, ordinarySeg, loyaltySeg, behaviourSeg];

  it('skips COUNT(DISTINCT ...) on every audience when called via computeAudienceCounts', async () => {
    let segmentCall = 0;
    const { trx, queries } = createMockTrx((compiled) => {
      if (compiled.sql.includes('from "ludy_email"."audience_member"')) {
        return [{ audience_id: listAud.id, cnt: '6' }];
      }
      segmentCall += 1;
      return [{ cnt: String(segmentCall * 5) }];
    });

    const counts = await computeAudienceCounts(makeAudienceCtx(trx), mixedAudiences);
    expect(counts.get(listAud.id)).toBe(6);
    expect(counts.get(ordinarySeg.id)).toBe(5);
    expect(counts.get(loyaltySeg.id)).toBe(10);
    expect(counts.get(behaviourSeg.id)).toBe(15);

    // 1 grouped list query + 3 segment queries; NONE may pay COUNT(DISTINCT ...).
    expect(queries).toHaveLength(4);
    for (const q of queries) {
      expect(q.sql).not.toMatch(/count\s*\(\s*distinct/i);
    }
  });

  it('computes COUNT(DISTINCT ...) only for behaviour and loyalty segments in privacy_masked mode', async () => {
    let segmentIndex = 0;
    const segmentResponses = [
      [{ cnt: '4' }], // ordinarySeg (no distinct)
      [{ cnt: '10', party_cnt: '9' }], // loyaltySeg (9 canonical parties, 10 emails)
      [{ cnt: '12', party_cnt: '11' }], // behaviourSeg (11 canonical parties, 12 emails)
    ];
    const { trx, queries } = createMockTrx((compiled) => {
      if (compiled.sql.includes('from "ludy_email"."audience_member"')) {
        return [{ audience_id: listAud.id, cnt: '6' }];
      }
      const res = segmentResponses[segmentIndex] ?? [{ cnt: '0' }];
      segmentIndex += 1;
      return res;
    });

    const stats = await computeAudienceStats(makeAudienceCtx(trx), mixedAudiences, {
      distinctPartyCount: 'privacy_masked',
    });

    expect(stats.get(listAud.id)).toEqual({ memberCount: 6, distinctPartyCount: null });
    expect(stats.get(ordinarySeg.id)).toEqual({ memberCount: 4, distinctPartyCount: null });
    expect(stats.get(loyaltySeg.id)).toEqual({ memberCount: 10, distinctPartyCount: 9 });
    expect(stats.get(behaviourSeg.id)).toEqual({ memberCount: 12, distinctPartyCount: 11 });

    expect(queries).toHaveLength(4);
    // List and ordinary segment skip COUNT(DISTINCT ...).
    expect(queries[0]!.sql).not.toMatch(/count\s*\(\s*distinct/i);
    expect(queries[1]!.sql).not.toMatch(/count\s*\(\s*distinct/i);
    // Loyalty and behaviour segments compute distinct canonical party count.
    expect(queries[2]!.sql).toContain('count(DISTINCT COALESCE(p.duplicate_of, p.id))::text');
    expect(queries[3]!.sql).toContain('count(DISTINCT COALESCE(p.duplicate_of, p.id))::text');
  });

  it('enforces unified distinct-party masking and lean non-masked SQL in email.mcp.audiences', async () => {
    const smallBehaviourSeg = makeAudienceRow({
      id: '00000000-0000-7000-8000-000000000205',
      kind: 'segment',
      name: 'Bought 9 people 10 emails',
      filter: { behaviour: { preset: 'bought', withinDays: 90 } },
    });
    const rows: AudienceRow[] = [listAud, ordinarySeg, loyaltySeg, smallBehaviourSeg, behaviourSeg];
    let segIdx = 0;
    const segCounts = [
      [{ cnt: '3' }], // ordinarySeg (unmasked, no COUNT(DISTINCT))
      [{ cnt: '10', party_cnt: '9' }], // loyaltySeg -> masked to 0
      [{ cnt: '10', party_cnt: '9' }], // smallBehaviourSeg -> masked to 0 (aligned with loyalty!)
      [{ cnt: '12', party_cnt: '10' }], // behaviourSeg -> unmasked 12
    ];
    const { trx, queries } = createMockTrx((compiled) => {
      if (compiled.sql.includes('from "ludy_email"."audience"')) return rows;
      if (compiled.sql.includes('from "ludy_email"."audience_member"')) return [{ audience_id: listAud.id, cnt: '4' }];
      const out = segCounts[segIdx] ?? [{ cnt: '0' }];
      segIdx += 1;
      return out;
    });

    const mcpCtx = {
      ...makeAudienceCtx(trx),
      actor: {
        type: 'user',
        userId: '00000000-0000-7000-8000-000000000999',
        aal: 'aal1',
        mcp: {
          grantId: '00000000-0000-7000-8000-000000000888',
          clientId: 'test-client',
          clientName: 'Test MCP',
          scopes: ['ludy.read'],
          kind: 'company',
        },
      },
    } as unknown as QueryContext;

    const result = await mcpEmailAudiences.handler(mcpCtx, {});
    const byId = new Map(result.audiences.map((a) => [a.id, a]));
    expect(byId.get(listAud.id)?.memberCount).toBe(4);
    expect(byId.get(ordinarySeg.id)?.memberCount).toBe(3);
    expect(byId.get(loyaltySeg.id)?.memberCount).toBe(0);
    expect(byId.get(smallBehaviourSeg.id)?.memberCount).toBe(0);
    expect(byId.get(behaviourSeg.id)?.memberCount).toBe(12);

    // Queries: [0]=select audiences, [1]=list counts, [2]=ordinarySeg, [3]=loyaltySeg, [4]=smallBehaviourSeg, [5]=behaviourSeg
    expect(queries).toHaveLength(6);
    expect(queries[1]!.sql).not.toMatch(/count\s*\(\s*distinct/i);
    expect(queries[2]!.sql).not.toMatch(/count\s*\(\s*distinct/i);
    expect(queries[3]!.sql).toContain('count(DISTINCT COALESCE(p.duplicate_of, p.id))::text');
    expect(queries[4]!.sql).toContain('count(DISTINCT COALESCE(p.duplicate_of, p.id))::text');
    expect(queries[5]!.sql).toContain('count(DISTINCT COALESCE(p.duplicate_of, p.id))::text');
  });

  it('masks email.mcp.segment_presets on distinct canonical party count so multi-email parties cannot bypass the minimum', async () => {
    let presetIdx = 0;
    const presetCounts = [
      [{ cnt: '10', party_cnt: '9' }], // bought: 10 emails across 9 distinct parties -> masked!
      [{ cnt: '12', party_cnt: '10' }], // quoted: 12 emails across 10 distinct parties -> eligible, count 12!
      [{ cnt: '3', party_cnt: '3' }], // booked: 3 emails across 3 distinct parties -> masked!
    ];
    const { trx, queries } = createMockTrx(() => {
      const out = presetCounts[presetIdx] ?? [{ cnt: '0', party_cnt: '0' }];
      presetIdx += 1;
      return out;
    });

    const mcpCtx = {
      ...makeAudienceCtx(trx),
      actor: {
        type: 'user',
        userId: '00000000-0000-7000-8000-000000000999',
        aal: 'aal1',
        mcp: {
          grantId: '00000000-0000-7000-8000-000000000888',
          clientId: 'test-client',
          clientName: 'Test MCP',
          scopes: ['ludy.read'],
          kind: 'company',
        },
      },
    } as unknown as QueryContext;

    const result = await mcpEmailSegmentPresets.handler(mcpCtx, { withinDays: 90 });
    expect(result.presets).toEqual([
      { preset: 'bought', eligible: false, belowMinimum: true, count: null },
      { preset: 'quoted', eligible: true, belowMinimum: false, count: 12 },
      { preset: 'booked', eligible: false, belowMinimum: true, count: null },
    ]);
    expect(queries).toHaveLength(3);
    for (const q of queries) {
      expect(q.sql).toContain('count(DISTINCT COALESCE(p.duplicate_of, p.id))::text');
    }
  });
});
