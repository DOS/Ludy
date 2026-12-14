// SPDX-License-Identifier: AGPL-3.0-only
// Social's side of the wake rules, wave 2 (#6818, epic #3857; ADR-0051 decision 13; contract in packages/kernel-contract/src/engage-wake.ts): one small R0 read, `social.wake.facts`, that the wake sweep runs as an AI
// coworker's grant (in its sealed context, a company grant's consenting owner or admin) and that answers only ids and instants:
//   - the posts a channel failed to publish in the last week (`social.post_failed`: the variant, its post and the instant it failed; the Social home's "needs attention" list holds the same variants, with their words);
//   - the queues that dipped low and told the team (`social.queue_low`: a queue with `low_days` set whose dip marker `low_alerted_at` the queue check of #1079 set, with the instant of the dip; a refilled queue clears
//     the marker, so a new dip is a new instant and a new window).
// A read gives at most ENGAGE_WAKE_ROWS_MAX rows of each list from `offset`. Never a post's text, a channel's name, an error message or a link: the answer goes through the contract's strict schema before it leaves.
// It writes nothing and calls no model.
import { ENGAGE_WAKE_LOOKBACK_DAYS, ENGAGE_WAKE_ROWS_MAX, zEngageWakeOffsetInput, zEngageWakeSocial, type EngageWakeSocial } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const DAY_MS = 86_400_000;

export const socialWakeFacts = defineQuery({
  name: 'social.wake.facts',
  input: zEngageWakeOffsetInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeSocial> => {
    // A company grant's alone: the wake is the org's, and the member screens already show people what failed.
    if (ctx.actor.type !== 'user' || ctx.actor.mcp === undefined || ctx.actor.mcp.kind === 'member') throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    // A query has no `ctx.now` (a command does): the clock is read here, as the CRM's wake read does.
    const since = new Date(Date.now() - ENGAGE_WAKE_LOOKBACK_DAYS * DAY_MS);
    // Not an archived post's (#1299): its failed channel waits for the restore, as in the attention list.
    // Reads `failed_at` (set on transition into `'failed'`, #6871) via `post_variant_failed_wake_idx` so unrelated
    // writes to a failed row never advance its wake day or re-trigger `social.post_failed`.
    const failed = await ctx.trx
      .selectFrom('ludy_social.post_variant as v')
      .innerJoin('ludy_social.post as p', (j) => j.onRef('p.org_id', '=', 'v.org_id').onRef('p.id', '=', 'v.post_id'))
      .select(['v.id as variant_id', 'v.post_id', 'v.failed_at'])
      .where('v.org_id', '=', ctx.orgId)
      .where('v.status', '=', 'failed')
      .where('v.failed_at', '>=', since)
      .where('p.archived_at', 'is', null)
      .orderBy('v.failed_at', 'desc')
      .orderBy('v.id', 'asc')
      .limit(ENGAGE_WAKE_ROWS_MAX)
      .offset(input.offset)
      .execute();
    const queues = await ctx.trx
      .selectFrom('ludy_social.queue')
      .select(['id', 'low_alerted_at'])
      .where('org_id', '=', ctx.orgId)
      .where('low_days', 'is not', null)
      .where('paused', '=', false)
      .where('low_alerted_at', '>=', since)
      .orderBy('low_alerted_at', 'desc')
      .orderBy('id', 'asc')
      .limit(ENGAGE_WAKE_ROWS_MAX)
      .offset(input.offset)
      .execute();
    return zEngageWakeSocial.parse({
      postsFailed: failed.flatMap((r) => (r.failed_at === null ? [] : [{ variantId: r.variant_id, postId: r.post_id, failedAt: new Date(r.failed_at).toISOString() }])),
      queuesLow: queues.flatMap((r) => (r.low_alerted_at === null ? [] : [{ queueId: r.id, alertedAt: new Date(r.low_alerted_at).toISOString() }])),
    });
  },
});

export const socialWakeQueries = [socialWakeFacts];
