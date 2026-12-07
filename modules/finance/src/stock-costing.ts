// SPDX-License-Identifier: AGPL-3.0-only
// Per-entity fiscal-year stock costing method (#7039, Refs #2525, #2499; Build 14a):
// - finance.stock_costing.get (every role): reads the entity's costing method for a fiscal year (default monthly_weighted_average),
//   whether any month in that fiscal year is closed (locked), and whether the entity is a household business (Circular 152 notice).
// - finance.stock_costing.set (owners and admins; R2, audited): sets the costing method for an entity and fiscal year;
//   refused with STOCK_COSTING_YEAR_LOCKED (409) once any calendar month in that fiscal year has a closed stock_period.
import { sql } from 'kysely';
import {
  zStockCostingGet,
  zStockCostingSet,
  type StockCostingMethod,
  type StockCostingView,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { stockMoveLockKey } from './domain/stock-close.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const DEFAULT_METHOD: StockCostingMethod = 'monthly_weighted_average';

type ReadCtx = Pick<QueryContext, 'trx' | 'orgId'>;

export async function readStockCostingMethod(ctx: ReadCtx, legalEntityId: string, fiscalYear: number): Promise<StockCostingMethod> {
  const row = await ctx.trx
    .selectFrom('ludy_finance.stock_costing_policy')
    .select('method')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('fiscal_year', '=', fiscalYear)
    .executeTakeFirst();
  return row?.method ?? DEFAULT_METHOD;
}

export async function readStockCostingMethodsForYear(
  ctx: ReadCtx,
  legalEntityIds: readonly string[],
  fiscalYear: number,
): Promise<Map<string, StockCostingMethod>> {
  const map = new Map<string, StockCostingMethod>();
  if (legalEntityIds.length === 0) return map;
  const rows = await ctx.trx
    .selectFrom('ludy_finance.stock_costing_policy')
    .select(['legal_entity_id', 'method'])
    .where('org_id', '=', ctx.orgId)
    .where('fiscal_year', '=', fiscalYear)
    .where('legal_entity_id', 'in', [...legalEntityIds])
    .execute();
  for (const r of rows) map.set(r.legal_entity_id, r.method);
  return map;
}

export async function readStockCostingView(ctx: ReadCtx, legalEntityId: string, fiscalYear: number): Promise<StockCostingView> {
  const [policy, entity, closedInfo] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_finance.stock_costing_policy')
      .select('method')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('fiscal_year', '=', fiscalYear)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select('kind')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', legalEntityId)
      .executeTakeFirst(),
    sql<{ count: string; first_month: string | null }>`
      SELECT pg_catalog.count(*)::text AS count,
             pg_catalog.min(pg_catalog.to_char(p.period_month, 'YYYY-MM')) AS first_month
      FROM ludy_finance.stock_period p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.legal_entity_id = ${legalEntityId}::uuid
        AND pg_catalog.extract(year FROM p.period_month)::int = ${fiscalYear}`.execute(ctx.trx),
  ]);
  const closedMonthsCount = Number(closedInfo.rows[0]?.count ?? '0');
  const firstClosedMonth = closedInfo.rows[0]?.first_month ?? null;
  return {
    legalEntityId,
    fiscalYear,
    method: policy?.method ?? DEFAULT_METHOD,
    locked: closedMonthsCount > 0,
    closedMonthsCount,
    firstClosedMonth,
    isHousehold: entity?.kind === 'household',
  };
}

function yearLockedError(fiscalYear: number): DomainError {
  return new DomainError(
    'STOCK_COSTING_YEAR_LOCKED',
    409,
    `Năm tài chính ${fiscalYear} đã có tháng đóng sổ kho nên không thể đổi phương pháp tính giá xuất kho`,
    { fiscalYear },
  );
}

function isYearLockedPgError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const pg = error as { code?: unknown; message?: unknown };
  return pg.code === '23514' && typeof pg.message === 'string' && pg.message.includes('STOCK_COSTING_YEAR_LOCKED');
}

export const stockCostingGet = defineQuery({
  name: 'finance.stock_costing.get',
  input: zStockCostingGet,
  access: ALL,
  handler: async (ctx, input): Promise<StockCostingView> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const fiscalYear = input.fiscalYear ?? Number((await databaseToday(ctx.trx)).slice(0, 4));
    return readStockCostingView(ctx, legalEntityId, fiscalYear);
  },
});

export const stockCostingSet = defineCommand({
  name: 'finance.stock_costing.set',
  input: zStockCostingSet,
  // Changing costing method affects COGS and inventory valuation for the fiscal year, so it is R2 and restricted to owners/admins.
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<StockCostingView> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${stockMoveLockKey(ctx.orgId, legalEntityId)}, 0))`.execute(ctx.trx);
    const { rows: closed } = await sql<{ exists: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM ludy_finance.stock_period p
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND p.legal_entity_id = ${legalEntityId}::uuid
          AND pg_catalog.extract(year FROM p.period_month)::int = ${input.fiscalYear}
      ) AS exists`.execute(ctx.trx);
    if (closed[0]?.exists) throw yearLockedError(input.fiscalYear);

    const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    try {
      await ctx.trx
        .insertInto('ludy_finance.stock_costing_policy')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          fiscal_year: input.fiscalYear,
          method: input.method,
          set_by: userId,
        })
        .onConflict((oc) =>
          oc.columns(['org_id', 'legal_entity_id', 'fiscal_year']).doUpdateSet({
            method: input.method,
            set_by: userId,
            updated_at: ctx.now,
          }),
        )
        .execute();
    } catch (error: unknown) {
      if (isYearLockedPgError(error)) throw yearLockedError(input.fiscalYear);
      throw error;
    }

    ctx.audit({ legal_entity_id: legalEntityId, fiscal_year: input.fiscalYear, method: input.method });
    return readStockCostingView(ctx, legalEntityId, input.fiscalYear);
  },
});

export const stockCostingCommands = [stockCostingSet];
export const stockCostingQueries = [stockCostingGet];
