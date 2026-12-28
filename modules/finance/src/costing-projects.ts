// SPDX-License-Identifier: AGPL-3.0-only
// Read-only query for Wave 29-2 (Refs #13187): finance.costing.project_pnl
// Computes per-Project/Contract/Department P&L (Month / Quarter / YTD) from posted
// ludy_finance.journal_line rows carrying optional cost_object_* tags, plus an Unassigned
// bucket reconciled independently against the period Income Statement / B02-DNN across
// VN TT133/TT99 and Global regimes (US GAAP, UK GAAP, IFRS for SMEs).
// Zero imports from modules/projects and zero direct SQL on the projects schema:
// optional project names are fetched via ctx.query('projects.project.list') when enabled.
import { sql, type RawBuilder } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  isInternationalRegime,
  zCostingProjectPnlInput,
  zCostingTargetListInput,
  zCostingTargetListOutput,
  zCostingTargetSetInput,
  zCostingTargetSetOutput,
  type AccountingRegime,
  type CostObjectKind,
  type CostingProjectPnlInput,
  type CostingProjectPnlReportOut,
  type CostingTargetListInput,
  type CostingTargetListOutput,
  type CostingTargetSetInput,
  type CostingTargetSetOutput,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { assertBookAmount, orgBookCurrency } from './book-currency.ts';
import {
  buildProjectPnlReport,
  projectPnlPrefixesFor,
  resolveProjectPnlRange,
  type CostObjectTargetThreshold,
  type ProjectPnlPeriodTotals,
  type RawProjectPnlRow,
} from './domain/costing-projects.ts';
import { buildInternationalIncomeStatement, type IntlAccountBalance } from './domain/intl-reports.ts';
import { canonical } from './domain/money.ts';
import { buildB02, type ReportEntry } from './domain/tt133-reports.ts';
import { b02LinesFor } from './domain/tt99-reports.ts';
import { readFiscalYearEndMonth } from './fiscal-year.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const TARGET_LIST_LIMIT_DEFAULT = 100;
const TARGET_LIST_LIMIT_MAX = 200;

const usersOnlyTargets = () =>
  new DomainError('FORBIDDEN', 403, 'Only user actors may update project/contract costing targets');

function normalizePct2(raw: string): string {
  const rounded = money(raw).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return rounded.isZero() ? '0.00' : rounded.toFixed(2);
}

async function lockCostObjectTarget(
  ctx: CommandContext,
  entity: string,
  kind: CostObjectKind,
  code: string,
): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.cost_object_target:${ctx.orgId}:${entity}:${kind}:${code}`}, 0))`.execute(
    ctx.trx,
  );
}

async function readTargetsForCodes(
  ctx: QueryContext,
  entity: string,
  codes: readonly string[],
): Promise<CostObjectTargetThreshold[]> {
  if (codes.length === 0) return [];
  // Single array parameter avoids PostgreSQL's 65,535 bind-parameter ceiling on large ledgers.
  const rows = await ctx.trx
    .selectFrom('ludy_finance.cost_object_target')
    .select(['cost_object_kind', 'cost_object_code', 'target_budget', 'min_gross_margin_pct'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where(sql<boolean>`cost_object_code = ANY(${[...codes]}::text[])`)
    .execute();
  return rows.map((r) => ({
    costObjectKind: r.cost_object_kind,
    costObjectCode: r.cost_object_code,
    targetBudget: r.target_budget,
    minGrossMarginPct: r.min_gross_margin_pct,
  }));
}

function orPrefixes(column: RawBuilder<unknown>, prefixes: readonly string[]): RawBuilder<boolean> {
  if (prefixes.length === 0) return sql<boolean>`false`;
  return sql<boolean>`(${sql.join(
    prefixes.map((p) => prefixConditionSql(column, p)),
    sql` OR `,
  )})`;
}

async function loadOptionalProjectNames(
  ctx: QueryContext,
  neededIds: ReadonlySet<string>,
): Promise<{ available: boolean; names: Map<string, string> }> {
  const names = new Map<string, string>();
  if (!ctx.installed('projects')) return { available: false, names };
  if (ctx.appEnabled && !(await ctx.appEnabled('projects'))) return { available: false, names };
  if (neededIds.size === 0) return { available: true, names };

  try {
    let cursor: string | undefined;
    for (let page = 0; page < 5 && names.size < neededIds.size; page += 1) {
      const res = await ctx.query<{
        projects: Array<{ id: string; name: string }>;
        nextCursor?: string | null;
      }>('projects.project.list', {
        limit: 200,
        ...(cursor ? { cursor } : {}),
      });
      if (res.status !== 'ok') return { available: false, names };
      for (const p of res.value.projects) {
        if (neededIds.has(p.id)) names.set(p.id, p.name);
      }
      if (!res.value.nextCursor) break;
      cursor = res.value.nextCursor;
    }
    return { available: true, names };
  } catch (err) {
    if (err instanceof DomainError && (err.code === 'MODULE_OFF' || err.code === 'FORBIDDEN')) {
      return { available: false, names };
    }
    throw err;
  }
}

async function readIndependentIncomeStatementTieOut(
  ctx: QueryContext,
  entity: string,
  from: string,
  to: string,
  regime: AccountingRegime,
  bookCurrency: string,
): Promise<ProjectPnlPeriodTotals> {
  const prefixes = projectPnlPrefixesFor(regime);
  const wipPred = orPrefixes(sql.ref('jl.account_code'), prefixes.wip);

  // Independently aggregate all period non-closing lines by (account_code, is_reversal) and feed
  // them directly into the authoritative B02-DNN / International Income Statement builder.
  const [{ rows: accountRows }, { rows: wipRows }] = await Promise.all([
    sql<{
      account_code: string;
      is_reversal: boolean;
      touches_521: boolean;
      debit: string;
      credit: string;
    }>`
      WITH non_closing_entries AS (
        SELECT
          e.id,
          (e.reverses_entry_id IS NOT NULL) AS is_reversal,
          EXISTS (
            SELECT 1 FROM ludy_finance.journal_line dl
            WHERE dl.org_id = e.org_id AND dl.entry_id = e.id AND dl.account_code LIKE '521%'
          ) AS touches_521
        FROM ludy_finance.journal_entry e
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND e.legal_entity_id = ${entity}::uuid
          AND e.entry_date >= ${from}::date
          AND e.entry_date <= ${to}::date
          AND NOT EXISTS (
            SELECT 1 FROM ludy_finance.journal_line cl
            WHERE cl.org_id = e.org_id
              AND cl.entry_id = e.id
              AND ${prefixConditionSql(sql.ref('cl.account_code'), prefixes.closing)}
          )
      )
      SELECT
        jl.account_code,
        nce.is_reversal,
        nce.touches_521,
        COALESCE(pg_catalog.sum(jl.debit), 0)::text AS debit,
        COALESCE(pg_catalog.sum(jl.credit), 0)::text AS credit
      FROM non_closing_entries nce
      JOIN ludy_finance.journal_line jl
        ON jl.org_id = ${ctx.orgId}::uuid AND jl.entry_id = nce.id
      WHERE jl.legal_entity_id = ${entity}::uuid
      GROUP BY jl.account_code, nce.is_reversal, nce.touches_521`.execute(ctx.trx),
    sql<{ wip_net: string }>`
      SELECT COALESCE(pg_catalog.sum(jl.debit - jl.credit), 0)::text AS wip_net
      FROM ludy_finance.journal_entry e
      JOIN ludy_finance.journal_line jl
        ON jl.org_id = e.org_id AND jl.entry_id = e.id
      WHERE e.org_id = ${ctx.orgId}::uuid
        AND e.legal_entity_id = ${entity}::uuid
        AND e.entry_date >= ${from}::date
        AND e.entry_date <= ${to}::date
        AND ${wipPred}
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_line cl
          WHERE cl.org_id = e.org_id
            AND cl.entry_id = e.id
            AND ${prefixConditionSql(sql.ref('cl.account_code'), prefixes.closing)}
        )`.execute(ctx.trx),
  ]);

  const wipMovement = canonical(money(wipRows[0]?.wip_net ?? '0'));

  if (isInternationalRegime(regime)) {
    const balances: IntlAccountBalance[] = accountRows.map((r) => ({
      accountCode: r.account_code,
      debit: r.debit,
      credit: r.credit,
    }));
    const is = buildInternationalIncomeStatement(regime, balances, { currency: bookCurrency });
    return {
      b02NetRevenue: canonical(money(is.netRevenue)),
      b02Cogs: canonical(money(is.costOfGoodsSold)),
      b02Opex: canonical(money(is.totalOperatingExpenses)),
      wipMovement,
    };
  }

  // Group into synthetic entries per (reversal, touches_521) flag so B02's skipEntriesTouching(['521'])
  // rule evaluates identically to statements.ts.
  const groupedEntries = new Map<string, ReportEntry>();
  for (const r of accountRows) {
    const key = `${r.is_reversal ? '1' : '0'}:${r.touches_521 ? '1' : '0'}`;
    let entry = groupedEntries.get(key);
    if (!entry) {
      entry = { legalEntityId: entity, entryDate: to, currency: bookCurrency, reversal: r.is_reversal, lines: [] };
      groupedEntries.set(key, entry);
    }
    (entry.lines as Array<{ accountCode: string; partyId: string | null; debit: string; credit: string }>).push({
      accountCode: r.account_code,
      partyId: null,
      debit: r.debit,
      credit: r.credit,
    });
  }
  const b02 = buildB02([...groupedEntries.values()], entity, from, to, bookCurrency, b02LinesFor(regime));
  const byCode = new Map(b02.lines.map((l) => [l.code, l.amount]));
  const b02Opex =
    regime === 'tt99'
      ? canonical(money(byCode.get('25') ?? '0').plus(money(byCode.get('26') ?? '0')))
      : canonical(money(byCode.get('24') ?? '0'));

  return {
    b02NetRevenue: canonical(money(byCode.get('10') ?? '0')),
    b02Cogs: canonical(money(byCode.get('11') ?? '0')),
    b02Opex,
    wipMovement,
  };
}

async function readProjectPnlRows(
  ctx: QueryContext,
  entity: string,
  from: string,
  to: string,
  regime: AccountingRegime,
): Promise<RawProjectPnlRow[]> {
  const prefixes = projectPnlPrefixesFor(regime);
  const jlAcct = sql.ref('jl.account_code');
  const revPred = orPrefixes(jlAcct, [...prefixes.revenue, ...prefixes.salesDeductions]);
  const cogsPred = orPrefixes(jlAcct, prefixes.cogs);
  const wipPred = orPrefixes(jlAcct, prefixes.wip);
  const opexPred = orPrefixes(jlAcct, prefixes.opex);

  // Single SQL pass grouped strictly by (cost_object_kind, normalized code) so entry_count is exact
  // and distinct kinds sharing the same code never merge into one bucket.
  const { rows } = await sql<{
    cost_object_kind: CostObjectKind | null;
    cost_object_code: string | null;
    cost_object_id: string | null;
    revenue: string;
    cogs: string;
    wip: string;
    opex: string;
    entry_count: string;
  }>`
    WITH qualifying_entries AS (
      SELECT e.id
      FROM ludy_finance.journal_entry e
      WHERE e.org_id = ${ctx.orgId}::uuid
        AND e.legal_entity_id = ${entity}::uuid
        AND e.entry_date >= ${from}::date
        AND e.entry_date <= ${to}::date
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_finance.journal_line cl
          WHERE cl.org_id = e.org_id
            AND cl.entry_id = e.id
            AND ${prefixConditionSql(sql.ref('cl.account_code'), prefixes.closing)}
        )
    )
    SELECT
      jl.cost_object_kind,
      CASE
        WHEN jl.cost_object_code IS NULL THEN NULL
        ELSE pg_catalog.upper(pg_catalog.btrim(jl.cost_object_code))
      END AS cost_object_code,
      pg_catalog.min(jl.cost_object_id::text)::uuid AS cost_object_id,
      COALESCE(pg_catalog.sum(jl.credit - jl.debit) FILTER (WHERE ${revPred}), 0)::text AS revenue,
      COALESCE(pg_catalog.sum(jl.debit - jl.credit) FILTER (WHERE ${cogsPred}), 0)::text AS cogs,
      COALESCE(pg_catalog.sum(jl.debit - jl.credit) FILTER (WHERE ${wipPred}), 0)::text AS wip,
      COALESCE(pg_catalog.sum(jl.debit - jl.credit) FILTER (WHERE ${opexPred}), 0)::text AS opex,
      pg_catalog.count(DISTINCT jl.entry_id)::text AS entry_count
    FROM qualifying_entries qe
    JOIN ludy_finance.journal_line jl
      ON jl.org_id = ${ctx.orgId}::uuid AND jl.entry_id = qe.id
    WHERE jl.legal_entity_id = ${entity}::uuid
      AND (${revPred} OR ${cogsPred} OR ${wipPred} OR ${opexPred})
    GROUP BY
      jl.cost_object_kind,
      CASE
        WHEN jl.cost_object_code IS NULL THEN NULL
        ELSE pg_catalog.upper(pg_catalog.btrim(jl.cost_object_code))
      END`.execute(ctx.trx);

  return rows.map((r) => ({
    costObjectKind: r.cost_object_kind,
    costObjectCode: r.cost_object_code,
    costObjectId: r.cost_object_id,
    revenue: r.revenue,
    cogs: r.cogs,
    wip: r.wip,
    opex: r.opex,
    entryCount: Number(r.entry_count),
  }));
}

export async function financeCostingProjectPnl(
  ctx: QueryContext,
  input: CostingProjectPnlInput,
): Promise<CostingProjectPnlReportOut> {
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const [fyEndMonth, bookCurrency] = await Promise.all([
    readFiscalYearEndMonth(ctx),
    orgBookCurrency(ctx),
  ]);
  let range: { periodKind: 'month' | 'quarter' | 'ytd'; from: string; to: string };
  try {
    range = resolveProjectPnlRange(input.periodKind, input.period, fyEndMonth);
  } catch (err) {
    throw new DomainError(
      'INVALID_PERIOD',
      422,
      err instanceof Error ? err.message : 'Invalid period for Project P&L query',
    );
  }

  const books = await effectiveBooksRegime(ctx, entity, range.to);
  const [rows, periodTotals] = await Promise.all([
    readProjectPnlRows(ctx, entity, range.from, range.to, books.regime),
    readIndependentIncomeStatementTieOut(ctx, entity, range.from, range.to, books.regime, bookCurrency),
  ]);

  const projectIds = new Set<string>();
  const codes = new Set<string>();
  for (const r of rows) {
    if (r.costObjectKind === 'project' && r.costObjectId !== null) projectIds.add(r.costObjectId);
    if (input.code === undefined && r.costObjectCode !== null) codes.add(r.costObjectCode);
  }
  const targetCodes = input.code !== undefined ? [input.code] : [...codes];
  const [projectLookup, targets] = await Promise.all([
    loadOptionalProjectNames(ctx, projectIds),
    readTargetsForCodes(ctx, entity, targetCodes),
  ]);

  return buildProjectPnlReport({
    periodKind: range.periodKind,
    period: input.period,
    from: range.from,
    to: range.to,
    legalEntityId: entity,
    regime: books.regime,
    currency: bookCurrency,
    projectsLookupAvailable: projectLookup.available,
    projectNamesById: projectLookup.names,
    limit: input.limit,
    filterKind: input.kind,
    filterCode: input.code,
    rows,
    targets,
    periodTotals,
  });
}

export const financeCostingProjectPnlQuery = defineQuery({
  name: 'finance.costing.project_pnl',
  input: zCostingProjectPnlInput,
  access: ALL,
  handler: (ctx, input): Promise<CostingProjectPnlReportOut> => financeCostingProjectPnl(ctx, input),
});

export const financeCostingTargetListQuery = defineQuery({
  name: 'finance.costing.target.list',
  input: zCostingTargetListInput,
  access: ALL,
  handler: async (ctx, input: CostingTargetListInput): Promise<CostingTargetListOutput> => {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    const limit = Math.max(1, Math.min(TARGET_LIST_LIMIT_MAX, input.limit ?? TARGET_LIST_LIMIT_DEFAULT));
    let query = ctx.trx
      .selectFrom('ludy_finance.cost_object_target')
      .select([
        'id',
        'legal_entity_id',
        'cost_object_kind',
        'cost_object_code',
        'target_budget',
        'min_gross_margin_pct',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity)
      .orderBy('cost_object_kind')
      .orderBy('cost_object_code')
      .limit(limit + 1);
    if (input.kind !== undefined) query = query.where('cost_object_kind', '=', input.kind);
    if (input.code !== undefined) query = query.where('cost_object_code', '=', input.code);
    const rows = await query.execute();
    const truncated = rows.length > limit;
    const pageRows = truncated ? rows.slice(0, limit) : rows;
    return zCostingTargetListOutput.parse({
      legalEntityId: entity,
      items: pageRows.map((r) => ({
        id: r.id,
        legalEntityId: r.legal_entity_id,
        kind: r.cost_object_kind,
        code: r.cost_object_code,
        targetBudget: r.target_budget !== null ? canonical(money(r.target_budget)) : null,
        minGrossMarginPct: r.min_gross_margin_pct !== null ? normalizePct2(r.min_gross_margin_pct) : null,
        updatedAt: new Date(r.updated_at).toISOString(),
      })),
      truncated,
    });
  },
});

export const financeCostingTargetSetCommand = defineCommand({
  name: 'finance.costing.target.set',
  input: zCostingTargetSetInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input: CostingTargetSetInput): Promise<CostingTargetSetOutput> => {
    if (ctx.actor.type !== 'user') throw usersOnlyTargets();
    const [entity, bookCurrency] = await Promise.all([
      resolveLegalEntity(ctx, input.legalEntityId),
      orgBookCurrency(ctx),
    ]);
    const validatedBudget =
      input.targetBudget !== null ? assertBookAmount(input.targetBudget, bookCurrency) : null;
    const budgetDec = validatedBudget !== null ? money(validatedBudget) : null;
    const targetBudgetDb =
      budgetDec !== null
        ? budgetDec.isZero()
          ? '0.00'
          : budgetDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2)
        : null;
    const minMarginDb = input.minGrossMarginPct !== null ? normalizePct2(input.minGrossMarginPct) : null;
    const targetBudgetOut = budgetDec !== null ? canonical(budgetDec) : null;

    await lockCostObjectTarget(ctx, entity, input.kind, input.code);

    const existing = await ctx.trx
      .selectFrom('ludy_finance.cost_object_target')
      .select(['id', 'target_budget', 'min_gross_margin_pct'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity)
      .where('cost_object_kind', '=', input.kind)
      .where('cost_object_code', '=', input.code)
      .executeTakeFirst();

    if (targetBudgetDb === null && minMarginDb === null) {
      if (existing) {
        await ctx.trx
          .deleteFrom('ludy_finance.cost_object_target')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .execute();
      }
      // Omit raw user-entered cost_object_code from immutable audit_event.detail (ADR-0017).
      ctx.audit({
        target_id: existing?.id ?? null,
        legal_entity_id: entity,
        cost_object_kind: input.kind,
        target_budget: null,
        previous_target_budget: existing?.target_budget ?? null,
        min_gross_margin_pct: null,
        previous_min_gross_margin_pct: existing?.min_gross_margin_pct ?? null,
        deleted: true,
      });
      return zCostingTargetSetOutput.parse({
        id: null,
        legalEntityId: entity,
        kind: input.kind,
        code: input.code,
        targetBudget: null,
        minGrossMarginPct: null,
        deleted: true,
      });
    }

    let savedId: string;
    if (existing) {
      const updated = await ctx.trx
        .updateTable('ludy_finance.cost_object_target')
        .set({
          target_budget: targetBudgetDb,
          min_gross_margin_pct: minMarginDb,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returning(['id'])
        .executeTakeFirstOrThrow();
      savedId = updated.id;
    } else {
      const inserted = await ctx.trx
        .insertInto('ludy_finance.cost_object_target')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: entity,
          cost_object_kind: input.kind,
          cost_object_code: input.code,
          target_budget: targetBudgetDb,
          min_gross_margin_pct: minMarginDb,
          created_by: ctx.actor.userId,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      savedId = inserted.id;
    }

    // Omit raw user-entered cost_object_code from immutable audit_event.detail (ADR-0017).
    ctx.audit({
      target_id: savedId,
      legal_entity_id: entity,
      cost_object_kind: input.kind,
      target_budget: targetBudgetDb,
      previous_target_budget: existing?.target_budget ?? null,
      min_gross_margin_pct: minMarginDb,
      previous_min_gross_margin_pct: existing?.min_gross_margin_pct ?? null,
      deleted: false,
    });

    return zCostingTargetSetOutput.parse({
      id: savedId,
      legalEntityId: entity,
      kind: input.kind,
      code: input.code,
      targetBudget: targetBudgetOut,
      minGrossMarginPct: minMarginDb,
      deleted: false,
    });
  },
});

export const costingTargetCommands = [financeCostingTargetSetCommand];
export const costingTargetQueries = [financeCostingTargetListQuery];
