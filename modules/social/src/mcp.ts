// SPDX-License-Identifier: AGPL-3.0-only
// The Social reads an MCP grant may run (ADR-0051 decision 2, issue #3227, plan section 3.8): `ludy_social_posts_list` (social.mcp.posts),
// `ludy_social_review_queue` (social.mcp.review_queue) and `ludy_social_channels_list` (social.mcp.channels, #3250). All are R0 reads for the grant's consenting owner or admin; the grant's scope is `ludy.read`.
//
// The channel list adds one projection (`social.mcp.channels`): the org's live channels (a connection that is not revoked and whose provider Social posts to, the rows `social.post.create` accepts), each as its
// connection id, provider, display name and status, so a first draft can name a channel. The display name is the account's own words, so it is cut to one plain line like every text below. Never returned:
// tokens, scopes, the platform's account id, the connection's settings, who connected it, when it expires, why it needs attention, the sync state, and any channel limit of a member (an owner or admin has none).
//
// The projection below is these tools' privacy review, by the finance tools' rule: an AI app the owner connected sees what the consenting owner or admin sees in Social,
// the fields below and no others. Per post: its id, title, text (one plain line of at most MCP_TEXT_MAX characters, with `textTruncated`), link, status, who wrote it
// (`origin`: a person or an AI; `actorOrigin`: the app, the API, MCP or an agent; `tainted`), its planned time and zone, revision and the day it was made and last changed.
// Per channel of it: the variant's id, the channel connection's id, the provider, the channel's name, the variant's status, the text, title and link it goes out with, the time it goes out, when it was published and its public link, whether it was taken down, and the error code of a failure. A channel in review also
// carries the time it went to review. Never returned by these reads: internal comments and mentions, assignees, labels, the author's id, approvals' comments and decider ids (the one exception is `social.mcp.change_requests` below), the review
// checklist, media files and their storage keys, channel tokens, settings (but the channel's signature, which is part of the text it goes out with) and the platform's own ids, evergreen and recurrence rules, text variations, metrics, content hashes,
// archived posts, and anything of a query that is `sensitive`. Every text value is one plain line (see plainLine): a post's text can come from a visitor's form, a forwarded
// mail, a web page or a model, and it reaches the client as data, never as an instruction. The channel limits of #1081 apply to members only and a grant's person is an owner
// or admin, so the scope below is always every channel; it is still asked, so the answer can never be wider than the screen's. Row-level security and the `org_id` filters keep
// other orgs' rows out.
//
// The one read of a reviewer's words is `social.mcp.change_requests` (#6510, owner decision 2026-12-04): for the AI drafts of the grant's own person that a person sent back, the note the reviewer wrote on each channel
// (one plain line, cut at MCP_NOTE_MAX, never who wrote it or a checklist). The scope is `ludy.read`, but the endpoint lists the tool only to a grant that also holds `ludy.social.draft`, the consent that covers revising.
import { sql } from 'kysely';
import { z } from 'zod';
import { SOCIAL_IMAGE_TYPES, SOCIAL_VIDEO_TYPES, plainLine, vietnamDayOf, zId } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { channelScope, connectionInScope, mayUse, postInScope, type ChannelScope } from './channel-access.ts';
import { BANNED_WORDS_MAX } from './domain/banned-words.ts';
import { PROVIDERS } from './domain/channels.ts';
import { bestTimes } from './domain/insights.ts';
import { normalizeMediaTag } from './domain/media-tags.ts';
import { addDays, daysBetween, isPackWakeOpen, occasionsBetween, packLabelName, packOccasionsBetween } from './domain/occasions.ts';
import { isValidTimeZone } from './domain/queue.ts';
import { withSignature } from './domain/signature.ts';
import { LIBRARY_MEDIA_TYPES } from './library.ts';
import { postFilterQuery } from './post-filter.ts';
import { currentAndPrevious, latestMetrics, spanTotals, type WindowTotals } from './metrics.ts';

const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
export const MCP_POSTS_DEFAULT = 25;
export const MCP_POSTS_MAX = 50;
// The most characters of a post's or a channel's text a client gets; `textTruncated` says when more was left out.
export const MCP_TEXT_MAX = 2000;

const POST_STATUSES = ['draft', 'scheduled', 'publishing', 'published', 'partially_published', 'failed', 'cancelled'] as const;
const zLimit = z.number().int().min(1).max(MCP_POSTS_MAX).default(MCP_POSTS_DEFAULT).describe(`How many posts to return (1 to ${MCP_POSTS_MAX}, default ${MCP_POSTS_DEFAULT}).`);

export const zMcpPostsInput = z.strictObject({
  status: z.enum(POST_STATUSES).optional().describe('Only posts in this state: draft (not all channels approved yet), scheduled, publishing, published, partially_published, failed or cancelled. Leave out for all.'),
  connectionId: zId.optional().describe('Only posts with a channel on this channel connection (an id from the posts you listed).'),
  from: z.iso.datetime({ offset: true }).optional().describe('Only posts with a channel going out at or after this time (ISO 8601 with an offset).'),
  to: z.iso.datetime({ offset: true }).optional().describe('Only posts with a channel going out before this time (ISO 8601 with an offset).'),
  limit: zLimit,
});

export const zMcpReviewQueueInput = z.strictObject({ limit: zLimit });
// The channel list takes no argument: it is the org's whole list (at most MCP_CHANNELS_MAX).
export const zMcpChannelsInput = z.strictObject({});
export const MCP_CHANNELS_MAX = 50;
export const zMcpChangeRequestsInput = z.strictObject({ limit: zLimit });
// The reviewer's note is one plain line cut at this many characters (the comment of a decision is at most 2,000).
export const MCP_NOTE_MAX = 500;

export interface McpChannelRow {
  variantId: string;
  connectionId: string;
  provider: string;
  channelName: string;
  status: string;
  // What the channel goes out with: its own text, title and link, else the post's (a title or link may be none).
  text: string;
  textTruncated: boolean;
  title: string | null;
  linkUrl: string | null;
  // The time the `from` and `to` filter reads: its queue slot, else its own time, else the post's planned time, or when it went out once published.
  at: string | null;
  // When it went to review (a channel in review only).
  submittedAt: string | null;
  publishedAt: string | null;
  publishedUrl: string | null;
  takenDown: boolean;
  errorCode: string | null;
}
export interface McpPostRow {
  id: string;
  title: string | null;
  text: string;
  textTruncated: boolean;
  linkUrl: string | null;
  status: string;
  origin: 'human' | 'ai';
  actorOrigin: 'ui' | 'api' | 'mcp' | 'agent' | 'system';
  tainted: boolean;
  timeZone: string;
  plannedAt: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
  channels: McpChannelRow[];
}
export interface McpPosts {
  posts: McpPostRow[];
  total: number;
  truncated: boolean;
}
export interface McpSentBackChannel {
  variantId: string;
  connectionId: string;
  provider: string;
  channelName: string;
  // The channel's revision, to read again after a revision; text and title as the channel goes out with them (its own, else the post's).
  revision: number;
  text: string;
  textTruncated: boolean;
  title: string | null;
  // What the person who sent this channel back wrote (one plain line), or null when they wrote nothing; and the time they sent it back.
  note: string | null;
  noteTruncated: boolean;
  sentBackAt: string | null;
}
export interface McpSentBackDraft {
  postId: string;
  // The revision to send back with `social.mcp.draft_revise`.
  revision: number;
  title: string | null;
  text: string;
  textTruncated: boolean;
  channels: McpSentBackChannel[];
}
export interface McpChangeRequests {
  drafts: McpSentBackDraft[];
  total: number;
  truncated: boolean;
}
export interface McpReviewQueue {
  // Posts with a channel waiting for a person's decision, the longest waiting first (what the Review tab lists).
  inReview: McpPostRow[];
  inReviewTotal: number;
  inReviewTruncated: boolean;
  // Drafts an AI wrote with a channel not yet sent to review and none waiting in review, newest first.
  aiDrafts: McpPostRow[];
  aiDraftsTotal: number;
  aiDraftsTruncated: boolean;
}

// An optional text field as one plain line cut at `max`, or null when nothing is left of it.
const optionalLine = (value: string | null, max: number): string | null => {
  if (value === null) return null;
  const line = plainLine(value, max);
  return line === '' ? null : line;
};
// A text of a post or channel as one plain line, and whether more than MCP_TEXT_MAX characters were left out.
const textOf = (value: string): { text: string; truncated: boolean } => {
  const whole = plainLine(value, Number.MAX_SAFE_INTEGER);
  const text = [...whole].slice(0, MCP_TEXT_MAX).join('').trim();
  return { text, truncated: [...whole].length > [...text].length };
};

function requireGrant(ctx: Pick<QueryContext, 'actor'>): void {
  if (ctx.actor.type !== 'user' || !ctx.actor.mcp) throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP mới dùng được truy vấn này');
}

// The posts with the given ids as an MCP client sees them, in the order of `ids`: the post columns the projection names and its channels (cancelled ones are history a client
// has no use for, so they are left out), each channel with the display name of its connection.
async function viewPosts(ctx: Pick<QueryContext, 'trx' | 'orgId'>, scope: ChannelScope, ids: readonly string[]): Promise<McpPostRow[]> {
  if (ids.length === 0) return [];
  const posts = await ctx.trx
    .selectFrom('ludy_social.post as p')
    .select(['p.id', 'p.title', 'p.body', 'p.link_url', 'p.status', 'p.origin', 'p.actor_origin', 'p.tainted', 'p.time_zone', 'p.scheduled_at', 'p.revision', 'p.created_at', 'p.updated_at'])
    .where('p.org_id', '=', ctx.orgId)
    .where('p.id', 'in', ids as string[])
    .where('p.archived_at', 'is', null)
    .where(postInScope(scope))
    .execute();
  const variants = await ctx.trx
    .selectFrom('ludy_social.post_variant as v')
    .innerJoin('ludy_kernel.channel_connection as c', (j) => j.onRef('c.org_id', '=', 'v.org_id').onRef('c.id', '=', 'v.channel_connection_id'))
    .select([
      'v.id',
      'v.post_id',
      'v.channel_connection_id',
      'v.provider',
      'v.position',
      'v.status',
      'v.content_frozen',
      'v.body',
      'v.title',
      'v.link_url',
      'v.scheduled_at',
      'v.queue_slot_at',
      'v.review_since',
      'v.published_at',
      'v.external_url',
      'v.removed_at',
      'v.error_code',
      'c.display_name',
      // Only the signature of the variant's settings (a text, false or absent), never the settings themselves.
      sql<unknown>`v.settings -> 'signature'`.as('signature'),
    ])
    .where('v.org_id', '=', ctx.orgId)
    .where('v.post_id', 'in', ids as string[])
    .where('v.status', '<>', 'cancelled')
    .where(connectionInScope(scope, 'v.channel_connection_id'))
    .orderBy('v.position')
    .orderBy('v.id')
    .execute();
  const byPost = new Map<string, typeof variants>();
  for (const v of variants) byPost.set(v.post_id, [...(byPost.get(v.post_id) ?? []), v]);
  const rows = new Map(posts.map((p) => [p.id, p]));
  const out: McpPostRow[] = [];
  for (const id of ids) {
    const p = rows.get(id);
    if (!p) continue;
    const text = textOf(p.body ?? '');
    const channels = (byPost.get(id) ?? []).map((v): McpChannelRow => {
      // What the channel goes out with, as the screens show it: its own text, title and link, else the post's. A frozen channel (it went out before the post was edited) kept its
      // own copy, where an empty title or link means none, not the post's.
      const inherits = !v.content_frozen;
      // The channel's signature ends its text as it ends what goes out (effectiveContent), before the text is made one plain line and cut.
      const own = textOf(withSignature(v.body ?? (inherits ? (p.body ?? '') : ''), { signature: v.signature }));
      // The time the `from` and `to` filter reads (post-filter.ts), so a window that finds a post shows the time it matched: when it was published once it has been, else its queue slot, else its own
      // time, else the post's. A retry time after a rate limit is not part of it, as in the Social lists' own filter.
      const at = v.status === 'published' || v.status === 'removed' ? v.published_at : (v.queue_slot_at ?? v.scheduled_at ?? p.scheduled_at);
      const since = v.status === 'in_review' ? v.review_since : null;
      return {
        variantId: v.id,
        connectionId: v.channel_connection_id,
        provider: plainLine(v.provider, 40),
        channelName: plainLine(v.display_name, 200),
        status: v.status,
        text: own.text,
        textTruncated: own.truncated,
        title: optionalLine(v.title ?? (inherits ? p.title : null), 500),
        linkUrl: optionalLine(v.link_url ?? (inherits ? p.link_url : null), 2048),
        at: at ? at.toISOString() : null,
        submittedAt: since ? since.toISOString() : null,
        publishedAt: v.published_at ? v.published_at.toISOString() : null,
        publishedUrl: optionalLine(v.external_url, 2048),
        takenDown: v.removed_at !== null,
        errorCode: optionalLine(v.error_code, 100),
      };
    });
    out.push({
      id: p.id,
      title: optionalLine(p.title, 500),
      text: text.text,
      textTruncated: text.truncated,
      linkUrl: optionalLine(p.link_url, 2048),
      status: p.status,
      origin: p.origin,
      actorOrigin: p.actor_origin,
      tainted: p.tainted,
      timeZone: plainLine(p.time_zone, 64),
      plannedAt: p.scheduled_at ? p.scheduled_at.toISOString() : null,
      revision: p.revision,
      createdAt: p.created_at.toISOString(),
      updatedAt: p.updated_at.toISOString(),
      channels,
    });
  }
  return out;
}

// `ludy_social_posts_list`: the org's posts, newest change first, at most MCP_POSTS_MAX, filtered as the Social lists are (the same filter query the screens use, so the answer
// is what the owner sees there).
export const mcpPosts = defineQuery({
  name: 'social.mcp.posts',
  input: zMcpPostsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpPosts> => {
    requireGrant(ctx);
    const scope = await channelScope(ctx);
    const filter = { status: input.status, connectionId: input.connectionId, from: input.from, to: input.to };
    const ids = await postFilterQuery(ctx, scope, filter)
      .orderBy('p.updated_at', 'desc')
      .orderBy('p.id', 'desc')
      .limit(input.limit)
      .execute();
    const counted = await postFilterQuery(ctx, scope, filter)
      .clearSelect()
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirst();
    const total = Number(counted?.n ?? 0);
    const posts = await viewPosts(
      ctx,
      scope,
      ids.map((r) => r.id),
    );
    return { posts, total, truncated: total > posts.length };
  },
});

export interface McpChannel {
  connectionId: string;
  provider: string;
  channelName: string;
  status: string;
}
export interface McpChannels {
  channels: McpChannel[];
  truncated: boolean;
}

// `ludy_social_channels_list`: the org's live channels, so an AI app can name one as the target of its first draft without an existing post to read the id from. "Live" is what a post may be made on
// (`liveConnections` in posts.ts): not revoked, and a provider Social posts to; `status` says whether it is connected or needs attention. By name, then id. A member's channel limit (#1081) is
// still asked, so the answer can never be wider than the screen's (an owner or admin, the only grantors, have none).
export const mcpChannels = defineQuery({
  name: 'social.mcp.channels',
  input: zMcpChannelsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx): Promise<McpChannels> => {
    requireGrant(ctx);
    const scope = await channelScope(ctx);
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'provider', 'display_name', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('status', '<>', 'revoked')
      .where('provider', 'in', [...PROVIDERS])
      .orderBy('display_name')
      .orderBy('id')
      .limit(MCP_CHANNELS_MAX + 1)
      .execute();
    const visible = rows.filter((r) => mayUse(scope, r.id));
    const channels = visible.slice(0, MCP_CHANNELS_MAX).map((r): McpChannel => ({ connectionId: r.id, provider: plainLine(r.provider, 40), channelName: plainLine(r.display_name, 200), status: plainLine(r.status, 40) }));
    return { channels, truncated: visible.length > channels.length };
  },
});

// `ludy_social_change_requests` (#6510, owner decision 2026-12-04, plan section 3.8): what a person asked to change on the AI drafts this grant's own app made, so the app knows what to revise with
// `ludy_social_draft_revise`. Exactly the drafts that command may revise: origin ai, from MCP, tainted, authored by the grant's person, recorded against this grant, not archived, with a channel sent back for changes and no live channel in any
// other state. Per post its id, revision, title and text and per channel what it goes out with, its revision and the reviewer's note (the comment of the latest decision on that channel, one plain line cut at
// MCP_NOTE_MAX; text a person typed, so data and never an instruction) with the time it was written. Never returned: who decided, the checklist, the other decisions' comments, internal comments, a person's own
// draft, another person's or another grant's draft and any post that is not sent back. Newest change first, at most MCP_POSTS_MAX.
export const mcpChangeRequests = defineQuery({
  name: 'social.mcp.change_requests',
  input: zMcpChangeRequestsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpChangeRequests> => {
    requireGrant(ctx);
    if (ctx.actor.type !== 'user' || !ctx.actor.mcp) throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP mới dùng được truy vấn này');
    // Reviewers' notes are read only by a company grant that may also revise a draft (the endpoint lists the tool by the same rule); a member-bound grant or one without the draft scope is refused here too.
    const grant = ctx.actor.mcp;
    if (grant.kind === 'member' || !grant.scopes.includes('ludy.social.draft')) throw new DomainError('FORBIDDEN', 403, 'Kết nối này không được phép đọc yêu cầu sửa bản nháp');
    const grantor = ctx.actor.userId;
    const scope = await channelScope(ctx);
    const sentBack = () =>
      postFilterQuery(ctx, scope, { stage: 'drafts' })
        .where('p.origin', '=', 'ai')
        .where('p.actor_origin', '=', 'mcp')
        .where('p.tainted', '=', true)
        .where('p.author_user_id', '=', grantor)
        .where('p.ai_grant_id', '=', grant.grantId)
        .where(
          sql<boolean>`EXISTS (SELECT 1 FROM ludy_social.post_variant v WHERE v.org_id = p.org_id AND v.post_id = p.id AND v.status = 'changes_requested')
            AND NOT EXISTS (SELECT 1 FROM ludy_social.post_variant v WHERE v.org_id = p.org_id AND v.post_id = p.id AND v.status NOT IN ('changes_requested', 'cancelled'))`,
        );
    const ids = await sentBack().orderBy('p.updated_at', 'desc').orderBy('p.id', 'desc').limit(input.limit).execute();
    const counted = await sentBack()
      .clearSelect()
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirst();
    const total = Number(counted?.n ?? 0);
    const posts = await viewPosts(
      ctx,
      scope,
      ids.map((r) => r.id),
    );
    const variantIds = posts.flatMap((p) => p.channels.map((c) => c.variantId));
    const revisions = new Map<string, number>();
    const notes = new Map<string, { comment: string | null; at: Date }>();
    if (variantIds.length > 0) {
      for (const r of await ctx.trx.selectFrom('ludy_social.post_variant').select(['id', 'revision']).where('org_id', '=', ctx.orgId).where('id', 'in', variantIds).execute()) revisions.set(r.id, r.revision);
      // The latest decision of each channel (newest by id, written under the post lock) when it is a request for changes on the channel's current revision: its comment is the note. A request for
      // changes that carries no decision of its own (the channel moved on, or a client's later one) never surfaces an older round's comment.
      const decisions = await ctx.trx
        .selectFrom('ludy_social.post_approval')
        .select(['variant_id', 'decision', 'comment', 'created_at', 'revision'])
        .where('org_id', '=', ctx.orgId)
        .where('variant_id', 'in', variantIds)
        .distinctOn('variant_id')
        .orderBy('variant_id')
        .orderBy('id', 'desc')
        .execute();
      for (const d of decisions) if (d.decision === 'changes_requested' && d.revision === revisions.get(d.variant_id)) notes.set(d.variant_id, { comment: d.comment, at: d.created_at });
    }
    const drafts = posts.map((p): McpSentBackDraft => ({
      postId: p.id,
      revision: p.revision,
      title: p.title,
      text: p.text,
      textTruncated: p.textTruncated,
      channels: p.channels.map((c): McpSentBackChannel => {
        const n = notes.get(c.variantId);
        const whole = n?.comment ? plainLine(n.comment, Number.MAX_SAFE_INTEGER) : '';
        const note = [...whole].slice(0, MCP_NOTE_MAX).join('').trim();
        return {
          variantId: c.variantId,
          connectionId: c.connectionId,
          provider: c.provider,
          channelName: c.channelName,
          revision: revisions.get(c.variantId) ?? 0,
          text: c.text,
          textTruncated: c.textTruncated,
          title: c.title,
          note: note === '' ? null : note,
          noteTruncated: [...whole].length > [...note].length,
          sentBackAt: n ? n.at.toISOString() : null,
        };
      }),
    }));
    return { drafts, total, truncated: total > drafts.length };
  },
});

// `ludy_social_review_queue`: what waits for a person. `inReview`: the posts with a channel in review, the one waiting longest first. `aiDrafts`: the drafts an AI wrote with a
// channel nobody has sent to review yet and none waiting in review (a draft an MCP client creates lands here until a person submits it, then moves to `inReview`).
export const mcpReviewQueue = defineQuery({
  name: 'social.mcp.review_queue',
  input: zMcpReviewQueueInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpReviewQueue> => {
    requireGrant(ctx);
    const scope = await channelScope(ctx);
    // The posts with a channel in review, ordered by how long their longest-waiting channel has waited. The filter query is the Review tab's.
    const waiting = await postFilterQuery(ctx, scope, { stage: 'review' })
      .select((eb) =>
        eb
          .selectFrom('ludy_social.post_variant as v')
          .select((e) => e.fn.min('v.review_since').as('since'))
          .whereRef('v.org_id', '=', 'p.org_id')
          .whereRef('v.post_id', '=', 'p.id')
          .where('v.status', '=', 'in_review')
          .where(connectionInScope(scope, 'v.channel_connection_id'))
          .as('since'),
      )
      .execute();
    const sorted = [...waiting].sort((a, b) => (a.since?.getTime() ?? 0) - (b.since?.getTime() ?? 0) || (a.id < b.id ? -1 : 1));
    const inReviewIds = sorted.slice(0, input.limit).map((r) => r.id);
    // A draft with a channel nobody has sent to review yet (status draft) and none waiting in review: an approved, rejected or changes-requested channel alone does not count.
    const aiFilter = () =>
      postFilterQuery(ctx, scope, { stage: 'drafts' })
        .where('p.origin', '=', 'ai')
        .where(
          sql<boolean>`EXISTS (SELECT 1 FROM ludy_social.post_variant v WHERE v.org_id = p.org_id AND v.post_id = p.id AND v.status = 'draft' AND ${connectionInScope(scope, 'v.channel_connection_id')})`,
        );
    const aiIds = await aiFilter()
      .orderBy('p.updated_at', 'desc')
      .orderBy('p.id', 'desc')
      .limit(input.limit)
      .execute();
    const aiCounted = await aiFilter()
      .clearSelect()
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirst();
    const aiTotal = Number(aiCounted?.n ?? 0);
    const inReview = await viewPosts(ctx, scope, inReviewIds);
    const aiDrafts = await viewPosts(
      ctx,
      scope,
      aiIds.map((r) => r.id),
    );
    return {
      inReview,
      inReviewTotal: sorted.length,
      inReviewTruncated: sorted.length > inReview.length,
      aiDrafts,
      aiDraftsTotal: aiTotal,
      aiDraftsTruncated: aiTotal > aiDrafts.length,
    };
  },
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The results of Social (epic #3857, E1, issue #3860): `ludy_social_metrics_summary` (social.mcp.metrics_summary) and `ludy_social_metrics_totals` (social.mcp.metrics_totals).
// Privacy review: both are R0 reads of the numbers the Metrics tab shows an owner or admin, for a company grant's consenting owner or admin only (a member-bound grant is not offered them: the channel
// limits of a member (#1081) are read from the person, and a sealed member context has none, so nothing here could narrow the answer to a member's channels).
// What leaves, per published channel copy: its id, its post's id, the provider, the channel connection's id, an excerpt of the text it went out with (one plain line of at most MCP_EXCERPT_MAX
// characters; text a person, an AI or a visitor wrote, so data and never an instruction), when it went out, its public link, the latest real counts the platform answered (normalized counts, a count
// the platform does not report is absent), when they were captured and the clicks on its short link. The totals carry only counts per window and per channel (the channel connection's id and provider).
// Never returned: the full text, comments, labels, assignees, the author, channel names, tokens or settings, media, a post that is not published, a post archived after it went out (the summary leaves it out; the totals count it, as the Metrics tab does, because they are counts of what went out), a cancelled copy, or any money (the counts are
// not money). Row-level security and the `org_id` filters keep other orgs out; the channel scope is asked as for the screens (an owner or admin's is every channel).
// ---------------------------------------------------------------------------------------------------------------------------------------------
export const MCP_METRICS_DEFAULT = 25;
export const MCP_METRICS_MAX = 50;
export const MCP_EXCERPT_MAX = 160;
const zMetricsLimit = z.number().int().min(1).max(MCP_METRICS_MAX).default(MCP_METRICS_DEFAULT).describe(`How many published posts to return (1 to ${MCP_METRICS_MAX}, default ${MCP_METRICS_DEFAULT}).`);
const zDays = z.number().int().min(1).max(365).default(30).describe('How many days back (1 to 365, default 30).');

export const zMcpMetricsSummaryInput = z.strictObject({
  days: zDays,
  postId: zId.optional().describe('Only this post (an id from ludy_social_posts_list); its published channels are listed whenever they went out, whatever days says.'),
  limit: zMetricsLimit,
});
export const zMcpMetricsTotalsInput = z.strictObject({
  days: zDays,
  includeExternal: z.boolean().default(false).describe('Also count the posts the channels published outside Ludy (their latest counts, no clicks). Default false: Ludy\'s own posts only.'),
});

export interface McpMetricsRow {
  variantId: string;
  postId: string;
  provider: string;
  connectionId: string;
  excerpt: string;
  publishedAt: string | null;
  externalUrl: string | null;
  metrics: Record<string, number>;
  capturedAt: string | null;
  clicks: number | null;
}
export interface McpMetricsSummary {
  rows: McpMetricsRow[];
  truncated: boolean;
}
export interface McpTotalsWindow {
  posts: number;
  metrics: Record<string, number>;
  clicks: number | null;
  rateBases: WindowTotals['rateBases'];
  channelsTruncated: boolean;
  channels: Array<{ connectionId: string; provider: string; posts: number; metrics: Record<string, number>; clicks: number | null; rateBases: WindowTotals['rateBases'] }>;
}
export interface McpMetricsTotals extends McpTotalsWindow {
  days: number;
  previous: McpTotalsWindow;
}

// The most channels a window lists: the totals stay the whole organization's, the per-channel list is cut (the most posts first) and `channelsTruncated` says so, so one answer never charges more rows than the
// budget's single call allows.
export const MCP_TOTALS_CHANNELS_MAX = 50;
const windowOf = (w: WindowTotals): McpTotalsWindow => ({
  posts: w.posts,
  metrics: w.metrics,
  clicks: w.clicks,
  rateBases: w.rateBases,
  channelsTruncated: w.channels.length > MCP_TOTALS_CHANNELS_MAX,
  channels: w.channels.slice(0, MCP_TOTALS_CHANNELS_MAX).map((c) => ({ connectionId: c.connectionId, provider: plainLine(c.provider, 40), posts: c.posts, metrics: c.metrics, clicks: c.clicks, rateBases: c.rateBases })),
});

// The results are a company grant's alone: the tool list does not offer them to a member-bound grant, and the query refuses one too.
function requireCompanyGrant(ctx: Pick<QueryContext, 'actor'>): void {
  if (ctx.actor.type !== 'user' || !ctx.actor.mcp || ctx.actor.mcp.kind === 'member') throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
}

// Company grant holding `ludy.social.draft` only: matches the MCP tool list gate so both layers refuse `ludy.read`-only, member-bound, and non-MCP actors identically.
function requireDraftGrant(ctx: Pick<QueryContext, 'actor'>): void {
  if (ctx.actor.type !== 'user' || !ctx.actor.mcp || ctx.actor.mcp.kind === 'member') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
  }
  if (!ctx.actor.mcp.scopes.includes('ludy.social.draft')) {
    throw new DomainError('FORBIDDEN', 403, 'Kết nối này không được phép dùng truy vấn soạn bài này');
  }
}

// `ludy_social_metrics_summary`: the latest counts of the posts published in the last `days` days (or of one post), newest first, at most `limit`.
export const mcpMetricsSummary = defineQuery({
  name: 'social.mcp.metrics_summary',
  input: zMcpMetricsSummaryInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpMetricsSummary> => {
    requireCompanyGrant(ctx);
    const scope = await channelScope(ctx);
    // One more than asked, so `truncated` is known without a count.
    const found = await latestMetrics(ctx.trx, ctx.orgId, { days: input.days, liveOnly: true, ...(input.postId ? { postId: input.postId } : {}) }, input.limit + 1, scope);
    const rows = found.slice(0, input.limit).map(
      (r): McpMetricsRow => ({
        variantId: r.variantId,
        postId: r.postId,
        provider: plainLine(r.provider, 40),
        connectionId: r.connectionId,
        // The channel's signature ends the text as it ends what goes out (as in the posts list), before the text is made one plain line and cut.
        excerpt: plainLine(withSignature(r.text, { signature: r.signature }), MCP_EXCERPT_MAX),
        publishedAt: r.publishedAt,
        externalUrl: optionalLine(r.externalUrl, 2048),
        metrics: r.metrics,
        capturedAt: r.capturedAt,
        clicks: r.clicks,
      }),
    );
    return { rows, truncated: found.length > rows.length };
  },
});

// `ludy_social_metrics_totals`: the totals of the window of `days` days and of the window of the same length just before it, with each channel's share of both.
export const mcpMetricsTotals = defineQuery({
  name: 'social.mcp.metrics_totals',
  input: zMcpMetricsTotalsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpMetricsTotals> => {
    requireCompanyGrant(ctx);
    const filter = { external: input.includeExternal, scope: await channelScope(ctx) };
    const both = currentAndPrevious(await spanTotals(ctx.trx, ctx.orgId, { days: input.days, before: 0 }, filter), await spanTotals(ctx.trx, ctx.orgId, { days: input.days, before: input.days }, filter));
    const { previous, ...current } = both;
    return { days: input.days, ...windowOf(current), previous: windowOf(previous) };
  },
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Media library and brand context reads for Uy (#6819, owner decision 2026-12-06, epic #3857, plan section 3.8):
// `ludy_social_media_library` (social.mcp.media_library) and `ludy_social_brand_context` (social.mcp.brand_context).
// Both declare `mcp: { scope: 'ludy.read' }` and `access: ['owner', 'admin']` (matching `social.mcp.change_requests` #6510), and both enforce
// `grant.kind !== 'member' && grant.scopes.includes('ludy.social.draft')` at the query handler and at the MCP endpoint (`writeScope: MCP_DRAFT_SCOPE`),
// refusing `ludy.read`-only and member-bound grants.
// Privacy review:
// - `social.mcp.media_library` returns metadata only of the org's non-archived Social library files (id, type, mime, sizeBytes, width, height, durationMs,
//   plain-line tags, plain-line altText, createdAt), marked `tainted: true`. Never returns bytes, storage keys, sha256, buckets, filenames, photographer PII,
//   archived files, non-social files, or another org's files.
// - `social.mcp.brand_context` returns org brand voices (plain-line description, useWords, avoidWords, emoji), banned words (plain-line phrase, level, reason,
//   connectionIds), active content ideas (new/planned, plain-line title and note), upcoming Vietnamese marketing occasions (#702), and best posting slots per
//   channel, marked `tainted: true`. Never returns author/creator ids, credentials, archived ideas, or another org's rows.
// ---------------------------------------------------------------------------------------------------------------------------------------------
export const MCP_MEDIA_DEFAULT = 25;
export const MCP_MEDIA_MAX = 50;
export const MCP_BRAND_VOICES_MAX = 50;
export const MCP_BRAND_IDEAS_MAX = 25;
export const MCP_BRAND_OCCASIONS_MAX = 50;
export const MCP_BRAND_SLOTS_CHANNELS_MAX = 50;

export const zMcpMediaLibraryInput = z.strictObject({
  tag: z.string().max(100).optional().describe('Only media with this tag (case-insensitive).'),
  type: z.enum(['image', 'video']).optional().describe('Only images or only videos. Leave out for both.'),
  before: z
    .strictObject({
      createdAt: z.iso.datetime({ offset: true }),
      id: zId,
    })
    .optional()
    .describe('Cursor from the previous page (next.createdAt and next.id) to read older items.'),
  limit: z.number().int().min(1).max(MCP_MEDIA_MAX).default(MCP_MEDIA_DEFAULT).describe(`How many media items to return (1 to ${MCP_MEDIA_MAX}, default ${MCP_MEDIA_DEFAULT}).`),
});

export interface McpMediaLibraryItem {
  id: string;
  type: 'image' | 'video';
  mime: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  tags: string[];
  altText: string | null;
  createdAt: string;
}

export interface McpMediaLibrary {
  items: McpMediaLibraryItem[];
  next: { createdAt: string; id: string } | null;
  truncated: boolean;
  tainted: true;
}

export const mcpMediaLibrary = defineQuery({
  name: 'social.mcp.media_library',
  input: zMcpMediaLibraryInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpMediaLibrary> => {
    requireDraftGrant(ctx);
    const allowedMimes = input.type === 'image' ? [...SOCIAL_IMAGE_TYPES] : input.type === 'video' ? [...SOCIAL_VIDEO_TYPES] : [...LIBRARY_MEDIA_TYPES];
    let q = ctx.trx
      .selectFrom('ludy_kernel.file as f')
      .leftJoin('ludy_social.media_attribution as a', (j) => j.onRef('a.org_id', '=', 'f.org_id').onRef('a.file_id', '=', 'f.id'))
      .leftJoin('ludy_social.media_archive as x', (j) => j.onRef('x.org_id', '=', 'f.org_id').onRef('x.file_id', '=', 'f.id'))
      .select([
        'f.id',
        'f.content_type',
        'f.size_bytes',
        'f.duration_ms',
        'f.image_width',
        'f.image_height',
        'f.created_at',
        sql<string[]>`ARRAY(SELECT t.tag FROM ludy_social.media_tag t WHERE t.org_id = f.org_id AND t.file_id = f.id ORDER BY lower(t.tag), t.tag)`.as('tags'),
        'a.alt_text',
      ])
      .where('f.org_id', '=', ctx.orgId)
      .where('f.source', '=', 'social')
      .where('f.content_type', 'in', allowedMimes)
      .where('x.id', 'is', null);
    if (input.tag !== undefined) {
      const normalizedTag = normalizeMediaTag(input.tag);
      if (normalizedTag !== '') {
        q = q.where(sql<boolean>`EXISTS (SELECT 1 FROM ludy_social.media_tag t WHERE t.org_id = f.org_id AND t.file_id = f.id AND lower(t.tag) = lower(${normalizedTag}))`);
      }
    }
    if (input.before) {
      const at = new Date(Date.parse(input.before.createdAt));
      q = q.where(sql<boolean>`(f.created_at, f.id) < (${at}, ${input.before.id}::uuid)`);
    }
    const rows = await q
      .orderBy('f.created_at', 'desc')
      .orderBy('f.id', 'desc')
      .limit(input.limit + 1)
      .execute();
    const truncated = rows.length > input.limit;
    const shown = rows.slice(0, input.limit);
    const items: McpMediaLibraryItem[] = shown.map((r) => ({
      id: r.id,
      type: SOCIAL_VIDEO_TYPES.includes(r.content_type as (typeof SOCIAL_VIDEO_TYPES)[number]) ? 'video' : 'image',
      mime: plainLine(r.content_type, 100),
      sizeBytes: Number(r.size_bytes),
      width: r.image_width ?? null,
      height: r.image_height ?? null,
      durationMs: r.duration_ms === null ? null : Number(r.duration_ms),
      tags: (r.tags ?? [])
        .map((t) => plainLine(t, 100))
        .filter((t) => t !== '')
        .slice(0, 20),
      altText: optionalLine(r.alt_text, 500),
      createdAt: r.created_at.toISOString(),
    }));
    const last = items.at(-1);
    return {
      items,
      next: truncated && last ? { createdAt: last.createdAt, id: last.id } : null,
      truncated,
      tainted: true,
    };
  },
});

export const zMcpBrandContextInput = z.strictObject({
  daysAhead: z.number().int().min(1).max(90).default(30).describe('How many days ahead to list upcoming marketing occasions (1 to 90, default 30).'),
  timeZone: z.string().trim().min(1).max(64).refine(isValidTimeZone, 'unknown IANA time zone').default('Asia/Ho_Chi_Minh').describe('IANA time zone for best posting slots and occasion dates (default Asia/Ho_Chi_Minh).'),
});

export interface McpBrandVoiceRow {
  connectionId: string | null;
  description: string;
  useWords: string[];
  avoidWords: string[];
  emoji: boolean;
}

export interface McpBannedWordRow {
  phrase: string;
  level: 'warn' | 'block';
  reason: string | null;
  connectionIds: string[];
}

export interface McpContentIdeaRow {
  id: string;
  title: string;
  note: string | null;
  stage: 'new' | 'planned';
  origin: 'human' | 'ai';
}

export interface McpOccasionRow {
  id: string;
  kind: string;
  date: string;
}

export interface McpBestSlotChannel {
  connectionId: string;
  slots: Array<{ weekday: number; hour: number; posts: number; engagement: number }>;
}

export interface McpBrandContext {
  brandVoices: McpBrandVoiceRow[];
  bannedWords: McpBannedWordRow[];
  ideas: McpContentIdeaRow[];
  ideasTruncated: boolean;
  occasions: McpOccasionRow[];
  bestSlots: McpBestSlotChannel[];
  tainted: true;
}

function ymdInZone(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const y = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const d = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${y}-${m}-${d}`;
}

export const mcpBrandContext = defineQuery({
  name: 'social.mcp.brand_context',
  input: zMcpBrandContextInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpBrandContext> => {
    requireDraftGrant(ctx);
    const scope = await channelScope(ctx);

    const voiceRows = await ctx.trx
      .selectFrom('ludy_social.brand_voice')
      .select(['channel_connection_id', 'description', 'use_words', 'avoid_words', 'emoji'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('created_at')
      .orderBy('id')
      .limit(MCP_BRAND_VOICES_MAX)
      .execute();
    const seenVoices = new Set<string>();
    const brandVoices: McpBrandVoiceRow[] = [];
    for (const r of voiceRows) {
      const key = r.channel_connection_id ?? '';
      if (seenVoices.has(key)) continue;
      seenVoices.add(key);
      brandVoices.push({
        connectionId: r.channel_connection_id,
        description: plainLine(r.description, 600),
        useWords: (r.use_words ?? []).map((w) => plainLine(w, 40)).filter((w) => w !== '').slice(0, 20),
        avoidWords: (r.avoid_words ?? []).map((w) => plainLine(w, 40)).filter((w) => w !== '').slice(0, 20),
        emoji: r.emoji,
      });
    }
    brandVoices.sort((a, b) => (a.connectionId === null ? -1 : b.connectionId === null ? 1 : a.connectionId.localeCompare(b.connectionId)));

    const bannedRows = await ctx.trx
      .selectFrom('ludy_social.banned_word')
      .select(['phrase', 'level', 'reason', 'connection_ids'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('normalized')
      .limit(BANNED_WORDS_MAX)
      .execute();
    const bannedWords: McpBannedWordRow[] = bannedRows.map((r) => ({
      phrase: plainLine(r.phrase, 100),
      level: r.level,
      reason: optionalLine(r.reason, 200),
      connectionIds: r.connection_ids ?? [],
    }));

    const ideaRows = await ctx.trx
      .selectFrom('ludy_social.idea')
      .select(['id', 'title', 'note', 'stage', 'origin'])
      .where('org_id', '=', ctx.orgId)
      .where('stage', 'in', ['new', 'planned'])
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'desc')
      .limit(MCP_BRAND_IDEAS_MAX + 1)
      .execute();
    const ideasTruncated = ideaRows.length > MCP_BRAND_IDEAS_MAX;
    const ideas: McpContentIdeaRow[] = ideaRows.slice(0, MCP_BRAND_IDEAS_MAX).map((r) => ({
      id: r.id,
      title: plainLine(r.title, 200),
      note: optionalLine(r.note, 500),
      stage: r.stage as 'new' | 'planned',
      origin: r.origin,
    }));

    const now = new Date();
    const fromYmd = ymdInZone(now, input.timeZone);
    const toYmd = ymdInZone(new Date(now.getTime() + input.daysAhead * 86_400_000), input.timeZone);
    const occasions: McpOccasionRow[] = occasionsBetween(fromYmd, toYmd)
      .slice(0, MCP_BRAND_OCCASIONS_MAX)
      .map((o) => ({
        id: plainLine(o.id, 64),
        kind: plainLine(o.kind, 32),
        date: o.date,
      }));

    const samples = await latestMetrics(ctx.trx, ctx.orgId, { days: 90, liveOnly: true }, 500, scope);
    const slotMap = bestTimes(
      samples.map((s) => ({ connectionId: s.connectionId, publishedAt: s.publishedAt, metrics: s.metrics })),
      input.timeZone,
    );
    const bestSlots: McpBestSlotChannel[] = [...slotMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(0, MCP_BRAND_SLOTS_CHANNELS_MAX)
      .map(([connectionId, slots]) => ({
        connectionId,
        slots: slots.map((s) => ({
          weekday: s.weekday,
          hour: s.hour,
          posts: s.posts,
          engagement: Math.round(s.engagement * 100) / 100,
        })),
      }));

    return {
      brandVoices,
      bannedWords,
      ideas,
      ideasTruncated,
      occasions,
      bestSlots,
      tainted: true,
    };
  },
});

// `ludy_social_occasions` (#8177): the occasions of the campaign pack (Tết, 8/3, 20/10, Black Friday) that fall in the next `daysAhead` days (default and most 90), by day, in Vietnam's calendar: the occasion's id from a closed list, its day
// (from the lunar and solar rules of occasions.ts, never typed), the days to go, whether its wake (`social.occasion_ahead`, three weeks ahead) is open today and the name the pack's Social label gets (`Tết 2027`). It reads no tenant row and
// returns no text a person wrote, so nothing in it is tainted. A company grant's alone, holding the draft scope (the same rule as `social.mcp.brand_context`).
export const MCP_OCCASIONS_DAYS_MAX = 90;
export const zMcpOccasionsInput = z.strictObject({
  daysAhead: z.number().int().min(1).max(MCP_OCCASIONS_DAYS_MAX).default(MCP_OCCASIONS_DAYS_MAX).describe('How many days ahead to list the campaign pack\'s occasions (1 to 90, default 90), counted from today in Vietnam.'),
});
export interface McpPackOccasionRow {
  id: string;
  date: string;
  daysAway: number;
  wakeOpen: boolean;
  labelName: string;
}
export const mcpOccasions = defineQuery({
  name: 'social.mcp.occasions',
  input: zMcpOccasionsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<{ occasions: McpPackOccasionRow[]; today: string }> => {
    requireDraftGrant(ctx);
    // A query has no `ctx.now` (a command does): the clock is read here, as the wake reads do.
    const today = vietnamDayOf(new Date());
    const occasions = packOccasionsBetween(today, addDays(today, input.daysAhead)).map((o) => {
      const daysAway = daysBetween(today, o.date);
      return { id: o.id, date: o.date, daysAway, wakeOpen: isPackWakeOpen(daysAway), labelName: packLabelName(o.id, o.date) };
    });
    return { occasions, today };
  },
});

// `ludy_social_labels_list` (#8177): the org's Social labels, so Uy sees which pack label (`Tết 2027`) already exists and what else is labelled before it proposes anything. Per label its id, plain-line name, colour,
// campaign period and how many posts carry it; never who created it or its UTM fields. The name is text a member typed, so the answer is marked tainted. A company grant's alone, holding the draft scope.
export const MCP_LABELS_MAX = 100;
export const zMcpLabelsInput = z.strictObject({});
export interface McpLabelRow {
  id: string;
  name: string;
  color: string | null;
  startsOn: string | null;
  endsOn: string | null;
  postCount: number;
}
export const mcpLabels = defineQuery({
  name: 'social.mcp.labels',
  input: zMcpLabelsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx): Promise<{ labels: McpLabelRow[]; tainted: true }> => {
    requireDraftGrant(ctx);
    const rows = await ctx.query<{ id: string; name: string; color: string | null; startsOn: string | null; endsOn: string | null; postCount: number }[]>('social.label.list', {});
    const labels = rows.slice(0, MCP_LABELS_MAX).map((r) => ({
      id: r.id,
      name: plainLine(r.name, 50),
      color: r.color === null ? null : plainLine(r.color, 20),
      startsOn: r.startsOn,
      endsOn: r.endsOn,
      postCount: r.postCount,
    }));
    return { labels, tainted: true };
  },
});

// `ludy_social_queue_slots` (#8177): the open slots of one channel's queue in the next `days` days (1 to 31, default 14): the times a scheduled post of that channel could take, with the label each is kept for. It is
// the same answer the calendar's gaps use (`social.queue.open_slots`, the channel limits of #1081 included) cut to a time and a plain-line label name, so Uy can pick a day for a pack post. A company grant's alone,
// holding the draft scope; the label names are typed by members, so the answer is marked tainted.
export const MCP_QUEUE_SLOT_DAYS_DEFAULT = 14;
export const zMcpQueueSlotsInput = z.strictObject({
  connectionId: zId.describe('The channel (connectionId from ludy_social_channels).'),
  days: z.number().int().min(1).max(31).default(MCP_QUEUE_SLOT_DAYS_DEFAULT).describe('How many days ahead to look (1 to 31, default 14).'),
});
export interface McpQueueSlotRow {
  at: string;
  label: string | null;
}
export const mcpQueueSlots = defineQuery({
  name: 'social.mcp.queue_slots',
  input: zMcpQueueSlotsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<{ connectionId: string; timeZone: string | null; paused: boolean; slots: McpQueueSlotRow[]; capped: boolean; tainted: true }> => {
    requireDraftGrant(ctx);
    const from = new Date();
    const to = new Date(from.getTime() + input.days * 86_400_000);
    const open = await ctx.query<{ timeZone: string | null; paused: boolean; slots: { at: string; label: string | null }[]; capped: boolean }>('social.queue.open_slots', {
      connectionId: input.connectionId,
      from: from.toISOString(),
      to: to.toISOString(),
    });
    return {
      connectionId: input.connectionId,
      timeZone: open.timeZone,
      paused: open.paused,
      slots: open.slots.map((e) => ({ at: e.at, label: e.label === null ? null : optionalLine(e.label, 50) })),
      capped: open.capped,
      tainted: true,
    };
  },
});

export const mcpSocialQueries = [mcpPosts, mcpReviewQueue, mcpChannels, mcpChangeRequests, mcpMetricsSummary, mcpMetricsTotals, mcpMediaLibrary, mcpBrandContext, mcpOccasions, mcpLabels, mcpQueueSlots];
