// SPDX-License-Identifier: AGPL-3.0-only
// Pipeline conversion funnel, lost-reason analytics, and zero-PII Dy insight source (#9084, docs/plan/crm.md section 6):
// - `crm.deal.analytics` (`access: ALL`): cohort analytics by deal creation date over 30, 90, or 365 days (default 90) or
//   all time (`null`). Computes stage conversion funnel progression, closed win rate, avg cycle days, and lost-reason breakdown
//   using SQL NUMERIC aggregates and decimal.js (never JS floats for money).
// - `crm.deal.insights_source` (`access: EDITORS`): read-only aggregate summary + closed lost-reason categories (never raw
//   `deal.lost_reason` text, deal titles, or customer names) plus AI kill-switch/budget flags for the API coworker orchestrator.
import { sql } from 'kysely';
import {
  DEAL_LOST_REASON_CATEGORIES,
  zDealAnalyticsQuery,
  type DealAnalytics,
  type DealFunnelStage,
  type DealLostReasonCategory,
  type DealLostReasonSummary,
  type DealStageKind,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { DEFAULT_CRM_CURRENCY, loadOrgBaseCurrency } from './org-currency.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const DEFAULT_DAYS = 90;
const LOST_REASON_MAX_GROUPS = 50;

export interface StageAnalyticsRow {
  id: string;
  pipeline_id?: string | undefined;
  pipeline_name?: string | undefined;
  name: string;
  kind: string;
  position: number;
}

export interface StageDealAggRow {
  stage_id: string;
  n: number;
  amount: string;
}

export interface LostReasonAggRow {
  reason: string | null;
  n: number;
  amount: string;
}

export interface CycleAggRow {
  avg_cycle_days: string | null;
}

export interface DealInsightsSourceOutput {
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  analytics: DealAnalytics;
  aggregatedLostReasons: Array<{
    category: DealLostReasonCategory;
    count: number;
    amount: string;
    sharePct: number;
  }>;
  allowedFigures: string[];
}

function foldForMatch(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replaceAll('đ', 'd')
    .replaceAll('Đ', 'D')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Classifies free-text deal lost_reason deterministically into a closed non-PII category for AI summaries (#9084). */
export function classifyLostReason(reason: string | null): DealLostReasonCategory {
  if (reason === null || reason.trim() === '') return 'unspecified';
  const folded = foldForMatch(reason);
  if (!folded) return 'unspecified';
  if (/(?:gia cao|gia dat|dat qua|mac qua|chiet khau|phi cao|expensive|pricing|price|discount|fee)/.test(folded)) return 'price';
  if (/(?:ngan sach|kinh phi|khong du tien|chua du tien|cat giam|budget)/.test(folded)) return 'budget';
  if (/(?:doi thu|nha cung cap khac|ben khac|don vi khac|chon ben|competitor|vendor)/.test(folded)) return 'competitor';
  if (/(?:thoi diem|chua can|tam hoan|de sau|quy sau|nam sau|trien khai sau|timing|delay|later)/.test(folded)) return 'timing';
  if (/(?:khong nghe|mat lien lac|khong phan hoi|khong tra loi|im lang|no response|unreachable)/.test(folded)) return 'no_response';
  if (/(?:khong phu hop|chua phu hop|thieu tinh nang|khong dap ung|chua dap ung|nhu cau khac|khong dung nhu cau|lech nhu cau|khong hop|mismatch|fit|scope)/.test(folded)) return 'fit';
  return 'other';
}

function formatMoney(raw: string): string {
  return money(raw).toFixed();
}

function canonicalFigure(value: string | number): string | null {
  try {
    const raw = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : value.trim();
    if (raw === '' || !/^-?\d+(\.\d+)?$/.test(raw)) return null;
    const d = new Decimal(raw);
    if (!d.isFinite()) return null;
    if (d.isZero()) return '0';
    const fixed = d.toFixed();
    return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
  } catch {
    return null;
  }
}

function round1Pct(part: number, total: number): number | null {
  if (total <= 0) return null;
  return new Decimal(part).times(100).div(total).toDecimalPlaces(1).toNumber();
}

/** Pure calculator turning SQL aggregates into a monotonic conversion funnel & lost-reason report. */
export function computeDealAnalytics(params: {
  days: number | null;
  pipelineId?: string | null | undefined;
  currency?: string;
  otherCurrencyCount?: number;
  otherCurrencies?: readonly string[];
  stages: readonly StageAnalyticsRow[];
  stageTotals: readonly StageDealAggRow[];
  lostFurthestOpenTotals?: readonly StageDealAggRow[];
  lostReasons: readonly LostReasonAggRow[];
  avgCycleDaysRaw: string | null;
}): DealAnalytics {
  const rank = (kind: string) => (kind === 'open' ? 0 : kind === 'won' ? 1 : 2);
  const byStage = new Map<string, { count: number; amount: DecimalValue }>();
  for (const row of params.stageTotals) {
    byStage.set(row.stage_id, { count: row.n, amount: money(row.amount) });
  }

  const lostFurthestByStage = new Map<string, { count: number; amount: DecimalValue }>();
  for (const row of params.lostFurthestOpenTotals ?? []) {
    const prev = lostFurthestByStage.get(row.stage_id);
    if (prev) {
      prev.count += row.n;
      prev.amount = prev.amount.plus(money(row.amount));
    } else {
      lostFurthestByStage.set(row.stage_id, { count: row.n, amount: money(row.amount) });
    }
  }

  // Group stages by pipeline_id (preserving SQL pipeline order) so all-pipelines rollups compute
  // each pipeline's monotonic funnel strictly within that pipeline without mixing counts across pipelines.
  const groups: StageAnalyticsRow[][] = [];
  const groupByKey = new Map<string, StageAnalyticsRow[]>();
  for (const stage of params.stages) {
    const key = stage.pipeline_id ?? '__single__';
    let list = groupByKey.get(key);
    if (!list) {
      list = [];
      groupByKey.set(key, list);
      groups.push(list);
    }
    list.push(stage);
  }

  let openCount = 0;
  let openAmount = money('0');
  let wonCount = 0;
  let wonAmount = money('0');
  let lostCount = 0;
  let lostAmount = money('0');
  const funnel: DealFunnelStage[] = [];

  for (const rawGroup of groups) {
    const ordered = [...rawGroup].sort((a, b) => {
      const diff = rank(a.kind) - rank(b.kind);
      if (diff !== 0) return diff;
      if (a.position !== b.position) return a.position - b.position;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    let pOpenCount = 0;
    let pOpenAmount = money('0');
    let pWonCount = 0;
    let pWonAmount = money('0');
    let pLostCount = 0;
    let pLostAmount = money('0');

    for (const stage of ordered) {
      const agg = byStage.get(stage.id);
      if (!agg) continue;
      if (stage.kind === 'open') {
        pOpenCount += agg.count;
        pOpenAmount = pOpenAmount.plus(agg.amount);
      } else if (stage.kind === 'won') {
        pWonCount += agg.count;
        pWonAmount = pWonAmount.plus(agg.amount);
      } else if (stage.kind === 'lost') {
        pLostCount += agg.count;
        pLostAmount = pLostAmount.plus(agg.amount);
      }
    }

    openCount += pOpenCount;
    openAmount = openAmount.plus(pOpenAmount);
    wonCount += pWonCount;
    wonAmount = wonAmount.plus(pWonAmount);
    lostCount += pLostCount;
    lostAmount = lostAmount.plus(pLostAmount);

    const pTotalDeals = pOpenCount + pWonCount + pLostCount;
    const pTotalAmount = pOpenAmount.plus(pWonAmount).plus(pLostAmount);
    const openStages = ordered.filter((s) => s.kind === 'open');
    const openSuffixCounts = new Map<string, number>();
    const openSuffixAmounts = new Map<string, DecimalValue>();
    let runningCount = pWonCount;
    let runningAmount = pWonAmount;
    for (let i = openStages.length - 1; i >= 0; i -= 1) {
      const stage = openStages[i]!;
      const agg = byStage.get(stage.id);
      const lostFurthest = lostFurthestByStage.get(stage.id);
      runningCount += (agg?.count ?? 0) + (lostFurthest?.count ?? 0);
      runningAmount = runningAmount.plus(agg?.amount ?? money('0')).plus(lostFurthest?.amount ?? money('0'));
      openSuffixCounts.set(stage.id, runningCount);
      openSuffixAmounts.set(stage.id, runningAmount);
    }

    let prevReachedCount: number | null = null;
    let lastOpenReachedCount: number | null = null;
    for (const stage of ordered) {
      const agg = byStage.get(stage.id);
      const currentCount = agg?.count ?? 0;
      const currentAmount = formatMoney((agg?.amount ?? money('0')).toFixed());

      let reachedCount = currentCount;
      let reachedDecimal = agg?.amount ?? money('0');
      let conversionFromPrevPct: number | null = null;

      if (stage.kind === 'open') {
        const isFirstOpen = openStages[0]?.id === stage.id;
        if (isFirstOpen) {
          // Every deal created in the window entered at the top of this pipeline.
          reachedCount = pTotalDeals;
          reachedDecimal = pTotalAmount;
          conversionFromPrevPct = reachedCount > 0 ? 100 : null;
        } else {
          reachedCount = openSuffixCounts.get(stage.id) ?? 0;
          reachedDecimal = openSuffixAmounts.get(stage.id) ?? money('0');
          conversionFromPrevPct = round1Pct(reachedCount, prevReachedCount ?? 0);
        }
        prevReachedCount = reachedCount;
        lastOpenReachedCount = reachedCount;
      } else if (stage.kind === 'won') {
        reachedCount = currentCount;
        reachedDecimal = agg?.amount ?? money('0');
        const denom = lastOpenReachedCount ?? pTotalDeals;
        conversionFromPrevPct = round1Pct(reachedCount, denom);
      } else {
        reachedCount = currentCount;
        reachedDecimal = agg?.amount ?? money('0');
        conversionFromPrevPct = null;
      }

      funnel.push({
        stageId: stage.id,
        ...(stage.pipeline_id ? { pipelineId: stage.pipeline_id } : {}),
        ...(stage.pipeline_name ? { pipelineName: stage.pipeline_name } : {}),
        name: stage.name,
        kind: stage.kind as DealStageKind,
        position: stage.position,
        currentCount,
        currentAmount,
        reachedCount,
        reachedAmount: formatMoney(reachedDecimal.toFixed()),
        conversionFromPrevPct,
        conversionFromTopPct: round1Pct(reachedCount, pTotalDeals),
      });
    }
  }

  const totalDeals = openCount + wonCount + lostCount;
  const totalAmount = openAmount.plus(wonAmount).plus(lostAmount);
  const closedCount = wonCount + lostCount;
  const winRatePct = closedCount > 0 ? round1Pct(wonCount, closedCount) : null;
  const avgCycleDays =
    params.avgCycleDaysRaw !== null ? new Decimal(params.avgCycleDaysRaw).toDecimalPlaces(1).toNumber() : null;

  const lostReasons: DealLostReasonSummary[] = params.lostReasons.slice(0, LOST_REASON_MAX_GROUPS).map((row) => ({
    reason: row.reason,
    category: classifyLostReason(row.reason),
    count: row.n,
    amount: formatMoney(row.amount),
    sharePct: round1Pct(row.n, lostCount) ?? 0,
  }));

  return {
    days: params.days,
    ...(params.pipelineId !== undefined ? { pipelineId: params.pipelineId } : {}),
    currency: params.currency ?? DEFAULT_CRM_CURRENCY,
    otherCurrencyCount: params.otherCurrencyCount ?? 0,
    otherCurrencies: params.otherCurrencies ? [...params.otherCurrencies] : [],
    totalDeals,
    totalAmount: formatMoney(totalAmount.toFixed()),
    openCount,
    openAmount: formatMoney(openAmount.toFixed()),
    wonCount,
    wonAmount: formatMoney(wonAmount.toFixed()),
    lostCount,
    lostAmount: formatMoney(lostAmount.toFixed()),
    winRatePct,
    avgCycleDays,
    funnel,
    lostReasons,
  };
}

/** Collects strictly numeric figures from analytics for zero-hallucination verification of Dy insights. */
export function collectDealAnalyticsFigures(
  analytics: DealAnalytics,
  aggregatedReasons: ReadonlyArray<{ category: DealLostReasonCategory; count: number; amount: string; sharePct: number }>,
): string[] {
  const out = new Set<string>();
  const add = (value: string | number | null) => {
    if (value === null) return;
    const fig = canonicalFigure(value);
    if (fig !== null) out.add(fig);
  };
  add(analytics.days);
  add(analytics.totalDeals);
  add(analytics.totalAmount);
  add(analytics.openCount);
  add(analytics.openAmount);
  add(analytics.wonCount);
  add(analytics.wonAmount);
  add(analytics.lostCount);
  add(analytics.lostAmount);
  add(analytics.winRatePct);
  add(analytics.avgCycleDays);
  for (const s of analytics.funnel) {
    add(s.currentCount);
    add(s.currentAmount);
    add(s.reachedCount);
    add(s.reachedAmount);
    add(s.conversionFromPrevPct);
    add(s.conversionFromTopPct);
  }
  for (const r of aggregatedReasons) {
    add(r.count);
    add(r.amount);
    add(r.sharePct);
  }
  return [...out].sort();
}

export function aggregateLostReasonCategories(
  rows: readonly LostReasonAggRow[],
  lostCount: number,
): Array<{ category: DealLostReasonCategory; count: number; amount: string; sharePct: number }> {
  const byCategory = new Map<DealLostReasonCategory, { count: number; amount: DecimalValue }>();
  for (const row of rows) {
    const category = classifyLostReason(row.reason);
    const prev = byCategory.get(category) ?? { count: 0, amount: money('0') };
    prev.count += row.n;
    prev.amount = prev.amount.plus(money(row.amount));
    byCategory.set(category, prev);
  }
  return DEAL_LOST_REASON_CATEGORIES
    .filter((category) => byCategory.has(category))
    .map((category) => {
      const agg = byCategory.get(category)!;
      return {
        category,
        count: agg.count,
        amount: formatMoney(agg.amount.toFixed()),
        sharePct: round1Pct(agg.count, lostCount) ?? 0,
      };
    })
    .sort((a, b) => b.count - a.count);
}

async function loadDealAnalyticsWithLostRows(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  days: number | null,
  pipelineId: string | null = null,
): Promise<{ analytics: DealAnalytics; allLostReasons: LostReasonAggRow[] }> {
  const baseCurrency = await loadOrgBaseCurrency(ctx);
  const [stagesRes, stageTotalsRes, lostFurthestOpenRes, cycleRes, lostReasonsRes, otherCurrencyRes] = await Promise.all([
    sql<StageAnalyticsRow>`
      SELECT s.id, s.pipeline_id, p.name AS pipeline_name, s.name, s.kind, s.position
      FROM ludy_crm.pipeline_stage s
      JOIN ludy_crm.pipeline p ON p.org_id = s.org_id AND p.id = s.pipeline_id
      WHERE s.org_id = ${ctx.orgId}::uuid
        AND (${pipelineId}::uuid IS NULL OR s.pipeline_id = ${pipelineId}::uuid)
        AND (
          ${pipelineId}::uuid IS NOT NULL
          OR p.archived_at IS NULL
          OR EXISTS (
            SELECT 1
            FROM ludy_crm.deal d
            JOIN ludy_crm.pipeline_stage ds ON ds.org_id = d.org_id AND ds.id = d.stage_id
            WHERE d.org_id = p.org_id
              AND ds.pipeline_id = p.id
              AND (${days}::int IS NULL OR d.created_at >= pg_catalog.now() - pg_catalog.make_interval(days => ${days}::int))
          )
        )
      ORDER BY (p.archived_at IS NOT NULL) ASC, p.position ASC, CASE WHEN s.kind = 'open' THEN 0 WHEN s.kind = 'won' THEN 1 ELSE 2 END, s.position ASC, s.id ASC
    `.execute(ctx.trx),
    sql<StageDealAggRow>`
      SELECT d.stage_id, pg_catalog.count(*)::int AS n, coalesce(pg_catalog.sum(d.amount), 0)::text AS amount
      FROM ludy_crm.deal d
      JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND (${pipelineId}::uuid IS NULL OR s.pipeline_id = ${pipelineId}::uuid)
        AND d.currency = ${baseCurrency}
        AND (${days}::int IS NULL OR d.created_at >= pg_catalog.now() - pg_catalog.make_interval(days => ${days}::int))
      GROUP BY d.stage_id
    `.execute(ctx.trx),
    // Furthest open stage reached by each lost deal in its closing pipeline, backed by ludy_crm.deal_stage_history (#9188)
    // without scanning ludy_kernel.audit_event. Pre-migration lost deals whose backfill row only carries their
    // final lost stage still count at the first open stage via totalDeals.
    sql<StageDealAggRow>`
      WITH lost_deals AS (
        SELECT d.id, d.amount, s.pipeline_id
        FROM ludy_crm.deal d
        JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND (${pipelineId}::uuid IS NULL OR s.pipeline_id = ${pipelineId}::uuid)
          AND d.currency = ${baseCurrency}
          AND s.kind = 'lost'
          AND (${days}::int IS NULL OR d.created_at >= pg_catalog.now() - pg_catalog.make_interval(days => ${days}::int))
      ),
      furthest_open AS (
        SELECT DISTINCT ON (ld.id)
          ld.id AS deal_id,
          ld.amount,
          os.id AS stage_id
        FROM lost_deals ld
        JOIN ludy_crm.deal_stage_history h
          ON h.org_id = ${ctx.orgId}::uuid
         AND h.deal_id = ld.id
        JOIN ludy_crm.pipeline_stage os
          ON os.org_id = h.org_id
         AND os.pipeline_id = ld.pipeline_id
         AND os.kind = 'open'
         AND (os.id = h.to_stage_id OR os.id = h.from_stage_id)
        ORDER BY ld.id, os.position DESC, os.id DESC
      )
      SELECT stage_id,
             pg_catalog.count(*)::int AS n,
             coalesce(pg_catalog.sum(amount), 0)::text AS amount
      FROM furthest_open
      GROUP BY stage_id
    `.execute(ctx.trx),
    sql<CycleAggRow>`
      SELECT pg_catalog.round(pg_catalog.avg(GREATEST(0, EXTRACT(EPOCH FROM (d.closed_at - d.created_at)) / 86400.0))::numeric, 1)::text AS avg_cycle_days
      FROM ludy_crm.deal d
      JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND (${pipelineId}::uuid IS NULL OR s.pipeline_id = ${pipelineId}::uuid)
        AND d.currency = ${baseCurrency}
        AND s.kind IN ('won', 'lost')
        AND d.closed_at IS NOT NULL
        AND (${days}::int IS NULL OR d.created_at >= pg_catalog.now() - pg_catalog.make_interval(days => ${days}::int))
    `.execute(ctx.trx),
    sql<LostReasonAggRow>`
      SELECT NULLIF(pg_catalog.btrim(COALESCE(d.lost_reason, '')), '') AS reason,
             pg_catalog.count(*)::int AS n,
             coalesce(pg_catalog.sum(d.amount), 0)::text AS amount
      FROM ludy_crm.deal d
      JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND (${pipelineId}::uuid IS NULL OR s.pipeline_id = ${pipelineId}::uuid)
        AND d.currency = ${baseCurrency}
        AND s.kind = 'lost'
        AND (${days}::int IS NULL OR d.created_at >= pg_catalog.now() - pg_catalog.make_interval(days => ${days}::int))
      GROUP BY 1
      ORDER BY n DESC, pg_catalog.sum(d.amount) DESC, 1 ASC NULLS LAST
    `.execute(ctx.trx),
    sql<{ currency: string; n: number }>`
      SELECT d.currency, pg_catalog.count(*)::int AS n
      FROM ludy_crm.deal d
      JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND (${pipelineId}::uuid IS NULL OR s.pipeline_id = ${pipelineId}::uuid)
        AND d.currency <> ${baseCurrency}
        AND (${days}::int IS NULL OR d.created_at >= pg_catalog.now() - pg_catalog.make_interval(days => ${days}::int))
      GROUP BY d.currency
      ORDER BY d.currency ASC
    `.execute(ctx.trx),
  ]);

  const otherCurrencyCount = otherCurrencyRes.rows.reduce((acc, r) => acc + r.n, 0);
  const otherCurrencies = otherCurrencyRes.rows.map((r) => r.currency);

  const analytics = computeDealAnalytics({
    days,
    pipelineId,
    currency: baseCurrency,
    otherCurrencyCount,
    otherCurrencies,
    stages: stagesRes.rows,
    stageTotals: stageTotalsRes.rows,
    lostFurthestOpenTotals: lostFurthestOpenRes.rows,
    lostReasons: lostReasonsRes.rows,
    avgCycleDaysRaw: cycleRes.rows[0]?.avg_cycle_days ?? null,
  });
  return { analytics, allLostReasons: lostReasonsRes.rows };
}

export async function loadDealAnalytics(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  days: number | null,
  pipelineId: string | null = null,
): Promise<DealAnalytics> {
  const { analytics } = await loadDealAnalyticsWithLostRows(ctx, days, pipelineId);
  return analytics;
}

export const dealsAnalytics = defineQuery({
  name: 'crm.deal.analytics',
  input: zDealAnalyticsQuery,
  access: ALL,
  handler: async (ctx, input): Promise<DealAnalytics> => {
    const days = input.days === undefined ? DEFAULT_DAYS : input.days;
    return loadDealAnalytics(ctx, days, input.pipelineId ?? null);
  },
});

export const pipelineInsightsSource = defineQuery({
  name: 'crm.deal.insights_source',
  input: zDealAnalyticsQuery,
  access: EDITORS,
  handler: async (ctx, input): Promise<DealInsightsSourceOutput> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới yêu cầu phân tích từ đồng nghiệp AI');
    }
    const days = input.days === undefined ? DEFAULT_DAYS : input.days;
    const pipelineId = input.pipelineId ?? null;
    const [aiGateRes, full] = await Promise.all([
      sql<{ ai_stopped: boolean; budget_spent: boolean }>`
        SELECT
          (
            ludy_kernel.global_kill_switch_on('ai')
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.kill_switch k
              WHERE k.org_id = ${ctx.orgId}::uuid
                AND k.released_at IS NULL
                AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
            )
          ) AS ai_stopped,
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'crm', NULL::uuid) AS budget_spent
      `.execute(ctx.trx),
      loadDealAnalyticsWithLostRows(ctx, days, pipelineId),
    ]);

    const aggregatedLostReasons = aggregateLostReasonCategories(full.allLostReasons, full.analytics.lostCount);
    const gate = aiGateRes.rows[0];
    return {
      aiStopped: Boolean(gate?.ai_stopped),
      aiBudgetSpent: Boolean(gate?.budget_spent),
      analytics: full.analytics,
      aggregatedLostReasons,
      allowedFigures: collectDealAnalyticsFigures(full.analytics, aggregatedLostReasons),
    };
  },
});

export const dealAnalyticsQueries = [dealsAnalytics, pipelineInsightsSource];
