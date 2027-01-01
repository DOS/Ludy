// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only command and query for Ludy Flows Wave 45-1 (#14188):
// finance.flow.fx_revaluation_candidates reuses financeFxRevaluation (modules/finance/src/fx-revaluation.ts)
// to surface monthly/period-end TT133/TT99/international unrealized FX revaluation review items
// grouped strictly by (legalEntityId, currency).
// Zero party names, zero party UUIDs, zero individual invoice details, zero auto-posting of
// FX revaluation vouchers, and zero outbound sends.
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import {
  daysInCalendarMonth,
  zId,
  zLocalDate,
  type AccountingRegime,
  type FxRevaluation,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money, type DecimalValue } from '@ludy/l10n-vn';
import { orgBookCurrency } from './book-currency.ts';
import { canonical } from './domain/money.ts';
import { pendingFxRevaluationProposal, standingFxRevaluationEntries } from './fx-revaluation-entry.ts';
import { financeFxRevaluation } from './fx-revaluation.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';

const FX_CURRENCY_RE = /^[A-Z]{3}$/;
const PERIOD_YM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const ENTITY_BATCH_SIZE = 50;
const MAX_ENTITY_BATCHES = 20;

export interface FlowFxRevaluationCandidate {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly reportingDate: string;
  readonly period: string;
  readonly regime: AccountingRegime;
  readonly destination: FxRevaluation['destination'];
  readonly currency: string;
  readonly bookCurrency: string;
  readonly itemCount: number;
  readonly arCount: number;
  readonly apCount: number;
  readonly arForeignTotal: string;
  readonly apForeignTotal: string;
  readonly arBookTotal: string;
  readonly apBookTotal: string;
  readonly exposureBookTotal: string;
  readonly hasPendingProposal: boolean;
  readonly truncated: boolean;
  readonly runKey: string;
}

// Compact UUID + currency + YYYY-MM run key (44 chars, fitting sched:<flowId>:fx:<runKey> <= 87 <= 160 chars)
// with zero party names, party UUIDs, document IDs, or invoice numbers embedded.
export function compactFxRevaluationRunKey(
  legalEntityId: string,
  currency: string,
  periodYm: string,
): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  return `${compactEntity}:${currency.trim().toLowerCase()}:${periodYm}`;
}

function periodEndDateOf(periodYm: string): string {
  const [yStr, mStr] = periodYm.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const lastDay = daysInCalendarMonth(year, month);
  return `${periodYm}-${String(lastDay).padStart(2, '0')}`;
}

const flowFxRevaluationCandidatesInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  period: z.string().regex(PERIOD_YM_RE).optional(),
  asOfDate: zLocalDate.optional(),
  limit: z.number().int().min(1).max(50).default(25),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
  filterCurrency: z.string().regex(FX_CURRENCY_RE).nullable().optional(),
  afterLegalEntityId: zId.nullable().optional(),
  afterCurrency: z.string().regex(FX_CURRENCY_RE).nullable().optional(),
});

async function evaluateEntityFxRevaluation(
  ctx: QueryContext,
  entity: string,
  params: {
    asOf: string;
    reportingDate: string;
    period: string;
    bookCurrency: string;
    excludedRunKeys: ReadonlySet<string>;
    filterCurrency: string | null;
    afterCurrency: string | null;
    remaining: number;
  },
): Promise<FlowFxRevaluationCandidate[]> {
  const { asOf, reportingDate, period, bookCurrency, excludedRunKeys, filterCurrency, afterCurrency, remaining } =
    params;
  if (remaining <= 0) return [];

  // Standing-entry and pending-proposal tags use the target period's month-end reporting date,
  // separate from the balance-read date (asOf), so vouchers posted for 2026-12-31 are recognized
  // both during lead days (e.g. 2026-12-28) and during grace days (e.g. 2027-01-02).
  const standing = await standingFxRevaluationEntries(ctx, entity, reportingDate);
  if (standing.length > 0) {
    return [];
  }

  const worksheet = await financeFxRevaluation(ctx, {
    asOf,
    legalEntityId: entity,
    rates: [],
    items: [],
    excludedDocumentIds: [],
  });

  const currencyAgg = new Map<
    string,
    {
      arCount: number;
      apCount: number;
      arForeignTotal: DecimalValue;
      apForeignTotal: DecimalValue;
      arBookTotal: DecimalValue;
      apBookTotal: DecimalValue;
    }
  >();

  // Strictly discard documentId, partyId, and label (partyName + series + number) so zero PII ever leaves this handler.
  for (const row of worksheet.rows) {
    if (row.excluded || row.source !== 'invoice') continue;
    const cur = row.currency.trim().toUpperCase();
    if (!FX_CURRENCY_RE.test(cur) || cur === bookCurrency) continue;
    let agg = currencyAgg.get(cur);
    if (!agg) {
      agg = {
        arCount: 0,
        apCount: 0,
        arForeignTotal: money(0),
        apForeignTotal: money(0),
        arBookTotal: money(0),
        apBookTotal: money(0),
      };
      currencyAgg.set(cur, agg);
    }
    if (row.side === 'asset') {
      agg.arCount += 1;
      agg.arForeignTotal = agg.arForeignTotal.plus(money(row.foreignBalance));
      agg.arBookTotal = agg.arBookTotal.plus(money(row.bookVnd));
    } else {
      agg.apCount += 1;
      agg.apForeignTotal = agg.apForeignTotal.plus(money(row.foreignBalance));
      agg.apBookTotal = agg.apBookTotal.plus(money(row.bookVnd));
    }
  }

  if (currencyAgg.size === 0) return [];

  const hasPendingProposal = (await pendingFxRevaluationProposal(ctx, entity, reportingDate)) !== null;
  const sortedCurrencies = [...currencyAgg.keys()].sort();
  const hasFilter = filterCurrency !== null;
  const out: FlowFxRevaluationCandidate[] = [];

  for (const currency of sortedCurrencies) {
    if (out.length >= remaining) break;
    if (afterCurrency !== null && currency <= afterCurrency) continue;
    if (hasFilter && filterCurrency !== currency) continue;
    const agg = currencyAgg.get(currency);
    if (!agg) continue;
    const itemCount = agg.arCount + agg.apCount;
    if (itemCount === 0) continue;

    const runKey = compactFxRevaluationRunKey(entity, currency, period);
    // Apply excludeRunKeys strictly BEFORE checking/filling input.limit so already-dispatched
    // currencies never starve fresh currencies on the same or subsequent entities.
    if (!hasFilter && excludedRunKeys.has(runKey)) continue;

    out.push({
      legalEntityId: entity,
      hasData: true,
      status: 'active',
      asOfDate: asOf,
      reportingDate,
      period,
      regime: worksheet.regime,
      destination: worksheet.destination,
      currency,
      bookCurrency,
      itemCount,
      arCount: agg.arCount,
      apCount: agg.apCount,
      arForeignTotal: canonical(agg.arForeignTotal),
      apForeignTotal: canonical(agg.apForeignTotal),
      arBookTotal: canonical(agg.arBookTotal),
      apBookTotal: canonical(agg.apBookTotal),
      exposureBookTotal: canonical(agg.arBookTotal.plus(agg.apBookTotal)),
      hasPendingProposal,
      truncated: worksheet.truncated,
      runKey,
    });
  }

  return out;
}

async function findFlowFxRevaluationCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowFxRevaluationCandidatesInput>,
): Promise<FlowFxRevaluationCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện việc này');
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return [];
  }

  const bookCurrency = await orgBookCurrency(ctx);
  const today = await databaseToday(ctx.trx);
  const period = input.period ?? (input.asOfDate !== undefined ? input.asOfDate.slice(0, 7) : today.slice(0, 7));
  const reportingDate = periodEndDateOf(period);
  const upperBound = reportingDate < today ? reportingDate : today;
  const asOf = input.asOfDate !== undefined && input.asOfDate < upperBound ? input.asOfDate : upperBound;
  const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));
  const filterCurrency = input.filterCurrency ?? null;

  // Single-entity path: resolve via resolveLegalEntity so cross-org / disallowed entity throws LEGAL_ENTITY_NOT_ALLOWED.
  if (input.legalEntityId) {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    if (input.afterLegalEntityId && (input.afterLegalEntityId !== entity || !input.afterCurrency)) {
      return [];
    }
    const { rows: entityFx } = await sql<{ has_fx: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM ludy_finance.purchase_document d
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.legal_entity_id = ${entity}::uuid
          AND pg_catalog.upper(pg_catalog.btrim(d.currency)) <> ${bookCurrency}
          AND d.foreign_total IS NOT NULL
          AND d.foreign_total > 0
      ) AS has_fx`.execute(ctx.trx);
    if (entityFx[0]?.has_fx !== true) {
      return [];
    }
    return evaluateEntityFxRevaluation(ctx, entity, {
      asOf,
      reportingDate,
      period,
      bookCurrency,
      excludedRunKeys,
      filterCurrency,
      afterCurrency: input.afterCurrency ?? null,
      remaining: input.limit,
    });
  }

  if (input.legalEntityIds && input.legalEntityIds.length === 0) {
    return [];
  }

  // Multi-entity path: filter to entities with foreign-currency documents in SQL BEFORE applying batch
  // limit, and keyset-paginate through all FX-active entities until input.limit is filled so orgs with
  // >50 legal entities never starve entities past #50.
  const results: FlowFxRevaluationCandidate[] = [];
  let cursor: { isDefault: boolean; id: string } | null = null;
  let inclusiveFirst = false;
  if (input.afterLegalEntityId) {
    const anchor = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id', 'is_default'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.afterLegalEntityId)
      .executeTakeFirst();
    if (!anchor) return [];
    cursor = { isDefault: anchor.is_default, id: anchor.id };
    inclusiveFirst = Boolean(input.afterCurrency);
  }
  const idListFilter = input.legalEntityIds
    ? sql`AND le.id = ANY(${sql.val([...input.legalEntityIds])}::uuid[])`
    : sql``;

  for (let batch = 0; batch < MAX_ENTITY_BATCHES && results.length < input.limit; batch += 1) {
    const cursorFilter: RawBuilder<unknown> =
      cursor === null
        ? sql``
        : cursor.isDefault
          ? inclusiveFirst
            ? sql`AND ((le.is_default AND le.id >= ${cursor.id}::uuid) OR NOT le.is_default)`
            : sql`AND ((le.is_default AND le.id > ${cursor.id}::uuid) OR NOT le.is_default)`
          : inclusiveFirst
            ? sql`AND NOT le.is_default AND le.id >= ${cursor.id}::uuid`
            : sql`AND NOT le.is_default AND le.id > ${cursor.id}::uuid`;
    inclusiveFirst = false;

    const queryResult: { rows: Array<{ id: string; is_default: boolean }> } =
      await sql<{ id: string; is_default: boolean }>`
      SELECT le.id, le.is_default
      FROM ludy_kernel.legal_entity le
      WHERE le.org_id = ${ctx.orgId}::uuid
        ${idListFilter}
        ${cursorFilter}
        AND EXISTS (
          SELECT 1 FROM ludy_finance.purchase_document d
          WHERE d.org_id = le.org_id
            AND d.legal_entity_id = le.id
            AND pg_catalog.upper(pg_catalog.btrim(d.currency)) <> ${bookCurrency}
            AND d.foreign_total IS NOT NULL
            AND d.foreign_total > 0
        )
      ORDER BY le.is_default DESC, le.id ASC
      LIMIT ${ENTITY_BATCH_SIZE}`.execute(ctx.trx);
    const entityRows = queryResult.rows;

    if (entityRows.length === 0) break;

    for (const row of entityRows) {
      if (results.length >= input.limit) break;
      const entityAfterCurrency =
        input.afterLegalEntityId === row.id && input.afterCurrency ? input.afterCurrency : null;
      const found = await evaluateEntityFxRevaluation(ctx, row.id, {
        asOf,
        reportingDate,
        period,
        bookCurrency,
        excludedRunKeys,
        filterCurrency,
        afterCurrency: entityAfterCurrency,
        remaining: input.limit - results.length,
      });
      for (const item of found) results.push(item);
    }

    if (entityRows.length < ENTITY_BATCH_SIZE) break;
    const last = entityRows[entityRows.length - 1]!;
    cursor = { isDefault: last.is_default, id: last.id };
  }

  return results;
}

export const financeFlowFxRevaluationCandidatesCommand = defineCommand({
  name: 'finance.flow.fx_revaluation_candidates',
  input: flowFxRevaluationCandidatesInput,
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: findFlowFxRevaluationCandidates,
});

// Read-only system query counterpart to finance.flow.fx_revaluation_candidates so scheduled sweeps
// and dispatch hydration never write nested R0 audit_event rows (#14101).
export const financeFlowFxRevaluationCandidatesQuery = defineQuery({
  name: 'finance.flow.fx_revaluation_candidates_eval',
  input: flowFxRevaluationCandidatesInput,
  access: 'system',
  handler: findFlowFxRevaluationCandidates,
});

export const fxRevaluationFlowCommands = [financeFlowFxRevaluationCandidatesCommand];
export const fxRevaluationFlowQueries = [financeFlowFxRevaluationCandidatesQuery];
