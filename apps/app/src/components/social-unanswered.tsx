// SPDX-License-Identifier: AGPL-3.0-only
// The platform comments nobody has answered yet, on a post's row, board card and calendar chip (#3298, plan docs/plan/conversations.md section 11). One read for the
// whole screen (`kernel.conversation.post_counts` asks for every published post shown at once, never one query a row); the provider hands each row its own number.
// The number is the reader's own (the database shows a member only the threads of the channels they may use); it carries no text and no name. When the read fails
// (conversations unavailable, a role that may not read) the rows show nothing, and the screen is as it was.
import { keepPreviousData, useQueries } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { buttonVariants } from '@ludy/ui/components/button';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { cn } from '@ludy/ui/lib/utils';
import { CONVERSATION_POST_COUNTS_MAX, type ConversationPostTotal } from '@ludy/kernel-contract';
import { orpc } from '../lib/api.ts';

// A minute: the Inbox polls faster, but a post list is a place to plan, not to answer, and the badge only points at the post's Bình luận tab.
const REFRESH_MS = 60_000;

interface CountedPost {
  id: string;
  variants: ReadonlyArray<{ connectionId: string; status: string; externalPostId: string | null }>;
}

export interface PostRef {
  connectionId: string;
  externalPostId: string;
}

const key = (r: PostRef): string => `${r.connectionId}\n${r.externalPostId}`;

/** The platform posts the comments sit under: each published channel of the posts shown, once (#3298). */
export function postRefsOf(posts: readonly CountedPost[]): PostRef[] {
  const refs = new Map<string, PostRef>();
  for (const p of posts) {
    for (const v of p.variants) {
      if (v.status !== 'published' || !v.externalPostId) continue;
      const ref = { connectionId: v.connectionId, externalPostId: v.externalPostId };
      refs.set(key(ref), ref);
    }
  }
  return [...refs.values()];
}

/** The refs in reads of at most what the kernel takes at once: a screen of up to 200 posts on several channels is a few reads, never a silent cut. */
export function readsOf(refs: readonly PostRef[]): PostRef[][] {
  const reads: PostRef[][] = [];
  for (let i = 0; i < refs.length; i += CONVERSATION_POST_COUNTS_MAX) reads.push(refs.slice(i, i + CONVERSATION_POST_COUNTS_MAX));
  return reads;
}

/** Each post's number of unanswered threads: the sum over its published channels; a post with none is left out (#3298). */
export function unansweredByPost(posts: readonly CountedPost[], counts: ReadonlyArray<PostRef & { unanswered: number }>): Map<string, number> {
  const by = new Map(counts.map((c) => [key(c), c.unanswered]));
  const out = new Map<string, number>();
  for (const p of posts) {
    let n = 0;
    const seen = new Set<string>();
    for (const v of p.variants) {
      if (v.status !== 'published' || !v.externalPostId) continue;
      const k = key({ connectionId: v.connectionId, externalPostId: v.externalPostId });
      if (seen.has(k)) continue;
      seen.add(k);
      n += by.get(k) ?? 0;
    }
    if (n > 0) out.set(p.id, n);
  }
  return out;
}

export interface PostChannelCommentTotal {
  connectionId: string;
  externalPostId: string;
  total: number;
  unanswered: number;
  pending: number;
  resolved: number;
}

export interface PostCommentSummary {
  total: number;
  channels: PostChannelCommentTotal[];
}

/** Picks the Inbox tab that actually holds comment threads for a channel post. */
export function preferredCommentStatus(ch: Pick<PostChannelCommentTotal, 'unanswered' | 'pending' | 'resolved'>): 'new' | 'pending' | 'resolved' {
  if (ch.unanswered > 0) return 'new';
  if (ch.pending > 0) return 'pending';
  return 'resolved';
}

/** Each post's total synced comment_thread counts across its published channels, ordered with unanswered work first (#13687). */
export function commentTotalsByPost(
  posts: readonly CountedPost[],
  counts: ReadonlyArray<PostRef & { unanswered: number }>,
  totals: readonly ConversationPostTotal[],
): Map<string, PostCommentSummary> {
  const unansweredByKey = new Map(counts.map((c) => [key(c), c.unanswered]));
  const totalByKey = new Map(totals.map((c) => [key(c), c]));
  const out = new Map<string, PostCommentSummary>();
  for (const p of posts) {
    let sum = 0;
    const seen = new Set<string>();
    const channels: PostChannelCommentTotal[] = [];
    for (const v of p.variants) {
      if (v.status !== 'published' || !v.externalPostId) continue;
      const ref = { connectionId: v.connectionId, externalPostId: v.externalPostId };
      const k = key(ref);
      if (seen.has(k)) continue;
      seen.add(k);
      const t = totalByKey.get(k);
      if (!t || t.total <= 0) continue;
      sum += t.total;
      channels.push({
        connectionId: ref.connectionId,
        externalPostId: ref.externalPostId,
        total: t.total,
        unanswered: unansweredByKey.get(k) ?? 0,
        pending: t.pending,
        resolved: t.resolved,
      });
    }
    if (sum > 0 && channels.length > 0) {
      channels.sort((a, b) => b.unanswered - a.unanswered || b.total - a.total);
      out.set(p.id, { total: sum, channels });
    }
  }
  return out;
}

const Unanswered = createContext<ReadonlyMap<string, number>>(new Map());
const CommentTotals = createContext<ReadonlyMap<string, PostCommentSummary>>(new Map());

export function UnansweredProvider({ posts, includeTotal = false, children }: { posts: readonly CountedPost[]; includeTotal?: boolean; children: ReactNode }) {
  const reads = useMemo(() => readsOf(postRefsOf(posts)), [posts]);
  // keepPreviousData: a page or month change asks again, and the badges stay until the new numbers come instead of blinking out.
  const answers = useQueries({
    queries: reads.map((refs) => ({
      ...orpc.conversations.postCounts.queryOptions({ input: includeTotal ? { posts: refs, includeTotal: true } : { posts: refs } }),
      retry: false,
      refetchInterval: REFRESH_MS,
      placeholderData: keepPreviousData,
    })),
  });
  // A read that failed shows nothing, even when an earlier answer is still held: a number out of date for as long as the connection is down is worse than none.
  // The answers array is new on every render; what changed is told by when each read last brought data and whether it failed.
  const fresh = answers.map((a) => `${a.dataUpdatedAt}:${a.isError ? 'x' : ''}:${a.data?.counts?.length ?? 0}:${a.data?.totals?.length ?? 0}`).join(',');
  const flatCounts = useMemo(() => answers.flatMap((a) => (a.isError ? [] : (a.data?.counts ?? []))), [fresh]); // eslint-disable-line react-hooks/exhaustive-deps
  const flatTotals = useMemo(() => (includeTotal ? answers.flatMap((a) => (a.isError ? [] : (a.data?.totals ?? []))) : []), [includeTotal, fresh]); // eslint-disable-line react-hooks/exhaustive-deps
  const byPost = useMemo(() => unansweredByPost(posts, flatCounts), [posts, flatCounts]);
  const totalsByPost = useMemo(() => (includeTotal ? commentTotalsByPost(posts, flatCounts, flatTotals) : new Map<string, PostCommentSummary>()), [includeTotal, posts, flatCounts, flatTotals]);
  return (
    <Unanswered.Provider value={byPost}>
      <CommentTotals.Provider value={totalsByPost}>{children}</CommentTotals.Provider>
    </Unanswered.Provider>
  );
}

/** "N bình luận chưa trả lời" for a post, or nothing when it has none or the count is not known. */
export function UnansweredComments({ postId }: { postId: string }) {
  const t = useTranslations('social');
  const count = useContext(Unanswered).get(postId) ?? 0;
  if (count <= 0) return null;
  return (
    <Badge variant="warning" data-testid="unanswered-comments">
      {t('unansweredComments', { count })}
    </Badge>
  );
}

/** Compact comment count badge and 1-click Inbox deep-link for a published post with synced comment_thread conversations (#13687). */
export function PostCommentInboxLinks({
  postId,
  slug,
  names,
  perChannel = false,
}: {
  postId: string;
  slug: string;
  names?: ReadonlyMap<string, string>;
  perChannel?: boolean;
}) {
  const t = useTranslations('social');
  const summary = useContext(CommentTotals).get(postId);
  const firstChannel = summary?.channels[0];
  if (!summary || summary.total <= 0 || !firstChannel) return null;
  const targets = perChannel ? summary.channels : [firstChannel];
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5" data-testid="post-comment-bridge">
      <Badge variant="secondary" className="gap-1 tabular-nums" data-testid="post-comment-count">
        <NavIcon name="comments" className="size-3 shrink-0" />
        {t('commentCount', { count: summary.total })}
      </Badge>
      {targets.map((ch) => {
        const status = preferredCommentStatus(ch);
        const channelName = names?.get(ch.connectionId);
        const showChannelSuffix = perChannel && summary.channels.length > 1 && Boolean(channelName);
        const ariaLabel = !showChannelSuffix && summary.channels.length > 1 && channelName
          ? t('openCommentsInInboxChannel', { channel: channelName })
          : undefined;
        return (
          <Link
            key={`${ch.connectionId}:${ch.externalPostId}`}
            to="/$slug/social/inbox"
            params={{ slug }}
            search={{
              kind: 'comment_thread',
              channel: ch.connectionId,
              post: ch.externalPostId,
              ...(status !== 'new' ? { status } : {}),
            }}
            aria-label={ariaLabel}
            data-testid="post-open-in-inbox"
            className={cn(
              buttonVariants({ variant: 'outline', size: 'xs' }),
              'gap-1 max-md:min-h-11 max-md:px-3 pointer-coarse:min-h-11',
            )}
          >
            <NavIcon name="inbox" className="size-3 shrink-0" />
            <span>{showChannelSuffix ? `${t('openCommentsInInbox')} (${channelName})` : t('openCommentsInInbox')}</span>
          </Link>
        );
      })}
    </span>
  );
}
