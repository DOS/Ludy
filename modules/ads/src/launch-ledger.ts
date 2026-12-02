// SPDX-License-Identifier: AGPL-3.0-only
// The launch ledger of running ads (W2-2, issue #2296, plan docs/plan/ads-write.md sections 3.3 and 9, ADR-0043 point 2): the row an approved plan leaves behind
// and the commitment it holds against the spend caps. Nothing here calls a platform and nothing launches: a ledger row is queued by the execution of an approved
// ads.campaign.launch proposal, and holds its plan's amount against the caps until a person cancels it or a stop command releases it. W2-3's writer runs a queued
// launch; W2-4 stops what is launched.
//
// The caps are checked under the org's lock (lockedSetting), by the commands that take it, against the plan AND every launch that still commits (launch-caps.ts is
// the arithmetic, in decimal): at the request for approval as an early warning, and at the approval as the authoritative check, in the transaction that writes the
// commitment, so two launches approved together serialise and the second sees the first. The database holds the ledger itself (ludy_ads.launch_guard): a row exists
// only for an approved plan, its commitment only shortens, and a state moves only along its graph.
import { sql } from 'kysely';
import { DomainError, type CommandContext } from '@ludy/kernel-runtime';
import type { AdsLaunchObjectView, AdsLaunchView } from '@ludy/kernel-contract';
import { addDays } from './domain.ts';
import { committedProblems, type Commitment, type CommittedCap, type CommittedPlan } from './launch-caps.ts';

type Db = Pick<CommandContext, 'trx' | 'orgId'>;

export const LAUNCH_STATES = ['queued', 'launching', 'live', 'needs_attention', 'stopped', 'failed', 'cancelled'] as const;
export type LaunchState = (typeof LAUNCH_STATES)[number];

const launchMissing = () => new DomainError('ADS_LAUNCH_NOT_FOUND', 404, 'Không tìm thấy lần chạy quảng cáo này');

// The first and the last day of the months a plan's flight touches: the commitments are read for that window, whatever the caller's legal entity scope.
export function monthsWindow(startOn: string, endOn: string): { from: string; to: string } {
  const [y, m] = endOn.split('-').map(Number) as [number, number];
  return { from: `${startOn.slice(0, 7)}-01`, to: addDays(`${new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10)}`, -1) };
}

// Every launch of the org that still commits some of its budget in the window, in the currency (ludy_ads.launch_commitments: owners, admins and the system,
// across the org's entities, since an org cap counts every account).
// `exceptLaunchId` leaves one launch out (W4, #3835): the begin step and the approval of a raise, an extension or a resume judge the launch against the OTHERS, with its own
// new values, so its own commitment (which already holds the change, as a queued change is held) is never counted twice.
export async function committedLaunches(ctx: Db, currency: string, startOn: string, endOn: string, exceptLaunchId: string | null = null): Promise<Commitment[]> {
  const { from, to } = monthsWindow(startOn, endOn);
  const { rows } = await sql<{ ad_account_id: string; currency: string; daily_budget: string; start_on: string; commit_until: string }>`
    SELECT ad_account_id, currency, daily_budget, start_on::text AS start_on, commit_until::text AS commit_until
    FROM ludy_ads.launch_commitments_except(${currency}, ${from}::date, ${to}::date, ${exceptLaunchId}::uuid)`.execute(ctx.trx);
  return rows.map((r) => ({ adAccountId: r.ad_account_id, currency: r.currency, dailyBudget: r.daily_budget, startOn: r.start_on, endOn: r.commit_until }));
}

// One launch's own commitment, as segments (W4, #3835): what it holds against the caps by budget, the last segment running to its end. The change of a running ad replaces that last
// segment with the values it is judged at and keeps the earlier ones.
export async function ownCommitments(ctx: Db, launchId: string, currency: string, startOn: string, endOn: string): Promise<Commitment[]> {
  const { from, to } = monthsWindow(startOn, endOn);
  const { rows } = await sql<{ ad_account_id: string; currency: string; daily_budget: string; start_on: string; commit_until: string }>`
    SELECT ad_account_id, currency, daily_budget, start_on::text AS start_on, commit_until::text AS commit_until
    FROM ludy_ads.launch_commitments_of(${currency}, ${from}::date, ${to}::date, ${launchId}::uuid)
    ORDER BY start_on`.execute(ctx.trx);
  return rows.map((r) => ({ adAccountId: r.ad_account_id, currency: r.currency, dailyBudget: r.daily_budget, startOn: r.start_on, endOn: r.commit_until }));
}

// What a plan would pass, in words the card can show: the cap, what is committed, what the plan adds, the first day or the month.
const where = (p: ReturnType<typeof committedProblems>[number]) => (p.day ? `ngày ${p.day}` : `tháng ${p.month}`);
const scopeWords = { org: 'của tổ chức', account: 'của tài khoản' } as const;
const periodWords = { daily: 'theo ngày', monthly: 'theo tháng' } as const;

// Refuses a plan that, with the launches already committed, would pass a cap in force (ADS_SPEND_CAP, with the numbers). The caller holds the org's lock and
// passes the caps in force for the plan's account (the account's and the org's, the newest row of each).
export async function refuseOverCaps(ctx: Db, plan: CommittedPlan, caps: readonly CommittedCap[]): Promise<void> {
  const others = await committedLaunches(ctx, plan.currency, plan.startOn, plan.endOn);
  const problems = committedProblems(plan, others, caps);
  if (problems.length === 0) return;
  const first = problems[0] as (typeof problems)[number];
  throw new DomainError(
    'ADS_SPEND_CAP',
    409,
    `Kế hoạch này cùng với các chiến dịch đã được duyệt sẽ vượt hạn mức ${periodWords[first.period]} ${scopeWords[first.scope]} (${where(first)}): hạn mức ${first.cap}, đã giữ chỗ ${first.committed}, kế hoạch thêm ${first.plan} ${plan.currency}`,
    { problems },
  );
}

export interface QueuedLaunch {
  draftId: string;
  adAccountId: string;
  legalEntityId: string;
  proposalId: string;
  planHash: string;
  currency: string;
  dailyBudget: string;
  startOn: string;
  endOn: string;
  amount: string;
  approverId: string;
}

// Writes the ledger row of an approved plan. The database accepts it only inside the execution of that plan's approved proposal, for the approved draft, while the
// switches are on (ludy_ads.launch_guard), and stamps the proposal, the commitment window and who and when.
export async function queueLaunch(ctx: Db, launch: QueuedLaunch): Promise<{ id: string; tag: string }> {
  const row = await ctx.trx
    .insertInto('ludy_ads.ad_launch')
    .values({
      org_id: ctx.orgId,
      ad_account_id: launch.adAccountId,
      legal_entity_id: launch.legalEntityId,
      draft_id: launch.draftId,
      proposal_id: launch.proposalId,
      plan_hash: launch.planHash,
      currency: launch.currency,
      daily_budget: launch.dailyBudget,
      start_on: launch.startOn,
      end_on: launch.endOn,
      amount: launch.amount,
      created_by: launch.approverId,
    })
    .returning(['id', 'tag'])
    .executeTakeFirstOrThrow();
  return { id: row.id, tag: row.tag as string };
}

// Cancels the launches that have not started (queued), of the org or of one account: they commit nothing any more. A launch the writer has started is the
// stop's (W2-4), not this. Returns how many. The guard lets an owner, an admin or the system do it.
export async function cancelQueuedLaunches(ctx: Db, reason: 'cancelled' | 'switch_off' | 'account_off' | 'launches_blocked', adAccountId?: string, launchId?: string): Promise<number> {
  let query = ctx.trx
    .updateTable('ludy_ads.ad_launch')
    .set({ state: 'cancelled', stop_reason: reason })
    .where('org_id', '=', ctx.orgId)
    .where('state', '=', 'queued');
  if (adAccountId) query = query.where('ad_account_id', '=', adAccountId);
  if (launchId) query = query.where('id', '=', launchId);
  const rows = await query.returning('id').execute();
  return rows.length;
}

// The states of a launch that has started: the writer may have made objects at the platform (and, from W2-4b, activated them). Stopping one is the stop's (W2-4a).
export const STARTED_STATES = ['launching', 'needs_attention', 'live'] as const;

export interface StoppedLaunch {
  id: string;
  adAccountId: string;
}

// Stops the launches that have started, of the org, of one account or one launch, in the actor's own context (an owner's or an admin's, or the system's): each moves to
// `stopped` and keeps its commitment against the caps to at least the earlier of what it was and today in the account's own time zone, never cleared (the database's
// guard holds the rule whoever stops it, ludy_ads.launch_guard: a person's stop must not release spend that ran or is in flight, and ludy_ads.launch_today is the one
// definition of today, tomorrow in UTC when no zone is known). A flight that has not begun keeps its first day (the ledger holds a commitment inside the flight, never
// before its first day), which is never less than the guard allows. The objects at the platform are paused afterwards, by the pause job, from the event the caller writes
// for each launch returned (`ads.pause.queued`, ids only): never inside this transaction, so a platform that is down cannot stop a stop. A launch that has not started
// is cancelled instead (cancelQueuedLaunches).
export async function stopStartedLaunches(
  ctx: Db,
  reason: 'stopped' | 'switch_off' | 'account_off' | 'launches_blocked' | 'disconnected' | 'connection_closed' | 'plan_changed' | 'flight_over' | 'cap_lowered' | 'zone_unknown' | 'reconcile_unclear' | 'activation_unconfirmed',
  filter: { adAccountId?: string; launchId?: string } = {},
): Promise<StoppedLaunch[]> {
  const account = filter.adAccountId ?? null;
  const launch = filter.launchId ?? null;
  const { rows } = await sql<{ id: string; ad_account_id: string }>`
    UPDATE ludy_ads.ad_launch l
    SET state = 'stopped', stop_reason = ${reason},
        commit_until = GREATEST(l.start_on, LEAST(l.commit_until, ludy_ads.launch_today((SELECT a.time_zone FROM ludy_ads.ad_account a WHERE a.org_id = l.org_id AND a.id = l.ad_account_id))))
    WHERE l.org_id = ${ctx.orgId}::uuid AND l.state IN ('launching', 'needs_attention', 'live')
      AND (${account}::uuid IS NULL OR l.ad_account_id = ${account}::uuid) AND (${launch}::uuid IS NULL OR l.id = ${launch}::uuid)
    RETURNING l.id, l.ad_account_id`.execute(ctx.trx);
  return rows.map((r) => ({ id: r.id, adAccountId: r.ad_account_id }));
}

// Stops one started launch for the launch job and the activation job (W2-4b), with the rule of any stop (the commitment kept to at least today, never cleared). The caller writes
// the event of the pause at its own call, as a literal, after it commits.
export const stopRunningLaunch = (ctx: Db, reason: Parameters<typeof stopStartedLaunches>[1], launchId: string): Promise<StoppedLaunch[]> => stopStartedLaunches(ctx, reason, { launchId });

// Whether an account has a launch that is not wound down: one that has started and is still going (launching, needs attention, live), or one that was stopped and whose
// objects are not yet paused at the platform (and Ludy has not given up on). Its history may not be deleted until it is.
export async function hasOpenLaunch(ctx: Db, adAccountId: string): Promise<boolean> {
  const { rows } = await sql<{ open: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM ludy_ads.ad_launch l
      WHERE l.org_id = ${ctx.orgId}::uuid AND l.ad_account_id = ${adAccountId}::uuid
        AND (l.state IN ('launching', 'needs_attention', 'live') OR (l.state = 'stopped' AND l.started_at IS NOT NULL AND l.wound_down_at IS NULL AND l.wind_down_code IS NULL))
    ) AS open`.execute(ctx.trx);
  return rows[0]?.open === true;
}

// Whether an account has a launch that still holds a spend commitment on today or a future day (in the account's own zone):
// removing the account row cascades to ad_launch and would otherwise drop that commitment from launch_commitments.
export async function hasStandingCommitment(ctx: Db, adAccountId: string): Promise<boolean> {
  const { rows } = await sql<{ committed: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM ludy_ads.ad_launch l
      JOIN ludy_ads.ad_account a ON a.org_id = l.org_id AND a.id = l.ad_account_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.ad_account_id = ${adAccountId}::uuid
        AND l.commit_until IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM ludy_ads.ad_manage_change x
          WHERE x.org_id = l.org_id AND x.launch_id = l.id AND x.kind = 'archive' AND x.state = 'applied' AND x.slot IN ('campaign', 'ad_set')
            AND x.settled_on < ludy_ads.launch_today(a.time_zone)
        )
        AND (
          CASE
            WHEN l.state = 'stopped' AND l.started_at IS NOT NULL AND l.wound_down_at IS NULL THEN GREATEST(
              l.commit_until,
              l.end_on,
              COALESCE((SELECT pg_catalog.max(c.to_end_on) FROM ludy_ads.ad_manage_change c WHERE c.org_id = l.org_id AND c.launch_id = l.id AND c.kind = 'schedule_extend' AND c.state IN ('queued', 'applied', 'unclear')), l.end_on)
            )
            WHEN l.state = 'stopped' AND l.started_at IS NOT NULL AND l.wound_down_at IS NOT NULL THEN GREATEST(
              l.commit_until,
              LEAST(
                GREATEST(
                  l.end_on,
                  COALESCE((SELECT pg_catalog.max(c.to_end_on) FROM ludy_ads.ad_manage_change c WHERE c.org_id = l.org_id AND c.launch_id = l.id AND c.kind = 'schedule_extend' AND c.state IN ('queued', 'applied', 'unclear')), l.end_on)
                ),
                ludy_ads.launch_day_at(a.time_zone, l.wound_down_at)
              )
            )
            WHEN l.state IN ('stopped', 'failed', 'cancelled') THEN l.commit_until
            ELSE GREATEST(
              l.commit_until,
              l.end_on,
              COALESCE((SELECT pg_catalog.max(c.to_end_on) FROM ludy_ads.ad_manage_change c WHERE c.org_id = l.org_id AND c.launch_id = l.id AND c.kind = 'schedule_extend' AND c.state IN ('queued', 'applied', 'unclear')), l.end_on)
            )
          END
        ) >= ludy_ads.launch_today(a.time_zone)
    ) AS committed`.execute(ctx.trx);
  return rows[0]?.committed === true;
}

// What an account's deletion would leave unpaused at the platform: the launches that are not confirmed wound down (open, or
// stopped and given up on, since their objects may still be unpaused at the platform) and, bounded, the platform ids of
// what they made, so the audit row of a deletion or erasure lets the person pause those by hand at the platform.
export async function openLaunchObjects(ctx: Db, adAccountId: string): Promise<{ launches: number; objects: Array<{ level: string; id: string }> }> {
  const { rows } = await sql<{ launches: number; level: string | null; external_id: string | null }>`
    WITH open AS (
      SELECT l.id FROM ludy_ads.ad_launch l
      WHERE l.org_id = ${ctx.orgId}::uuid AND l.ad_account_id = ${adAccountId}::uuid
        AND (l.state IN ('launching', 'needs_attention', 'live') OR (l.state = 'stopped' AND l.started_at IS NOT NULL AND l.wound_down_at IS NULL))
    )
    SELECT (SELECT count(*)::int FROM open) AS launches, o.level, o.external_id
    FROM (SELECT 1) one
    LEFT JOIN LATERAL (
      SELECT o.level, o.external_id FROM ludy_ads.ad_object o
      WHERE o.org_id = ${ctx.orgId}::uuid AND o.launch_id IN (SELECT id FROM open) AND o.level IN ('campaign', 'ad_set', 'ad')
      ORDER BY o.level, o.external_id LIMIT 30
    ) o ON true`.execute(ctx.trx);
  return { launches: rows[0]?.launches ?? 0, objects: rows.filter((r) => r.level !== null && r.external_id !== null).map((r) => ({ level: r.level as string, id: r.external_id as string })) };
}

// The launch of a draft, if one was queued (the builder shows it on an approved draft).
const launchSelect = (db: Db['trx']) =>
  db.selectFrom('ludy_ads.ad_launch as l').select([
    'l.id',
    'l.draft_id',
    'l.ad_account_id',
    'l.state',
    'l.step',
    'l.attempt',
    'l.currency',
    'l.tag',
    'l.stop_reason',
    'l.retry_requested_at',
    'l.created_at',
    'l.finished_at',
    'l.wound_down_at',
    'l.wind_down_code',
    sql<string>`l.daily_budget::text`.as('daily_budget'),
    sql<string>`l.amount::text`.as('amount'),
    sql<string>`l.start_on::text`.as('start_on'),
    sql<string>`l.end_on::text`.as('end_on'),
    sql<string | null>`l.commit_until::text`.as('commit_until'),
  ]);
export interface LaunchRow {
  id: string;
  draft_id: string;
  ad_account_id: string;
  state: string;
  step: string | null;
  attempt: number;
  currency: string;
  tag: string | null;
  stop_reason: string | null;
  retry_requested_at: Date | null;
  created_at: Date;
  finished_at: Date | null;
  wound_down_at: Date | null;
  wind_down_code: string | null;
  daily_budget: string;
  amount: string;
  start_on: string;
  end_on: string;
  commit_until: string | null;
}

// When Ludy last asked the platform about a launch's objects, and whether that read worked (#3419).
export type StatesRead = { at: string; ok: boolean };
// A state read's key in the kernel's ledger starts with the launch it read (`ads.state:<launch>:<time>`, written by `ads.object.sync_state`).
export const stateReadKeyPrefix = (launchId: string): string => `ads.state:${launchId}:`;

export function launchView(row: LaunchRow, objects: AdsLaunchObjectView[] = [], provider = '', read: StatesRead | null = null): AdsLaunchView {
  return {
    id: row.id,
    draftId: row.draft_id,
    adAccountId: row.ad_account_id,
    state: row.state as LaunchState,
    step: row.step,
    attempt: row.attempt,
    currency: row.currency,
    tag: row.tag as string,
    dailyBudget: row.daily_budget,
    amount: row.amount,
    startOn: row.start_on,
    endOn: row.end_on,
    commitUntil: row.commit_until,
    stopReason: row.stop_reason,
    retryRequested: row.retry_requested_at !== null,
    createdAt: row.created_at.toISOString(),
    finishedAt: row.finished_at ? row.finished_at.toISOString() : null,
    // What became of the objects of a stopped launch at the platform: being paused, paused (or there was nothing to pause), or Ludy gave up and the person is to pause
    // them by hand there. null for a launch that is not stopped.
    windDown: row.state === 'stopped' ? { state: row.wound_down_at ? 'done' : row.wind_down_code ? 'gave_up' : 'pending', code: row.wind_down_code } : null,
    objects,
    provider,
    statesReadAt: read ? read.at : null,
    statesReadOk: read ? read.ok : null,
  };
}

export async function launchesOfDrafts(ctx: Db, draftIds: readonly string[]): Promise<Map<string, AdsLaunchView>> {
  const out = new Map<string, AdsLaunchView>();
  if (draftIds.length === 0) return out;
  const rows = await launchSelect(ctx.trx).where('l.org_id', '=', ctx.orgId).where('l.draft_id', 'in', [...draftIds]).execute();
  if (rows.length === 0) return out;
  const objectsByLaunch = new Map<string, AdsLaunchObjectView[]>();
  const objectRows = await ctx.trx
    .selectFrom('ludy_ads.ad_object')
    .select(['launch_id', 'slot', 'level', 'external_id', 'name', 'effective_status', 'review_reason'])
    .where('org_id', '=', ctx.orgId)
    .where('launch_id', 'in', rows.map((r) => r.id))
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();
  for (const o of objectRows) {
    const list = objectsByLaunch.get(o.launch_id) ?? [];
    list.push({
      slot: o.slot,
      level: o.level as AdsLaunchObjectView['level'],
      externalId: o.external_id,
      name: o.name,
      effectiveStatus: o.effective_status,
      reviewReason: o.review_reason,
    });
    objectsByLaunch.set(o.launch_id, list);
  }
  // The provider of each launch's ad account, and the newest settled state read of each launch in the kernel's ledger (a `started` row is a read not yet settled and says nothing). Both
  // come from this org's own rows under RLS; a read's key names its launch (`ads.state:<launch>:<time>`), so no other launch's row can match.
  const accounts = await ctx.trx.selectFrom('ludy_ads.ad_account').select(['id', 'provider']).where('org_id', '=', ctx.orgId).where('id', 'in', [...new Set(rows.map((r) => r.ad_account_id))]).execute();
  const providerOf = new Map(accounts.map((a) => [a.id, a.provider]));
  // One row per launch, reduced in SQL (the ledger gets a row per read and has no prune yet): the newest settled one. The key holds the launch id after `ads.state:` (10 characters).
  const launchOfKey = sql<string>`substring(key from 11 for 36)`;
  const reads = await ctx.trx
    .selectFrom('ludy_kernel.external_call')
    .select([launchOfKey.as('launch_id'), 'state', 'finished_at'])
    .distinctOn(launchOfKey)
    .where('org_id', '=', ctx.orgId)
    .where('module', '=', 'ads')
    .where('step', '=', 'state_read')
    .where('state', 'in', ['succeeded', 'failed'])
    .where(sql<boolean>`key like any (${rows.map((r) => `${stateReadKeyPrefix(r.id)}%`)}::text[])`)
    .orderBy(launchOfKey)
    .orderBy('finished_at', 'desc')
    .execute();
  const readOf = new Map<string, StatesRead>();
  for (const r of reads) if (r.finished_at) readOf.set(r.launch_id, { at: r.finished_at.toISOString(), ok: r.state === 'succeeded' });
  for (const row of rows) out.set(row.draft_id, launchView(row, objectsByLaunch.get(row.id) ?? [], providerOf.get(row.ad_account_id) ?? '', readOf.get(row.id) ?? null));
  return out;
}

// One launch, locked for the command that moves it.
export async function lockedLaunch(ctx: Db, launchId: string) {
  const row = await launchSelect(ctx.trx).where('l.org_id', '=', ctx.orgId).where('l.id', '=', launchId).forUpdate().executeTakeFirst();
  if (!row) throw launchMissing();
  return row;
}
