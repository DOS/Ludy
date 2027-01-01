// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only command for Ludy Flows Wave 44-1 (#14164):
// finance.flow.overdue_advance_candidates reuses staffAdvances (modules/finance/src/advance-list.ts,
// which merges duplicate parties, excludes reversal entries and reversed entries, and uses
// buildStaffAdvances from domain/advance.ts with daysBetween > 30) to return strictly aggregate
// overdue employee advance (TK 141 under VN TT133/TT99 or 1130 under international regimes) buckets
// per legal entity.
// Zero employee names, zero party UUIDs, zero per-person rows or dates, zero payroll deductions,
// and zero ledger edits.
import { sql } from 'kysely';
import { z } from 'zod';
import { zId } from '@ludy/kernel-contract';
import {
  ADVANCE_OVERDUE_BUCKET_KEYS,
  advanceOverdueBucket,
  type AdvanceOverdueBucketKey,
} from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { staffAdvanceAccountForRegime, staffAdvances } from './advance-list.ts';
import { canonical } from './domain/money.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { bookCurrency } from './payment-reminders.ts';
import { databaseToday } from './period-lock.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const DATE_ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

// Emit oldest overdue buckets first so slot-limited orgs prioritize the most aged advances.
const PRIORITY_BUCKET_ORDER = [
  'over_90',
  '61_90',
  '31_60',
] as const satisfies readonly AdvanceOverdueBucketKey[];

export interface FlowOverdueAdvanceCandidate {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly accountCode: string;
  readonly bucket: AdvanceOverdueBucketKey;
  readonly currency: string;
  readonly bucketBalance: string;
  readonly bucketPersonCount: number;
  readonly maxDaysOpen: number;
  readonly totalOverdueBalance: string;
  readonly totalOverduePersonCount: number;
  readonly unnamedBalance: string;
  readonly overSettledCount: number;
  readonly overSettledTotal: string;
  readonly truncated: boolean;
  readonly runKey: string;
}

export function compactAdvanceOverdueRunKey(
  legalEntityId: string,
  bucket: AdvanceOverdueBucketKey,
  periodYm: string,
): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  return `${compactEntity}:${bucket}:${periodYm}`;
}

const flowOverdueAdvanceCandidatesInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  asOfDate: z.string().regex(DATE_ISO_RE).optional(),
  minOverdueDays: z.number().int().min(31).max(365).default(31),
  limit: z.number().int().min(1).max(50).default(25),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
  filterBucket: z.enum(ADVANCE_OVERDUE_BUCKET_KEYS).nullable().optional(),
});

async function findFlowOverdueAdvanceCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowOverdueAdvanceCandidatesInput>,
): Promise<FlowOverdueAdvanceCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện việc này');
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return [];
  }

  const today = await databaseToday(ctx.trx);
  const asOf = input.asOfDate !== undefined && input.asOfDate < today ? input.asOfDate : today;
  const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));
  const currency = await bookCurrency(ctx);

  const entityIds: string[] = [];
  if (input.legalEntityId) {
    entityIds.push(await resolveLegalEntity(ctx, input.legalEntityId));
  } else if (input.legalEntityIds) {
    if (input.legalEntityIds.length === 0) return [];
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', [...input.legalEntityIds])
      .orderBy('is_default', 'desc')
      .orderBy('id', 'asc')
      .limit(50)
      .execute();
    for (const row of rows) entityIds.push(row.id);
  } else {
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('is_default', 'desc')
      .orderBy('id', 'asc')
      .limit(50)
      .execute();
    for (const row of rows) entityIds.push(row.id);
  }

  const hasFilter = Boolean(input.filterBucket);
  const results: FlowOverdueAdvanceCandidate[] = [];

  for (const entity of entityIds) {
    if (results.length >= input.limit) break;

    const advances = await staffAdvances(ctx, { legalEntityId: entity, asOf });
    const bucketAgg = new Map<
      AdvanceOverdueBucketKey,
      { balance: DecimalValue; personCount: number; maxDaysOpen: number }
    >();
    for (const b of PRIORITY_BUCKET_ORDER) {
      bucketAgg.set(b, { balance: new Decimal(0), personCount: 0, maxDaysOpen: 0 });
    }

    let totalOverdueBalance = new Decimal(0);
    let totalOverduePersonCount = 0;

    // Strictly discard partyId, name, and oldestDate here so zero employee PII ever leaves this handler.
    for (const person of advances.persons) {
      if (!person.isOverdue || person.daysOpen === null) continue;
      if (person.daysOpen < input.minOverdueDays) continue;
      const bucket = advanceOverdueBucket(person.daysOpen);
      if (bucket === null) continue;
      const bal = new Decimal(person.balance);
      if (!bal.greaterThan(0)) continue;
      const agg = bucketAgg.get(bucket);
      if (!agg) continue;
      agg.balance = agg.balance.plus(bal);
      agg.personCount += 1;
      if (person.daysOpen > agg.maxDaysOpen) agg.maxDaysOpen = person.daysOpen;
      totalOverdueBalance = totalOverdueBalance.plus(bal);
      totalOverduePersonCount += 1;
    }

    if (totalOverduePersonCount === 0) continue;

    const { regime } = await effectiveBooksRegime(ctx, entity, asOf);
    const accountCode = staffAdvanceAccountForRegime(regime);
    const totalOverdueBalanceStr = canonical(totalOverdueBalance);

    for (const bucket of PRIORITY_BUCKET_ORDER) {
      if (results.length >= input.limit) break;
      if (hasFilter && input.filterBucket !== bucket) continue;
      const agg = bucketAgg.get(bucket);
      if (!agg || agg.personCount === 0 || !agg.balance.greaterThan(0)) continue;

      const runKey = compactAdvanceOverdueRunKey(entity, bucket, asOf.slice(0, 7));
      // Apply excludeRunKeys strictly BEFORE checking/filling input.limit so already-dispatched
      // buckets never starve freshly overdue buckets on the same or subsequent entities.
      if (!hasFilter && excludedRunKeys.has(runKey)) continue;

      results.push({
        legalEntityId: entity,
        hasData: true,
        status: 'active',
        asOfDate: asOf,
        accountCode,
        bucket,
        currency,
        bucketBalance: canonical(agg.balance),
        bucketPersonCount: agg.personCount,
        maxDaysOpen: agg.maxDaysOpen,
        totalOverdueBalance: totalOverdueBalanceStr,
        totalOverduePersonCount,
        unnamedBalance: advances.unnamed,
        overSettledCount: advances.overSettled.count,
        overSettledTotal: advances.overSettled.total,
        truncated: advances.truncated,
        runKey,
      });
    }
  }

  return results;
}

export const financeFlowOverdueAdvanceCandidatesCommand = defineCommand({
  name: 'finance.flow.overdue_advance_candidates',
  input: flowOverdueAdvanceCandidatesInput,
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: findFlowOverdueAdvanceCandidates,
});

// Read-only system query counterpart to finance.flow.overdue_advance_candidates so scheduled sweeps
// and dispatch hydration never write nested R0 audit_event rows (#14101).
export const financeFlowOverdueAdvanceCandidatesQuery = defineQuery({
  name: 'finance.flow.overdue_advance_candidates_eval',
  input: flowOverdueAdvanceCandidatesInput,
  access: 'system',
  handler: findFlowOverdueAdvanceCandidates,
});

export const advanceOverdueFlowCommands = [financeFlowOverdueAdvanceCandidatesCommand];
export const advanceOverdueFlowQueries = [financeFlowOverdueAdvanceCandidatesQuery];
