// SPDX-License-Identifier: AGPL-3.0-only
// What needs the member in Social today, for Home's "Hôm nay cần bạn" (#2387, shape agreed on #2383). One read, social.today: no write, no model
// call, and only what the caller could open on the Social screens, since it asks the same helpers the screens do: the channel scope of a member
// limited to some channels (#1081), the filter of the Attention list (post-filter.ts, so that count equals the list it opens) and the review
// inbox's own rule for who may decide a post now (review-inbox.ts: the posts waiting for this person, which leaves out the ones they already
// approved in the round and their own on a four-eyes channel, so it can be fewer than the posts in review the Review tab lists).
//
// Who sees what. Owners and admins decide and fix, so they get everything: the posts waiting for their approval (a proposal), the channels whose
// sign-in expired or broke (a warning, as the multi-client home counts them, #1261), the posts that failed or are paused on a channel (a block)
// and the posts scheduled in the next 24 hours, or up to 7 days ago, that still wait for approval (a deadline per post; an overdue one says so). A member gets the last two on the channels
// they may use (a failed post and a post still in review are theirs to chase), never a decision and never a channel to reconnect (they cannot).
// A viewer can act on nothing and gets nothing. Three weeks before Tết, 8/3, 20/10 and Black Friday an owner, admin or member with a channel also gets one line to set up the occasion's campaign pack (#8177) until a post carries its label.
//
// Titles are message keys with params (catalogs in apps/app: today.items.social.*), never rendered text; no post text leaves the read but the
// short title a post may carry, which the org's own members typed. A href is a path inside the org (Home puts the org in front).
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import type { TodayItem } from '@ludy/kernel-contract';
import { vietnamDayOf } from '@ludy/kernel-contract';
import { defineQuery } from '@ludy/kernel-runtime';
import { ATTENTION_CHANNEL_STATUSES, socialChannelProvider } from './attention-inbox.ts';
import { channelScope, connectionInScope } from './channel-access.ts';
import { PROVIDERS } from './domain/channels.ts';
import { PACK_LEAD_DAYS, addDays, daysBetween, packLabelName, packOccasionsBetween } from './domain/occasions.ts';
import { readOffOccasions } from './occasions.ts';
import { SOCIAL_FIGURE_MAX } from './client-overview.ts';
import { postFilterQuery } from './post-filter.ts';
import { reviewWaiting } from './review-inbox.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

const DAY = 24 * 60 * 60 * 1000;
// How long a post whose time has passed while it still waits for approval stays on Home: the owner decided 7 days (#2387).
export const TODAY_SOCIAL_OVERDUE_DAYS = 7;
// The most posts listed one by one for the next 24 hours, the soonest first; the rest are one item with their count.
export const TODAY_SOCIAL_DUE = 20;
const TITLE_MAX = 80;

// A post's title as one short line: whitespace flattened, and no control or invisible character (a right-to-left override in a title could
// reorder the sentence it sits in).
const shortTitle = (title: string | null): string | null => {
  const flat = (title ?? '').replace(/\s+/g, ' ').replace(/\p{C}/gu, '').trim();
  if (flat === '') return null;
  const chars = [...flat];
  return chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX - 1).join('')}…` : flat;
};

export const socialToday = defineQuery({
  name: 'social.today',
  // `now` is for the tests that fix the clock: Home never passes it.
  input: z.object({ now: z.iso.datetime().optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<TodayItem[]> => {
    if (ctx.actor.type !== 'user' || ctx.role === null || ctx.role === 'viewer') return [];
    const manager = ctx.role === 'owner' || ctx.role === 'admin';
    const from = input.now ? new Date(input.now) : new Date();
    const to = new Date(from.getTime() + DAY);
    const since = new Date(from.getTime() - TODAY_SOCIAL_OVERDUE_DAYS * DAY);
    const scope = await channelScope(ctx);
    const items: TodayItem[] = [];

    // The posts waiting for this person's approval: the review inbox's own answer (nothing for a member).
    const review = await reviewWaiting(ctx);
    if (review.total > 0) {
      const only = review.total === 1 ? review.items[0] : undefined;
      items.push({
        kind: 'proposal',
        app: 'social',
        id: 'review',
        title: { key: 'social.review', params: { count: review.total } },
        count: review.total,
        href: only ? `/social/${only.postId}` : '/social?tab=review',
      });
    }

    // Channels whose sign-in expired or broke: an owner or admin reconnects them, so only they are told.
    if (manager) {
      const channels = await ctx.trx
        .selectFrom('ludy_kernel.channel_connection')
        .select(sql<string>`count(*)`.as('n'))
        .where('org_id', '=', ctx.orgId)
        .where('status', 'in', [...ATTENTION_CHANNEL_STATUSES])
        // Social and messaging channels only: ads, bank feeds, e-invoice, accounting and GitHub connections belong to other modules.
        .where(socialChannelProvider)
        .executeTakeFirstOrThrow();
      const n = Number(channels.n);
      if (n > 0) items.push({ kind: 'flag', app: 'social', id: 'channels', title: { key: 'social.channels', params: { count: n } }, count: n, severity: 'warn', href: '/social/channels' });
    }

    // Posts that failed or are paused on a channel the caller may use: the Attention list, with the same filter.
    const attention = await ctx.trx
      .selectFrom(postFilterQuery(ctx, scope, { stage: 'attention' }).limit(SOCIAL_FIGURE_MAX).as('x'))
      .select(sql<string>`count(*)`.as('n'))
      .executeTakeFirstOrThrow();
    const failed = Number(attention.n);
    if (failed > 0) items.push({ kind: 'flag', app: 'social', id: 'attention', title: { key: 'social.attention', params: { count: failed } }, count: failed, severity: 'block', href: '/social?tab=attention' });

    // Posts meant to go out in the next 24 hours, or up to 7 days ago, that are still waiting for approval, one item per post: the earliest time of the post's variants in
    // review within the window, by the calendar's own time of a variant (queue slot, else its own time, else the post's). At most SOCIAL_FIGURE_MAX
    // posts are looked at, so "N more" is exact below that.
    const at = sql<Date>`coalesce(v.queue_slot_at, v.scheduled_at, p.scheduled_at)`;
    const rows = await ctx.trx
      .selectFrom('ludy_social.post_variant as v')
      .innerJoin('ludy_social.post as p', (j) => j.onRef('p.org_id', '=', 'v.org_id').onRef('p.id', '=', 'v.post_id'))
      .select(['p.id as post_id', 'p.title', sql<Date>`min(${at})`.as('at')])
      .where('v.org_id', '=', ctx.orgId)
      .where('v.status', '=', 'in_review')
      .where('p.archived_at', 'is', null)
      .where(connectionInScope(scope, 'v.channel_connection_id'))
      .where(sql<boolean>`${at} >= ${since.toISOString()}::timestamptz AND ${at} < ${to.toISOString()}::timestamptz`)
      .groupBy(['p.id', 'p.title'])
      .orderBy(sql`min(${at})`)
      .orderBy('p.id')
      .limit(SOCIAL_FIGURE_MAX)
      .execute();
    const posts = rows.map((r) => ({ postId: r.post_id, title: r.title, at: r.at }));
    for (const p of posts.slice(0, TODAY_SOCIAL_DUE)) {
      const title = shortTitle(p.title);
      items.push({
        kind: 'deadline',
        app: 'social',
        id: `due:${p.postId}`,
        // A time that has passed is said as such: "in the next 24 hours" would not be true of it.
        title: p.at < from ? (title === null ? { key: 'social.dueOverdue' } : { key: 'social.dueOverdueTitled', params: { title } }) : title === null ? { key: 'social.due' } : { key: 'social.dueTitled', params: { title } },
        dueAt: p.at.toISOString(),
        href: `/social/${p.postId}`,
      });
    }
    const rest = posts.slice(TODAY_SOCIAL_DUE);
    const next = rest[0];
    if (next) items.push({ kind: 'deadline', app: 'social', id: 'due:more', title: { key: 'social.dueMore', params: { count: rest.length } }, count: rest.length, dueAt: next.at.toISOString(), href: '/social?tab=review' });

    // The occasion campaign pack (#8177, #8318): from three weeks before Tết, 8/3, 20/10 or Black Friday until a post carries the pack's label, one line for a person who can set it up (an owner, an admin or a member) and
    // has a channel to post to (an org with no channel yet is not nagged), skipping any occasion the org switched off. It is a date rule, an off-switch read and one label lookup, no post text; the label name comes from the date rules, never from a person's typing.
    const dayNow = vietnamDayOf(from);
    const packCandidates = packOccasionsBetween(dayNow, addDays(dayNow, PACK_LEAD_DAYS));
    const packOff = packCandidates.length > 0 ? new Set(await readOffOccasions(ctx.trx, ctx.orgId)) : null;
    const packDue = packOff ? packCandidates.filter((o) => !packOff.has(o.id)) : [];
    const hasChannel =
      packDue.length > 0 &&
      (await ctx.trx
        .selectFrom('ludy_kernel.channel_connection')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('status', '=', 'active')
        .where('provider', 'in', [...PROVIDERS])
        .where(connectionInScope(scope, 'id'))
        .limit(1)
        .executeTakeFirst()) !== undefined;
    for (const o of hasChannel ? packDue : []) {
      const labelled = await ctx.trx
        .selectFrom('ludy_social.label as l')
        .innerJoin('ludy_social.post_label as pl', (j) => j.onRef('pl.org_id', '=', 'l.org_id').onRef('pl.label_id', '=', 'l.id'))
        // An archived draft does not make the pack "done": the line stays until a post that is still live carries the label.
        .innerJoin('ludy_social.post as p', (j) => j.onRef('p.org_id', '=', 'pl.org_id').onRef('p.id', '=', 'pl.post_id').on('p.archived_at', 'is', null))
        .select('pl.id')
        .where('l.org_id', '=', ctx.orgId)
        .where(sql<boolean>`lower(l.name) = lower(${packLabelName(o.id, o.date)})`)
        .limit(1)
        .executeTakeFirst();
      if (labelled) continue;
      items.push({
        kind: 'deadline',
        app: 'social',
        id: `pack:${o.id}:${o.date}`,
        title: { key: `social.pack_${o.id}`, params: { days: daysBetween(dayNow, o.date) } },
        dueAt: `${o.date}T00:00:00+07:00`,
        href: '/social?tab=calendar',
      });
    }
    return items;
  },
});

export const socialTodayQueries = [socialToday];
