// SPDX-License-Identifier: AGPL-3.0-only
// Uy AI Ads Autopilot Slice 2 (#13467, Epic #13363, docs/plan/ads-autopilot.md):
// CPA/ROAS optimization loop, creative fatigue detection, and 1-tap human-in-the-loop VND proposals.
//
// Security, tenancy, and money invariants:
// - Strict `org_id = ctx.orgId` scoping under caller RLS (plus `le_scope` on `ad_account` and `ad_launch`).
// - Guardrails (`optimization_guardrails`) live on `ludy_ads.ad_flag_setting` (owner/admin/system write RLS)
//   with Vietnam OPC/SME zero-setup defaults (`DEFAULT_ADS_OPTIMIZATION_GUARDRAILS`).
// - Safe internal evaluation snapshots (`optimization_snapshot`) persist idempotently on `ludy_ads.ad_account`
//   exclusively via `Runtime.execute('ads.optimization.record_snapshot', ...)`.
// - Owner Decision A2: ZERO direct `ad_manage_change` inserts and ZERO external ad-platform calls here.
//   Every live mutation routes to a human-approved `ludy_kernel.proposal`:
//     * `scale_winner` -> `kernel.proposal.request` (`ads.budget.raise`, R3)
//     * `rotate_creative` -> `ads.campaign.draft_save` + `kernel.proposal.request` (`ads.campaign.launch`, R3)
//     * `pause_bleeder` -> tainted pending `ludy_kernel.proposal` (`ads.object.pause_approved`, R2 proposal)
//     * `lower_budget` -> tainted pending `ludy_kernel.proposal` (`ads.budget.lower_approved`, R2 proposal)
// - All monetary & metric aggregation uses `Decimal` (never JS floats).
import { createHash } from 'node:crypto';
import { Decimal } from 'decimal.js';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  ADS_ATTRIBUTION_CAMPAIGNS_MAX,
  ADS_OPTIMIZATION_ROAS_RANGE_ISSUE,
  DEFAULT_ADS_OPTIMIZATION_GUARDRAILS,
  adProviderCampaignRules,
  adProviderRequiresFacebookPage,
  isSafeAdsHttpsUrl,
  plainLine,
  validAdsOptimizationGuardrails,
  zAdsOptimizationEvaluationView,
  zAdsOptimizationGuardrails,
  zAdsOptimizationGuardrailsOverrides,
  zAdsOptimizationSubmitProposalResult,
  zId,
  type AdsCampaignDraftView,
  type AdsCampaignPlanDraft,
  type AdsManageSlot,
  type AdsOptimizationActionKind,
  type AdsOptimizationEvaluationView,
  type AdsOptimizationGuardrails,
  type AdsOptimizationGuardrailsOverrides,
  type AdsOptimizationStateView,
  type AdsOptimizationSubmitProposalResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { accountOf, contextBase, planOf } from './campaign-draft.ts';
import { loadMetaAttribution } from './attribution.ts';
import { daysByMonth } from './campaign-plan.ts';
import { addDays, todayIn } from './domain.ts';
import { committedInMonth, countedFor, type Commitment, type CommittedCap } from './launch-caps.ts';
import { committedLaunches, ownCommitments } from './launch-ledger.ts';
import { launchAccountOf, launchSelect } from './launch-run.ts';
import { BUDGET_KINDS, budgetProblem, heldValues, judgedFrom, objectStatusOf, statusProblem, stopConditions, unclearOpen } from './manage-rules.ts';
import { changesOf, changesOfMany, objectsOf, objectsOfMany, type ChangeRecord, type ManagedObject } from './manage-state.ts';
import { lockedSetting } from './write.ts';

const DRAFTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

const REVENUE_RESULT_KEYS = ['revenue', 'purchase_value', 'conversion_value', 'sales_value', 'order_value'] as const;
// Strictly conversion result keys emitted by Ludy's real platform adapters (Meta, Google, TikTok,
// LinkedIn, X) plus legacy/sandbox keys; excludes `clicks`, `link_click`, and `engagements` so CPC
// is never mistaken for CPA or used to trigger scale_winner / suppress zero-result stop-loss.
const CONVERSION_RESULT_KEYS = [
  'purchase',
  'purchases',
  'omni_purchase',
  'complete_payment',
  'conversion_purchases',
  'lead',
  'leads',
  'onsite_conversion.lead_grouped',
  'message',
  'messaging_conversation_started_7d',
  'onsite_conversion.messaging_conversation_started_7d',
  'conversion',
  'conversions',
  'complete_registration',
] as const;
const CONVERSION_RESULT_KEY_SET = new Set<string>(CONVERSION_RESULT_KEYS);

const SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Hash full target ID (UUIDv7-safe: never relies on leading timestamp hex chars that collide within 65.5s).
function refreshDraftTagFor(targetKey: string): string {
  const digest = createHash('sha256').update(targetKey.toLowerCase()).digest('hex').slice(0, 12);
  return `[L:${digest}]`;
}

function buildRefreshDraftName(campaignName: string, targetKey: string): string {
  const tag = refreshDraftTagFor(targetKey);
  const prefix = plainLine(`Làm mới: ${campaignName}`, 80 - tag.length - 1);
  return `${prefix} ${tag}`;
}

type Db = Pick<QueryContext, 'trx' | 'orgId'>;

export interface AdsOptimizationDayRecord {
  day: string;
  spend: string;
  results: string;
  revenue: string | null;
  impressions: string;
  clicks: string;
  reach: string | null;
}

export interface AdsOptimizationCampaignSource {
  launchId: string | null;
  externalObjectId: string;
  campaignName: string;
  currentDailyBudget: string | null;
  hasManageableObject: boolean;
  canRotateCreative: boolean;
  isDeliveryActive: boolean;
  hasQueuedBudgetChange: boolean;
  hasActiveRefreshLaunch: boolean;
  hasConversionTracking: boolean;
  /** Maximum total daily budget allowed for this launch after subtracting other launches' committed spend under active daily/monthly caps. */
  maxDailyBudgetAllowed?: string | null;
  windowDays: AdsOptimizationDayRecord[];
  baselineDays: AdsOptimizationDayRecord[];
  existingDraftCopy: {
    headline: string;
    primaryText: string;
    callToAction: 'learn_more' | 'shop_now' | 'sign_up' | 'contact_us' | 'send_message' | 'no_button';
  } | null;
  pendingProposals: Array<{
    id: string;
    actionKind: AdsOptimizationActionKind;
    status: 'pending' | 'approved' | 'rejected' | 'executed' | 'failed';
    draftId: string | null;
  }>;
}

export interface AdsOptimizationSource {
  adAccountId: string;
  adAccountName: string;
  provider: string;
  currency: string | null;
  timeZone: string;
  today: string;
  windowDays: 7 | 14;
  windowFrom: string;
  windowTo: string;
  writeEnabled: boolean;
  accountWriteEnabled: boolean;
  launchesBlocked: boolean;
  canSeeCaps: boolean;
  orgDailyCaps: string[];
  orgMonthlyCaps: string[];
  aiPaused: boolean;
  hasConversionTracking: boolean;
  syncStale: boolean;
  existingSnapshot: AdsOptimizationEvaluationView | null;
  guardrails: AdsOptimizationGuardrails;
  guardrailsUpdatedAt: string | null;
  campaigns: AdsOptimizationCampaignSource[];
}

function parseGuardrailsOverrides(raw: unknown): AdsOptimizationGuardrailsOverrides {
  if (!raw || typeof raw !== 'object') return {};
  const parsed = zAdsOptimizationGuardrailsOverrides.safeParse(raw);
  return parsed.success ? parsed.data : {};
}

export function resolveEffectiveGuardrails(overrides: AdsOptimizationGuardrailsOverrides): AdsOptimizationGuardrails {
  const merged = {
    targetCpaVnd: overrides.targetCpaVnd ?? DEFAULT_ADS_OPTIMIZATION_GUARDRAILS.targetCpaVnd,
    cpaAlertMultiplier: overrides.cpaAlertMultiplier ?? DEFAULT_ADS_OPTIMIZATION_GUARDRAILS.cpaAlertMultiplier,
    minRoas: overrides.minRoas ?? DEFAULT_ADS_OPTIMIZATION_GUARDRAILS.minRoas,
    maxZeroResultSpendVnd: overrides.maxZeroResultSpendVnd ?? DEFAULT_ADS_OPTIMIZATION_GUARDRAILS.maxZeroResultSpendVnd,
    scaleWinnerRoas: overrides.scaleWinnerRoas ?? DEFAULT_ADS_OPTIMIZATION_GUARDRAILS.scaleWinnerRoas,
    maxScaleStepPct: overrides.maxScaleStepPct ?? DEFAULT_ADS_OPTIMIZATION_GUARDRAILS.maxScaleStepPct,
    minResultsForScale: overrides.minResultsForScale ?? DEFAULT_ADS_OPTIMIZATION_GUARDRAILS.minResultsForScale,
    fatigueCtrDropPct: overrides.fatigueCtrDropPct ?? DEFAULT_ADS_OPTIMIZATION_GUARDRAILS.fatigueCtrDropPct,
    fatigueFrequencyThreshold:
      overrides.fatigueFrequencyThreshold ?? DEFAULT_ADS_OPTIMIZATION_GUARDRAILS.fatigueFrequencyThreshold,
    fatigueMinImpressions: overrides.fatigueMinImpressions ?? DEFAULT_ADS_OPTIMIZATION_GUARDRAILS.fatigueMinImpressions,
    evaluationWindowDays: overrides.evaluationWindowDays ?? DEFAULT_ADS_OPTIMIZATION_GUARDRAILS.evaluationWindowDays,
  };
  const checked = zAdsOptimizationGuardrails.safeParse(merged);
  return checked.success ? checked.data : { ...DEFAULT_ADS_OPTIMIZATION_GUARDRAILS };
}

function parseNonNegResultValue(value: unknown): Decimal | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
  try {
    const d = new Decimal(text);
    return d.isFinite() && d.gte(0) ? d : null;
  } catch {
    return null;
  }
}

const ZERO_DECIMAL_CURRENCIES = new Set(['VND', 'JPY', 'KRW', 'IDR']);
const CapDecimal = Decimal.clone({ precision: 40 });

function monthlyOwnSum(heldDays: readonly Decimal[], candidate: Decimal): Decimal {
  return heldDays.reduce((sum, h) => sum.plus(h.gt(candidate) ? h : candidate), new CapDecimal(0));
}

// Pure Decimal headroom solver mirroring `manage.ts` (`manageCapsProblems` / `judgedFrom` /
// `ownAround`): returns the largest daily budget B >= 0 (rounded down to currency decimals) such
// that `committedProblems(plan(B), [...others, ...ownAround(ownSegs, from, windowEnd, B)], matchingCaps)`
// is empty, or `null` when no matching cap applies.
export function maxDailyBudgetAllowedForLaunch(params: {
  adAccountId: string;
  currency: string;
  from: string;
  windowEnd: string;
  others: readonly Commitment[];
  ownSegs: readonly Commitment[];
  matchingCaps: readonly CommittedCap[];
}): string | null {
  if (params.matchingCaps.length === 0) return null;
  const zero = new CapDecimal(0);
  const dayBeforeFrom = addDays(params.from, -1);
  const ownBeforeFrom: Commitment[] = [];
  const ownHeldByDay = new Map<string, Decimal>();

  for (const seg of params.ownSegs) {
    if (seg.startOn < params.from) {
      ownBeforeFrom.push(seg.endOn >= params.from ? { ...seg, endOn: dayBeforeFrom } : seg);
    }
    const segStart = seg.startOn < params.from ? params.from : seg.startOn;
    const segEnd = seg.endOn < params.windowEnd ? seg.endOn : params.windowEnd;
    if (segStart <= segEnd) {
      const held = new CapDecimal(seg.dailyBudget);
      for (let d = segStart; d <= segEnd; d = addDays(d, 1)) {
        const seen = ownHeldByDay.get(d);
        if (!seen || held.gt(seen)) ownHeldByDay.set(d, held);
      }
    }
  }

  const combined = [...params.others, ...ownBeforeFrom];
  const decimals = ZERO_DECIMAL_CURRENCIES.has(params.currency.toUpperCase()) ? 0 : 2;
  const unit = decimals === 0 ? new CapDecimal(1) : new CapDecimal(`0.${'0'.repeat(decimals - 1)}1`);
  let maxAllowed: Decimal | null = null;

  const tightenMax = (current: Decimal | null, candidate: Decimal): Decimal => {
    const floored = CapDecimal.max(zero, candidate).toDecimalPlaces(decimals, Decimal.ROUND_DOWN);
    return current === null ? floored : CapDecimal.min(current, floored);
  };

  const planDays: string[] = [];
  const monthHeldDays = new Map<string, Decimal[]>();
  for (let d = params.from; d <= params.windowEnd; d = addDays(d, 1)) {
    planDays.push(d);
    const month = d.slice(0, 7);
    let bucket = monthHeldDays.get(month);
    if (!bucket) {
      bucket = [];
      monthHeldDays.set(month, bucket);
    }
    bucket.push(ownHeldByDay.get(d) ?? zero);
  }
  const planMonths = daysByMonth(params.from, params.windowEnd);

  for (const cap of params.matchingCaps) {
    if (cap.currency !== params.currency) continue;
    if (cap.scope === 'account' && cap.adAccountId !== params.adAccountId) continue;
    const counted = countedFor(combined, cap.scope, cap.currency, params.adAccountId);
    const limit = new CapDecimal(cap.amount);
    if (cap.period === 'daily') {
      for (const day of planDays) {
        const committed = counted
          .filter((o) => o.startOn <= day && day <= o.endOn)
          .reduce((sum, o) => sum.plus(o.dailyBudget), zero);
        const ownHeld = ownHeldByDay.get(day) ?? zero;
        if (committed.plus(ownHeld).gt(limit)) {
          maxAllowed = tightenMax(maxAllowed, zero);
        } else {
          maxAllowed = tightenMax(maxAllowed, limit.minus(committed));
        }
      }
    } else {
      const monthsOf = new Map(counted.map((o) => [o, daysByMonth(o.startOn, o.endOn)] as const));
      for (const [month, days] of planMonths) {
        if (days <= 0) continue;
        const committed = committedInMonth(counted, month, monthsOf);
        const remaining = limit.minus(committed);
        const heldDays = (monthHeldDays.get(month) ?? []).slice().sort((a, b) => a.cmp(b));
        let suffixSum = heldDays.reduce((sum, h) => sum.plus(h), zero);
        if (remaining.lt(suffixSum)) {
          maxAllowed = tightenMax(maxAllowed, zero);
          continue;
        }
        // Water-filling: find max B >= 0 such that sum(max(B, held_i)) <= remaining.
        let candidate: Decimal | null = null;
        for (let j = 0; j < heldDays.length; j++) {
          const h = heldDays[j]!;
          if (j > 0 && h.times(j).plus(suffixSum).gt(remaining)) {
            candidate = remaining.minus(suffixSum).div(j);
            break;
          }
          suffixSum = suffixSum.minus(h);
        }
        if (candidate === null) candidate = remaining.div(days);
        candidate = CapDecimal.max(zero, candidate).toDecimalPlaces(decimals, Decimal.ROUND_DOWN);
        while (candidate.gt(zero) && monthlyOwnSum(heldDays, candidate).gt(remaining)) {
          candidate = CapDecimal.max(zero, candidate.minus(unit));
        }
        maxAllowed = tightenMax(maxAllowed, candidate);
      }
    }
  }
  return maxAllowed ? maxAllowed.toFixed(decimals) : null;
}

// Mirrors `manage.ts` (`manageCapsProblems` / `judgedFrom` / `ownAround`) to compute the maximum
// total daily budget a live launch can hold without violating any active org/account daily or monthly
// spend cap after accounting for OTHER launches' existing commitments and this launch's own held
// commitments.
async function computeMaxDailyBudgetAllowedForLaunch(
  ctx: Db,
  params: {
    adAccountId: string;
    launchId: string;
    currency: string;
    startOn: string;
    endOn: string;
    today: string;
    matchingCaps: readonly CommittedCap[];
  },
): Promise<string | null> {
  if (params.matchingCaps.length === 0) return null;
  const from = judgedFrom(params.today, params.startOn);
  const windowEnd = params.endOn > from ? params.endOn : from;
  const [others, ownSegs] = await Promise.all([
    committedLaunches(ctx, params.currency, params.startOn, windowEnd, params.launchId),
    ownCommitments(ctx, params.launchId, params.currency, params.startOn, windowEnd),
  ]);
  return maxDailyBudgetAllowedForLaunch({
    adAccountId: params.adAccountId,
    currency: params.currency,
    from,
    windowEnd,
    others,
    ownSegs,
    matchingCaps: params.matchingCaps,
  });
}

// Resolves a single conversion key using fixed precedence across CONVERSION_RESULT_KEYS:
// 1. Account-configured `result_kind`: accepted ONLY when it is a conversion key (rejects `clicks` / `engagements`).
// 2. Highest-precedence conversion key present in the campaign's own rows (handles multi-key TikTok rows like `complete_payment` + `conversion`).
// 3. Highest-precedence conversion key observed anywhere on the account's spend history (so zero-conversion campaigns with `results: {}` still trigger Rule 1 stop-loss).
// 4. Launch objective fallback (`messenger` -> `message`) or single-conversion provider (`google_ads` -> `conversion`).
// Returns `null` when conversion tracking truly cannot be determined (never misreports as healthy).
function findPrecedenceConversionKey(rows: ReadonlyArray<{ results: unknown }>): string | null {
  let bestIdx = Number.POSITIVE_INFINITY;
  let bestPositiveIdx = Number.POSITIVE_INFINITY;
  for (const row of rows) {
    if (!row.results || typeof row.results !== 'object' || Array.isArray(row.results)) continue;
    const obj = row.results as Record<string, unknown>;
    for (let i = 0; i < CONVERSION_RESULT_KEYS.length; i++) {
      const key = CONVERSION_RESULT_KEYS[i]!;
      if (!Object.hasOwn(obj, key)) continue;
      const parsed = parseNonNegResultValue(obj[key]);
      if (parsed === null) continue;
      if (i < bestIdx) bestIdx = i;
      if (parsed.gt(0) && i < bestPositiveIdx) bestPositiveIdx = i;
    }
  }
  if (Number.isFinite(bestPositiveIdx)) return CONVERSION_RESULT_KEYS[bestPositiveIdx] ?? null;
  if (Number.isFinite(bestIdx)) return CONVERSION_RESULT_KEYS[bestIdx] ?? null;
  return null;
}

// Resolves the conversion result key for a campaign strictly without cross-campaign or provider guessing:
// 1. Known `messenger` launch objective -> `message` (takes precedence over account-level `result_kind`
//    such as `purchase` or `clicks`, because Messenger campaigns optimize for conversations).
// 2. Explicit account `result_kind` (only if it is a valid conversion key; rejects `clicks`/`engagements`).
// 3. Highest-precedence conversion key actually present in this campaign's own synced rows.
// Returns `null` (`tracking_unset`) otherwise so traffic/engagement campaigns without conversion setup
// are never mislabelled as zero-result bleeders.
function resolveCampaignResultKind(params: {
  preferredResultKind: string | null;
  launchObjective: string | null;
  campaignRows: ReadonlyArray<{ results: unknown }>;
}): string | null {
  if (params.launchObjective === 'messenger') return 'message';
  if (params.preferredResultKind) {
    const normalized = params.preferredResultKind.trim().toLowerCase();
    return CONVERSION_RESULT_KEY_SET.has(normalized) ? params.preferredResultKind : null;
  }
  return findPrecedenceConversionKey(params.campaignRows);
}

function extractResultCountAndRevenue(
  rawResults: unknown,
  resolvedResultKind: string | null,
): { results: string; revenue: string | null } {
  if (!rawResults || typeof rawResults !== 'object' || Array.isArray(rawResults)) {
    return { results: '0', revenue: null };
  }
  const obj = rawResults as Record<string, unknown>;

  let count = new Decimal(0);
  if (resolvedResultKind && Object.hasOwn(obj, resolvedResultKind)) {
    const picked = parseNonNegResultValue(obj[resolvedResultKind]);
    if (picked) count = picked;
  }

  let revenue: Decimal | null = null;
  for (const key of REVENUE_RESULT_KEYS) {
    if (Object.hasOwn(obj, key)) {
      const picked = parseNonNegResultValue(obj[key]);
      if (picked !== null) {
        revenue = picked;
        break;
      }
    }
  }

  return {
    results: count.toFixed(),
    revenue: revenue ? revenue.toFixed() : null,
  };
}

function guardrailsEqual(a: AdsOptimizationGuardrails, b: AdsOptimizationGuardrails): boolean {
  return (
    a.targetCpaVnd === b.targetCpaVnd &&
    a.cpaAlertMultiplier === b.cpaAlertMultiplier &&
    a.minRoas === b.minRoas &&
    a.maxZeroResultSpendVnd === b.maxZeroResultSpendVnd &&
    a.scaleWinnerRoas === b.scaleWinnerRoas &&
    a.maxScaleStepPct === b.maxScaleStepPct &&
    a.minResultsForScale === b.minResultsForScale &&
    a.fatigueCtrDropPct === b.fatigueCtrDropPct &&
    a.fatigueFrequencyThreshold === b.fatigueFrequencyThreshold &&
    a.fatigueMinImpressions === b.fatigueMinImpressions &&
    a.evaluationWindowDays === b.evaluationWindowDays
  );
}

async function loadGuardrailsOf(
  ctx: Db,
): Promise<{ effective: AdsOptimizationGuardrails; overrides: AdsOptimizationGuardrailsOverrides; updatedAt: string | null }> {
  const row = await ctx.trx
    .selectFrom('ludy_ads.ad_flag_setting')
    .select(['optimization_guardrails', 'updated_at'])
    .where('org_id', '=', ctx.orgId)
    .orderBy('id')
    .limit(1)
    .executeTakeFirst();
  const overrides = parseGuardrailsOverrides(row?.optimization_guardrails ?? null);
  return {
    effective: resolveEffectiveGuardrails(overrides),
    overrides,
    updatedAt: row?.updated_at ? row.updated_at.toISOString() : null,
  };
}

async function isAiPausedForAds(ctx: Db): Promise<boolean> {
  const gate = await sql<{ blocked: boolean }>`
    SELECT (
      ludy_kernel.global_kill_switch_on('ai')
      OR EXISTS (
        SELECT 1 FROM ludy_kernel.kill_switch k
        WHERE k.org_id = ${ctx.orgId}::uuid
          AND k.released_at IS NULL
          AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'ads'))
      )
    ) AS blocked
  `.execute(ctx.trx);
  return gate.rows[0]?.blocked === true;
}

function parseSnapshot(raw: unknown): AdsOptimizationEvaluationView | null {
  if (!raw || typeof raw !== 'object') return null;
  const parsed = zAdsOptimizationEvaluationView.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

type ProposalStatusValue = 'pending' | 'approved' | 'rejected' | 'executed' | 'failed';

function normalizeProposalStatus(raw: string): ProposalStatusValue {
  if (raw === 'pending' || raw === 'approved' || raw === 'rejected' || raw === 'executed' || raw === 'failed') {
    return raw;
  }
  return 'failed';
}

// Strips owner/admin org spend-cap ceilings from a persisted snapshot before returning it to a
// `member` role caller so hidden caps never leak via cap-clamped `scale_winner` proposals.
function redactSnapshotCapsForMember(snapshot: AdsOptimizationEvaluationView): AdsOptimizationEvaluationView {
  const cur = snapshot.currency ?? 'VND';
  const decimals = ZERO_DECIMAL_CURRENCIES.has(cur.toUpperCase()) ? 0 : 2;
  const maxStepPct = new Decimal(snapshot.guardrails.maxScaleStepPct);
  const multiplier = new Decimal(1).plus(maxStepPct.div(100));
  let projectedDailyReinvest = new Decimal(0);
  let anyChangedByCap = false;

  const proposals = snapshot.proposals.map((p) => {
    if (p.actionKind !== 'scale_winner' || !p.currentDailyBudget) return p;
    const current = new Decimal(p.currentDailyBudget);
    const unclamped = current.times(multiplier).toDecimalPlaces(decimals, Decimal.ROUND_DOWN);
    const delta = Decimal.max(new Decimal(0), unclamped.minus(current));
    const dailyStr = decimals === 0 ? delta.toFixed(0) : delta.toFixed(2);
    const sevenStr = decimals === 0 ? delta.times(7).toFixed(0) : delta.times(7).toFixed(2);
    const proposedStr = decimals === 0 ? unclamped.toFixed(0) : unclamped.toFixed(2);
    projectedDailyReinvest = projectedDailyReinvest.plus(delta);

    const changedByCap = p.proposedDailyBudget !== proposedStr || p.submitBlockedReason === 'cap_exceeded';
    if (!changedByCap) return p;
    anyChangedByCap = true;
    const blockedReason = p.submitBlockedReason === 'cap_exceeded' ? null : p.submitBlockedReason;
    return {
      ...p,
      proposedDailyBudget: proposedStr,
      projectedDailyImpact: dailyStr,
      projectedSevenDayImpact: sevenStr,
      submitBlockedReason: blockedReason,
      canSubmitApproval: blockedReason === null,
      rationale: `Đề xuất mở rộng ngân sách ngày từ ${p.currentDailyBudget} lên ${proposedStr} ${cur} (+${dailyStr} ${cur}/ngày).`,
    };
  });

  const reinvestStr = decimals === 0 ? projectedDailyReinvest.toFixed(0) : projectedDailyReinvest.toFixed(2);
  const redactedSummary = anyChangedByCap
    ? `Đã đánh giá ${snapshot.summary.campaignsEvaluated} chiến dịch trong ${snapshot.windowDays} ngày qua: ${snapshot.summary.bleederCount} cần giảm/dừng, ${snapshot.summary.fatiguedCount} bão hòa sáng tạo, ${snapshot.summary.winnerCount} có thể mở rộng.`
    : snapshot.uySummary;
  return {
    ...snapshot,
    uySummary: redactedSummary,
    summary: {
      ...snapshot.summary,
      projectedDailyReinvest: reinvestStr,
    },
    proposals,
  };
}

async function reconcileSnapshotProposals(
  ctx: Db,
  snapshot: AdsOptimizationEvaluationView,
): Promise<AdsOptimizationEvaluationView> {
  const linkedIds = snapshot.proposals
    .map((p) => p.approvalProposalId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  if (linkedIds.length === 0) return snapshot;

  const rows = await ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select(['id', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('id', 'in', linkedIds)
    .execute();
  const statusById = new Map(rows.map((r) => [r.id, normalizeProposalStatus(r.status)]));

  return {
    ...snapshot,
    proposals: snapshot.proposals.map((p) => {
      if (!p.approvalProposalId) return p;
      const liveStatus = statusById.get(p.approvalProposalId) ?? p.approvalStatus;
      const isPending = liveStatus === 'pending';
      const wasBlockedOnlyByPending = p.submitBlockedReason === 'pending_proposal';
      const canRetryAfterEnd = (liveStatus === 'rejected' || liveStatus === 'failed') && wasBlockedOnlyByPending;
      return {
        ...p,
        approvalStatus: liveStatus,
        canSubmitApproval: isPending ? false : canRetryAfterEnd ? true : p.canSubmitApproval,
        submitBlockedReason: isPending ? 'pending_proposal' : wasBlockedOnlyByPending ? null : p.submitBlockedReason,
      };
    }),
  };
}

// Query: gathers org-scoped telemetry, guardrails, caps, and live launches for Slice 2 evaluation.
export const adsOptimizationSource = defineQuery({
  name: 'ads.optimization.source',
  input: z.strictObject({
    adAccountId: zId,
    windowDays: z.union([z.literal(7), z.literal(14)]).optional(),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
  }),
  access: DRAFTERS,
  handler: async (ctx: QueryContext, input): Promise<AdsOptimizationSource> => {
    const account = await accountOf(ctx, input.adAccountId.toLowerCase());
    const canSeeCaps = ctx.role === 'owner' || ctx.role === 'admin';
    const tz = account.timeZone ?? 'Asia/Ho_Chi_Minh';
    const today = todayIn(tz, new Date());

    // Check idempotency key BEFORE loading metrics or calling AI so retries after a lost response
    // replay the saved evaluation without burning duplicate AI tokens or tripping IDEMPOTENCY_MISMATCH.
    if (input.idempotencyKey) {
      const actorKey =
        ctx.actor.type === 'user' ? `user:${ctx.actor.userId}` : ctx.actor.type === 'system' ? 'system' : null;
      if (actorKey) {
        const idem = await ctx.trx
          .selectFrom('ludy_kernel.idempotency_key')
          .select(['command', 'response'])
          .where('org_id', '=', ctx.orgId)
          .where('actor_key', '=', actorKey)
          .where('key', '=', input.idempotencyKey)
          .executeTakeFirst();
        if (idem) {
          if (idem.command !== 'ads.optimization.record_snapshot') {
            throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Khóa idempotency đã dùng cho yêu cầu khác');
          }
          const rawValue =
            idem.response !== null && typeof idem.response === 'object' && 'value' in (idem.response as Record<string, unknown>)
              ? (idem.response as { value: unknown }).value
              : null;
          if (rawValue === null) {
            throw new DomainError('RETRY', 409, 'Yêu cầu đang được xử lý');
          }
          const parsed = zAdsOptimizationEvaluationView.safeParse(rawValue);
          if (
            !parsed.success ||
            parsed.data.adAccountId !== account.id ||
            (input.windowDays !== undefined && parsed.data.windowDays !== input.windowDays)
          ) {
            throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Khóa idempotency đã dùng cho yêu cầu khác');
          }
          const reconciled = await reconcileSnapshotProposals(ctx, parsed.data);
          const replaySnapshot = canSeeCaps ? reconciled : redactSnapshotCapsForMember(reconciled);
          return {
            adAccountId: account.id,
            adAccountName: plainLine(account.name, 200),
            provider: account.provider,
            currency: account.currency,
            timeZone: tz,
            today,
            windowDays: replaySnapshot.windowDays,
            windowFrom: replaySnapshot.windowFrom,
            windowTo: replaySnapshot.windowTo,
            writeEnabled: false,
            accountWriteEnabled: account.writeEnabled,
            launchesBlocked: false,
            canSeeCaps,
            orgDailyCaps: [],
            orgMonthlyCaps: [],
            aiPaused: false,
            hasConversionTracking: true,
            syncStale: false,
            existingSnapshot: replaySnapshot,
            guardrails: replaySnapshot.guardrails,
            guardrailsUpdatedAt: null,
            campaigns: [],
          };
        }
      }
    }

    const [base, guardrailsState, aiPaused, acctSnapshotRow] = await Promise.all([
      contextBase(ctx, account.id),
      loadGuardrailsOf(ctx),
      isAiPausedForAds(ctx),
      ctx.trx
        .selectFrom('ludy_ads.ad_account')
        .select(['optimization_snapshot', sql<string | null>`synced_through::text`.as('synced_through')])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', account.id)
        .executeTakeFirst(),
    ]);
    const minFreshDay = addDays(today, -1);
    const syncStale = !acctSnapshotRow?.synced_through || acctSnapshotRow.synced_through < minFreshDay;

    const windowDays: 7 | 14 = input.windowDays ?? guardrailsState.effective.evaluationWindowDays;
    const windowTo = today;
    const windowFrom = addDays(today, -(windowDays - 1));
    const baselineFrom = addDays(windowFrom, -14);
    const baselineTo = addDays(windowFrom, -1);

    const matchingCaps =
      canSeeCaps && account.currency ? base.caps.filter((c) => c.currency === account.currency) : [];
    const orgDailyCaps = matchingCaps.filter((c) => c.period === 'daily').map((c) => c.amount);
    const orgMonthlyCaps = matchingCaps.filter((c) => c.period === 'monthly').map((c) => c.amount);

    // Load live launches + inactive (stopped/failed/needs_attention) campaign object IDs so ended or
    // stopped Ludy launches never masquerade as active external campaigns while their past spend sits in window.
    const [liveLaunches, inactiveCampaignObjs] = await Promise.all([
      launchSelect(ctx)
        .where('ad_account_id', '=', account.id)
        .where('state', '=', 'live')
        .orderBy('id', 'asc')
        .limit(200)
        .execute(),
      ctx.trx
        .selectFrom('ludy_ads.ad_object as o')
        .innerJoin('ludy_ads.ad_launch as l', (j) =>
          j.onRef('l.org_id', '=', 'o.org_id').onRef('l.id', '=', 'o.launch_id'),
        )
        .select(['o.external_id'])
        .where('o.org_id', '=', ctx.orgId)
        .where('o.ad_account_id', '=', account.id)
        .where('o.slot', '=', 'campaign')
        .where('l.state', '!=', 'live')
        .limit(500)
        .execute(),
    ]);
    const inactiveLaunchExternalIds = new Set(inactiveCampaignObjs.map((r) => r.external_id));

    const launchIds = liveLaunches.map((l) => l.id);
    const draftIds = liveLaunches.map((l) => l.draft_id).filter((id): id is string => Boolean(id));
    const [objectsByLaunch, changesByLaunch, draftRows, spendRows, openProposals, openRefreshDrafts, inFlightRefreshDrafts] = await Promise.all([
      launchIds.length > 0 ? objectsOfMany(ctx, launchIds) : Promise.resolve(new Map<string, ManagedObject[]>()),
      launchIds.length > 0 ? changesOfMany(ctx, launchIds) : Promise.resolve(new Map<string, ChangeRecord[]>()),
      draftIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_ads.ad_campaign_draft as d')
            .innerJoin('ludy_ads.ad_account as a', (j) =>
              j.onRef('a.org_id', '=', 'd.org_id').onRef('a.id', '=', 'd.ad_account_id'),
            )
            .select([
              'd.id',
              'd.ad_account_id',
              'd.bundle_id',
              'd.name',
              'd.objective',
              'd.status',
              'd.revision',
              'd.targeting',
              'd.link_url',
              'd.page_connection_id',
              'd.source_post_id',
              'd.media_file_id',
              'd.variants',
              'd.origin',
              'd.ai_fields',
              'd.proposal_id',
              'd.created_at',
              'd.updated_at',
              'a.name as account_name',
              'a.provider',
              'a.legal_entity_id',
              sql<string | null>`d.daily_budget::text`.as('daily_budget'),
              sql<string | null>`d.start_on::text`.as('start_on'),
              sql<string | null>`d.end_on::text`.as('end_on'),
              sql<string | null>`d.max_spend::text`.as('max_spend'),
            ])
            .where('d.org_id', '=', ctx.orgId)
            .where('d.id', 'in', draftIds)
            .execute()
        : Promise.resolve([]),
      ctx.trx
        .selectFrom('ludy_ads.ad_spend_day')
        .select([
          'external_object_id',
          'object_name',
          sql<string>`day::text`.as('day'),
          sql<string>`spend::text`.as('spend'),
          sql<string>`impressions::text`.as('impressions'),
          sql<string>`clicks::text`.as('clicks'),
          sql<string | null>`reach::text`.as('reach'),
          'results',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('ad_account_id', '=', account.id)
        .where('legal_entity_id', '=', account.legalEntityId)
        .where('level', '=', 'campaign')
        .where('day', '>=', baselineFrom)
        .where('day', '<=', windowTo)
        .orderBy('day', 'desc')
        .limit(5000)
        .execute(),
      ctx.trx
        .selectFrom('ludy_kernel.proposal')
        .select(['id', 'command', 'status', 'payload'])
        .where('org_id', '=', ctx.orgId)
        .where('command', 'in', [
          'ads.object.pause_approved',
          'ads.budget.lower_approved',
          'ads.budget.raise',
          'ads.campaign.launch',
        ])
        .where('status', '=', 'pending')
        .limit(200)
        .execute(),
      ctx.trx
        .selectFrom('ludy_ads.ad_campaign_draft')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('ad_account_id', '=', account.id)
        .where('status', '=', 'draft')
        .limit(200)
        .execute(),
      ctx.trx
        .selectFrom('ludy_ads.ad_launch as l')
        .innerJoin('ludy_ads.ad_campaign_draft as d', (j) =>
          j.onRef('d.org_id', '=', 'l.org_id').onRef('d.id', '=', 'l.draft_id'),
        )
        .select(['d.name'])
        .where('l.org_id', '=', ctx.orgId)
        .where('l.ad_account_id', '=', account.id)
        .where('l.state', 'in', ['queued', 'launching'])
        .where('d.name', 'like', '%[L:%]')
        .limit(200)
        .execute(),
    ]);

    const draftById = new Map(draftRows.map((d) => [d.id, d]));
    const openRefreshDraftNameById = new Map(openRefreshDrafts.map((d) => [d.id.toLowerCase(), d.name]));
    const activeRefreshTags = new Set<string>();
    for (const row of inFlightRefreshDrafts) {
      const m = row.name.match(/\[L:[0-9a-f]{12}\]$/);
      if (m) activeRefreshTags.add(m[0]);
    }

    // Map external campaign ID -> live launch metadata (including live pause/archive/queued state).
    const launchByExternalId = new Map<
      string,
      {
        launchId: string;
        campaignName: string;
        objective: string | null;
        currentDailyBudget: string;
        startOn: string;
        endOn: string;
        hasManageableObject: boolean;
        canRotateCreative: boolean;
        isDeliveryActive: boolean;
        hasQueuedBudgetChange: boolean;
        maxDailyBudgetAllowed: string | null;
        existingDraftCopy: AdsOptimizationCampaignSource['existingDraftCopy'];
      }
    >();

    const accountRules = adProviderCampaignRules(account.provider);

    for (const launch of liveLaunches) {
      const objs = objectsByLaunch.get(launch.id) ?? [];
      const changes = changesByLaunch.get(launch.id) ?? [];
      const held = heldValues({ dailyBudget: launch.daily_budget, endOn: launch.end_text }, changes);
      const campaignObj = objs.find((o) => o.slot === 'campaign');
      const adSetObj = objs.find((o) => o.slot === 'ad_set');
      if (!campaignObj) continue;
      const campaignState = objectStatusOf('campaign', changes);
      const adSetState = adSetObj ? objectStatusOf('ad_set', changes) : null;
      const isPausedOrArchived =
        campaignState.status === 'paused' ||
        campaignState.status === 'archived' ||
        adSetState?.status === 'paused' ||
        adSetState?.status === 'archived';
      const hasQueuedPause = campaignState.pending === 'pause' || adSetState?.pending === 'pause';
      const isFlightEnded = held.endOn < today;
      const isDeliveryActive = !isPausedOrArchived && !hasQueuedPause && !isFlightEnded;
      const hasQueuedBudgetChange =
        changes.some((c) => c.state === 'queued' && c.kind.startsWith('budget_')) ||
        unclearOpen(changes, BUDGET_KINDS);

      const draftRow = draftById.get(launch.draft_id);
      if (isDeliveryActive && draftRow?.name) {
        const refreshTagMatch = draftRow.name.match(/\[L:[0-9a-f]{12}\]$/);
        if (refreshTagMatch) activeRefreshTags.add(refreshTagMatch[0]);
      }
      let existingDraftCopy: AdsOptimizationCampaignSource['existingDraftCopy'] = null;
      let canRotateCreative = false;
      if (draftRow) {
        const plan = planOf(draftRow);
        const firstVariant = plan.variants?.[0];
        if (firstVariant) {
          existingDraftCopy = {
            headline: firstVariant.headline,
            primaryText: firstVariant.primaryText,
            callToAction: firstVariant.callToAction,
          };
        }
        const allowNullLink = draftRow.objective === 'messenger' && !accountRules.requiresLinkUrlAlways;
        canRotateCreative = plan.linkUrl ? isSafeAdsHttpsUrl(plan.linkUrl) : allowNullLink;
      }
      launchByExternalId.set(campaignObj.externalId, {
        launchId: launch.id,
        campaignName: campaignObj.name || draftRow?.name || campaignObj.externalId,
        objective: draftRow?.objective ?? null,
        currentDailyBudget: held.dailyBudget,
        startOn: launch.start_text,
        endOn: held.endOn,
        hasManageableObject: Boolean(adSetObj || campaignObj),
        canRotateCreative,
        isDeliveryActive,
        hasQueuedBudgetChange,
        maxDailyBudgetAllowed: null,
        existingDraftCopy,
      });
    }

    // Compute exact per-launch daily budget headroom under org/account daily + monthly caps
    // (subtracting all OTHER launches' existing commitments, matching `ads.budget.prepare_raise`).
    if (canSeeCaps && account.currency && matchingCaps.length > 0) {
      const currency = account.currency;
      const capEntries = [...launchByExternalId.values()].filter(
        (l) => l.isDeliveryActive && l.hasManageableObject,
      );
      await Promise.all(
        capEntries.map(async (entry) => {
          entry.maxDailyBudgetAllowed = await computeMaxDailyBudgetAllowedForLaunch(ctx, {
            adAccountId: account.id,
            launchId: entry.launchId,
            currency,
            startOn: entry.startOn,
            endOn: entry.endOn,
            today,
            matchingCaps,
          });
        }),
      );
    }

    // Connect real CRM won-deal attributed revenue for Meta/Sandbox accounts only when the org's
    // CRM base_currency matches the ad account currency (fail closed on missing or mismatched
    // currencies so mixed-currency amounts are never divided into ROAS).
    const attributedRevenueByCampaign = new Map<string, string>();
    const accountCurrency = account.currency?.trim().toUpperCase() || null;
    if (
      ctx.actor.type === 'user' &&
      (account.provider === 'meta_ads' || account.provider === 'sandbox_ads') &&
      accountCurrency !== null &&
      ctx.installed('crm')
    ) {
      const tenantRow = await ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select('base_currency')
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst();
      const baseCurrency = tenantRow?.base_currency?.trim().toUpperCase() || null;
      if (baseCurrency !== null && baseCurrency === accountCurrency) {
        try {
          const attrReport = await loadMetaAttribution(ctx, {
            adAccountId: account.id,
            from: windowFrom,
            to: windowTo,
            limit: ADS_ATTRIBUTION_CAMPAIGNS_MAX,
          });
          for (const c of attrReport.campaigns) {
            const campaignCurrency = c.currency?.trim().toUpperCase() || null;
            if (campaignCurrency !== accountCurrency) continue;
            if (c.wonDeals > 0 && new Decimal(c.wonAmount).gt(0)) {
              attributedRevenueByCampaign.set(c.campaignExternalId, c.wonAmount);
            }
          }
        } catch (error) {
          if (!(error instanceof DomainError && (error.code === 'MODULE_DISABLED' || error.code === 'APP_DISABLED'))) {
            throw error;
          }
        }
      }
    }

    // Index pending proposals by launchId + actionKind (plus pending rotate_creative launches by [L:<12hex>] tag).
    const pendingByLaunchAction = new Map<
      string,
      { id: string; actionKind: AdsOptimizationActionKind; status: ProposalStatusValue; draftId: string | null }
    >();
    const pendingRefreshByTag = new Map<
      string,
      { id: string; actionKind: AdsOptimizationActionKind; status: ProposalStatusValue; draftId: string | null }
    >();
    for (const prop of openProposals) {
      const payload = (prop.payload ?? {}) as Record<string, unknown>;
      if (prop.command === 'ads.campaign.launch') {
        const draftId = typeof payload.draftId === 'string' ? payload.draftId.toLowerCase() : null;
        const draftName = draftId ? openRefreshDraftNameById.get(draftId) : undefined;
        const tagMatch = draftName?.match(/\[L:[0-9a-f]{12}\]$/);
        if (draftId && tagMatch) {
          pendingRefreshByTag.set(tagMatch[0], {
            id: prop.id,
            actionKind: 'rotate_creative',
            status: normalizeProposalStatus(prop.status),
            draftId,
          });
        }
        continue;
      }
      const launchId = typeof payload.launchId === 'string' ? payload.launchId.toLowerCase() : null;
      if (!launchId) continue;
      const actionKind: AdsOptimizationActionKind | null =
        prop.command === 'ads.object.pause_approved'
          ? 'pause_bleeder'
          : prop.command === 'ads.budget.lower_approved'
            ? 'lower_budget'
            : prop.command === 'ads.budget.raise'
              ? 'scale_winner'
              : null;
      if (actionKind) {
        pendingByLaunchAction.set(`${launchId}:${actionKind}`, {
          id: prop.id,
          actionKind,
          status: normalizeProposalStatus(prop.status),
          draftId: null,
        });
      }
    }

    // Also preserve pending proposal link from prior snapshot in the same window.
    const priorSnapshot = parseSnapshot(acctSnapshotRow?.optimization_snapshot ?? null);
    const windowKey = `${windowFrom}_${windowTo}`;
    const priorByLaunchAction = new Map<
      string,
      { id: string; actionKind: AdsOptimizationActionKind; status: ProposalStatusValue; draftId: string | null }
    >();
    if (priorSnapshot && priorSnapshot.windowKey === windowKey) {
      const reconciled = await reconcileSnapshotProposals(ctx, priorSnapshot);
      for (const p of reconciled.proposals) {
        if (p.approvalProposalId && p.approvalStatus === 'pending') {
          const target = p.launchId ?? p.externalObjectId;
          priorByLaunchAction.set(`${target}:${p.actionKind}`, {
            id: p.approvalProposalId,
            actionKind: p.actionKind,
            status: p.approvalStatus,
            draftId: p.draftId,
          });
        }
      }
    }

    // Group raw spend rows by external_object_id first (ordered day desc so newest days are never dropped)
    // so conversion result kinds resolve consistently per campaign when account.resultKind is unset.
    const rawByExternal = new Map<string, { name: string; rows: typeof spendRows }>();
    for (const row of spendRows) {
      let bucket = rawByExternal.get(row.external_object_id);
      if (!bucket) {
        bucket = { name: row.object_name || row.external_object_id, rows: [] };
        rawByExternal.set(row.external_object_id, bucket);
      }
      bucket.rows.push(row);
    }

    let anyCampaignHasConversionTracking = false;
    const campaigns: AdsOptimizationCampaignSource[] = [];
    for (const [externalId, rawBucket] of rawByExternal.entries()) {
      const live = launchByExternalId.get(externalId);
      const resolvedKind = resolveCampaignResultKind({
        preferredResultKind: account.resultKind,
        launchObjective: live?.objective ?? null,
        campaignRows: rawBucket.rows,
      });
      const attributedRev = attributedRevenueByCampaign.get(externalId) ?? null;
      const campaignHasConversionTracking = resolvedKind !== null || attributedRev !== null;
      if (campaignHasConversionTracking) anyCampaignHasConversionTracking = true;

      const windowDayRows: AdsOptimizationDayRecord[] = [];
      const baselineDayRows: AdsOptimizationDayRecord[] = [];
      let hasPlatformRevenueInWindow = false;
      for (const row of rawBucket.rows) {
        const { results, revenue } = extractResultCountAndRevenue(row.results, resolvedKind);
        const dayRecord: AdsOptimizationDayRecord = {
          day: row.day,
          spend: row.spend,
          results,
          revenue,
          impressions: row.impressions,
          clicks: row.clicks,
          reach: row.reach,
        };
        if (row.day >= windowFrom && row.day <= windowTo) {
          if (revenue !== null) hasPlatformRevenueInWindow = true;
          windowDayRows.push(dayRecord);
        } else if (row.day >= baselineFrom && row.day <= baselineTo) {
          baselineDayRows.push(dayRecord);
        }
      }
      if (windowDayRows.length === 0) continue;
      if (!hasPlatformRevenueInWindow && attributedRev !== null && windowDayRows[0]) {
        windowDayRows[0].revenue = attributedRev;
      }

      const targetKey = live?.launchId ?? externalId;
      const campaignName = plainLine(live?.campaignName || rawBucket.name || externalId, 200);
      const refreshTag = refreshDraftTagFor(targetKey);
      const pendingList: AdsOptimizationCampaignSource['pendingProposals'] = [];
      for (const actionKind of ['pause_bleeder', 'lower_budget', 'scale_winner', 'rotate_creative'] as const) {
        const found =
          pendingByLaunchAction.get(`${targetKey}:${actionKind}`) ??
          (actionKind === 'rotate_creative' ? pendingRefreshByTag.get(refreshTag) : undefined) ??
          priorByLaunchAction.get(`${targetKey}:${actionKind}`);
        if (found) pendingList.push(found);
      }

      const isDeliveryActive = live ? live.isDeliveryActive : !inactiveLaunchExternalIds.has(externalId);
      campaigns.push({
        launchId: live?.launchId ?? null,
        externalObjectId: externalId,
        campaignName,
        currentDailyBudget: live?.currentDailyBudget ?? null,
        hasManageableObject: live?.hasManageableObject ?? false,
        canRotateCreative: live?.canRotateCreative ?? false,
        isDeliveryActive,
        hasQueuedBudgetChange: live?.hasQueuedBudgetChange ?? false,
        hasActiveRefreshLaunch: activeRefreshTags.has(refreshTag),
        hasConversionTracking: campaignHasConversionTracking,
        maxDailyBudgetAllowed: live?.maxDailyBudgetAllowed ?? null,
        windowDays: windowDayRows,
        baselineDays: baselineDayRows,
        existingDraftCopy: live?.existingDraftCopy ?? null,
        pendingProposals: pendingList,
      });
    }

    return {
      adAccountId: account.id,
      adAccountName: plainLine(account.name, 200),
      provider: account.provider,
      currency: account.currency,
      timeZone: tz,
      today,
      windowDays,
      windowFrom,
      windowTo,
      writeEnabled: base.writeEnabled,
      accountWriteEnabled: account.writeEnabled,
      launchesBlocked: base.launchesBlocked,
      canSeeCaps,
      orgDailyCaps,
      orgMonthlyCaps,
      aiPaused,
      hasConversionTracking: anyCampaignHasConversionTracking,
      syncStale,
      existingSnapshot: null,
      guardrails: guardrailsState.effective,
      guardrailsUpdatedAt: guardrailsState.updatedAt,
      campaigns,
    };
  },
});

// Query: returns effective guardrails + persisted evaluation snapshot reconciled with live Inbox approvals.
export const adsOptimizationState = defineQuery({
  name: 'ads.optimization.state',
  input: z.strictObject({ adAccountId: zId }),
  access: DRAFTERS,
  handler: async (ctx: QueryContext, input): Promise<AdsOptimizationStateView> => {
    const account = await accountOf(ctx, input.adAccountId.toLowerCase());
    const [guardrailsState, aiPaused, acctRow] = await Promise.all([
      loadGuardrailsOf(ctx),
      isAiPausedForAds(ctx),
      ctx.trx
        .selectFrom('ludy_ads.ad_account')
        .select(['optimization_snapshot'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', account.id)
        .executeTakeFirst(),
    ]);
    const rawSnapshot = parseSnapshot(acctRow?.optimization_snapshot ?? null);
    const reconciled = rawSnapshot ? await reconcileSnapshotProposals(ctx, rawSnapshot) : null;
    const canManage = ctx.role === 'owner' || ctx.role === 'admin';
    const snapshot = reconciled && !canManage ? redactSnapshotCapsForMember(reconciled) : reconciled;
    return {
      adAccountId: account.id,
      adAccountName: plainLine(account.name, 200),
      provider: account.provider,
      currency: account.currency,
      guardrails: {
        effective: guardrailsState.effective,
        overrides: guardrailsState.overrides,
        defaults: { ...DEFAULT_ADS_OPTIMIZATION_GUARDRAILS },
        updatedAt: guardrailsState.updatedAt,
      },
      canManage,
      canSubmitApproval: canManage,
      aiPaused,
      snapshot,
    };
  },
});

// Command (R1, internal, owner/admin): updates org CPA/ROAS & creative-fatigue guardrails on ludy_ads.ad_flag_setting.
export const adsOptimizationGuardrailsSet = defineCommand({
  name: 'ads.optimization.guardrails_set',
  input: zAdsOptimizationGuardrailsOverrides
    .extend({ adAccountId: zId })
    .refine(validAdsOptimizationGuardrails, ADS_OPTIMIZATION_ROAS_RANGE_ISSUE),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'ads.ad_account', id: input.adAccountId }),
  handler: async (ctx: CommandContext, input): Promise<AdsOptimizationStateView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên đang đăng nhập mới đặt được ngưỡng tối ưu');
    }
    const account = await accountOf(ctx, input.adAccountId.toLowerCase());
    const { adAccountId: _ignored, ...overridesInput } = input;
    const cleanedOverrides: AdsOptimizationGuardrailsOverrides = {};
    for (const [key, value] of Object.entries(overridesInput)) {
      if (value !== undefined && value !== null) {
        (cleanedOverrides as Record<string, unknown>)[key] = value;
      }
    }
    const effective = resolveEffectiveGuardrails(cleanedOverrides);
    const storedJson = Object.keys(cleanedOverrides).length > 0 ? JSON.stringify(cleanedOverrides) : null;
    const actorUserId = ctx.actor.userId;

    await ctx.trx
      .insertInto('ludy_ads.ad_flag_setting')
      .values({
        org_id: ctx.orgId,
        optimization_guardrails: storedJson,
        set_by: actorUserId,
        updated_at: ctx.now,
      })
      .onConflict((oc) =>
        oc.column('org_id').doUpdateSet({
          optimization_guardrails: storedJson,
          set_by: actorUserId,
          updated_at: ctx.now,
        }),
      )
      .execute();

    ctx.audit({
      adAccountId: account.id,
      guardrails: effective,
      resetToDefaults: storedJson === null,
    });

    const [aiPaused, acctRow] = await Promise.all([
      isAiPausedForAds(ctx),
      ctx.trx
        .selectFrom('ludy_ads.ad_account')
        .select(['optimization_snapshot'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', account.id)
        .executeTakeFirst(),
    ]);
    const rawSnapshot = parseSnapshot(acctRow?.optimization_snapshot ?? null);
    const snapshot = rawSnapshot ? await reconcileSnapshotProposals(ctx, rawSnapshot) : null;

    return {
      adAccountId: account.id,
      adAccountName: plainLine(account.name, 200),
      provider: account.provider,
      currency: account.currency,
      guardrails: {
        effective,
        overrides: cleanedOverrides,
        defaults: { ...DEFAULT_ADS_OPTIMIZATION_GUARDRAILS },
        updatedAt: ctx.now.toISOString(),
      },
      canManage: true,
      canSubmitApproval: true,
      aiPaused,
      snapshot,
    };
  },
});

// Command (R1, internal, owner/admin/system): idempotently persists safe evaluation snapshot on ludy_ads.ad_account.
// Preserves existing approvalProposalId/draftId links for matching proposalKeys in the same windowKey.
export const adsOptimizationRecordSnapshot = defineCommand({
  name: 'ads.optimization.record_snapshot',
  input: z.strictObject({
    adAccountId: zId,
    snapshot: zAdsOptimizationEvaluationView,
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'ads.ad_account', id: input.adAccountId }),
  handler: async (ctx: CommandContext, input): Promise<AdsOptimizationEvaluationView> => {
    const adAccountId = input.adAccountId.toLowerCase();
    if (input.snapshot.adAccountId.toLowerCase() !== adAccountId) {
      throw new DomainError('ADS_SNAPSHOT_ACCOUNT_MISMATCH', 422, 'Bản ghi đánh giá không khớp tài khoản quảng cáo');
    }
    // Canonical lock order: org setting -> ad_account FOR UPDATE (avoids FOR SHARE -> FOR UPDATE deadlock).
    await lockedSetting(ctx);
    const currentRow = await ctx.trx
      .selectFrom('ludy_ads.ad_account')
      .select(['id', 'optimization_snapshot', 'synced_through'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', adAccountId)
      .forUpdate()
      .executeTakeFirst();
    if (!currentRow) {
      throw new DomainError('ADS_ACCOUNT_NOT_FOUND', 404, 'Không tìm thấy tài khoản quảng cáo này');
    }
    // Prevent an in-flight evaluation from resurrecting metrics after delete_history cleared synced_through.
    if (currentRow.synced_through === null && input.snapshot.summary.campaignsEvaluated > 0) {
      throw new DomainError('ADS_OPTIMIZATION_HISTORY_DELETED', 409, 'Lịch sử quảng cáo vừa được xóa; hãy đồng bộ lại trước khi đánh giá');
    }
    const existing = parseSnapshot(currentRow.optimization_snapshot ?? null);

    let merged: AdsOptimizationEvaluationView = input.snapshot;
    if (existing && existing.windowKey === input.snapshot.windowKey) {
      const priorByKey = new Map(existing.proposals.map((p) => [p.proposalKey, p]));
      merged = {
        ...input.snapshot,
        proposals: input.snapshot.proposals.map((p) => {
          const prev = priorByKey.get(p.proposalKey);
          if (!prev || !prev.approvalProposalId) return p;
          return {
            ...p,
            approvalProposalId: p.approvalProposalId ?? prev.approvalProposalId,
            approvalStatus: p.approvalStatus ?? prev.approvalStatus,
            draftId: p.draftId ?? prev.draftId,
          };
        }),
      };
    }

    const reconciled = await reconcileSnapshotProposals(ctx, merged);
    await ctx.trx
      .updateTable('ludy_ads.ad_account')
      .set({ optimization_snapshot: JSON.stringify(reconciled), updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', adAccountId)
      .execute();

    ctx.audit({
      adAccountId,
      windowKey: reconciled.windowKey,
      aiState: reconciled.aiState,
      campaignsEvaluated: reconciled.summary.campaignsEvaluated,
      proposalCount: reconciled.summary.proposalCount,
      projectedSevenDaySavings: reconciled.summary.projectedSevenDaySavings,
    });
    return reconciled;
  },
});

async function ownerAdminApprovers(ctx: CommandContext): Promise<string[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('user_id')
    .where('org_id', '=', ctx.orgId)
    .where('role', 'in', ['owner', 'admin'])
    .orderBy('user_id', 'asc')
    .execute();
  return rows.map((r) => r.user_id);
}

async function persistProposalLink(
  ctx: CommandContext,
  adAccountId: string,
  snapshot: AdsOptimizationEvaluationView,
  proposalKey: string,
  approvalProposalId: string,
  draftId: string | null,
): Promise<void> {
  const updated: AdsOptimizationEvaluationView = {
    ...snapshot,
    proposals: snapshot.proposals.map((p) =>
      p.proposalKey === proposalKey
        ? {
            ...p,
            approvalProposalId,
            approvalStatus: 'pending',
            draftId: draftId ?? p.draftId,
            canSubmitApproval: false,
            submitBlockedReason: 'pending_proposal',
          }
        : p,
    ),
  };
  await ctx.trx
    .updateTable('ludy_ads.ad_account')
    .set({ optimization_snapshot: JSON.stringify(updated), updated_at: ctx.now })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', adAccountId)
    .execute();
}

// Command (R1, internal, owner/admin): 1-tap human approval handoff for a persisted optimization proposal.
// Owner Decision A2: creates a pending `ludy_kernel.proposal` ONLY; NEVER mutates live ad platforms or spend.
export const adsOptimizationSubmitProposal = defineCommand({
  name: 'ads.optimization.submit_proposal',
  input: z.strictObject({
    adAccountId: zId,
    proposalKey: z.string().trim().min(1).max(180),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'ads.ad_account', id: input.adAccountId }),
  handler: async (ctx: CommandContext, input): Promise<AdsOptimizationSubmitProposalResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên đang đăng nhập mới gửi duyệt đề xuất');
    }
    const adAccountId = input.adAccountId.toLowerCase();
    // Canonical lock order: org setting -> ad_account FOR UPDATE before reading/updating snapshot.
    const setting = await lockedSetting(ctx);
    const acctRow = await ctx.trx
      .selectFrom('ludy_ads.ad_account')
      .select(['id', 'optimization_snapshot', sql<string | null>`synced_through::text`.as('synced_through')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', adAccountId)
      .forUpdate()
      .executeTakeFirst();
    if (!acctRow) {
      throw new DomainError('ADS_ACCOUNT_NOT_FOUND', 404, 'Không tìm thấy tài khoản quảng cáo này');
    }
    const account = await accountOf(ctx, adAccountId, false);
    const rawSnapshot = parseSnapshot(acctRow.optimization_snapshot ?? null);
    if (!rawSnapshot) {
      throw new DomainError('ADS_OPTIMIZATION_NO_SNAPSHOT', 404, 'Chưa có kết quả đánh giá tối ưu cho tài khoản này; hãy chạy đánh giá trước');
    }
    const guardrailsState = await loadGuardrailsOf(ctx);
    const snapshotAgeMs = ctx.now.getTime() - Date.parse(rawSnapshot.evaluatedAt);
    if (!Number.isFinite(snapshotAgeMs) || snapshotAgeMs > SNAPSHOT_MAX_AGE_MS) {
      throw new DomainError('ADS_OPTIMIZATION_STALE_SNAPSHOT', 409, 'Bản đánh giá tối ưu đã quá 24 giờ; hãy chạy đánh giá lại trước khi gửi duyệt');
    }
    const submitToday = todayIn(account.timeZone ?? 'Asia/Ho_Chi_Minh', ctx.now);
    const submitMinFreshDay = addDays(submitToday, -1);
    if (!acctRow.synced_through || acctRow.synced_through < submitMinFreshDay) {
      throw new DomainError(
        'ADS_OPTIMIZATION_STALE_SYNC',
        409,
        'Dữ liệu chi tiêu quảng cáo đã cũ hơn 1 ngày; hãy đồng bộ lại tài khoản trước khi gửi duyệt',
      );
    }
    if (!guardrailsEqual(guardrailsState.effective, rawSnapshot.guardrails)) {
      throw new DomainError('ADS_OPTIMIZATION_STALE_SNAPSHOT', 409, 'Ngưỡng tối ưu vừa thay đổi; hãy chạy đánh giá lại trước khi gửi duyệt');
    }
    const snapshot = await reconcileSnapshotProposals(ctx, rawSnapshot);
    const proposal = snapshot.proposals.find((p) => p.proposalKey === input.proposalKey);
    if (!proposal) {
      throw new DomainError('ADS_OPTIMIZATION_PROPOSAL_NOT_FOUND', 404, 'Không tìm thấy đề xuất tối ưu này trong bản đánh giá gần nhất');
    }

    // Idempotent return if this proposalKey already has a live pending approval in Inbox.
    if (proposal.approvalProposalId && proposal.approvalStatus === 'pending') {
      return zAdsOptimizationSubmitProposalResult.parse({
        proposalKey: proposal.proposalKey,
        actionKind: proposal.actionKind,
        approvalProposalId: proposal.approvalProposalId,
        draftId: proposal.draftId,
        status: 'already_pending',
      });
    }
    if (!proposal.canSubmitApproval) {
      throw new DomainError('ADS_OPTIMIZATION_BLOCKED', 409, 'Đề xuất này chưa đủ điều kiện gửi duyệt; hãy kiểm tra trạng thái tài khoản hoặc chạy đánh giá lại', {
        reason: proposal.submitBlockedReason,
      });
    }

    const cur = proposal.currency ?? account.currency ?? 'VND';

    if (proposal.actionKind === 'scale_winner') {
      if (!proposal.launchId || !proposal.proposedDailyBudget) {
        throw new DomainError('ADS_OPTIMIZATION_UNMANAGEABLE', 409, 'Chiến dịch này chưa có lần chạy trực tiếp trên Ludy để tăng ngân sách');
      }
      const scaleLaunch = await launchSelect(ctx)
        .where('id', '=', proposal.launchId)
        .where('ad_account_id', '=', adAccountId)
        .forUpdate()
        .executeTakeFirst();
      if (!scaleLaunch || scaleLaunch.state !== 'live') {
        throw new DomainError('ADS_MANAGE_NOT_LIVE', 409, 'Chỉ gửi duyệt tăng ngân sách cho lần chạy quảng cáo đang hoạt động');
      }
      const scaleChanges = await changesOf(ctx, scaleLaunch.id);
      const scaleHeld = heldValues({ dailyBudget: scaleLaunch.daily_budget, endOn: scaleLaunch.end_text }, scaleChanges);
      if (
        proposal.currentDailyBudget &&
        !new Decimal(scaleHeld.dailyBudget).eq(new Decimal(proposal.currentDailyBudget))
      ) {
        throw new DomainError(
          'ADS_OPTIMIZATION_STALE_SNAPSHOT',
          409,
          'Ngân sách hiện tại của chiến dịch đã thay đổi so với bản đánh giá; hãy chạy đánh giá lại trước khi gửi duyệt',
        );
      }
      const created = await ctx.run<{ proposalId: string }>('kernel.proposal.request', {
        command: 'ads.budget.raise',
        input: { launchId: proposal.launchId, dailyBudget: proposal.proposedDailyBudget },
      });
      await persistProposalLink(ctx, adAccountId, snapshot, proposal.proposalKey, created.proposalId, null);
      ctx.audit({
        adAccountId,
        proposalKey: proposal.proposalKey,
        actionKind: proposal.actionKind,
        approvalProposalId: created.proposalId,
        proposedDailyBudget: proposal.proposedDailyBudget,
      });
      return zAdsOptimizationSubmitProposalResult.parse({
        proposalKey: proposal.proposalKey,
        actionKind: proposal.actionKind,
        approvalProposalId: created.proposalId,
        draftId: null,
        status: 'pending',
      });
    }

    if (proposal.actionKind === 'rotate_creative') {
      const rules = adProviderCampaignRules(account.provider);
      const today = todayIn(account.timeZone ?? 'Asia/Ho_Chi_Minh', ctx.now);
      const startOn = addDays(today, 1);
      const endOn = addDays(startOn, 6);

      // Reuse source campaign draft settings and verify live launch delivery & budget freshness.
      let sourcePlan: AdsCampaignPlanDraft | null = null;
      let liveHeldBudget: string | null = null;
      if (proposal.launchId) {
        const rotateLaunch = await launchSelect(ctx)
          .where('id', '=', proposal.launchId)
          .where('ad_account_id', '=', adAccountId)
          .forUpdate()
          .executeTakeFirst();
        if (!rotateLaunch || rotateLaunch.state !== 'live') {
          throw new DomainError('ADS_MANAGE_NOT_LIVE', 409, 'Chỉ gửi duyệt làm mới sáng tạo cho lần chạy quảng cáo đang hoạt động');
        }
        const [rotateObjs, rotateChanges] = await Promise.all([
          objectsOf(ctx, rotateLaunch.id),
          changesOf(ctx, rotateLaunch.id),
        ]);
        const rotateHeld = heldValues(
          { dailyBudget: rotateLaunch.daily_budget, endOn: rotateLaunch.end_text },
          rotateChanges,
        );
        const rotateCampState = objectStatusOf('campaign', rotateChanges);
        const rotateAdSetState = rotateObjs.some((o) => o.slot === 'ad_set')
          ? objectStatusOf('ad_set', rotateChanges)
          : null;
        const rotateInactive =
          rotateHeld.endOn < today ||
          rotateCampState.status === 'paused' ||
          rotateCampState.status === 'archived' ||
          rotateCampState.pending === 'pause' ||
          rotateAdSetState?.status === 'paused' ||
          rotateAdSetState?.status === 'archived' ||
          rotateAdSetState?.pending === 'pause';
        if (rotateInactive) {
          throw new DomainError('ADS_MANAGE_NOT_LIVE', 409, 'Chiến dịch này đã dừng, kết thúc hoặc đang tạm dừng; hãy chạy đánh giá lại');
        }
        if (
          proposal.currentDailyBudget &&
          !new Decimal(rotateHeld.dailyBudget).eq(new Decimal(proposal.currentDailyBudget))
        ) {
          throw new DomainError(
            'ADS_OPTIMIZATION_STALE_SNAPSHOT',
            409,
            'Ngân sách hiện tại của chiến dịch đã thay đổi so với bản đánh giá; hãy chạy đánh giá lại trước khi gửi duyệt',
          );
        }
        liveHeldBudget = rotateHeld.dailyBudget;
        if (rotateLaunch.draft_id) {
          const draftRow = await ctx.trx
            .selectFrom('ludy_ads.ad_campaign_draft as d')
            .innerJoin('ludy_ads.ad_account as a', (j) =>
              j.onRef('a.org_id', '=', 'd.org_id').onRef('a.id', '=', 'd.ad_account_id'),
            )
            .select([
              'd.id',
              'd.ad_account_id',
              'd.bundle_id',
              'd.name',
              'd.objective',
              'd.status',
              'd.revision',
              'd.targeting',
              'd.link_url',
              'd.page_connection_id',
              'd.source_post_id',
              'd.media_file_id',
              'd.variants',
              'd.origin',
              'd.ai_fields',
              'd.proposal_id',
              'd.created_at',
              'd.updated_at',
              'a.name as account_name',
              'a.provider',
              'a.legal_entity_id',
              sql<string | null>`d.daily_budget::text`.as('daily_budget'),
              sql<string | null>`d.start_on::text`.as('start_on'),
              sql<string | null>`d.end_on::text`.as('end_on'),
              sql<string | null>`d.max_spend::text`.as('max_spend'),
            ])
            .where('d.org_id', '=', ctx.orgId)
            .where('d.id', '=', rotateLaunch.draft_id)
            .executeTakeFirst();
          if (draftRow) sourcePlan = planOf(draftRow);
        }
      }

      let pageConnectionId = sourcePlan?.pageConnectionId ?? null;
      if (!pageConnectionId && adProviderRequiresFacebookPage(account.provider)) {
        const pageRow = await ctx.trx
          .selectFrom('ludy_kernel.channel_connection')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('provider', '=', 'facebook_page')
          .where('status', '=', 'active')
          .orderBy('connected_at', 'asc')
          .limit(1)
          .executeTakeFirst();
        pageConnectionId = pageRow?.id ?? null;
      }

      const refreshVariants = (proposal.creativeRefreshVariants ?? []).slice(0, 3);
      if (refreshVariants.length === 0) {
        throw new DomainError('ADS_OPTIMIZATION_NO_VARIANTS', 422, 'Không có mẫu nội dung làm mới để tạo bản nháp');
      }
      const dailyBudget = liveHeldBudget ?? proposal.currentDailyBudget ?? sourcePlan?.dailyBudget ?? (cur === 'VND' ? '100000' : '10.00');
      const objective = sourcePlan?.objective ?? rules.defaultObjective;
      const rawLink = sourcePlan?.linkUrl?.trim() ? sourcePlan.linkUrl.trim() : null;
      if (rawLink && !isSafeAdsHttpsUrl(rawLink)) {
        throw new DomainError('ADS_OPTIMIZATION_MISSING_URL', 422, 'Đường dẫn đích của chiến dịch không phải URL HTTPS hợp lệ');
      }
      const allowNullLink = objective === 'messenger' && !rules.requiresLinkUrlAlways;
      const linkUrl: string | null = rawLink;
      if (!linkUrl && !allowNullLink) {
        throw new DomainError('ADS_OPTIMIZATION_MISSING_URL', 422, 'Chiến dịch này chưa có đường dẫn đích HTTPS hợp lệ để gửi duyệt làm mới sáng tạo');
      }

      const targetKey = proposal.launchId ?? proposal.externalObjectId;
      const refreshTag = refreshDraftTagFor(targetKey);
      const refreshDraftName = buildRefreshDraftName(proposal.campaignName, targetKey);
      // Prevent duplicate pending launch proposals for the same source campaign (keyed by [L:<id>] tag, never truncated name).
      const existingRefresh = await ctx.trx
        .selectFrom('ludy_kernel.proposal as p')
        .innerJoin('ludy_ads.ad_campaign_draft as d', (j) =>
          j.onRef('d.org_id', '=', 'p.org_id').on(sql<boolean>`d.id::text = p.payload ->> 'draftId'`),
        )
        .select(['p.id as proposal_id', 'd.id as draft_id'])
        .where('p.org_id', '=', ctx.orgId)
        .where('p.command', '=', 'ads.campaign.launch')
        .where('p.status', '=', 'pending')
        .where('d.ad_account_id', '=', adAccountId)
        .where('d.name', 'like', `%${refreshTag}`)
        .executeTakeFirst();
      if (existingRefresh) {
        await persistProposalLink(ctx, adAccountId, snapshot, proposal.proposalKey, existingRefresh.proposal_id, existingRefresh.draft_id);
        return zAdsOptimizationSubmitProposalResult.parse({
          proposalKey: proposal.proposalKey,
          actionKind: proposal.actionKind,
          approvalProposalId: existingRefresh.proposal_id,
          draftId: existingRefresh.draft_id,
          status: 'already_pending',
        });
      }

      // Also block stacking a second refresh campaign when a queued, launching, or active live refresh
      // already exists for the same source campaign tag.
      const existingRefreshLaunches = await ctx.trx
        .selectFrom('ludy_ads.ad_launch as l')
        .innerJoin('ludy_ads.ad_campaign_draft as d', (j) =>
          j.onRef('d.org_id', '=', 'l.org_id').onRef('d.id', '=', 'l.draft_id'),
        )
        .select([
          'l.id',
          'l.state',
          sql<string>`l.daily_budget::text`.as('daily_budget'),
          sql<string>`l.end_on::text`.as('end_text'),
        ])
        .where('l.org_id', '=', ctx.orgId)
        .where('l.ad_account_id', '=', adAccountId)
        .where('l.state', 'in', ['queued', 'launching', 'live'])
        .where('d.name', 'like', `%${refreshTag}`)
        .limit(20)
        .execute();
      for (const refreshLaunch of existingRefreshLaunches) {
        if (refreshLaunch.state === 'queued' || refreshLaunch.state === 'launching') {
          throw new DomainError(
            'ADS_OPTIMIZATION_REFRESH_ACTIVE',
            409,
            'Đã có chiến dịch làm mới sáng tạo đang chờ chạy cho chiến dịch này',
          );
        }
        const [refreshObjs, refreshChanges] = await Promise.all([
          objectsOf(ctx, refreshLaunch.id),
          changesOf(ctx, refreshLaunch.id),
        ]);
        const refreshHeld = heldValues(
          { dailyBudget: refreshLaunch.daily_budget, endOn: refreshLaunch.end_text },
          refreshChanges,
        );
        const refreshCampState = objectStatusOf('campaign', refreshChanges);
        const refreshAdSetObj = refreshObjs.find((o) => o.slot === 'ad_set');
        const refreshAdSetState = refreshAdSetObj ? objectStatusOf('ad_set', refreshChanges) : null;
        const refreshInactive =
          refreshHeld.endOn < startOn ||
          refreshCampState.status === 'paused' ||
          refreshCampState.status === 'archived' ||
          refreshCampState.pending === 'pause' ||
          refreshAdSetState?.status === 'paused' ||
          refreshAdSetState?.status === 'archived' ||
          refreshAdSetState?.pending === 'pause';
        if (!refreshInactive) {
          throw new DomainError(
            'ADS_OPTIMIZATION_REFRESH_ACTIVE',
            409,
            'Đã có chiến dịch làm mới sáng tạo đang chạy cho chiến dịch này',
          );
        }
      }

      const sourceVariants = sourcePlan?.variants ?? [];
      // Filter out archived creative assets (draft_save rejects archived assets) while keeping mediaFileId intact.
      const candidateAssetIds = Array.from(
        new Set(
          sourceVariants
            .map((v) => v.creativeAssetId?.toLowerCase() ?? null)
            .filter((id): id is string => Boolean(id)),
        ),
      );
      const activeAssetIds = new Set<string>();
      if (candidateAssetIds.length > 0) {
        const activeRows = await ctx.trx
          .selectFrom('ludy_ads.ad_creative_asset')
          .select(['id'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', candidateAssetIds)
          .where('status', '<>', 'archived')
          .execute();
        for (const r of activeRows) activeAssetIds.add(r.id.toLowerCase());
      }
      const forceSendMessageCta = objective === 'messenger' && adProviderRequiresFacebookPage(account.provider);
      const plan: AdsCampaignPlanDraft = {
        name: refreshDraftName,
        objective,
        dailyBudget,
        startOn,
        endOn,
        targeting: sourcePlan?.targeting ?? {
          locations: [{ country: 'VN' }],
          ageMin: 22,
          ageMax: 45,
          gender: 'all',
          interests: [],
        },
        linkUrl,
        pageConnectionId,
        sourcePostId: null,
        mediaFileId: sourcePlan?.mediaFileId ?? null,
        variants: refreshVariants.map((v, idx) => {
          const srcVariant = sourceVariants[idx] ?? sourceVariants[0];
          const srcAssetId = srcVariant?.creativeAssetId?.toLowerCase() ?? null;
          const keepAssetId = srcAssetId && activeAssetIds.has(srcAssetId) ? srcVariant!.creativeAssetId : undefined;
          return {
            headline: v.headline,
            primaryText: v.primaryText,
            callToAction: forceSendMessageCta ? 'send_message' : v.callToAction,
            ...(srcVariant?.mediaFileId !== undefined ? { mediaFileId: srcVariant.mediaFileId } : {}),
            ...(keepAssetId !== undefined ? { creativeAssetId: keepAssetId } : {}),
          };
        }),
      };

      const savedDraft = await ctx.run<AdsCampaignDraftView>('ads.campaign.draft_save', {
        adAccountId,
        plan,
        aiGeneratedFields: ['name', 'variants'],
      });
      const created = await ctx.run<{ proposalId: string }>('kernel.proposal.request', {
        command: 'ads.campaign.launch',
        input: { draftId: savedDraft.id },
      });
      await persistProposalLink(ctx, adAccountId, snapshot, proposal.proposalKey, created.proposalId, savedDraft.id);
      ctx.audit({
        adAccountId,
        proposalKey: proposal.proposalKey,
        actionKind: proposal.actionKind,
        approvalProposalId: created.proposalId,
        draftId: savedDraft.id,
      });
      return zAdsOptimizationSubmitProposalResult.parse({
        proposalKey: proposal.proposalKey,
        actionKind: proposal.actionKind,
        approvalProposalId: created.proposalId,
        draftId: savedDraft.id,
        status: 'pending',
      });
    }

    // `pause_bleeder` and `lower_budget`: route to tainted pending human-approval proposals
    // (`ads.object.pause_approved` / `ads.budget.lower_approved`) without calling R2 manage commands directly.
    if (!proposal.launchId) {
      throw new DomainError('ADS_OPTIMIZATION_UNMANAGEABLE', 409, 'Chiến dịch này chưa có lần chạy trực tiếp trên Ludy để gửi đề xuất quản lý');
    }
    const launch = await launchSelect(ctx)
      .where('id', '=', proposal.launchId)
      .where('ad_account_id', '=', adAccountId)
      .forUpdate()
      .executeTakeFirst();
    if (!launch || launch.state !== 'live') {
      throw new DomainError('ADS_MANAGE_NOT_LIVE', 409, 'Chỉ gửi duyệt thay đổi cho lần chạy quảng cáo đang hoạt động');
    }

    const [objs, changes] = await Promise.all([objectsOf(ctx, launch.id), changesOf(ctx, launch.id)]);
    const held = heldValues({ dailyBudget: launch.daily_budget, endOn: launch.end_text }, changes);

    const commandName =
      proposal.actionKind === 'pause_bleeder' ? 'ads.object.pause_approved' : 'ads.budget.lower_approved';
    const proposalKind = proposal.actionKind === 'pause_bleeder' ? 'ads.object_pause' : 'ads.budget_lower';

    let payload: Record<string, unknown>;
    let title: string;
    if (proposal.actionKind === 'pause_bleeder') {
      const targetObj = objs.find((o) => o.slot === 'ad_set') ?? objs.find((o) => o.slot === 'campaign');
      if (!targetObj) {
        throw new DomainError('ADS_OBJECT_NOT_FOUND', 404, 'Lần chạy này không có đối tượng quảng cáo để tạm dừng');
      }
      const slot: AdsManageSlot = targetObj.slot;
      const pauseIssue = statusProblem('pause', objectStatusOf(slot, changes));
      if (pauseIssue) {
        throw new DomainError('ADS_OBJECT_STATE', 409, 'Đối tượng quảng cáo này đã tạm dừng, lưu trữ hoặc đang có thay đổi chờ xử lý', {
          problem: pauseIssue,
        });
      }
      payload = { launchId: launch.id, slot };
      title = plainLine(
        `Uy đề xuất tạm dừng ${proposal.campaignName} (tiết kiệm ~${proposal.projectedDailyImpact} ${cur}/ngày)`,
        300,
      );
    } else {
      if (!proposal.proposedDailyBudget) {
        throw new DomainError('ADS_BUDGET_INVALID', 422, 'Đề xuất giảm ngân sách thiếu mức ngân sách ngày mới');
      }
      const foundAcct = await launchAccountOf(ctx, launch.ad_account_id);
      if (!foundAcct) {
        throw new DomainError('ADS_ACCOUNT_NOT_FOUND', 404, 'Không tìm thấy tài khoản quảng cáo này');
      }
      const stops = stopConditions(setting, foundAcct.account, foundAcct.connection);
      if (stops.some((s) => s === 'switch_off' || s === 'account_off' || s === 'connection_closed')) {
        throw new DomainError('ADS_WRITE_OFF', 409, 'Việc chạy quảng cáo đang tắt hoặc kết nối ghi đã đóng; chỉ còn tạm dừng được');
      }
      if (changes.some((c) => c.state === 'queued' && c.kind.startsWith('budget_'))) {
        throw new DomainError('ADS_CHANGE_OPEN', 409, 'Đã có một thay đổi ngân sách đang chờ nền tảng xác nhận');
      }
      if (unclearOpen(changes, BUDGET_KINDS)) {
        throw new DomainError('ADS_CHANGE_UNCLEAR', 409, 'Có một thay đổi ngân sách chưa xác nhận được với nền tảng');
      }
      if (
        proposal.currentDailyBudget &&
        !new Decimal(held.dailyBudget).eq(new Decimal(proposal.currentDailyBudget))
      ) {
        throw new DomainError(
          'ADS_OPTIMIZATION_STALE_SNAPSHOT',
          409,
          'Ngân sách hiện tại của chiến dịch đã thay đổi so với bản đánh giá; hãy chạy đánh giá lại trước khi gửi duyệt',
        );
      }
      const budgetIssue = budgetProblem('budget_lower', held.dailyBudget, proposal.proposedDailyBudget, launch.currency);
      if (budgetIssue) {
        throw new DomainError('ADS_BUDGET_INVALID', 422, 'Ngân sách đề xuất không còn thấp hơn ngân sách hiện tại; hãy chạy đánh giá lại', {
          problem: budgetIssue,
        });
      }
      payload = { launchId: launch.id, dailyBudget: proposal.proposedDailyBudget };
      title = plainLine(
        `Uy đề xuất hạ ngân sách ${proposal.campaignName} xuống ${proposal.proposedDailyBudget} ${cur}/ngày`,
        300,
      );
    }

    // Prevent duplicate open proposal for the same launch + command.
    const existingOpen = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('command', '=', commandName)
      .where('status', '=', 'pending')
      .where(sql<boolean>`payload ->> 'launchId' = ${launch.id}`)
      .executeTakeFirst();

    if (existingOpen) {
      await persistProposalLink(ctx, adAccountId, snapshot, proposal.proposalKey, existingOpen.id, null);
      return zAdsOptimizationSubmitProposalResult.parse({
        proposalKey: proposal.proposalKey,
        actionKind: proposal.actionKind,
        approvalProposalId: existingOpen.id,
        draftId: null,
        status: 'already_pending',
      });
    }

    const approvers = await ownerAdminApprovers(ctx);
    const inserted = await ctx.trx
      .insertInto('ludy_kernel.proposal')
      .values({
        org_id: ctx.orgId,
        kind: proposalKind,
        command: commandName,
        title,
        payload: JSON.stringify(payload),
        request_input: JSON.stringify(payload),
        eligible_approvers: approvers,
        authors: JSON.stringify([{ type: 'user', id: ctx.actor.userId }]),
        tainted: true,
        legal_entity_id: launch.legal_entity_id,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await persistProposalLink(ctx, adAccountId, snapshot, proposal.proposalKey, inserted.id, null);
    ctx.audit({
      adAccountId,
      proposalKey: proposal.proposalKey,
      actionKind: proposal.actionKind,
      approvalProposalId: inserted.id,
      command: commandName,
    });
    await ctx.activity('kernel.proposal', inserted.id, 'proposal.created', 'Uy gửi đề xuất tối ưu quảng cáo');
    await ctx.emit('ads.optimization.proposal.created', { proposalId: inserted.id, kind: proposalKind });

    return zAdsOptimizationSubmitProposalResult.parse({
      proposalKey: proposal.proposalKey,
      actionKind: proposal.actionKind,
      approvalProposalId: inserted.id,
      draftId: null,
      status: 'pending',
    });
  },
});

export const optimizationCommands = [
  adsOptimizationGuardrailsSet,
  adsOptimizationRecordSnapshot,
  adsOptimizationSubmitProposal,
];
export const optimizationQueries = [adsOptimizationSource, adsOptimizationState];
