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
  JOURNAL_VOUCHER_KIND,
  daysInCalendarMonth,
  fxRevalKey,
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

interface EligibleFxEntityRow {
  readonly id: string;
  readonly is_default: boolean;
}

interface BatchFxGuards {
  readonly potentialStanding: ReadonlySet<string>;
  readonly pendingProposals: ReadonlySet<string>;
}

function excludedKeysForTargetPeriod(
  excludedRunKeys: ReadonlySet<string>,
  period: string,
  filterCurrency: string | null,
): string[] {
  if (filterCurrency !== null || excludedRunKeys.size === 0) return [];
  const suffix = `:${period}`;
  const out: string[] = [];
  for (const key of excludedRunKeys) {
    if (key.endsWith(suffix)) out.push(key);
  }
  return out;
}

// Batch pre-filter eligible (legal_entity_id, currency) pairs before running per-entity standing-entry
// or full revaluation worksheet queries, skipping invoices outside asOf/rate/amount rules,
// filterCurrency/cursor bounds, and already-dispatched run keys before ENTITY_BATCH_SIZE limit.
async function loadBatchEligibleFxEntities(
  ctx: QueryContext,
  params: {
    entityId?: string;
    legalEntityIds?: readonly string[];
    asOf: string;
    period: string;
    bookCurrency: string;
    filterCurrency: string | null;
    afterLegalEntityId: string | null;
    afterCurrency: string | null;
    excludedKeysForPeriod: readonly string[];
    cursorFilter?: RawBuilder<unknown>;
    limit: number;
  },
): Promise<EligibleFxEntityRow[]> {
  const {
    entityId,
    legalEntityIds,
    asOf,
    period,
    bookCurrency,
    filterCurrency,
    afterLegalEntityId,
    afterCurrency,
    excludedKeysForPeriod,
    cursorFilter,
    limit,
  } = params;

  const entityFilter = entityId
    ? sql`AND le.id = ${entityId}::uuid`
    : legalEntityIds
      ? sql`AND le.id = ANY(${sql.val([...legalEntityIds])}::uuid[])`
      : sql``;
  const filterCurrencySql =
    filterCurrency !== null
      ? sql`AND pg_catalog.upper(pg_catalog.btrim(d.currency)) = ${filterCurrency}`
      : sql``;
  const afterCurrencySql =
    afterLegalEntityId !== null && afterCurrency !== null
      ? sql`AND (le.id <> ${afterLegalEntityId}::uuid OR pg_catalog.upper(pg_catalog.btrim(d.currency)) > ${afterCurrency})`
      : sql``;
  const excludeKeysSql =
    excludedKeysForPeriod.length > 0
      ? sql`AND NOT ((pg_catalog.replace(pg_catalog.lower(le.id::text), '-', '') || ':' || pg_catalog.lower(pg_catalog.btrim(d.currency)) || ':' || ${period}) = ANY(${sql.val([...excludedKeysForPeriod])}::text[]))`
      : sql``;

  const { rows } = await sql<EligibleFxEntityRow>`
    SELECT
      le.id,
      le.is_default
    FROM ludy_kernel.legal_entity le
    WHERE le.org_id = ${ctx.orgId}::uuid
      ${entityFilter}
      ${cursorFilter ?? sql``}
      AND EXISTS (
        SELECT 1
        FROM ludy_finance.purchase_document d
        WHERE d.org_id = le.org_id
          AND d.legal_entity_id = le.id
          AND d.invoice_date <= ${asOf}::date
          AND d.exchange_rate IS NOT NULL
          AND d.foreign_total IS NOT NULL
          AND d.foreign_total > 0
          AND d.total > 0
          AND pg_catalog.upper(pg_catalog.btrim(d.currency)) <> ${bookCurrency}
          AND pg_catalog.upper(pg_catalog.btrim(d.currency)) ~ '^[A-Z]{3}$'
          ${filterCurrencySql}
          ${afterCurrencySql}
          ${excludeKeysSql}
      )
    ORDER BY le.is_default DESC, le.id ASC
    LIMIT ${limit}`.execute(ctx.trx);

  return rows;
}

// Batch-load potential standing revaluation vouchers and pending/approved proposals for one entity
// batch so per-entity evaluation skips standingFxRevaluationEntries (2 queries) when no tagged
// voucher exists and avoids per-entity pendingFxRevaluationProposal queries.
async function loadBatchFxGuards(
  ctx: QueryContext,
  entityIds: readonly string[],
  reportingDate: string,
): Promise<BatchFxGuards> {
  if (entityIds.length === 0) {
    return { potentialStanding: new Set(), pendingProposals: new Set() };
  }
  const revalKey = fxRevalKey(reportingDate);
  const [standingRes, pendingRes] = await Promise.all([
    sql<{ legal_entity_id: string }>`
      SELECT DISTINCT e.legal_entity_id
      FROM ludy_finance.journal_entry e
      WHERE e.org_id = ${ctx.orgId}::uuid
        AND e.legal_entity_id = ANY(${sql.val([...entityIds])}::uuid[])
        AND e.source_type = 'finance.journal_voucher'
        AND e.reverses_entry_id IS NULL
        AND pg_catalog.strpos(e.description, ${revalKey}) > 0
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_finance.journal_entry r
          WHERE r.org_id = e.org_id
            AND r.reverses_entry_id = e.id
            AND r.entry_date <= ${reportingDate}::date
        )`.execute(ctx.trx),
    sql<{ legal_entity_id: string }>`
      SELECT DISTINCT payload->>'legalEntityId' AS legal_entity_id
      FROM ludy_kernel.proposal
      WHERE org_id = ${ctx.orgId}::uuid
        AND kind = ${JOURNAL_VOUCHER_KIND}
        AND status IN ('pending', 'approved')
        AND payload->>'legalEntityId' = ANY(${sql.val([...entityIds])}::text[])
        AND pg_catalog.strpos(payload->>'description', ${revalKey}) > 0`.execute(ctx.trx),
  ]);
  return {
    potentialStanding: new Set(standingRes.rows.map((r) => r.legal_entity_id)),
    pendingProposals: new Set(pendingRes.rows.map((r) => r.legal_entity_id)),
  };
}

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
    skipStandingCheck?: boolean;
    hasPendingProposal?: boolean;
  },
): Promise<FlowFxRevaluationCandidate[]> {
  const {
    asOf,
    reportingDate,
    period,
    bookCurrency,
    excludedRunKeys,
    filterCurrency,
    afterCurrency,
    remaining,
    skipStandingCheck,
    hasPendingProposal: preloadedPendingProposal,
  } = params;
  if (remaining <= 0) return [];

  // Standing-entry and pending-proposal tags use the target period's month-end reporting date,
  // separate from the balance-read date (asOf), so vouchers posted for 2026-12-31 are recognized
  // both during lead days (e.g. 2026-12-28) and during grace days (e.g. 2027-01-02).
  if (!skipStandingCheck) {
    const standing = await standingFxRevaluationEntries(ctx, entity, reportingDate);
    if (standing.length > 0) {
      return [];
    }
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

  const hasPendingProposal =
    preloadedPendingProposal ?? (await pendingFxRevaluationProposal(ctx, entity, reportingDate)) !== null;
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
  const excludedKeysForPeriod = excludedKeysForTargetPeriod(excludedRunKeys, period, filterCurrency);

  // Single-entity path: resolve via resolveLegalEntity so cross-org / disallowed entity throws LEGAL_ENTITY_NOT_ALLOWED.
  if (input.legalEntityId) {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    if (input.afterLegalEntityId && (input.afterLegalEntityId !== entity || !input.afterCurrency)) {
      return [];
    }
    const eligible = await loadBatchEligibleFxEntities(ctx, {
      entityId: entity,
      asOf,
      period,
      bookCurrency,
      filterCurrency,
      afterLegalEntityId: input.afterLegalEntityId ?? null,
      afterCurrency: input.afterCurrency ?? null,
      excludedKeysForPeriod,
      limit: 1,
    });
    if (eligible.length === 0) {
      return [];
    }
    const guards = await loadBatchFxGuards(ctx, [entity], reportingDate);
    return evaluateEntityFxRevaluation(ctx, entity, {
      asOf,
      reportingDate,
      period,
      bookCurrency,
      excludedRunKeys,
      filterCurrency,
      afterCurrency: input.afterCurrency ?? null,
      remaining: input.limit,
      skipStandingCheck: !guards.potentialStanding.has(entity),
      hasPendingProposal: guards.pendingProposals.has(entity),
    });
  }

  if (input.legalEntityIds && input.legalEntityIds.length === 0) {
    return [];
  }

  // Multi-entity path: batch pre-filter eligible (legal_entity_id, currency) pairs in SQL (including
  // invoice date, rate/amount checks, filterCurrency, cursor, and excludeRunKeys) BEFORE applying
  // ENTITY_BATCH_SIZE limit, and keyset-paginate through all FX-active entities until input.limit is
  // filled so orgs with >50 legal entities stay well inside the 20s worker budget without starvation.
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

    const entityRows = await loadBatchEligibleFxEntities(ctx, {
      ...(input.legalEntityIds ? { legalEntityIds: input.legalEntityIds } : {}),
      asOf,
      period,
      bookCurrency,
      filterCurrency,
      afterLegalEntityId: input.afterLegalEntityId ?? null,
      afterCurrency: input.afterCurrency ?? null,
      excludedKeysForPeriod,
      cursorFilter,
      limit: ENTITY_BATCH_SIZE,
    });

    if (entityRows.length === 0) break;

    const guards = await loadBatchFxGuards(
      ctx,
      entityRows.map((r) => r.id),
      reportingDate,
    );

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
        skipStandingCheck: !guards.potentialStanding.has(row.id),
        hasPendingProposal: guards.pendingProposals.has(row.id),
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
