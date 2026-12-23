// SPDX-License-Identifier: AGPL-3.0-only
// Dedicated Deals Analytics and weighted revenue forecast query (#11029):
// - `crm.deal.forecast` (`access: ALL`): single-snapshot read-only SQL NUMERIC + decimal.js aggregation returning:
//   1. Open pipeline by stage (count, raw value, stage win probability %, weighted value).
//   2. Weighted revenue forecast by close month in Vietnam timezone (overdue, current + next 5 months, optional later, unscheduled).
//   3. Per-owner breakdown (open count/value, weighted forecast, won count/value, lost count/value, win rate % over selected period).
//   4. Optional `ownerUserId` filter and `days` closed-deal window (30 | 90 | 365 | null, default 90).
import { sql } from 'kysely';
import {
  DEAL_FORECAST_MONTHS,
  vietnamToday,
  zDealForecastQuery,
  type DealForecast,
  type DealForecastMonthBucket,
  type DealForecastOwnerRow,
  type DealForecastStage,
  type DealStageKind,
  type PipelineStage,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { stageWinProbability } from './deals.ts';
import { DEFAULT_CRM_CURRENCY, loadOrgBaseCurrency } from './org-currency.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const DEFAULT_DAYS = 90;
const PROFILE_LOOKUP_LIMIT = 500;
const UNASSIGNED_KEY = '__unassigned__';

export interface DealForecastAggRow {
  stage_kind: string;
  stage_id: string;
  owner_user_id: string | null;
  bucket_key: string;
  deal_count: number;
  raw_amount: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatMoney(value: DecimalValue): string {
  const rounded = value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  if (rounded.isZero()) return '0';
  return rounded.toFixed();
}

function round1Pct(part: number, total: number): number | null {
  if (total <= 0) return null;
  return new Decimal(part).times(100).div(total).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toNumber();
}

function weightedOf(rawAmount: DecimalValue, winProbability: number): DecimalValue {
  if (rawAmount.isZero() || winProbability <= 0) return money('0');
  return rawAmount.times(winProbability).dividedBy(100);
}

/** Computes the 6-month horizon (current + next 5 months in YYYY-MM) and the inclusive last calendar day. */
export function forecastMonthSequence(todayVn: string): { months: string[]; lastMonthEnd: string } {
  const year = Number(todayVn.slice(0, 4));
  const month = Number(todayVn.slice(5, 7));
  const months: string[] = [];
  for (let offset = 0; offset < DEAL_FORECAST_MONTHS; offset += 1) {
    const dt = new Date(Date.UTC(year, month - 1 + offset, 1));
    months.push(`${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}`);
  }
  const endDt = new Date(Date.UTC(year, month - 1 + DEAL_FORECAST_MONTHS, 0));
  const lastMonthEnd = `${endDt.getUTCFullYear()}-${pad2(endDt.getUTCMonth() + 1)}-${pad2(endDt.getUTCDate())}`;
  return { months, lastMonthEnd };
}

/** Pure calculator turning single-snapshot SQL NUMERIC aggregates into the Deals Forecast payload. */
export function computeDealForecast(params: {
  days: number | null;
  ownerUserId: string | null;
  pipelineId?: string | null | undefined;
  todayVn: string;
  currency?: string;
  otherCurrencyCount?: number;
  otherCurrencies?: readonly string[];
  stages: readonly PipelineStage[];
  pipelineNames?: ReadonlyMap<string, string>;
  rows: readonly DealForecastAggRow[];
  ownerNames: ReadonlyMap<string, string>;
}): DealForecast {
  const { months } = forecastMonthSequence(params.todayVn);
  const monthSet = new Set(months);

  const pipelineOrder = new Map<string, number>();
  for (const stage of params.stages) {
    const key = stage.pipelineId ?? '';
    if (!pipelineOrder.has(key)) pipelineOrder.set(key, pipelineOrder.size);
  }
  const openStages = [...params.stages]
    .filter((s) => s.kind === 'open')
    .sort((a, b) => {
      const pDiff = (pipelineOrder.get(a.pipelineId ?? '') ?? 0) - (pipelineOrder.get(b.pipelineId ?? '') ?? 0);
      if (pDiff !== 0) return pDiff;
      return a.position !== b.position ? a.position - b.position : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

  const stageById = new Map<string, PipelineStage>();
  for (const stage of params.stages) stageById.set(stage.id, stage);

  const stageAcc = new Map<string, { count: number; raw: DecimalValue; weighted: DecimalValue }>();
  for (const stage of openStages) {
    stageAcc.set(stage.id, { count: 0, raw: money('0'), weighted: money('0') });
  }

  const bucketAcc = new Map<string, { count: number; raw: DecimalValue; weighted: DecimalValue }>();
  bucketAcc.set('overdue', { count: 0, raw: money('0'), weighted: money('0') });
  for (const m of months) {
    bucketAcc.set(m, { count: 0, raw: money('0'), weighted: money('0') });
  }
  bucketAcc.set('later', { count: 0, raw: money('0'), weighted: money('0') });
  bucketAcc.set('unscheduled', { count: 0, raw: money('0'), weighted: money('0') });

  interface OwnerAcc {
    ownerUserId: string | null;
    openCount: number;
    openValue: DecimalValue;
    weightedForecast: DecimalValue;
    wonCount: number;
    wonValue: DecimalValue;
    lostCount: number;
    lostValue: DecimalValue;
  }
  const ownerAcc = new Map<string, OwnerAcc>();
  const ensureOwner = (ownerUserId: string | null): OwnerAcc => {
    const key = ownerUserId ?? UNASSIGNED_KEY;
    let entry = ownerAcc.get(key);
    if (!entry) {
      entry = {
        ownerUserId,
        openCount: 0,
        openValue: money('0'),
        weightedForecast: money('0'),
        wonCount: 0,
        wonValue: money('0'),
        lostCount: 0,
        lostValue: money('0'),
      };
      ownerAcc.set(key, entry);
    }
    return entry;
  };

  let totalOpenCount = 0;
  let totalOpenValue = money('0');
  let totalWeightedOpenValue = money('0');
  let totalWonCount = 0;
  let totalWonValue = money('0');
  let totalLostCount = 0;
  let totalLostValue = money('0');

  for (const row of params.rows) {
    const count = row.deal_count;
    const raw = money(row.raw_amount);
    const owner = ensureOwner(row.owner_user_id);

    if (row.stage_kind === 'open') {
      const stage = stageById.get(row.stage_id);
      const winProbability = stage?.winProbability ?? 0;
      const weighted = weightedOf(raw, winProbability);

      totalOpenCount += count;
      totalOpenValue = totalOpenValue.plus(raw);
      totalWeightedOpenValue = totalWeightedOpenValue.plus(weighted);

      const sAcc = stageAcc.get(row.stage_id);
      if (sAcc) {
        sAcc.count += count;
        sAcc.raw = sAcc.raw.plus(raw);
        sAcc.weighted = sAcc.weighted.plus(weighted);
      }

      const bucketKey =
        row.bucket_key === 'overdue' || row.bucket_key === 'unscheduled' || row.bucket_key === 'later' || monthSet.has(row.bucket_key)
          ? row.bucket_key
          : 'later';
      const bAcc = bucketAcc.get(bucketKey)!;
      bAcc.count += count;
      bAcc.raw = bAcc.raw.plus(raw);
      bAcc.weighted = bAcc.weighted.plus(weighted);

      owner.openCount += count;
      owner.openValue = owner.openValue.plus(raw);
      owner.weightedForecast = owner.weightedForecast.plus(weighted);
    } else if (row.stage_kind === 'won') {
      totalWonCount += count;
      totalWonValue = totalWonValue.plus(raw);
      owner.wonCount += count;
      owner.wonValue = owner.wonValue.plus(raw);
    } else if (row.stage_kind === 'lost') {
      totalLostCount += count;
      totalLostValue = totalLostValue.plus(raw);
      owner.lostCount += count;
      owner.lostValue = owner.lostValue.plus(raw);
    }
  }

  const pipelineByStage: DealForecastStage[] = openStages.map((stage) => {
    const acc = stageAcc.get(stage.id)!;
    const pipelineName = stage.pipelineId ? params.pipelineNames?.get(stage.pipelineId) : undefined;
    return {
      stageId: stage.id,
      ...(stage.pipelineId ? { pipelineId: stage.pipelineId } : {}),
      ...(pipelineName ? { pipelineName } : {}),
      name: stage.name,
      position: stage.position,
      winProbability: stage.winProbability,
      count: acc.count,
      rawValue: formatMoney(acc.raw),
      weightedValue: formatMoney(acc.weighted),
    };
  });

  const overdueBucket = bucketAcc.get('overdue')!;
  const laterBucket = bucketAcc.get('later')!;
  const unscheduledBucket = bucketAcc.get('unscheduled')!;

  const forecastByMonth: DealForecastMonthBucket[] = [
    {
      key: 'overdue',
      kind: 'overdue',
      month: null,
      count: overdueBucket.count,
      rawValue: formatMoney(overdueBucket.raw),
      weightedValue: formatMoney(overdueBucket.weighted),
    },
    ...months.map((m): DealForecastMonthBucket => {
      const acc = bucketAcc.get(m)!;
      return {
        key: m,
        kind: 'month',
        month: m,
        count: acc.count,
        rawValue: formatMoney(acc.raw),
        weightedValue: formatMoney(acc.weighted),
      };
    }),
    ...(laterBucket.count > 0
      ? [
          {
            key: 'later',
            kind: 'later' as const,
            month: null,
            count: laterBucket.count,
            rawValue: formatMoney(laterBucket.raw),
            weightedValue: formatMoney(laterBucket.weighted),
          },
        ]
      : []),
    {
      key: 'unscheduled',
      kind: 'unscheduled',
      month: null,
      count: unscheduledBucket.count,
      rawValue: formatMoney(unscheduledBucket.raw),
      weightedValue: formatMoney(unscheduledBucket.weighted),
    },
  ];

  const ownerBreakdown: DealForecastOwnerRow[] = [...ownerAcc.values()]
    .sort((a, b) => {
      const wDiff = b.weightedForecast.comparedTo(a.weightedForecast);
      if (wDiff !== 0) return wDiff;
      const wonDiff = b.wonValue.comparedTo(a.wonValue);
      if (wonDiff !== 0) return wonDiff;
      const openDiff = b.openValue.comparedTo(a.openValue);
      if (openDiff !== 0) return openDiff;
      if (a.ownerUserId === null && b.ownerUserId !== null) return 1;
      if (a.ownerUserId !== null && b.ownerUserId === null) return -1;
      if (a.ownerUserId === null && b.ownerUserId === null) return 0;
      return a.ownerUserId! < b.ownerUserId! ? -1 : a.ownerUserId! > b.ownerUserId! ? 1 : 0;
    })
    .map((o) => ({
      ownerUserId: o.ownerUserId,
      ownerName: o.ownerUserId === null ? null : (params.ownerNames.get(o.ownerUserId) ?? o.ownerUserId.slice(0, 8)),
      openCount: o.openCount,
      openValue: formatMoney(o.openValue),
      weightedForecast: formatMoney(o.weightedForecast),
      wonCount: o.wonCount,
      wonValue: formatMoney(o.wonValue),
      lostCount: o.lostCount,
      lostValue: formatMoney(o.lostValue),
      winRatePct: round1Pct(o.wonCount, o.wonCount + o.lostCount),
    }));

  const avgOpenDealSize = totalOpenCount > 0 ? formatMoney(totalOpenValue.dividedBy(totalOpenCount)) : '0';

  const currency = params.currency ?? DEFAULT_CRM_CURRENCY;
  const otherCurrencyCount = params.otherCurrencyCount ?? 0;
  const otherCurrencies = params.otherCurrencies ? [...params.otherCurrencies] : [];

  return {
    days: params.days,
    ownerUserId: params.ownerUserId,
    ...(params.pipelineId !== undefined ? { pipelineId: params.pipelineId } : {}),
    asOfDate: params.todayVn,
    currency,
    otherCurrencyCount,
    otherCurrencies,
    pipelineByStage,
    forecastByMonth,
    ownerBreakdown,
    totals: {
      openCount: totalOpenCount,
      openValue: formatMoney(totalOpenValue),
      weightedOpenValue: formatMoney(totalWeightedOpenValue),
      overdueCount: overdueBucket.count,
      overdueValue: formatMoney(overdueBucket.raw),
      wonCount: totalWonCount,
      wonValue: formatMoney(totalWonValue),
      lostCount: totalLostCount,
      lostValue: formatMoney(totalLostValue),
      winRatePct: round1Pct(totalWonCount, totalWonCount + totalLostCount),
      avgOpenDealSize,
    },
  };
}

export async function loadDealForecast(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'actor' | 'role'>,
  input: { days?: 30 | 90 | 365 | null | undefined; ownerUserId?: string | null | undefined; pipelineId?: string | null | undefined },
  now: Date = new Date(),
): Promise<DealForecast> {
  const days = input.days === undefined ? DEFAULT_DAYS : input.days;
  const ownerUserId = input.ownerUserId ?? null;
  const pipelineId = input.pipelineId ?? null;
  const todayVn = vietnamToday(now);
  const nowIso = now.toISOString();
  const { lastMonthEnd } = forecastMonthSequence(todayVn);
  const baseCurrency = await loadOrgBaseCurrency(ctx);

  // Single MVCC snapshot reading pipeline stages together with open-pipeline and closed-period deal aggregates,
  // avoiding cross-statement READ COMMITTED skew if a stage is created, retyped, or removed concurrently.
  // Sums are strictly scoped to the org's base_currency; deals in other currencies are counted separately (#11193).
  const snapshotRes = await sql<{
    pipeline_id: string;
    pipeline_name: string;
    stage_id: string;
    stage_name: string;
    stage_kind: string;
    stage_position: number;
    stage_win_probability: number | null;
    owner_user_id: string | null;
    bucket_key: string | null;
    other_currency: string | null;
    deal_count: number;
    raw_amount: string;
  }>`
    SELECT
      s.pipeline_id AS pipeline_id,
      p.name AS pipeline_name,
      s.id AS stage_id,
      s.name AS stage_name,
      s.kind AS stage_kind,
      s.position AS stage_position,
      s.win_probability AS stage_win_probability,
      agg.owner_user_id,
      agg.bucket_key,
      agg.other_currency,
      coalesce(agg.deal_count, 0)::int AS deal_count,
      coalesce(agg.raw_amount, 0)::text AS raw_amount
    FROM ludy_crm.pipeline_stage s
    JOIN ludy_crm.pipeline p
      ON p.org_id = s.org_id
     AND p.id = s.pipeline_id
    LEFT JOIN (
      SELECT
        d.stage_id,
        d.owner_user_id,
        CASE
          WHEN d.currency <> ${baseCurrency} THEN 'other_currency'
          WHEN ps.kind <> 'open' THEN 'closed'
          WHEN d.expected_close IS NULL THEN 'unscheduled'
          WHEN d.expected_close < ${todayVn}::date THEN 'overdue'
          WHEN d.expected_close > ${lastMonthEnd}::date THEN 'later'
          ELSE pg_catalog.to_char(d.expected_close, 'YYYY-MM')
        END AS bucket_key,
        CASE WHEN d.currency <> ${baseCurrency} THEN d.currency ELSE NULL END AS other_currency,
        pg_catalog.count(*)::int AS deal_count,
        coalesce(pg_catalog.sum(d.amount) FILTER (WHERE d.currency = ${baseCurrency}), 0) AS raw_amount
      FROM ludy_crm.deal d
      JOIN ludy_crm.pipeline_stage ps
        ON ps.org_id = d.org_id
       AND ps.id = d.stage_id
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND (${pipelineId}::uuid IS NULL OR ps.pipeline_id = ${pipelineId}::uuid)
        AND (${ownerUserId}::uuid IS NULL OR d.owner_user_id = ${ownerUserId}::uuid)
        AND (
          ps.kind = 'open'
          OR (
            ${days}::int IS NULL
            OR coalesce(d.closed_at, d.updated_at) >= ${nowIso}::timestamptz - pg_catalog.make_interval(days => ${days}::int)
          )
        )
      GROUP BY d.stage_id, d.owner_user_id, 3, 4
    ) agg ON agg.stage_id = s.id
    WHERE s.org_id = ${ctx.orgId}::uuid
      AND (${pipelineId}::uuid IS NULL OR s.pipeline_id = ${pipelineId}::uuid)
      AND (${pipelineId}::uuid IS NOT NULL OR p.archived_at IS NULL OR agg.stage_id IS NOT NULL)
    ORDER BY (p.archived_at IS NOT NULL) ASC, p.position ASC, s.position ASC, s.id ASC
  `.execute(ctx.trx);

  const stageMap = new Map<string, PipelineStage>();
  const pipelineNames = new Map<string, string>();
  const aggRows: DealForecastAggRow[] = [];
  let otherCurrencyCount = 0;
  const otherCurrencySet = new Set<string>();
  for (const row of snapshotRes.rows) {
    if (!pipelineNames.has(row.pipeline_id)) pipelineNames.set(row.pipeline_id, row.pipeline_name);
    if (!stageMap.has(row.stage_id)) {
      const kind = row.stage_kind as DealStageKind;
      stageMap.set(row.stage_id, {
        id: row.stage_id,
        pipelineId: row.pipeline_id,
        name: row.stage_name,
        kind,
        position: row.stage_position,
        winProbability: stageWinProbability(kind, row.stage_name, row.stage_win_probability),
      });
    }
    if (row.deal_count > 0 && row.bucket_key === 'other_currency') {
      otherCurrencyCount += row.deal_count;
      if (row.other_currency) otherCurrencySet.add(row.other_currency);
    } else if (row.deal_count > 0 && row.bucket_key !== null) {
      aggRows.push({
        stage_kind: row.stage_kind,
        stage_id: row.stage_id,
        owner_user_id: row.owner_user_id,
        bucket_key: row.bucket_key,
        deal_count: row.deal_count,
        raw_amount: row.raw_amount,
      });
    }
  }
  const stages = [...stageMap.values()];

  const ownerIds = [...new Set(aggRows.map((r) => r.owner_user_id).filter((id): id is string => id !== null))].slice(0, PROFILE_LOOKUP_LIMIT);
  const ownerNames = new Map<string, string>();
  if (ownerIds.length > 0) {
    const profilesRes = await sql<{ user_id: string; email: string | null; display_name: string | null }>`
      SELECT user_id, email, display_name
      FROM ludy_kernel.member_profiles(${ownerIds}::uuid[])
    `.execute(ctx.trx);
    for (const p of profilesRes.rows) {
      const label = p.display_name?.trim() || p.email?.trim() || p.user_id.slice(0, 8);
      ownerNames.set(p.user_id, label);
    }
  }

  return computeDealForecast({
    days,
    ownerUserId,
    pipelineId,
    todayVn,
    currency: baseCurrency,
    otherCurrencyCount,
    otherCurrencies: [...otherCurrencySet].sort(),
    stages,
    pipelineNames,
    rows: aggRows,
    ownerNames,
  });
}

export const dealForecast = defineQuery({
  name: 'crm.deal.forecast',
  input: zDealForecastQuery,
  access: ALL,
  handler: async (ctx, input): Promise<DealForecast> => loadDealForecast(ctx, input),
});

export const dealForecastQueries = [dealForecast];
