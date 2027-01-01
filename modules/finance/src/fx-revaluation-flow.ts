// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only command and query for Ludy Flows Wave 45-1 (#14188):
// finance.flow.fx_revaluation_candidates reuses financeFxRevaluation (modules/finance/src/fx-revaluation.ts)
// to surface monthly/period-end TT133/TT99/international unrealized FX revaluation review items
// grouped strictly by (legalEntityId, currency).
// Zero party names, zero party UUIDs, zero individual invoice details, zero auto-posting of
// FX revaluation vouchers, and zero outbound sends.
import { sql } from 'kysely';
import { z } from 'zod';
import { zId, zLocalDate, type AccountingRegime, type FxRevaluation } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money, type DecimalValue } from '@ludy/l10n-vn';
import { orgBookCurrency } from './book-currency.ts';
import { canonical } from './domain/money.ts';
import { pendingFxRevaluationProposal, standingFxRevaluationEntries } from './fx-revaluation-entry.ts';
import { financeFxRevaluation } from './fx-revaluation.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';

const FX_CURRENCY_RE = /^[A-Z]{3}$/;

export interface FlowFxRevaluationCandidate {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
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

const flowFxRevaluationCandidatesInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  asOfDate: zLocalDate.optional(),
  limit: z.number().int().min(1).max(50).default(25),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
  filterCurrency: z.string().regex(FX_CURRENCY_RE).nullable().optional(),
});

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
  if (entityIds.length === 0) {
    return [];
  }

  const bookCurrency = await orgBookCurrency(ctx);
  // Skip orgs with zero foreign-currency invoices immediately before running the revaluation worksheet.
  if (entityIds.length > 1) {
    const { rows: orgFx } = await sql<{ has_fx: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM ludy_finance.purchase_document d
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND pg_catalog.upper(pg_catalog.btrim(d.currency)) <> ${bookCurrency}
          AND d.foreign_total IS NOT NULL
          AND d.foreign_total > 0
      ) AS has_fx`.execute(ctx.trx);
    if (orgFx[0]?.has_fx !== true) {
      return [];
    }
  }

  const today = await databaseToday(ctx.trx);
  const asOf = input.asOfDate !== undefined && input.asOfDate < today ? input.asOfDate : today;
  const period = asOf.slice(0, 7);
  const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));
  const hasFilter = Boolean(input.filterCurrency);
  const results: FlowFxRevaluationCandidate[] = [];

  for (const entity of entityIds) {
    if (results.length >= input.limit) break;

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
      continue;
    }

    // Skip entity if an FX revaluation voucher already stands on asOf.
    const standing = await standingFxRevaluationEntries(ctx, entity, asOf);
    if (standing.length > 0) {
      continue;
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

    if (currencyAgg.size === 0) continue;

    const hasPendingProposal = (await pendingFxRevaluationProposal(ctx, entity, asOf)) !== null;
    const sortedCurrencies = [...currencyAgg.keys()].sort();

    for (const currency of sortedCurrencies) {
      if (results.length >= input.limit) break;
      if (hasFilter && input.filterCurrency !== currency) continue;
      const agg = currencyAgg.get(currency);
      if (!agg) continue;
      const itemCount = agg.arCount + agg.apCount;
      if (itemCount === 0) continue;

      const runKey = compactFxRevaluationRunKey(entity, currency, period);
      // Apply excludeRunKeys strictly BEFORE checking/filling input.limit so already-dispatched
      // currencies never starve fresh currencies on the same or subsequent entities.
      if (!hasFilter && excludedRunKeys.has(runKey)) continue;

      results.push({
        legalEntityId: entity,
        hasData: true,
        status: 'active',
        asOfDate: asOf,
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
