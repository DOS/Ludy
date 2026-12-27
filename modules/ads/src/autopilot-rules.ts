// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic evaluation rules for Uy Autopilot (#13209, Wave K4).
// Zero database, zero network, zero model calls: runs 100% deterministically with AI off.
// Money arithmetic uses decimal.js exclusively (never IEEE-754 JS numbers for amounts).
import { Decimal } from 'decimal.js';
import type {
  AdsAutopilotActionKind,
  AdsAutopilotReasonCode,
} from '@ludy/kernel-contract';
import { sha256Hex } from '@ludy/kernel-runtime';
import { currencyDecimals } from './domain.ts';

export interface AutopilotPolicyHashInput {
  adAccountId: string;
  currency: string;
  resultKind: string;
  weeklyCap: string;
  monthlyCap: string;
  targetCpa: string | null;
  targetRoas: string | null;
  maxZeroResultSpend: string;
  autoPauseEnabled: boolean;
  autoRebalanceEnabled: boolean;
  maxShiftPct: string;
  expiresAt: string | null;
}

// Canonical SHA-256 hex digest matching PostgreSQL ludy_ads.autopilot_policy_hash() byte-for-byte.
// Fixed decimal scales mirror the SQL column casts: numeric(18,2), numeric(10,4), numeric(5,2).
export function autopilotPolicyHash(input: AutopilotPolicyHashInput): string {
  const text = [
    'ads.autopilot.v1',
    input.adAccountId.toLowerCase(),
    input.currency,
    input.resultKind,
    new Decimal(input.weeklyCap).toFixed(2),
    new Decimal(input.monthlyCap).toFixed(2),
    input.targetCpa === null ? 'none' : new Decimal(input.targetCpa).toFixed(2),
    input.targetRoas === null ? 'none' : new Decimal(input.targetRoas).toFixed(4),
    new Decimal(input.maxZeroResultSpend).toFixed(2),
    input.autoPauseEnabled ? '1' : '0',
    input.autoRebalanceEnabled ? '1' : '0',
    new Decimal(input.maxShiftPct).toFixed(2),
    input.expiresAt ?? 'none',
  ].join('|');
  return sha256Hex(new TextEncoder().encode(text));
}

// Conservative platform daily budget floors by ISO-4217 currency.
const PLATFORM_MIN_DAILY_BUDGET: Readonly<Record<string, string>> = Object.freeze({
  VND: '25000',
  IDR: '20000',
  JPY: '150',
  KRW: '1500',
  THB: '40',
  PHP: '60',
  MYR: '5',
  TWD: '35',
  CNY: '10',
});

export function platformMinDailyBudget(currency: string): string {
  const upper = currency.toUpperCase();
  const known = PLATFORM_MIN_DAILY_BUDGET[upper];
  if (known !== undefined) return known;
  return currencyDecimals(upper) === 0 ? '100' : '1';
}

export interface AutopilotPolicyConfig extends AutopilotPolicyHashInput {
  id: string;
}

export interface AutopilotLaunchMetric {
  launchId: string;
  campaignObjectId: string;
  adSetObjectId: string;
  campaignName: string;
  dailyBudget: string;
  spend: string;
  results: string;
  revenue: string | null;
  impressions: number;
  clicks: number;
  // Single-period unique reach (or peak single-day reach when sourced from daily ad_spend_day rows; never sum daily reach across days).
  reach: number;
  // Exact peak single-day frequency (impressions / reach on any single day) when sourced from daily rows.
  peakDailyFrequency?: string | null;
  // Number of days in the window where single-day frequency >= 2.0 (catches sustained multi-day repetition without summing daily reach).
  highFreqDays?: number;
  campaignStatus: 'active' | 'paused' | 'archived';
  hasOpenPauseChange: boolean;
  hasOpenBudgetChange: boolean;
}

export interface AutopilotEvaluateInput {
  policy: AutopilotPolicyConfig;
  windowDay: string;
  weeklySpend: string;
  monthlySpend: string;
  launches: readonly AutopilotLaunchMetric[];
  platformMinDaily?: string;
}

export interface AutopilotDecisionBase {
  actionKind: AdsAutopilotActionKind;
  reasonCode: AdsAutopilotReasonCode;
  targetObjectIds: string[];
  spendDelta: string;
  idempotencyKey: string;
  metricsSnapshot: Record<string, unknown>;
}

export interface AutopilotPauseDecision extends AutopilotDecisionBase {
  actionKind: 'auto_pause';
  reasonCode: 'budget_cap_reached' | 'zero_result_bleeder' | 'cpa_stop_loss' | 'roas_stop_loss';
  launchId: string;
}

export interface AutopilotLowerDecision extends AutopilotDecisionBase {
  actionKind: 'auto_budget_lower';
  reasonCode: 'cpa_stop_loss' | 'roas_stop_loss';
  launchId: string;
  fromBudget: string;
  toBudget: string;
}

export interface AutopilotRebalanceDecision extends AutopilotDecisionBase {
  actionKind: 'auto_rebalance';
  reasonCode: 'loser_to_winner_rebalance';
  loserLaunchId: string;
  winnerLaunchId: string;
  loserFromBudget: string;
  loserToBudget: string;
  winnerFromBudget: string;
  winnerToBudget: string;
  shiftAmount: string;
}

export interface AutopilotEscalateCapDecision extends AutopilotDecisionBase {
  actionKind: 'escalate_cap_raise';
  reasonCode: 'cap_constrained_winner';
  launchId: string;
  suggestedDailyBudget: string;
}

export interface AutopilotEscalateFatigueDecision extends AutopilotDecisionBase {
  actionKind: 'escalate_fatigue';
  reasonCode: 'creative_fatigue';
  launchId: string;
}

export type AutopilotDecision =
  | AutopilotPauseDecision
  | AutopilotLowerDecision
  | AutopilotRebalanceDecision
  | AutopilotEscalateCapDecision
  | AutopilotEscalateFatigueDecision;

const CPA_PAUSE_MULTIPLIER = new Decimal('1.5');
const CPA_LOWER_MULTIPLIER = new Decimal('1.25');
const ROAS_PAUSE_MULTIPLIER = new Decimal('0.5');
const ROAS_LOWER_MULTIPLIER = new Decimal('0.75');
const RELATIVE_LOSER_CPA_RATIO = new Decimal('1.5');
const CAP_PRESSURE_RATIO = new Decimal('0.85');
const FATIGUE_FREQUENCY_THRESHOLD = new Decimal('3.5');
const FATIGUE_SUSTAINED_DAILY_DAYS = 3;
const FATIGUE_MIN_IMPRESSIONS = 1000;
const FATIGUE_LOW_CTR_THRESHOLD = new Decimal('0.006');

function makeIdempotencyKey(policyId: string, windowDay: string, actionKind: string, parts: readonly string[]): string {
  // Keep <= 190 chars so bounded retry suffixes (:r1..:r3) stay well within the 200-char DB check.
  return `${policyId}:${windowDay}:${actionKind}:${parts.join(',')}`.slice(0, 190);
}

function roundFloorUnit(amount: Decimal, decimals: number): Decimal {
  return amount.toDecimalPlaces(decimals, Decimal.ROUND_DOWN);
}

function formatBudget(amount: Decimal, decimals: number): string {
  return decimals === 0 ? amount.toFixed(0) : amount.toFixed(decimals);
}

function formatDelta(amount: Decimal): string {
  return amount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

export function evaluateAutopilotAccount(input: AutopilotEvaluateInput): AutopilotDecision[] {
  const { policy, windowDay } = input;
  const decimals = Math.min(currencyDecimals(policy.currency), 2);
  const minDaily = new Decimal(input.platformMinDaily ?? platformMinDailyBudget(policy.currency));
  const maxZeroSpend = new Decimal(policy.maxZeroResultSpend);
  const targetCpa = policy.targetCpa !== null ? new Decimal(policy.targetCpa) : null;
  const targetRoas = policy.targetRoas !== null ? new Decimal(policy.targetRoas) : null;
  const maxShiftFraction = new Decimal(policy.maxShiftPct).div(100);
  const weeklyCap = new Decimal(policy.weeklyCap);
  const monthlyCap = new Decimal(policy.monthlyCap);
  const weeklySpend = new Decimal(input.weeklySpend);
  const monthlySpend = new Decimal(input.monthlySpend);

  const decisions: AutopilotDecision[] = [];
  const mutatedLaunchIds = new Set<string>();

  const activeLaunches = [...input.launches]
    .filter((l) => l.campaignStatus === 'active')
    .sort((a, b) => (a.launchId < b.launchId ? -1 : a.launchId > b.launchId ? 1 : 0));

  // Precompute deterministic CPA / ROAS per launch.
  interface ScoredLaunch {
    metric: AutopilotLaunchMetric;
    dailyBudget: Decimal;
    spend: Decimal;
    results: Decimal;
    cpa: Decimal | null;
    roas: Decimal | null;
  }

  const scored: ScoredLaunch[] = activeLaunches.map((metric) => {
    const dailyBudget = new Decimal(metric.dailyBudget);
    const spend = new Decimal(metric.spend);
    const results = new Decimal(metric.results);
    const cpa = results.gt(0) && spend.gte(0) ? spend.div(results) : null;
    const roas = metric.revenue !== null && spend.gt(0) ? new Decimal(metric.revenue).div(spend) : null;
    return { metric, dailyBudget, spend, results, cpa, roas };
  });

  const capReached = weeklySpend.gte(weeklyCap) || monthlySpend.gte(monthlyCap);

  // 1. Account cap-reached stop-loss, zero-conversion bleeders & severe CPA/ROAS stop-loss pauses.
  if (policy.autoPauseEnabled) {
    for (const item of scored) {
      if (item.metric.hasOpenPauseChange) continue;

      if (capReached) {
        mutatedLaunchIds.add(item.metric.launchId);
        decisions.push({
          actionKind: 'auto_pause',
          reasonCode: 'budget_cap_reached',
          launchId: item.metric.launchId,
          targetObjectIds: [item.metric.campaignObjectId],
          spendDelta: formatDelta(item.dailyBudget.neg()),
          idempotencyKey: makeIdempotencyKey(policy.id, windowDay, 'auto_pause', [item.metric.launchId, 'budget_cap_reached']),
          metricsSnapshot: {
            launchId: item.metric.launchId,
            campaignName: item.metric.campaignName.slice(0, 120),
            weeklySpend: weeklySpend.toFixed(2),
            weeklyCap: weeklyCap.toFixed(2),
            monthlySpend: monthlySpend.toFixed(2),
            monthlyCap: monthlyCap.toFixed(2),
            dailyBudget: formatBudget(item.dailyBudget, decimals),
            currency: policy.currency,
          },
        });
        continue;
      }

      if (item.results.eq(0) && item.spend.gte(maxZeroSpend)) {
        mutatedLaunchIds.add(item.metric.launchId);
        decisions.push({
          actionKind: 'auto_pause',
          reasonCode: 'zero_result_bleeder',
          launchId: item.metric.launchId,
          targetObjectIds: [item.metric.campaignObjectId],
          spendDelta: formatDelta(item.dailyBudget.neg()),
          idempotencyKey: makeIdempotencyKey(policy.id, windowDay, 'auto_pause', [item.metric.launchId, 'zero_result_bleeder']),
          metricsSnapshot: {
            launchId: item.metric.launchId,
            campaignName: item.metric.campaignName.slice(0, 120),
            spend: item.spend.toFixed(2),
            results: item.results.toFixed(0),
            dailyBudget: formatBudget(item.dailyBudget, decimals),
            maxZeroResultSpend: maxZeroSpend.toFixed(2),
            currency: policy.currency,
          },
        });
        continue;
      }

      if (targetCpa !== null && item.cpa !== null && item.cpa.gte(targetCpa.mul(CPA_PAUSE_MULTIPLIER))) {
        mutatedLaunchIds.add(item.metric.launchId);
        decisions.push({
          actionKind: 'auto_pause',
          reasonCode: 'cpa_stop_loss',
          launchId: item.metric.launchId,
          targetObjectIds: [item.metric.campaignObjectId],
          spendDelta: formatDelta(item.dailyBudget.neg()),
          idempotencyKey: makeIdempotencyKey(policy.id, windowDay, 'auto_pause', [item.metric.launchId, 'cpa_stop_loss']),
          metricsSnapshot: {
            launchId: item.metric.launchId,
            campaignName: item.metric.campaignName.slice(0, 120),
            spend: item.spend.toFixed(2),
            results: item.results.toFixed(0),
            cpa: item.cpa.toFixed(2),
            targetCpa: targetCpa.toFixed(2),
            dailyBudget: formatBudget(item.dailyBudget, decimals),
            currency: policy.currency,
          },
        });
        continue;
      }

      if (targetRoas !== null && item.roas !== null && item.roas.lte(targetRoas.mul(ROAS_PAUSE_MULTIPLIER))) {
        mutatedLaunchIds.add(item.metric.launchId);
        decisions.push({
          actionKind: 'auto_pause',
          reasonCode: 'roas_stop_loss',
          launchId: item.metric.launchId,
          targetObjectIds: [item.metric.campaignObjectId],
          spendDelta: formatDelta(item.dailyBudget.neg()),
          idempotencyKey: makeIdempotencyKey(policy.id, windowDay, 'auto_pause', [item.metric.launchId, 'roas_stop_loss']),
          metricsSnapshot: {
            launchId: item.metric.launchId,
            campaignName: item.metric.campaignName.slice(0, 120),
            spend: item.spend.toFixed(2),
            results: item.results.toFixed(0),
            roas: item.roas.toFixed(4),
            targetRoas: targetRoas.toFixed(4),
            dailyBudget: formatBudget(item.dailyBudget, decimals),
            currency: policy.currency,
          },
        });
      }
    }
  }

  // 2. Paired loser-to-winner rebalance with strict netDelta <= 0 and floor at platformMinDaily.
  // Never start a rebalance once the approved weekly or monthly cap is already reached.
  if (policy.autoRebalanceEnabled && !capReached) {
    const eligible = scored.filter((item) => !mutatedLaunchIds.has(item.metric.launchId) && !item.metric.hasOpenBudgetChange);

    const isExplicitLoser = (item: ScoredLaunch): boolean => {
      if (item.spend.lte(0)) return false;
      if (targetCpa !== null) {
        if (item.cpa !== null && item.cpa.gt(targetCpa)) return true;
        if (item.results.eq(0) && item.spend.gte(maxZeroSpend.mul('0.6'))) return true;
      }
      if (targetRoas !== null && item.roas !== null && item.roas.lt(targetRoas)) return true;
      return false;
    };

    const isExplicitWinner = (item: ScoredLaunch): boolean => {
      if (item.results.lte(0) || item.spend.lte(0)) return false;
      if (targetCpa !== null && item.cpa !== null && item.cpa.lte(targetCpa)) return true;
      if (targetRoas !== null && item.roas !== null && item.roas.gte(targetRoas)) return true;
      return false;
    };

    let losers = eligible.filter(isExplicitLoser);
    let winners = eligible.filter(isExplicitWinner);

    // Relative CPA fallback when neither targetCpa nor targetRoas is configured.
    if (targetCpa === null && targetRoas === null && eligible.length >= 2) {
      const withCpa = eligible.filter((i): i is ScoredLaunch & { cpa: Decimal } => i.cpa !== null);
      if (withCpa.length >= 2) {
        const sortedByCpa = [...withCpa].sort((a, b) => a.cpa.cmp(b.cpa) || (a.metric.launchId < b.metric.launchId ? -1 : 1));
        const best = sortedByCpa[0] as ScoredLaunch & { cpa: Decimal };
        winners = [best];
        losers = sortedByCpa.slice(1).filter((l) => l.cpa.gte(best.cpa.mul(RELATIVE_LOSER_CPA_RATIO)));
      }
    }

    // Sort losers worst-first (highest CPA or highest spend) and winners best-first (lowest CPA or highest ROAS).
    losers.sort((a, b) => {
      const aScore = a.cpa ?? a.spend.mul(1000);
      const bScore = b.cpa ?? b.spend.mul(1000);
      return bScore.cmp(aScore) || (a.metric.launchId < b.metric.launchId ? -1 : 1);
    });
    winners.sort((a, b) => {
      if (a.cpa !== null && b.cpa !== null) {
        const cmp = a.cpa.cmp(b.cpa);
        if (cmp !== 0) return cmp;
      }
      if (a.roas !== null && b.roas !== null) {
        const cmp = b.roas.cmp(a.roas);
        if (cmp !== 0) return cmp;
      }
      return a.metric.launchId < b.metric.launchId ? -1 : 1;
    });

    const usedInRebalance = new Set<string>();
    for (const loser of losers) {
      if (usedInRebalance.has(loser.metric.launchId)) continue;
      const winner = winners.find((w) => w.metric.launchId !== loser.metric.launchId && !usedInRebalance.has(w.metric.launchId));
      if (!winner) break;

      const maxByPct = roundFloorUnit(loser.dailyBudget.mul(maxShiftFraction), decimals);
      const maxAboveFloor = roundFloorUnit(loser.dailyBudget.minus(minDaily), decimals);
      const shift = Decimal.min(maxByPct, maxAboveFloor);
      if (shift.lte(0)) continue;

      const loserTo = loser.dailyBudget.minus(shift);
      if (loserTo.lt(minDaily) || loserTo.gte(loser.dailyBudget)) continue;
      const winnerTo = winner.dailyBudget.plus(shift);
      const netDelta = winnerTo.minus(winner.dailyBudget).minus(loser.dailyBudget.minus(loserTo));
      // Defensive invariant: netDelta is always <= 0.
      if (netDelta.gt(0)) continue;

      usedInRebalance.add(loser.metric.launchId);
      usedInRebalance.add(winner.metric.launchId);
      mutatedLaunchIds.add(loser.metric.launchId);
      mutatedLaunchIds.add(winner.metric.launchId);

      decisions.push({
        actionKind: 'auto_rebalance',
        reasonCode: 'loser_to_winner_rebalance',
        loserLaunchId: loser.metric.launchId,
        winnerLaunchId: winner.metric.launchId,
        loserFromBudget: formatBudget(loser.dailyBudget, decimals),
        loserToBudget: formatBudget(loserTo, decimals),
        winnerFromBudget: formatBudget(winner.dailyBudget, decimals),
        winnerToBudget: formatBudget(winnerTo, decimals),
        shiftAmount: formatBudget(shift, decimals),
        spendDelta: formatDelta(netDelta),
        targetObjectIds: [loser.metric.adSetObjectId, winner.metric.adSetObjectId],
        idempotencyKey: makeIdempotencyKey(policy.id, windowDay, 'auto_rebalance', [loser.metric.launchId, winner.metric.launchId]),
        metricsSnapshot: {
          loserLaunchId: loser.metric.launchId,
          loserCampaignName: loser.metric.campaignName.slice(0, 120),
          loserCpa: loser.cpa?.toFixed(2) ?? null,
          loserRoas: loser.roas?.toFixed(4) ?? null,
          loserFromBudget: formatBudget(loser.dailyBudget, decimals),
          loserToBudget: formatBudget(loserTo, decimals),
          winnerLaunchId: winner.metric.launchId,
          winnerCampaignName: winner.metric.campaignName.slice(0, 120),
          winnerCpa: winner.cpa?.toFixed(2) ?? null,
          winnerRoas: winner.roas?.toFixed(4) ?? null,
          winnerFromBudget: formatBudget(winner.dailyBudget, decimals),
          winnerToBudget: formatBudget(winnerTo, decimals),
          plannedShift: formatBudget(shift, decimals),
          maxShiftPct: policy.maxShiftPct,
          currency: policy.currency,
        },
      });
    }
  }

  // 3. Moderate CPA/ROAS budget lower when not already paused or rebalanced.
  if (policy.autoPauseEnabled) {
    for (const item of scored) {
      if (mutatedLaunchIds.has(item.metric.launchId) || item.metric.hasOpenBudgetChange) continue;

      let reason: 'cpa_stop_loss' | 'roas_stop_loss' | null = null;
      if (targetCpa !== null && item.cpa !== null && item.cpa.gte(targetCpa.mul(CPA_LOWER_MULTIPLIER))) {
        reason = 'cpa_stop_loss';
      } else if (targetRoas !== null && item.roas !== null && item.roas.lte(targetRoas.mul(ROAS_LOWER_MULTIPLIER))) {
        reason = 'roas_stop_loss';
      }
      if (reason === null) continue;

      const maxByPct = roundFloorUnit(item.dailyBudget.mul(maxShiftFraction), decimals);
      const maxAboveFloor = roundFloorUnit(item.dailyBudget.minus(minDaily), decimals);
      const reduction = Decimal.min(maxByPct, maxAboveFloor);
      if (reduction.lte(0)) continue;
      const toBudget = item.dailyBudget.minus(reduction);
      if (toBudget.lt(minDaily) || toBudget.gte(item.dailyBudget)) continue;

      mutatedLaunchIds.add(item.metric.launchId);
      decisions.push({
        actionKind: 'auto_budget_lower',
        reasonCode: reason,
        launchId: item.metric.launchId,
        targetObjectIds: [item.metric.adSetObjectId],
        fromBudget: formatBudget(item.dailyBudget, decimals),
        toBudget: formatBudget(toBudget, decimals),
        spendDelta: formatDelta(reduction.neg()),
        idempotencyKey: makeIdempotencyKey(policy.id, windowDay, 'auto_budget_lower', [item.metric.launchId, reason]),
        metricsSnapshot: {
          launchId: item.metric.launchId,
          campaignName: item.metric.campaignName.slice(0, 120),
          spend: item.spend.toFixed(2),
          results: item.results.toFixed(0),
          cpa: item.cpa?.toFixed(2) ?? null,
          targetCpa: targetCpa?.toFixed(2) ?? null,
          roas: item.roas?.toFixed(4) ?? null,
          targetRoas: targetRoas?.toFixed(4) ?? null,
          fromBudget: formatBudget(item.dailyBudget, decimals),
          toBudget: formatBudget(toBudget, decimals),
          currency: policy.currency,
        },
      });
    }
  }

  // 4. Escalation candidates (never executed autonomously; spendDelta is strictly '0').
  const capConstrained =
    weeklySpend.gte(weeklyCap.mul(CAP_PRESSURE_RATIO)) ||
    monthlySpend.gte(monthlyCap.mul(CAP_PRESSURE_RATIO));

  for (const item of scored) {
    if (mutatedLaunchIds.has(item.metric.launchId)) continue;

    // 4a. Cap-constrained winner escalation -> proposes R3 cap/budget raise to the owner.
    const isStrongWinner =
      item.results.gt(0) &&
      ((targetCpa !== null && item.cpa !== null && item.cpa.lte(targetCpa)) ||
        (targetRoas !== null && item.roas !== null && item.roas.gte(targetRoas)));
    if (capConstrained && isStrongWinner) {
      const bump = roundFloorUnit(item.dailyBudget.mul(maxShiftFraction), decimals);
      const suggested = item.dailyBudget.plus(bump.gt(0) ? bump : minDaily);
      decisions.push({
        actionKind: 'escalate_cap_raise',
        reasonCode: 'cap_constrained_winner',
        launchId: item.metric.launchId,
        targetObjectIds: [item.metric.campaignObjectId],
        spendDelta: '0.00',
        suggestedDailyBudget: formatBudget(suggested, decimals),
        idempotencyKey: makeIdempotencyKey(policy.id, windowDay, 'escalate_cap_raise', [item.metric.launchId]),
        metricsSnapshot: {
          launchId: item.metric.launchId,
          campaignName: item.metric.campaignName.slice(0, 120),
          spend: item.spend.toFixed(2),
          results: item.results.toFixed(0),
          cpa: item.cpa?.toFixed(2) ?? null,
          roas: item.roas?.toFixed(4) ?? null,
          weeklySpend: weeklySpend.toFixed(2),
          weeklyCap: weeklyCap.toFixed(2),
          monthlySpend: monthlySpend.toFixed(2),
          monthlyCap: monthlyCap.toFixed(2),
          suggestedDailyBudget: formatBudget(suggested, decimals),
          currency: policy.currency,
        },
      });
    }

    // 4b. Creative fatigue escalation (exact single-day peak frequency, sustained multi-day daily repetition, or very low CTR).
    const frequency =
      item.metric.peakDailyFrequency !== undefined
        ? item.metric.peakDailyFrequency !== null
          ? new Decimal(item.metric.peakDailyFrequency)
          : null
        : item.metric.reach > 0
          ? new Decimal(item.metric.impressions).div(item.metric.reach)
          : null;
    const highFreqDays = item.metric.highFreqDays ?? 0;
    const ctr = item.metric.impressions >= FATIGUE_MIN_IMPRESSIONS ? new Decimal(item.metric.clicks).div(item.metric.impressions) : null;
    const highFreq =
      (frequency !== null && frequency.gte(FATIGUE_FREQUENCY_THRESHOLD)) ||
      highFreqDays >= FATIGUE_SUSTAINED_DAILY_DAYS;
    const lowCtr = ctr !== null && ctr.lt(FATIGUE_LOW_CTR_THRESHOLD);
    if (highFreq || lowCtr) {
      decisions.push({
        actionKind: 'escalate_fatigue',
        reasonCode: 'creative_fatigue',
        launchId: item.metric.launchId,
        targetObjectIds: [item.metric.campaignObjectId],
        spendDelta: '0.00',
        idempotencyKey: makeIdempotencyKey(policy.id, windowDay, 'escalate_fatigue', [item.metric.launchId]),
        metricsSnapshot: {
          launchId: item.metric.launchId,
          campaignName: item.metric.campaignName.slice(0, 120),
          impressions: item.metric.impressions,
          clicks: item.metric.clicks,
          reach: item.metric.reach,
          frequency: frequency?.toFixed(2) ?? null,
          highFreqDays,
          ctrPct: ctr !== null ? ctr.mul(100).toFixed(2) : null,
          currency: policy.currency,
        },
      });
    }
  }

  return decisions;
}
