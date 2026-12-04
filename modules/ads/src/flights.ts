// SPDX-License-Identifier: AGPL-3.0-only
// Ad flights for the Social calendar (ads W5, issue #6491, plan docs/plan/ads-write.md section 2): when the org advertises, shown beside when it posts. One read,
// ads.flights: no write, no model call, no platform call, and nothing is approved or launched from it (a launch is made and approved on the Campaigns screen, as
// before). It lists the campaign drafts a person or the AI coworker is building, the ones whose request waits for approval, and the launches still going or running,
// that overlap a range of days; a discarded draft and a cancelled, failed or stopped launch are no flight. An approved draft is shown by its launch (dates and budget as
// launched, since a launch is what holds the money).
//
// What leaves: the campaign's name, objective, dates, daily budget as a decimal string in the account's own currency (never converted, never a number), who drafted it
// (a person or the AI coworker) and the Social post it was made from. Never the ad text, the targeting, the page, a token or a platform id. Owners, admins and members
// read it, as they read the drafts; a member limited to some legal entities sees those entities' accounts only, by the row policy of the tables.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { ADS_CAMPAIGN_LAUNCH_COMMAND, zAdsFlightsInput, type AdsFlightState, type AdsFlightView } from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';

const READERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

// The most flights one read lists: a month holds a handful for a small business, and a read must never be unbounded.
export const FLIGHTS_MAX = 200;
// The launch states that are a flight: going or running. Anything else has ended or never started.
const LAUNCH_FLIGHT_STATES = ['queued', 'launching', 'live', 'needs_attention'] as const satisfies readonly AdsFlightState[];

type Db = Pick<QueryContext, 'trx' | 'orgId'>;

export async function flightsIn(ctx: Db, from: string, to: string): Promise<AdsFlightView[]> {
  // Drafts not yet approved: building (draft) or waiting for approval (a request in the Inbox freezes the draft and points to it).
  const drafts = await ctx.trx
    .selectFrom('ludy_ads.ad_campaign_draft as d')
    .innerJoin('ludy_ads.ad_account as a', (j) => j.onRef('a.org_id', '=', 'd.org_id').onRef('a.id', '=', 'd.ad_account_id'))
    .select([
      'd.id',
      'd.name',
      'd.objective',
      'd.origin',
      'd.source_post_id',
      'a.currency',
      sql<string | null>`d.daily_budget::text`.as('daily_budget'),
      sql<string>`d.start_on::text`.as('start_on'),
      sql<string>`d.end_on::text`.as('end_on'),
    ])
    .where('d.org_id', '=', ctx.orgId)
    .where('d.status', '=', 'draft')
    .where('d.start_on', 'is not', null)
    .where('d.end_on', 'is not', null)
    .where(sql<boolean>`d.end_on >= d.start_on`)
    .where(sql<boolean>`d.start_on <= ${to}::date AND d.end_on >= ${from}::date`)
    .orderBy('d.start_on')
    .orderBy('d.id')
    .limit(FLIGHTS_MAX)
    .execute();
  // Which of those drafts has its request for approval waiting in the Inbox (the request freezes the draft; the draft row does not point to it, the request's payload names the draft).
  const waiting = new Set<string>();
  if (drafts.length > 0) {
    const pending = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(sql<string>`payload->>'draftId'`.as('draft_id'))
      .where('org_id', '=', ctx.orgId)
      .where('command', '=', ADS_CAMPAIGN_LAUNCH_COMMAND)
      .where('status', '=', 'pending')
      .where(sql<boolean>`payload->>'draftId' = ANY (${drafts.map((r) => r.id)}::text[])`)
      .execute();
    for (const r of pending) waiting.add(r.draft_id);
  }
  // Launches going or running, with the draft they came from (its name, objective, origin and post; the launch holds the dates and the money).
  const launches = await ctx.trx
    .selectFrom('ludy_ads.ad_launch as l')
    .innerJoin('ludy_ads.ad_campaign_draft as d', (j) => j.onRef('d.org_id', '=', 'l.org_id').onRef('d.id', '=', 'l.draft_id'))
    .select([
      'l.id',
      'l.draft_id',
      'l.state',
      'l.currency',
      'd.name',
      'd.objective',
      'd.origin',
      'd.source_post_id',
      sql<string>`l.daily_budget::text`.as('daily_budget'),
      sql<string>`l.start_on::text`.as('start_on'),
      sql<string>`l.end_on::text`.as('end_on'),
    ])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.state', 'in', [...LAUNCH_FLIGHT_STATES])
    .where(sql<boolean>`l.start_on <= ${to}::date AND l.end_on >= ${from}::date`)
    .orderBy('l.start_on')
    .orderBy('l.id')
    .limit(FLIGHTS_MAX)
    .execute();
  const out: AdsFlightView[] = [
    ...drafts.map(
      (r): AdsFlightView => ({
        draftId: r.id,
        launchId: null,
        state: waiting.has(r.id) ? 'waiting' : 'draft',
        name: r.name,
        objective: r.objective as AdsFlightView['objective'],
        startOn: r.start_on,
        endOn: r.end_on,
        dailyBudget: r.daily_budget,
        currency: r.currency,
        origin: r.origin as AdsFlightView['origin'],
        sourcePostId: r.source_post_id,
      }),
    ),
    ...launches.map(
      (r): AdsFlightView => ({
        draftId: r.draft_id,
        launchId: r.id,
        state: r.state as AdsFlightState,
        name: r.name,
        objective: r.objective as AdsFlightView['objective'],
        startOn: r.start_on,
        endOn: r.end_on,
        dailyBudget: r.daily_budget,
        currency: r.currency,
        origin: r.origin as AdsFlightView['origin'],
        sourcePostId: r.source_post_id,
      }),
    ),
  ];
  // By first day, then id, the same list for the same rows; cut to the limit after the two reads are merged.
  out.sort((a, b) => (a.startOn < b.startOn ? -1 : a.startOn > b.startOn ? 1 : a.draftId < b.draftId ? -1 : a.draftId > b.draftId ? 1 : 0));
  return out.slice(0, FLIGHTS_MAX);
}

export const adsFlights = defineQuery({
  name: 'ads.flights',
  input: zAdsFlightsInput,
  access: READERS,
  handler: async (ctx: QueryContext, input): Promise<AdsFlightView[]> => flightsIn(ctx, input.from, input.to),
});

export const flightQueries = [adsFlights];
