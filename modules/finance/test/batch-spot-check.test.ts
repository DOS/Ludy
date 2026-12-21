// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for intake batch-approve spot-check contract, server validation, and audit trail logging
// (Wave 7B-1A, issue #10902, parent epic #10813).
import { describe, expect, it } from 'vitest';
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
import type { Database } from '@ludy/db';
import { zIntakeApproveBatchInput, zIntakeBatchSpotCheck } from '@ludy/kernel-contract';
import { DomainError, type CommandContext } from '@ludy/kernel-runtime';
import { approveIntakeBatch } from '../src/intake.ts';

const ORG_ID = '11111111-1111-4111-8111-000000000001';
const ENTITY_ID = '11111111-1111-4111-8111-000000000002';
const USER_ID = '11111111-1111-4111-8111-000000000003';
const BATCH_ID = '11111111-1111-4111-8111-000000000004';
const FOREIGN_ITEM_ID = '99999999-9999-4999-8999-999999999999';

function makeItemIds(count: number): string[] {
  return Array.from({ length: count }, (_, idx) => {
    const suffix = (idx + 1).toString(16).padStart(12, '0');
    return `a2b2c2d2-2222-4222-8222-${suffix}`;
  });
}

function makeCleanItemRow(id: string, tier: 'tier1_deterministic' | 'tier1_5_memory' = 'tier1_deterministic') {
  return {
    id,
    org_id: ORG_ID,
    legal_entity_id: ENTITY_ID,
    batch_id: BATCH_ID,
    file_id: id,
    filename: `invoice-${id.slice(-4)}.xml`,
    content_type: 'application/xml',
    status: 'classified',
    target_kind: 'purchase_invoice',
    direction: 'purchase',
    confidence_tier: 'high',
    classifier_tier: tier,
    reason: 'ND123 XML',
    warnings: [],
    extracted_preview: null,
    matched_rule_id: null,
    routed_command: null,
    routed_entity_id: null,
    created_by: USER_ID,
    reclassified_by: null,
    reclassified_at: null,
    approved_by: null,
    approved_at: null,
    created_at: new Date('2026-12-20T00:00:00Z'),
    updated_at: new Date('2026-12-20T00:00:00Z'),
  };
}

function createFakeTrx(onQuery: (compiled: CompiledQuery) => unknown[]): {
  trx: Transaction<Database>;
  queries: CompiledQuery[];
} {
  const queries: CompiledQuery[] = [];
  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      return { rows: onQuery(compiled) as R[] };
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
      createDriver: () => driver,
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { trx: db as unknown as Transaction<Database>, queries };
}

function makeApproveFixture(itemIds: string[], opts: { conflictOnItemId?: string } = {}) {
  const audits: Array<Record<string, unknown>> = [];
  const rows = itemIds.map((id, idx) =>
    makeCleanItemRow(id, idx % 2 === 0 ? 'tier1_deterministic' : 'tier1_5_memory'),
  );
  const { trx, queries } = createFakeTrx((compiled) => {
    const text = compiled.sql.toLowerCase();
    if (text.includes('from "ludy_finance"."intake_batch"')) {
      return [{ id: BATCH_ID, legal_entity_id: ENTITY_ID }];
    }
    if (text.includes('from "ludy_finance"."intake_item"') && text.includes('order by')) {
      return rows;
    }
    if (text.includes('update "ludy_finance"."intake_item"')) {
      const targetId = compiled.parameters.find((p) => typeof p === 'string' && itemIds.includes(p)) as
        | string
        | undefined;
      if (opts.conflictOnItemId && targetId === opts.conflictOnItemId) {
        return [];
      }
      return [{ id: targetId ?? itemIds[0] ?? 'updated' }];
    }
    if (text.includes('from "ludy_finance"."intake_item"') && text.includes('limit')) {
      return [];
    }
    return [];
  });
  const ctx = {
    trx,
    orgId: ORG_ID,
    role: 'member',
    actor: { type: 'user', userId: USER_ID, aal: 'aal1', sessionId: 'sess-1' },
    now: new Date('2026-12-20T12:00:00Z'),
    audit: (detail: Record<string, unknown>) => audits.push(detail),
  } as unknown as CommandContext;
  return { ctx, queries, audits };
}

describe('Intake batch-approve spot-check contract schemas (#10902)', () => {
  it('accepts valid spotCheck payloads and remains backward-compatible when omitted', () => {
    const ids = makeItemIds(6);
    expect(zIntakeApproveBatchInput.safeParse({ batchId: BATCH_ID }).success).toBe(true);
    expect(zIntakeApproveBatchInput.safeParse({ batchId: BATCH_ID, itemIds: ids }).success).toBe(true);
    expect(
      zIntakeApproveBatchInput.safeParse({
        batchId: BATCH_ID,
        itemIds: ids,
        spotCheck: {
          sampleItemIds: [ids[0]!, ids[3]!],
          verifiedItemIds: [ids[0]!, ids[3]!],
          sampleRate: '0.20',
          totalBatchCount: 6,
        },
      }).success,
    ).toBe(true);
  });

  it('rejects non-UUIDs, empty arrays, oversized arrays, bad rates, and invalid batch counts at the schema boundary', () => {
    const ids = makeItemIds(2);
    expect(
      zIntakeBatchSpotCheck.safeParse({
        sampleItemIds: ['not-a-uuid'],
        verifiedItemIds: ['not-a-uuid'],
        sampleRate: '0.20',
        totalBatchCount: 2,
      }).success,
    ).toBe(false);

    expect(
      zIntakeBatchSpotCheck.safeParse({
        sampleItemIds: [],
        verifiedItemIds: [],
        sampleRate: '0.20',
        totalBatchCount: 2,
      }).success,
    ).toBe(false);

    const tooMany = makeItemIds(101);
    expect(
      zIntakeBatchSpotCheck.safeParse({
        sampleItemIds: tooMany,
        verifiedItemIds: tooMany,
        sampleRate: '1.00',
        totalBatchCount: 100,
      }).success,
    ).toBe(false);

    expect(
      zIntakeBatchSpotCheck.safeParse({
        sampleItemIds: [ids[0]!],
        verifiedItemIds: [ids[0]!],
        sampleRate: '20%',
        totalBatchCount: 2,
      }).success,
    ).toBe(false);

    expect(
      zIntakeBatchSpotCheck.safeParse({
        sampleItemIds: [ids[0]!],
        verifiedItemIds: [ids[0]!],
        sampleRate: '0.00',
        totalBatchCount: 2,
      }).success,
    ).toBe(false);

    // Requires explicit itemIds whenever spotCheck is supplied so the approved set cannot drift concurrently.
    expect(
      zIntakeApproveBatchInput.safeParse({
        batchId: BATCH_ID,
        spotCheck: {
          sampleItemIds: [ids[0]!],
          verifiedItemIds: [ids[0]!],
          sampleRate: '0.20',
          totalBatchCount: 2,
        },
      }).success,
    ).toBe(false);

    expect(
      zIntakeBatchSpotCheck.safeParse({
        sampleItemIds: [ids[0]!],
        verifiedItemIds: [ids[0]!],
        sampleRate: '0.20',
        totalBatchCount: 0,
      }).success,
    ).toBe(false);

    expect(
      zIntakeBatchSpotCheck.safeParse({
        sampleItemIds: [ids[0]!],
        verifiedItemIds: [ids[0]!],
        sampleRate: '0.20',
        totalBatchCount: 101,
      }).success,
    ).toBe(false);
  });
});

describe('finance.intake.approve_batch spot-check enforcement and audit trail (#10902)', () => {
  it('persists spotCheckedIds, spotCheckSampleSize, spotCheckTotalCount, and spotCheckSampleRate in audit_event.detail', async () => {
    const ids = makeItemIds(10);
    const { ctx, queries, audits } = makeApproveFixture(ids);
    const parsed = approveIntakeBatch.input.parse({
      batchId: BATCH_ID,
      itemIds: ids,
      spotCheck: {
        sampleItemIds: [ids[2]!.toUpperCase(), ids[8]!],
        verifiedItemIds: [ids[8]!, ids[2]!.toUpperCase()],
        sampleRate: '0.20',
        totalBatchCount: 10,
      },
    });

    const out = await approveIntakeBatch.handler(ctx, parsed);
    expect(out.batchId).toBe(BATCH_ID);
    expect(out.approvedIds).toEqual(ids);
    expect(out.batchCompleted).toBe(true);
    expect(queries.filter((q) => q.sql.toLowerCase().includes('update "ludy_finance"."intake_item"'))).toHaveLength(10);
    expect(audits).toEqual([
      {
        entity_type: 'finance.intake_batch',
        batch_id: BATCH_ID,
        approved_count: 10,
        batch_completed: true,
        spotCheckedIds: [ids[8]!, ids[2]!],
        spotCheckSampleSize: 2,
        spotCheckTotalCount: 10,
        spotCheckSampleRate: '0.20',
      },
    ]);
  });

  it('remains fully backward-compatible when spotCheck is omitted by legacy API/test callers', async () => {
    const ids = makeItemIds(3);
    const { ctx, audits } = makeApproveFixture(ids);
    const parsed = approveIntakeBatch.input.parse({
      batchId: BATCH_ID,
      itemIds: ids,
    });

    const out = await approveIntakeBatch.handler(ctx, parsed);
    expect(out.approvedIds).toEqual(ids);
    expect(out.batchCompleted).toBe(true);
    expect(audits).toEqual([
      {
        entity_type: 'finance.intake_batch',
        batch_id: BATCH_ID,
        approved_count: 3,
        batch_completed: true,
      },
    ]);
    expect(Object.keys(audits[0] ?? {})).not.toContain('spotCheckedIds');
  });

  it('rejects incomplete, out-of-batch, duplicate, under-sampled, or mismatched spotCheck payloads before any DB write', async () => {
    const ids = makeItemIds(10);
    const invalidCases: Array<{
      label: string;
      spotCheck: {
        sampleItemIds: string[];
        verifiedItemIds: string[];
        sampleRate: string;
        totalBatchCount: number;
      };
      expectedReason: string;
    }> = [
      {
        label: 'incomplete verification',
        spotCheck: {
          sampleItemIds: [ids[0]!, ids[1]!],
          verifiedItemIds: [ids[0]!],
          sampleRate: '0.20',
          totalBatchCount: 10,
        },
        expectedReason: 'incomplete_verification',
      },
      {
        label: 'verified ID not in sampleItemIds',
        spotCheck: {
          sampleItemIds: [ids[0]!, ids[1]!],
          verifiedItemIds: [ids[0]!, ids[3]!],
          sampleRate: '0.20',
          totalBatchCount: 10,
        },
        expectedReason: 'verified_not_in_sample',
      },
      {
        label: 'sample ID outside approved batch',
        spotCheck: {
          sampleItemIds: [ids[0]!, FOREIGN_ITEM_ID],
          verifiedItemIds: [ids[0]!, FOREIGN_ITEM_ID],
          sampleRate: '0.20',
          totalBatchCount: 10,
        },
        expectedReason: 'sample_not_in_batch',
      },
      {
        label: 'insufficient sample size',
        spotCheck: {
          sampleItemIds: [ids[0]!],
          verifiedItemIds: [ids[0]!],
          sampleRate: '0.20',
          totalBatchCount: 10,
        },
        expectedReason: 'insufficient_sample_size',
      },
      {
        label: 'duplicate sample IDs',
        spotCheck: {
          sampleItemIds: [ids[0]!, ids[0]!],
          verifiedItemIds: [ids[0]!, ids[0]!],
          sampleRate: '0.20',
          totalBatchCount: 10,
        },
        expectedReason: 'duplicate_sample_id',
      },
      {
        label: 'concurrent batch count mismatch',
        spotCheck: {
          sampleItemIds: [ids[0]!],
          verifiedItemIds: [ids[0]!],
          sampleRate: '0.20',
          totalBatchCount: 5,
        },
        expectedReason: 'total_count_mismatch',
      },
      {
        label: 'spoofed sampleRate below 0.20',
        spotCheck: {
          sampleItemIds: [ids[0]!, ids[1]!],
          verifiedItemIds: [ids[0]!, ids[1]!],
          sampleRate: '0.05',
          totalBatchCount: 10,
        },
        expectedReason: 'invalid_sample_rate',
      },
    ];

    for (const tc of invalidCases) {
      const { ctx, queries, audits } = makeApproveFixture(ids);
      const parsed = approveIntakeBatch.input.parse({
        batchId: BATCH_ID,
        itemIds: ids,
        spotCheck: tc.spotCheck,
      });

      let caught: unknown;
      try {
        await approveIntakeBatch.handler(ctx, parsed);
      } catch (err) {
        caught = err;
      }

      expect(caught, tc.label).toBeInstanceOf(DomainError);
      expect(caught, tc.label).toMatchObject({
        code: 'INTAKE_SPOT_CHECK_INVALID',
        status: 400,
        details: { reason: tc.expectedReason },
      });
      // Zero DB writes and zero audit entries on failed validation.
      expect(
        queries.filter((q) => q.sql.toLowerCase().startsWith('update ')),
        tc.label,
      ).toHaveLength(0);
      expect(audits, tc.label).toHaveLength(0);
    }
  });

  it('locks batch and candidate rows FOR UPDATE and guards updates with status + target_kind returning id, throwing 409 on concurrent mutation (#11043)', async () => {
    const ids = makeItemIds(3);
    const { ctx, queries } = makeApproveFixture(ids);
    const parsed = approveIntakeBatch.input.parse({
      batchId: BATCH_ID,
      itemIds: ids,
    });
    await approveIntakeBatch.handler(ctx, parsed);

    const batchSelect = queries.find((q) => q.sql.toLowerCase().includes('from "ludy_finance"."intake_batch"'));
    expect(batchSelect?.sql.toLowerCase()).toContain('for update');

    const candidateSelect = queries.find(
      (q) => q.sql.toLowerCase().includes('from "ludy_finance"."intake_item"') && q.sql.toLowerCase().includes('order by'),
    );
    expect(candidateSelect?.sql.toLowerCase()).toContain('for update of "i"');

    const itemUpdates = queries.filter((q) => q.sql.toLowerCase().includes('update "ludy_finance"."intake_item"'));
    expect(itemUpdates).toHaveLength(3);
    for (const u of itemUpdates) {
      const sqlLower = u.sql.toLowerCase();
      expect(sqlLower).toContain('"status" =');
      expect(sqlLower).toContain('"target_kind" =');
      expect(sqlLower).toContain('returning "id"');
    }

    // Concurrent status/target_kind mutation causing 0 updated rows must fail closed with HTTP 409.
    const conflictFixture = makeApproveFixture(ids, { conflictOnItemId: ids[1] });
    await expect(approveIntakeBatch.handler(conflictFixture.ctx, parsed)).rejects.toMatchObject({
      code: 'INTAKE_ITEM_CONCURRENT_CHANGE',
      status: 409,
    });
    expect(conflictFixture.audits).toHaveLength(0);
  });
});
