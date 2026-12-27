// SPDX-License-Identifier: AGPL-3.0-only
// Shared safety checks for Uy Autopilot (#13261, Refs #13209, Wave K4):
//   - Authoritative account-level spend aggregation from `ludy_ads.ad_spend_day` (`level = 'account'`,
//     taking per-day `GREATEST(account, campaign)` and reporting whether authoritative account rows
//     are complete so callers fail closed instead of assuming zero spend).
//   - Live loser-budget savings re-verification for lower-first paired rebalances (called both before
//     queuing Phase 2 winner `budget_raise` and at execution time in `ads.manage.begin` / `record`).
// All monetary math uses decimal.js exclusively (never JS Number for amounts).
import { Decimal } from 'decimal.js';
import { sql } from 'kysely';
import { addDays } from './domain.ts';
import { launchSelect, type Db } from './launch-run.ts';
import { heldValues, objectStatusOf } from './manage-rules.ts';
import { changesOf, objectsOf, type ChangeRecord, type ManagedObject } from './manage-state.ts';

export function daysInclusive(fromDay: string, toDay: string): number {
  const startMs = Date.parse(`${fromDay}T00:00:00Z`);
  const endMs = Date.parse(`${toDay}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return 0;
  return Math.floor((endMs - startMs) / 86_400_000) + 1;
}

// A launch is actively delivering only when its campaign, ad set, and at least one ad are active.
export function isLaunchDelivering(objs: readonly ManagedObject[], changes: readonly ChangeRecord[]): boolean {
  const campStatus = objectStatusOf('campaign', changes);
  const adSetStatus = objectStatusOf('ad_set', changes);
  if (campStatus.status !== 'active' || adSetStatus.status !== 'active') return false;
  const adObjs = objs.filter((o) => o.level === 'ad');
  return adObjs.some((a) => objectStatusOf(a.slot, changes).status === 'active');
}

// Conservative delivery check for a paired loser launch backing a winner budget_raise:
// unlike objectStatusOf (which treats an unclear pause/archive as still active so the owner can
// retry stopping spend), here any applied, queued, or unclear pause/archive removes future
// commitment on that slot until a newer applied resume confirms delivery restarted.
export function isLoserStillDelivering(objs: readonly ManagedObject[], changes: readonly ChangeRecord[]): boolean {
  const conservativeActive = (slot: ManagedObject['slot']): boolean => {
    const mine = changes
      .filter((c) => c.slot === slot && (c.kind === 'pause' || c.kind === 'resume' || c.kind === 'archive'))
      .sort((a, b) => a.seq - b.seq);
    let status: 'active' | 'paused' | 'archived' = 'active';
    for (const c of mine) {
      if (status === 'archived') break;
      if (c.state === 'applied') {
        status = c.kind === 'archive' ? 'archived' : c.kind === 'pause' ? 'paused' : 'active';
      } else if ((c.state === 'queued' || c.state === 'unclear') && (c.kind === 'pause' || c.kind === 'archive')) {
        status = c.kind === 'archive' ? 'archived' : 'paused';
      }
    }
    return status === 'active';
  };
  if (!conservativeActive('campaign') || !conservativeActive('ad_set')) return false;
  const adObjs = objs.filter((o) => o.level === 'ad');
  return adObjs.some((a) => conservativeActive(a.slot));
}

export interface AuthoritativeAccountSpend {
  // Rolling 7-day spend ([today - 6, today]) using per-day GREATEST(account_spend, campaign_spend).
  weeklySpend: Decimal;
  // Month-to-date spend ([YYYY-MM-01, today]) using per-day GREATEST(account_spend, campaign_spend).
  monthlySpend: Decimal;
  // True only when at least one authoritative level='account' row exists in the window AND
  // no day with level='campaign' rows is missing its matching level='account' row.
  hasAuthoritativeAccountRows: boolean;
  accountDayCount: number;
  campaignDaysMissingAccount: number;
}

// Reads authoritative account-level spend for the active weekly and monthly cap windows.
// Uses per-day GREATEST(account_spend, campaign_spend) so skipped/incomplete campaign rows
// never under-report true account spend, and exposes `hasAuthoritativeAccountRows` so callers
// fail closed when authoritative account-level rows are missing.
export async function loadAuthoritativeAccountSpend(
  ctx: Db,
  adAccountId: string,
  legalEntityId: string,
  today: string,
): Promise<AuthoritativeAccountSpend> {
  const weekStart = addDays(today, -6);
  const monthStart = `${today.slice(0, 7)}-01`;
  const minStart = monthStart < weekStart ? monthStart : weekStart;

  const { rows } = await sql<{
    effective_weekly_spend: string;
    effective_monthly_spend: string;
    account_day_count: number;
    campaign_days_missing_account: number;
  }>`
    SELECT
      COALESCE(SUM(CASE WHEN day >= ${weekStart}::date THEN GREATEST(account_spend, campaign_spend) ELSE 0 END), 0)::text AS effective_weekly_spend,
      COALESCE(SUM(CASE WHEN day >= ${monthStart}::date THEN GREATEST(account_spend, campaign_spend) ELSE 0 END), 0)::text AS effective_monthly_spend,
      COUNT(*) FILTER (WHERE has_account)::int AS account_day_count,
      COUNT(*) FILTER (WHERE has_campaign AND NOT has_account)::int AS campaign_days_missing_account
    FROM (
      SELECT
        day,
        BOOL_OR(level = 'account') AS has_account,
        BOOL_OR(level = 'campaign') AS has_campaign,
        COALESCE(SUM(CASE WHEN level = 'account' THEN spend ELSE 0 END), 0) AS account_spend,
        COALESCE(SUM(CASE WHEN level = 'campaign' THEN spend ELSE 0 END), 0) AS campaign_spend
      FROM ludy_ads.ad_spend_day
      WHERE org_id = ${ctx.orgId}::uuid
        AND ad_account_id = ${adAccountId}::uuid
        AND legal_entity_id = ${legalEntityId}::uuid
        AND day >= ${minStart}::date
        AND day <= ${today}::date
      GROUP BY day
    ) daily`.execute(ctx.trx);

  const row = rows[0];
  const accountDayCount = row?.account_day_count ?? 0;
  const campaignDaysMissingAccount = row?.campaign_days_missing_account ?? 0;
  return {
    weeklySpend: new Decimal(row?.effective_weekly_spend ?? '0'),
    monthlySpend: new Decimal(row?.effective_monthly_spend ?? '0'),
    hasAuthoritativeAccountRows: accountDayCount > 0 && campaignDaysMissingAccount === 0,
    accountDayCount,
    campaignDaysMissingAccount,
  };
}

export interface LoserSavingsInput {
  loserLedger: { dailyBudget: string; endOn: string };
  loserChanges: readonly ChangeRecord[];
  loserChangeSeq: number;
  loserFromBudget: string | null;
  loserToBudget: string | null;
  winnerEndOn: string;
  today: string;
}

export interface LoserSavingsResult {
  confirmedLowered: Decimal;
  livePreservedDailySavings: Decimal;
  loserDays: number;
  winnerDays: number;
  maxAllowedWinnerRaise: Decimal;
}

const ZERO = new Decimal(0);

// Pure calculation of how much Phase 1 loser budget reduction is STILL preserved right now.
// Protects against:
//   1. Owner or another change restoring/raising the loser budget (queued, unclear, or applied)
//      between Phase 1 and Phase 2 or before platform dispatch.
//   2. Double-counting savings if the loser was restored and later lowered again by a newer action.
//   3. Remaining-days commitment inflation (uses confirmed loser end date clamped by any queued shorten,
//      against the winner's held end date).
export function computeLivePreservedLoserSavings(input: LoserSavingsInput): LoserSavingsResult {
  if (input.loserFromBudget === null || input.loserToBudget === null) {
    return {
      confirmedLowered: ZERO,
      livePreservedDailySavings: ZERO,
      loserDays: 0,
      winnerDays: 0,
      maxAllowedWinnerRaise: ZERO,
    };
  }
  const loserFrom = new Decimal(input.loserFromBudget);
  const loserTo = new Decimal(input.loserToBudget);
  const confirmedLowered = Decimal.max(ZERO, loserFrom.minus(loserTo));
  if (confirmedLowered.lte(0)) {
    return {
      confirmedLowered: ZERO,
      livePreservedDailySavings: ZERO,
      loserDays: 0,
      winnerDays: 0,
      maxAllowedWinnerRaise: ZERO,
    };
  }

  const loserHeld = heldValues(input.loserLedger, input.loserChanges);
  const currentHeldDaily = new Decimal(loserHeld.dailyBudget);
  const savingsByCurrentHeld = Decimal.max(ZERO, loserFrom.minus(currentHeldDaily));

  // Track any budget_raise on the loser after loserChangeSeq that is queued, applied, or unclear
  // so a restore followed by a separate later lower cannot be double-counted by this action.
  let postLowerRestored = ZERO;
  let malformedRaise = false;
  for (const c of input.loserChanges) {
    if (
      c.seq > input.loserChangeSeq &&
      c.kind === 'budget_raise' &&
      (c.state === 'queued' || c.state === 'applied' || c.state === 'unclear')
    ) {
      if (c.fromBudget === null || c.toBudget === null) {
        malformedRaise = true;
        break;
      }
      const delta = new Decimal(c.toBudget).minus(c.fromBudget);
      if (delta.gt(0)) postLowerRestored = postLowerRestored.plus(delta);
    }
  }
  const savingsByRaiseHistory = malformedRaise
    ? ZERO
    : Decimal.max(ZERO, confirmedLowered.minus(postLowerRestored));
  const livePreservedDailySavings = Decimal.min(confirmedLowered, savingsByCurrentHeld, savingsByRaiseHistory);

  // Conservative loser remaining days: ignore unconfirmed extensions (use confirmedEndOn) and
  // immediately reflect any post-applied queued or unclear schedule_shorten that may shrink remaining days.
  const appliedEndSeq = input.loserChanges
    .filter((c) => (c.kind === 'schedule_shorten' || c.kind === 'schedule_extend') && c.state === 'applied')
    .reduce((max, c) => Math.max(max, c.seq), 0);
  let effectiveLoserEndOn = loserHeld.confirmedEndOn;
  for (const c of input.loserChanges) {
    if (
      c.kind === 'schedule_shorten' &&
      (c.state === 'queued' || c.state === 'unclear') &&
      c.seq > appliedEndSeq &&
      c.toEndOn !== null &&
      c.toEndOn < effectiveLoserEndOn
    ) {
      effectiveLoserEndOn = c.toEndOn;
    }
  }
  const loserDays = daysInclusive(input.today, effectiveLoserEndOn);
  const winnerDays = daysInclusive(input.today, input.winnerEndOn);

  if (livePreservedDailySavings.lte(0) || loserDays <= 0 || winnerDays <= 0) {
    return {
      confirmedLowered,
      livePreservedDailySavings: ZERO,
      loserDays,
      winnerDays,
      maxAllowedWinnerRaise: ZERO,
    };
  }

  const maxByRemainingDays = livePreservedDailySavings.mul(loserDays).div(winnerDays);
  const maxAllowedWinnerRaise = Decimal.min(livePreservedDailySavings, maxByRemainingDays);
  return {
    confirmedLowered,
    livePreservedDailySavings,
    loserDays,
    winnerDays,
    maxAllowedWinnerRaise,
  };
}

// Execution-time guard: re-verifies that the paired applied loser `budget_lower` for an autopilot
// rebalance still preserves both the daily raise and remaining-days commitment of the queued winner raise.
export async function verifyAutopilotRaiseBackedByLoser(
  ctx: Db,
  params: {
    autopilotActionId: string;
    winnerLaunchId: string;
    raiseDelta: Decimal;
    today: string;
  },
): Promise<boolean> {
  if (params.raiseDelta.lte(0)) return false;

  const loserChange = await ctx.trx
    .selectFrom('ludy_ads.ad_manage_change')
    .select([
      'launch_id',
      'seq',
      sql<string | null>`from_budget::text`.as('from_budget'),
      sql<string | null>`to_budget::text`.as('to_budget'),
    ])
    .where('org_id', '=', ctx.orgId)
    .where('autopilot_action_id', '=', params.autopilotActionId)
    .where('kind', '=', 'budget_lower')
    .where('state', '=', 'applied')
    .where('launch_id', '<>', params.winnerLaunchId)
    .orderBy('seq', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (!loserChange) return false;

  const [loserLaunch, winnerLaunch] = await Promise.all([
    launchSelect(ctx).where('id', '=', loserChange.launch_id).executeTakeFirst(),
    launchSelect(ctx).where('id', '=', params.winnerLaunchId).executeTakeFirst(),
  ]);
  if (!loserLaunch || loserLaunch.state !== 'live' || !winnerLaunch || winnerLaunch.state !== 'live') return false;

  const [loserObjects, loserChanges, winnerObjects, winnerChanges] = await Promise.all([
    objectsOf(ctx, loserLaunch.id),
    changesOf(ctx, loserLaunch.id),
    objectsOf(ctx, winnerLaunch.id),
    changesOf(ctx, winnerLaunch.id),
  ]);

  const loserSeq = Number(loserChange.seq);
  if (!isLaunchDelivering(loserObjects, loserChanges.filter((c) => c.seq < loserSeq))) return false;
  if (!isLoserStillDelivering(loserObjects, loserChanges)) return false;
  if (!isLaunchDelivering(winnerObjects, winnerChanges)) return false;

  const winnerHeld = heldValues({ dailyBudget: winnerLaunch.daily_budget, endOn: winnerLaunch.end_text }, winnerChanges);
  const savings = computeLivePreservedLoserSavings({
    loserLedger: { dailyBudget: loserLaunch.daily_budget, endOn: loserLaunch.end_text },
    loserChanges,
    loserChangeSeq: loserSeq,
    loserFromBudget: loserChange.from_budget,
    loserToBudget: loserChange.to_budget,
    winnerEndOn: winnerHeld.endOn,
    today: params.today,
  });

  if (savings.livePreservedDailySavings.lte(0) || savings.loserDays <= 0 || savings.winnerDays <= 0) return false;
  if (params.raiseDelta.gt(savings.livePreservedDailySavings)) return false;
  if (params.raiseDelta.mul(savings.winnerDays).gt(savings.livePreservedDailySavings.mul(savings.loserDays))) return false;
  return true;
}
