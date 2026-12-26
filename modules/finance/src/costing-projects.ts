// SPDX-License-Identifier: AGPL-3.0-only
// Read-only query for Wave 29-2 (Refs #13187): finance.costing.project_pnl
// Computes per-Project/Contract/Department P&L (Month / Quarter / YTD) from posted
// ludy_finance.journal_line rows carrying optional cost_object_* tags, plus an Unassigned
// bucket that ties out 100% to period Income Statement / B02-DNN across VN TT133/TT99
// and Global regimes (US GAAP, UK GAAP, IFRS for SMEs).
// Zero imports from modules/projects and zero direct SQL on ludy_projects.*:
// optional project names are fetched via ctx.query('projects.project.list') when enabled.
import { sql, type RawBuilder } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  zCostingProjectPnlInput,
  type AccountingRegime,
  type CostObjectKind,
  type CostingProjectPnlInput,
  type CostingProjectPnlReportOut,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { prefixConditionSql } from './account-prefix-sql.ts';
import {
  buildProjectPnlReport,
  projectPnlPrefixesFor,
  resolveProjectPnlRange,
  type ProjectPnlPeriodTotals,
  type RawProjectPnlRow,
} from './domain/costing-projects.ts';
import { readFiscalYearEndMonth } from './fiscal-year.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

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
    const res = await ctx.query<{ projects: Array<{ id: string; name: string }> }>(
      'projects.project.list',
      { limit: 200 },
    );
    if (res.status !== 'ok') return { available: false, names };
    for (const p of res.value.projects) {
      if (neededIds.has(p.id)) names.set(p.id, p.name);
    }
    return { available: true, names };
  } catch (err) {
    if (err instanceof DomainError && (err.code === 'MODULE_OFF' || err.code === 'FORBIDDEN')) {
      return { available: false, names };
    }
    throw err;
  }
}

async function readProjectPnlRows(
  ctx: QueryContext,
  entity: string,
  from: string,
  to: string,
  regime: AccountingRegime,
): Promise<{ rows: RawProjectPnlRow[]; periodTotals: ProjectPnlPeriodTotals }> {
  const prefixes = projectPnlPrefixesFor(regime);
  const jlAcct = sql.ref('jl.account_code');
  const revPred = orPrefixes(jlAcct, [...prefixes.revenue, ...prefixes.salesDeductions]);
  const cogsPred = orPrefixes(jlAcct, prefixes.cogs);
  const wipPred = orPrefixes(jlAcct, prefixes.wip);
  const opexPred = orPrefixes(jlAcct, prefixes.opex);
  const closingPred = prefixConditionSql(jlAcct, prefixes.closing);

  // Exclude every journal entry that touches the P&L closing account (911 VN / 8900 Global).
  const activeLinesCte = sql`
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
  `;

  const [{ rows: grouped }, { rows: totals }] = await Promise.all([
    sql<{
      cost_object_kind: CostObjectKind | null;
      cost_object_code: string | null;
      cost_object_id: string | null;
      revenue: string;
      cogs: string;
      wip: string;
      opex: string;
      entry_count: string;
    }>`
      ${activeLinesCte}
      SELECT
        jl.cost_object_kind,
        CASE
          WHEN jl.cost_object_code IS NULL THEN NULL
          ELSE pg_catalog.upper(pg_catalog.btrim(jl.cost_object_code))
        END AS cost_object_code,
        jl.cost_object_id,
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
        AND NOT (${closingPred})
      GROUP BY
        jl.cost_object_kind,
        CASE
          WHEN jl.cost_object_code IS NULL THEN NULL
          ELSE pg_catalog.upper(pg_catalog.btrim(jl.cost_object_code))
        END,
        jl.cost_object_id`.execute(ctx.trx),
    sql<{
      revenue: string;
      cogs: string;
      wip: string;
      opex: string;
    }>`
      ${activeLinesCte}
      SELECT
        COALESCE(pg_catalog.sum(jl.credit - jl.debit) FILTER (WHERE ${revPred}), 0)::text AS revenue,
        COALESCE(pg_catalog.sum(jl.debit - jl.credit) FILTER (WHERE ${cogsPred}), 0)::text AS cogs,
        COALESCE(pg_catalog.sum(jl.debit - jl.credit) FILTER (WHERE ${wipPred}), 0)::text AS wip,
        COALESCE(pg_catalog.sum(jl.debit - jl.credit) FILTER (WHERE ${opexPred}), 0)::text AS opex
      FROM qualifying_entries qe
      JOIN ludy_finance.journal_line jl
        ON jl.org_id = ${ctx.orgId}::uuid AND jl.entry_id = qe.id
      WHERE jl.legal_entity_id = ${entity}::uuid
        AND (${revPred} OR ${cogsPred} OR ${wipPred} OR ${opexPred})
        AND NOT (${closingPred})`.execute(ctx.trx),
  ]);

  return {
    rows: grouped.map((r) => ({
      costObjectKind: r.cost_object_kind,
      costObjectCode: r.cost_object_code,
      costObjectId: r.cost_object_id,
      revenue: r.revenue,
      cogs: r.cogs,
      wip: r.wip,
      opex: r.opex,
      entryCount: Number(r.entry_count),
    })),
    periodTotals: {
      revenue: totals[0]?.revenue ?? '0',
      cogs: totals[0]?.cogs ?? '0',
      wip: totals[0]?.wip ?? '0',
      opex: totals[0]?.opex ?? '0',
    },
  };
}

export async function financeCostingProjectPnl(
  ctx: QueryContext,
  input: CostingProjectPnlInput,
): Promise<CostingProjectPnlReportOut> {
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const fyEndMonth = await readFiscalYearEndMonth(ctx);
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
  const { rows, periodTotals } = await readProjectPnlRows(ctx, entity, range.from, range.to, books.regime);

  const projectIds = new Set<string>();
  for (const r of rows) {
    if (r.costObjectKind === 'project' && r.costObjectId !== null) projectIds.add(r.costObjectId);
  }
  const projectLookup = await loadOptionalProjectNames(ctx, projectIds);

  return buildProjectPnlReport({
    periodKind: range.periodKind,
    period: input.period,
    from: range.from,
    to: range.to,
    legalEntityId: entity,
    regime: books.regime,
    projectsLookupAvailable: projectLookup.available,
    projectNamesById: projectLookup.names,
    limit: input.limit,
    filterKind: input.kind,
    filterCode: input.code,
    rows,
    periodTotals,
  });
}

export const financeCostingProjectPnlQuery = defineQuery({
  name: 'finance.costing.project_pnl',
  input: zCostingProjectPnlInput,
  access: ALL,
  handler: (ctx, input): Promise<CostingProjectPnlReportOut> => financeCostingProjectPnl(ctx, input),
});
