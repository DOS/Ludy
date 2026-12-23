// SPDX-License-Identifier: AGPL-3.0-only
// Unified Ludy Inbox workspace sidebar and module-gated category panels (#11990):
// Consolidates Approvals, Social, Email, and Quotes & eSign using the shared 256px desktop sub-sidebar.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useMemo, type KeyboardEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Card } from '@ludy/ui/components/card';
import { NavIcon, type NavIconName } from '@ludy/ui/components/nav-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { Empty, LoadError, PageHeader } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { DESKTOP_SUB_SIDEBAR_WIDTH_CLASS } from '../lib/sidebar-rail.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../lib/stream-hook.ts';
import {
  aggregateInboxCounts,
  formatInboxBadge,
  isQuoteActionNeeded,
  isRecentDeclinedQuote,
  isRecentEmailIssue,
  isSignEnvelopeActionNeeded,
  sortUnifiedStream,
  visibleInboxCategories,
  type UnifiedInboxCategory,
  type UnifiedInboxCounts,
  type UnifiedStreamItem,
  type UnifiedStreamTarget,
} from '../lib/unified-inbox.ts';

const CATEGORY_ICON: Record<UnifiedInboxCategory, NavIconName> = {
  all: 'inbox',
  approvals: 'documents',
  social: 'social',
  email: 'email',
  'quotes-esign': 'signEnvelopes',
};

function categoryCount(category: UnifiedInboxCategory, counts: UnifiedInboxCounts): number {
  switch (category) {
    case 'all':
      return counts.all;
    case 'approvals':
      return counts.approvals;
    case 'social':
      return counts.social;
    case 'email':
      return counts.email;
    case 'quotes-esign':
      return counts.quotesEsign;
  }
}

export interface UnifiedInboxSidebarProps {
  slug: string;
  activeCategory: UnifiedInboxCategory;
  modules: readonly string[];
  counts: UnifiedInboxCounts;
  onSelectCategory: (category: UnifiedInboxCategory) => void;
}

export function UnifiedInboxSidebar({
  slug,
  activeCategory,
  modules,
  counts,
  onSelectCategory,
}: UnifiedInboxSidebarProps) {
  const t = useTranslations('inbox.unified');
  const tNav = useTranslations('nav');
  const categories = useMemo(() => visibleInboxCategories(modules), [modules]);
  const financeOn = modules.includes('finance');

  const handleListKeyDown = (event: KeyboardEvent<HTMLElement>, orientation: 'vertical' | 'horizontal') => {
    const prevKey = orientation === 'vertical' ? 'ArrowUp' : 'ArrowLeft';
    const nextKey = orientation === 'vertical' ? 'ArrowDown' : 'ArrowRight';
    if (event.key !== prevKey && event.key !== nextKey && event.key !== 'Home' && event.key !== 'End') return;
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-inbox-category]'));
    const idx = items.indexOf(event.target as HTMLButtonElement);
    if (idx === -1 || items.length === 0) return;
    event.preventDefault();
    let nextIdx = idx;
    if (event.key === nextKey) nextIdx = (idx + 1) % items.length;
    else if (event.key === prevKey) nextIdx = (idx - 1 + items.length) % items.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = items.length - 1;
    items[nextIdx]?.focus();
  };

  return (
    <>
      {/* Mobile category strip (>= 44px touch targets) */}
      <nav
        aria-label={t('sidebarLabel')}
        data-testid="unified-inbox-mobile-nav"
        onKeyDown={(e) => handleListKeyDown(e, 'horizontal')}
        className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border bg-sidebar px-3 py-2 md:hidden print:hidden"
      >
        {categories.map((category) => {
          const active = category === activeCategory;
          const count = categoryCount(category, counts);
          const badge = formatInboxBadge(count);
          return (
            <button
              key={category}
              type="button"
              data-inbox-category={category}
              data-testid={`inbox-mobile-tab-${category}`}
              aria-current={active ? 'page' : undefined}
              onClick={() => onSelectCategory(category)}
              className={cn(
                'inline-flex min-h-11 shrink-0 items-center gap-2 rounded-lg px-3 text-sm font-medium transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
                active
                  ? 'bg-sidebar-accent text-foreground'
                  : 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground',
              )}
            >
              <NavIcon name={CATEGORY_ICON[category]} className={cn('size-4 shrink-0', active && 'text-primary')} />
              <span>{t(`categories.${category}`)}</span>
              {badge !== null && (
                <Badge variant={active ? 'default' : 'secondary'} className="h-5 min-w-5 justify-center px-1.5 text-xs tabular-nums">
                  {badge}
                </Badge>
              )}
            </button>
          );
        })}
      </nav>

      {/* Desktop 256px sub-sidebar (shared DESKTOP_SUB_SIDEBAR_WIDTH_CLASS token) */}
      <aside
        aria-label={t('sidebarLabel')}
        data-testid="unified-inbox-sidebar"
        className={cn(
          'sticky top-12 hidden h-[calc(100dvh-3rem)] shrink-0 flex-col border-r border-sidebar-border bg-sidebar md:flex print:hidden',
          DESKTOP_SUB_SIDEBAR_WIDTH_CLASS,
        )}
      >
        <div className="border-b border-sidebar-border/70 px-4 py-3.5">
          <p className="text-sm font-semibold text-foreground">{t('workspaceTitle')}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('workspaceSubtitle')}</p>
        </div>

        <nav
          aria-label={t('categoriesLabel')}
          onKeyDown={(e) => handleListKeyDown(e, 'vertical')}
          className="flex flex-1 flex-col gap-1 overflow-y-auto p-2.5"
        >
          {categories.map((category) => {
            const active = category === activeCategory;
            const count = categoryCount(category, counts);
            const badge = formatInboxBadge(count);
            return (
              <button
                key={category}
                type="button"
                data-inbox-category={category}
                data-testid={`inbox-category-${category}`}
                aria-current={active ? 'page' : undefined}
                onClick={() => onSelectCategory(category)}
                className={cn(
                  'group flex min-h-11 w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm font-medium transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
                  active
                    ? 'bg-sidebar-accent text-foreground'
                    : 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground',
                )}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <NavIcon
                    name={CATEGORY_ICON[category]}
                    className={cn('size-4 shrink-0', active ? 'text-primary' : 'text-muted-foreground group-hover:text-foreground')}
                  />
                  <span className="truncate">{t(`categories.${category}`)}</span>
                </span>
                {badge !== null && (
                  <Badge
                    variant={active ? 'default' : 'secondary'}
                    data-testid={`inbox-category-badge-${category}`}
                    className="h-5 min-w-5 shrink-0 justify-center px-1.5 text-xs tabular-nums"
                  >
                    {badge}
                  </Badge>
                )}
              </button>
            );
          })}

          {financeOn && (
            <div className="mt-4 border-t border-sidebar-border/70 pt-3">
              <p className="px-3 pb-1.5 text-xs font-medium tracking-wide text-subtle-foreground uppercase">
                {t('shortcutsHeading')}
              </p>
              <Link
                to="/$slug/documents"
                params={{ slug }}
                className="flex min-h-10 items-center gap-2.5 rounded-lg px-3 py-2 text-sm text-muted-foreground transition-colors hover:bg-sidebar-accent/60 hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
              >
                <NavIcon name="documents" className="size-4 shrink-0" />
                <span className="truncate">{tNav('documentsAll')}</span>
              </Link>
              <Link
                to="/$slug/vouchers"
                params={{ slug }}
                className="flex min-h-10 items-center gap-2.5 rounded-lg px-3 py-2 text-sm text-muted-foreground transition-colors hover:bg-sidebar-accent/60 hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
              >
                <NavIcon name="vouchers" className="size-4 shrink-0" />
                <span className="truncate">{tNav('vouchers')}</span>
              </Link>
            </div>
          )}
        </nav>
      </aside>
    </>
  );
}

function StreamRowSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="space-y-2" aria-busy="true" data-testid="unified-inbox-skeleton">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex min-h-[68px] items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3">
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-3 w-72 max-w-full" />
          </div>
          <Skeleton className="h-5 w-20 shrink-0 rounded-full" />
        </div>
      ))}
    </div>
  );
}

export interface UnifiedInboxLiveData {
  readonly counts: UnifiedInboxCounts;
  readonly streamItems: readonly UnifiedStreamItem[];
  readonly socialConversations: readonly {
    id: string;
    kind: string;
    status: string;
    preview: string;
    subject?: string | null | undefined;
    unread: boolean;
    lastMessageAt: string | null;
    channel: { displayName: string; provider: string };
    contact: { displayName: string | null; partyName: string | null; idTail: string };
  }[];
  readonly socialAttentionChannels: readonly { connectionId: string; provider: string; displayName: string; status: string }[];
  readonly socialAttentionPosts: readonly { postId: string; excerpt: string; updatedAt: string }[];
  readonly socialReviewPosts: readonly { postId: string; title: string | null; excerpt: string; submittedAt: string }[];
  readonly emailIssues: readonly {
    id: string;
    toAddress: string | null;
    status: string;
    templateKey: string;
    errorCode: string | null;
    updatedAt: string;
  }[];
  readonly emailReplies: readonly {
    id: string;
    subject?: string | null | undefined;
    preview: string;
    unread: boolean;
    lastMessageAt: string | null;
    contact: { displayName: string | null; partyName: string | null; idTail: string };
  }[];
  readonly quotes: readonly {
    id: string;
    dealId: string;
    dealTitle: string;
    partyName: string;
    number: string | null;
    status: string;
    total: string;
    currency?: string | undefined;
    updatedAt: string;
  }[];
  readonly signEnvelopes: readonly {
    id: string;
    title: string;
    status: string;
    declinedAt?: string | null | undefined;
    declineAcknowledgedAt?: string | null | undefined;
    updatedAt: string;
  }[];
  readonly loading: {
    social: boolean;
    email: boolean;
    quotesEsign: boolean;
  };
  readonly errors: {
    social: unknown;
    email: unknown;
    quotesEsign: unknown;
  };
  readonly refetch: {
    social: () => void;
    email: () => void;
    quotesEsign: () => void;
  };
}

export function useUnifiedInboxData({
  modules,
  activeCategory,
  isManager,
  pendingApprovalsCount,
  failedJobsCount,
  bookCurrency,
}: {
  modules: readonly string[];
  activeCategory: UnifiedInboxCategory;
  isManager: boolean;
  pendingApprovalsCount: number;
  failedJobsCount: number;
  bookCurrency: string;
}): UnifiedInboxLiveData {
  const t = useTranslations('inbox.unified');
  const f = useFormat();
  const live = useStreamLive();

  const socialOn = modules.includes('social');
  const emailOn = modules.includes('email');
  const crmOn = modules.includes('crm');
  const signOn = modules.includes('sign');

  const needSocialDetails = socialOn && (activeCategory === 'all' || activeCategory === 'social');
  const needEmailIssues = emailOn && isManager;
  const needQuotesSent = crmOn && activeCategory === 'quotes-esign';
  const needSignActive = signOn && (activeCategory === 'all' || activeCategory === 'quotes-esign');

  const socialCountsQuery = useQuery({
    ...orpc.conversations.counts.queryOptions({ input: {} }),
    enabled: socialOn,
    staleTime: 30_000,
    refetchInterval: pollEvery(live, 30_000, SAFETY_POLL_MS),
  });

  const socialConversationsQuery = useQuery({
    ...orpc.conversations.list.queryOptions({ input: { status: 'new', limit: 20 } }),
    enabled: needSocialDetails,
    staleTime: 30_000,
    refetchInterval: pollEvery(live, 30_000, SAFETY_POLL_MS),
  });

  const socialAttentionQuery = useQuery({
    ...orpc.social.attentionInbox.queryOptions({ input: {} }),
    enabled: socialOn,
    staleTime: 30_000,
    refetchInterval: pollEvery(live, 30_000, SAFETY_POLL_MS),
  });

  const socialReviewsQuery = useQuery({
    ...orpc.social.reviewInbox.queryOptions({ input: {} }),
    enabled: socialOn,
    staleTime: 30_000,
    refetchInterval: pollEvery(live, 30_000, SAFETY_POLL_MS),
  });

  const emailBouncedQuery = useQuery({
    ...orpc.email.messages.queryOptions({ input: { status: 'bounced', limit: 20, offset: 0 } }),
    enabled: needEmailIssues,
    staleTime: 30_000,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  const emailComplainedQuery = useQuery({
    ...orpc.email.messages.queryOptions({ input: { status: 'complained', limit: 20, offset: 0 } }),
    enabled: needEmailIssues,
    staleTime: 30_000,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  const emailFailedQuery = useQuery({
    ...orpc.email.messages.queryOptions({ input: { status: 'failed', limit: 20, offset: 0 } }),
    enabled: needEmailIssues,
    staleTime: 30_000,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  const emailRepliesQuery = useQuery({
    ...orpc.conversations.list.queryOptions({ input: { kind: 'email', status: 'new', limit: 20 } }),
    enabled: emailOn && activeCategory === 'email',
    staleTime: 30_000,
    refetchInterval: pollEvery(live, 30_000, SAFETY_POLL_MS),
  });

  const quotesDeclinedQuery = useQuery({
    ...orpc.crm.quotes.list.queryOptions({ input: { status: 'declined', limit: 20 } }),
    enabled: crmOn,
    staleTime: 30_000,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  const quotesSentQuery = useQuery({
    ...orpc.crm.quotes.list.queryOptions({ input: { status: 'sent', limit: 20 } }),
    enabled: needQuotesSent,
    staleTime: 30_000,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  const signDeclinedQuery = useQuery({
    ...orpc.sign.envelope.list.queryOptions({ input: { status: 'declined', limit: 20 } }),
    enabled: signOn,
    staleTime: 30_000,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  const signInProgressQuery = useQuery({
    ...orpc.sign.envelope.list.queryOptions({ input: { status: 'in_progress', limit: 20 } }),
    enabled: needSignActive,
    staleTime: 30_000,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  const signSentQuery = useQuery({
    ...orpc.sign.envelope.list.queryOptions({ input: { status: 'sent', limit: 20 } }),
    enabled: needSignActive,
    staleTime: 30_000,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  const socialConversations = socialConversationsQuery.data?.conversations ?? [];
  const socialAttentionChannels = socialAttentionQuery.data?.channels ?? [];
  const socialAttentionPosts = socialAttentionQuery.data?.posts ?? [];
  const socialReviewPosts = socialReviewsQuery.data?.items ?? [];

  const emailIssues = useMemo(() => {
    const merged = [
      ...(emailBouncedQuery.data?.messages ?? []),
      ...(emailComplainedQuery.data?.messages ?? []),
      ...(emailFailedQuery.data?.messages ?? []),
    ].filter((msg) => isRecentEmailIssue(msg));
    return merged.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }, [emailBouncedQuery.data?.messages, emailComplainedQuery.data?.messages, emailFailedQuery.data?.messages]);

  const emailIssuesTotal = emailIssues.length;

  const emailReplies = emailRepliesQuery.data?.conversations ?? [];

  const recentDeclinedQuotes = useMemo(
    () => (quotesDeclinedQuery.data?.items ?? []).filter((q) => isRecentDeclinedQuote(q)),
    [quotesDeclinedQuery.data?.items],
  );

  const quotes = useMemo(() => {
    const sent = needQuotesSent ? (quotesSentQuery.data?.items ?? []) : [];
    const seen = new Set<string>();
    const combined = [];
    for (const q of [...recentDeclinedQuotes, ...sent]) {
      if (seen.has(q.id) || !isQuoteActionNeeded(q)) continue;
      seen.add(q.id);
      combined.push(q);
    }
    return combined;
  }, [recentDeclinedQuotes, quotesSentQuery.data?.items, needQuotesSent]);

  const unacknowledgedSignDeclines = useMemo(
    () => (signDeclinedQuery.data?.items ?? []).filter((env) => isSignEnvelopeActionNeeded(env)),
    [signDeclinedQuery.data?.items],
  );

  const signEnvelopes = useMemo(() => {
    const active = [
      ...unacknowledgedSignDeclines,
      ...(signInProgressQuery.data?.items ?? []),
      ...(signSentQuery.data?.items ?? []),
    ];
    const seen = new Set<string>();
    const combined = [];
    for (const env of active) {
      if (seen.has(env.id) || !isSignEnvelopeActionNeeded(env)) continue;
      seen.add(env.id);
      combined.push(env);
    }
    return combined;
  }, [unacknowledgedSignDeclines, signInProgressQuery.data?.items, signSentQuery.data?.items]);

  const recentDeclinedQuotesCount = recentDeclinedQuotes.length;

  const counts = useMemo(
    () =>
      aggregateInboxCounts({
        modules,
        pendingApprovals: pendingApprovalsCount,
        failedJobs: failedJobsCount,
        socialUnread: socialCountsQuery.data?.new ?? 0,
        socialAttention: socialAttentionQuery.data?.total ?? 0,
        socialReviews: socialReviewsQuery.data?.total ?? 0,
        emailIssues: emailIssuesTotal,
        quotesAction: recentDeclinedQuotesCount,
        esignAction: unacknowledgedSignDeclines.length,
      }),
    [
      modules,
      pendingApprovalsCount,
      failedJobsCount,
      socialCountsQuery.data?.new,
      socialAttentionQuery.data?.total,
      socialReviewsQuery.data?.total,
      emailIssuesTotal,
      recentDeclinedQuotesCount,
      unacknowledgedSignDeclines.length,
    ],
  );

  const streamItems = useMemo<UnifiedStreamItem[]>(() => {
    const items: UnifiedStreamItem[] = [];

    if (socialOn) {
      for (const conv of socialConversations.slice(0, 5)) {
        const contactName = conv.contact.partyName ?? conv.contact.displayName ?? conv.contact.idTail;
        items.push({
          id: `social-conv:${conv.id}`,
          source: 'social',
          title: contactName,
          subtitle: conv.subject || conv.preview || conv.channel.displayName,
          badge: t('badges.social'),
          tone: conv.unread ? 'warning' : 'default',
          timestamp: conv.lastMessageAt,
          target: { to: '/$slug/social/inbox', search: { c: conv.id } },
        });
      }
      for (const post of socialAttentionPosts.slice(0, 3)) {
        items.push({
          id: `social-post:${post.postId}`,
          source: 'social',
          title: post.excerpt || t('social.postNeedsAttention'),
          subtitle: t('social.postNeedsAttentionHint'),
          badge: t('badges.attention'),
          tone: 'destructive',
          timestamp: post.updatedAt,
          target: { to: '/$slug/social/$id', id: post.postId },
        });
      }
    }

    if (emailOn && isManager) {
      for (const msg of emailIssues.slice(0, 5)) {
        items.push({
          id: `email-msg:${msg.id}`,
          source: 'email',
          title: msg.toAddress ?? msg.templateKey,
          subtitle: msg.errorCode ? `${msg.templateKey} · ${msg.errorCode}` : msg.templateKey,
          badge: t(`email.statuses.${msg.status}` as 'email.statuses.bounced'),
          tone: 'destructive',
          timestamp: msg.updatedAt,
          target: { to: '/$slug/email' },
        });
      }
    }

    if (crmOn) {
      for (const q of recentDeclinedQuotes.slice(0, 5)) {
        items.push({
          id: `crm-quote:${q.id}`,
          source: 'quote',
          title: `${q.number ? `${q.number} · ` : ''}${q.partyName}`,
          subtitle: `${q.dealTitle} · ${f.money(q.total, q.currency ?? bookCurrency)}`,
          badge: t('quotesEsign.quoteDeclined'),
          tone: 'warning',
          timestamp: q.updatedAt,
          target: { to: '/$slug/deals/$dealId', dealId: q.dealId },
        });
      }
    }

    if (signOn) {
      for (const env of signEnvelopes.slice(0, 5)) {
        items.push({
          id: `sign-env:${env.id}`,
          source: 'esign',
          title: env.title,
          subtitle: t(`quotesEsign.signStatuses.${env.status}` as 'quotesEsign.signStatuses.sent'),
          badge: t('badges.esign'),
          tone: env.status === 'declined' ? 'destructive' : 'default',
          timestamp: env.updatedAt,
          target: { to: '/$slug/sign/envelopes/$id', id: env.id },
        });
      }
    }

    return sortUnifiedStream(items).slice(0, 12);
  }, [
    socialOn,
    emailOn,
    isManager,
    crmOn,
    signOn,
    socialConversations,
    socialAttentionPosts,
    emailIssues,
    recentDeclinedQuotes,
    signEnvelopes,
    t,
    f,
    bookCurrency,
  ]);

  return {
    counts,
    streamItems,
    socialConversations,
    socialAttentionChannels,
    socialAttentionPosts,
    socialReviewPosts,
    emailIssues,
    emailReplies,
    quotes,
    signEnvelopes,
    loading: {
      social:
        socialOn &&
        (socialConversationsQuery.isLoading || socialAttentionQuery.isLoading || socialReviewsQuery.isLoading),
      email:
        (needEmailIssues &&
          (emailBouncedQuery.isLoading || emailComplainedQuery.isLoading || emailFailedQuery.isLoading)) ||
        (emailOn && activeCategory === 'email' && emailRepliesQuery.isLoading),
      quotesEsign:
        (crmOn && (quotesDeclinedQuery.isLoading || (needQuotesSent && quotesSentQuery.isLoading))) ||
        (signOn && (signDeclinedQuery.isLoading || signInProgressQuery.isLoading || signSentQuery.isLoading)),
    },
    errors: {
      social: socialConversationsQuery.error ?? socialAttentionQuery.error ?? socialReviewsQuery.error ?? null,
      email:
        (needEmailIssues ? (emailBouncedQuery.error ?? emailComplainedQuery.error ?? emailFailedQuery.error) : null) ??
        emailRepliesQuery.error ??
        null,
      quotesEsign:
        quotesDeclinedQuery.error ??
        (needQuotesSent ? quotesSentQuery.error : null) ??
        signDeclinedQuery.error ??
        signInProgressQuery.error ??
        signSentQuery.error ??
        null,
    },
    refetch: {
      social: () => {
        void socialConversationsQuery.refetch();
        void socialAttentionQuery.refetch();
        void socialReviewsQuery.refetch();
      },
      email: () => {
        if (needEmailIssues) {
          void emailBouncedQuery.refetch();
          void emailComplainedQuery.refetch();
          void emailFailedQuery.refetch();
        }
        if (emailOn && activeCategory === 'email') void emailRepliesQuery.refetch();
      },
      quotesEsign: () => {
        if (crmOn) {
          void quotesDeclinedQuery.refetch();
          if (needQuotesSent) void quotesSentQuery.refetch();
        }
        if (signOn) {
          void signDeclinedQuery.refetch();
          void signInProgressQuery.refetch();
          void signSentQuery.refetch();
        }
      },
    },
  };
}

function StreamItemLink({
  slug,
  target,
  title,
}: {
  slug: string;
  target: UnifiedStreamTarget;
  title: string;
}) {
  const linkClass =
    'inline-flex min-h-11 max-w-full items-center truncate rounded-sm text-sm font-medium text-foreground hover:text-link focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-0';
  switch (target.to) {
    case '/$slug/social/inbox':
      return (
        <Link to="/$slug/social/inbox" params={{ slug }} search={target.search} className={linkClass}>
          {title}
        </Link>
      );
    case '/$slug/social/$id':
      return (
        <Link to="/$slug/social/$id" params={{ slug, id: target.id }} className={linkClass}>
          {title}
        </Link>
      );
    case '/$slug/email':
      return (
        <Link to="/$slug/email" params={{ slug }} className={linkClass}>
          {title}
        </Link>
      );
    case '/$slug/deals/$dealId':
      return (
        <Link to="/$slug/deals/$dealId" params={{ slug, dealId: target.dealId }} className={linkClass}>
          {title}
        </Link>
      );
    case '/$slug/sign/envelopes/$id':
      return (
        <Link to="/$slug/sign/envelopes/$id" params={{ slug, id: target.id }} className={linkClass}>
          {title}
        </Link>
      );
  }
}

export function UnifiedAllSummaryStrip({
  slug,
  streamItems,
  onOpenCategory,
}: {
  slug: string;
  streamItems: readonly UnifiedStreamItem[];
  onOpenCategory: (category: UnifiedInboxCategory) => void;
}) {
  const t = useTranslations('inbox.unified');
  const f = useFormat();

  if (streamItems.length === 0) return null;

  return (
    <Card className="mb-5 p-4" data-testid="unified-all-stream">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-foreground">{t('allStream.title')}</h2>
          <p className="text-xs text-muted-foreground">{t('allStream.subtitle')}</p>
        </div>
        <span className="text-xs font-medium text-muted-foreground tabular-nums">
          {t('allStream.count', { count: streamItems.length })}
        </span>
      </div>
      <ul className="divide-y divide-border/70">
        {streamItems.map((item) => {
          const targetCategory: UnifiedInboxCategory =
            item.source === 'social' ? 'social' : item.source === 'email' ? 'email' : 'quotes-esign';
          return (
            <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 first:pt-0 last:pb-0">
              <div className="min-w-0 flex-1">
                <StreamItemLink slug={slug} target={item.target} title={item.title} />
                <p className="truncate text-xs text-muted-foreground">{item.subtitle}</p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {item.timestamp && (
                  <span className="text-xs text-subtle-foreground tabular-nums">{f.dateTime(item.timestamp)}</span>
                )}
                <button
                  type="button"
                  onClick={() => onOpenCategory(targetCategory)}
                  className="inline-flex min-h-11 items-center rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-8"
                >
                  <Badge variant={item.tone === 'destructive' ? 'destructive' : item.tone === 'warning' ? 'secondary' : 'outline'}>
                    {item.badge}
                  </Badge>
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

export function SocialInboxCategoryPanel({
  slug,
  data,
}: {
  slug: string;
  data: UnifiedInboxLiveData;
}) {
  const t = useTranslations('inbox.unified');
  const f = useFormat();

  const totalItems =
    data.socialConversations.length +
    data.socialAttentionChannels.length +
    data.socialAttentionPosts.length +
    data.socialReviewPosts.length;

  return (
    <div className="space-y-4" data-testid="unified-inbox-social-panel">
      <PageHeader
        title={t('social.title')}
        subtitle={t('social.subtitle')}
        actions={
          <Link
            to="/$slug/social/inbox"
            params={{ slug }}
            className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-border bg-card px-3.5 text-sm font-medium text-foreground transition-colors hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            <NavIcon name="social" className="size-4" />
            {t('social.openFull')}
          </Link>
        }
      />

      {Boolean(data.errors.social) && (
        <LoadError error={data.errors.social} refetch={data.refetch.social} isFetching={data.loading.social} />
      )}

      {data.loading.social ? (
        <StreamRowSkeleton rows={4} />
      ) : totalItems === 0 && !data.errors.social ? (
        <Empty title={t('social.emptyTitle')} hint={t('social.emptyHint')} />
      ) : totalItems === 0 ? null : (
        <div className="space-y-4">
          {data.socialConversations.length > 0 && (
            <Card className="p-4">
              <h2 className="mb-3 text-sm font-semibold text-foreground">{t('social.conversationsHeading')}</h2>
              <ul className="divide-y divide-border/70">
                {data.socialConversations.map((conv) => {
                  const name = conv.contact.partyName ?? conv.contact.displayName ?? conv.contact.idTail;
                  return (
                    <li key={conv.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                      <div className="min-w-0 flex-1">
                        <Link
                          to="/$slug/social/inbox"
                          params={{ slug }}
                          search={{ c: conv.id }}
                          className="inline-flex min-h-11 max-w-full items-center truncate rounded-sm text-sm font-medium text-foreground hover:text-link focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-0"
                        >
                          {name}
                        </Link>
                        <p className="truncate text-xs text-muted-foreground">
                          {conv.channel.displayName} · {conv.subject || conv.preview}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {conv.lastMessageAt && (
                          <span className="text-xs text-subtle-foreground tabular-nums">{f.dateTime(conv.lastMessageAt)}</span>
                        )}
                        <Badge variant={conv.unread ? 'default' : 'secondary'}>{conv.status}</Badge>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </Card>
          )}

          {(data.socialAttentionChannels.length > 0 || data.socialAttentionPosts.length > 0) && (
            <Card className="p-4">
              <h2 className="mb-3 text-sm font-semibold text-foreground">{t('social.attentionHeading')}</h2>
              <ul className="divide-y divide-border/70">
                {data.socialAttentionChannels.map((ch) => (
                  <li key={ch.connectionId} className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                    <div className="min-w-0 flex-1">
                      <Link
                        to="/$slug/social/channels"
                        params={{ slug }}
                        className="inline-flex min-h-11 max-w-full items-center truncate rounded-sm text-sm font-medium text-foreground hover:text-link focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-0"
                      >
                        {ch.displayName}
                      </Link>
                      <p className="text-xs text-muted-foreground">{ch.provider}</p>
                    </div>
                    <Badge variant="destructive">{ch.status}</Badge>
                  </li>
                ))}
                {data.socialAttentionPosts.map((post) => (
                  <li key={post.postId} className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                    <div className="min-w-0 flex-1">
                      <Link
                        to="/$slug/social/$id"
                        params={{ slug, id: post.postId }}
                        className="inline-flex min-h-11 max-w-full items-center truncate rounded-sm text-sm font-medium text-foreground hover:text-link focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-0"
                      >
                        {post.excerpt || t('social.postNeedsAttention')}
                      </Link>
                      <p className="text-xs text-muted-foreground">{f.dateTime(post.updatedAt)}</p>
                    </div>
                    <Badge variant="destructive">{t('badges.attention')}</Badge>
                  </li>
                ))}
              </ul>
            </Card>
          )}

          {data.socialReviewPosts.length > 0 && (
            <Card className="p-4">
              <h2 className="mb-3 text-sm font-semibold text-foreground">{t('social.reviewsHeading')}</h2>
              <ul className="divide-y divide-border/70">
                {data.socialReviewPosts.map((post) => (
                  <li key={post.postId} className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                    <div className="min-w-0 flex-1">
                      <Link
                        to="/$slug/social/$id"
                        params={{ slug, id: post.postId }}
                        className="inline-flex min-h-11 max-w-full items-center truncate rounded-sm text-sm font-medium text-foreground hover:text-link focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-0"
                      >
                        {post.title || post.excerpt}
                      </Link>
                      <p className="text-xs text-muted-foreground">{f.dateTime(post.submittedAt)}</p>
                    </div>
                    <Badge variant="secondary">{t('badges.review')}</Badge>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}

export function EmailInboxCategoryPanel({
  slug,
  isManager,
  roleLoaded,
  socialOn,
  data,
}: {
  slug: string;
  isManager: boolean;
  roleLoaded: boolean;
  socialOn: boolean;
  data: UnifiedInboxLiveData;
}) {
  const t = useTranslations('inbox.unified');
  const f = useFormat();
  const totalItems = data.emailIssues.length + data.emailReplies.length;

  return (
    <div className="space-y-4" data-testid="unified-inbox-email-panel">
      <PageHeader
        title={t('email.title')}
        subtitle={t('email.subtitle')}
        actions={
          <Link
            to="/$slug/email"
            params={{ slug }}
            className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-border bg-card px-3.5 text-sm font-medium text-foreground transition-colors hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            <NavIcon name="email" className="size-4" />
            {t('email.openFull')}
          </Link>
        }
      />

      {roleLoaded && !isManager && (
        <p className="rounded-lg border border-border bg-muted/40 px-3.5 py-2.5 text-xs text-muted-foreground" data-testid="email-managers-only-hint">
          {t('email.managersOnlyHint')}
        </p>
      )}

      {Boolean(data.errors.email) && (
        <LoadError error={data.errors.email} refetch={data.refetch.email} isFetching={data.loading.email} />
      )}

      {!roleLoaded || data.loading.email ? (
        <StreamRowSkeleton rows={4} />
      ) : totalItems === 0 && !data.errors.email ? (
        <Empty title={t('email.emptyTitle')} hint={t('email.emptyHint')} />
      ) : totalItems === 0 ? null : (
        <div className="space-y-4">
          {data.emailReplies.length > 0 && (
            <Card className="p-4">
              <h2 className="mb-3 text-sm font-semibold text-foreground">{t('email.repliesHeading')}</h2>
              <ul className="divide-y divide-border/70">
                {data.emailReplies.map((reply) => {
                  const name = reply.contact.partyName ?? reply.contact.displayName ?? reply.contact.idTail;
                  return (
                    <li key={reply.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                      <div className="min-w-0 flex-1">
                        {socialOn ? (
                          <Link
                            to="/$slug/social/inbox"
                            params={{ slug }}
                            search={{ c: reply.id }}
                            className="inline-flex min-h-11 max-w-full items-center truncate rounded-sm text-sm font-medium text-foreground hover:text-link focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-0"
                          >
                            {reply.subject || name}
                          </Link>
                        ) : (
                          <Link
                            to="/$slug/email"
                            params={{ slug }}
                            className="inline-flex min-h-11 max-w-full items-center truncate rounded-sm text-sm font-medium text-foreground hover:text-link focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-0"
                          >
                            {reply.subject || name}
                          </Link>
                        )}
                        <p className="truncate text-xs text-muted-foreground">
                          {name} · {reply.preview}
                        </p>
                      </div>
                      {reply.lastMessageAt && (
                        <span className="shrink-0 text-xs text-subtle-foreground tabular-nums">{f.dateTime(reply.lastMessageAt)}</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </Card>
          )}

          {data.emailIssues.length > 0 && (
            <Card className="p-4">
              <h2 className="mb-3 text-sm font-semibold text-foreground">{t('email.alertsHeading')}</h2>
              <ul className="divide-y divide-border/70">
                {data.emailIssues.map((msg) => (
                  <li key={msg.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                    <div className="min-w-0 flex-1">
                      <Link
                        to="/$slug/email"
                        params={{ slug }}
                        className="inline-flex min-h-11 max-w-full items-center truncate rounded-sm text-sm font-medium text-foreground hover:text-link focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-0"
                      >
                        {msg.toAddress ?? msg.templateKey}
                      </Link>
                      <p className="truncate text-xs text-muted-foreground">
                        {msg.templateKey}
                        {msg.errorCode ? ` · ${msg.errorCode}` : ''}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="text-xs text-subtle-foreground tabular-nums">{f.dateTime(msg.updatedAt)}</span>
                      <Badge variant="destructive">{t(`email.statuses.${msg.status}` as 'email.statuses.bounced')}</Badge>
                    </div>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}

export function QuotesEsignCategoryPanel({
  slug,
  modules,
  bookCurrency,
  data,
}: {
  slug: string;
  modules: readonly string[];
  bookCurrency: string;
  data: UnifiedInboxLiveData;
}) {
  const t = useTranslations('inbox.unified');
  const f = useFormat();
  const crmOn = modules.includes('crm');
  const signOn = modules.includes('sign');
  const totalItems = (crmOn ? data.quotes.length : 0) + (signOn ? data.signEnvelopes.length : 0);

  return (
    <div className="space-y-4" data-testid="unified-inbox-quotes-esign-panel">
      <PageHeader
        title={t('quotesEsign.title')}
        subtitle={t('quotesEsign.subtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {crmOn && (
              <Link
                to="/$slug/quotes"
                params={{ slug }}
                className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-border bg-card px-3.5 text-sm font-medium text-foreground transition-colors hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
              >
                {t('quotesEsign.openQuotes')}
              </Link>
            )}
            {signOn && (
              <Link
                to="/$slug/sign/envelopes"
                params={{ slug }}
                className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-border bg-card px-3.5 text-sm font-medium text-foreground transition-colors hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
              >
                {t('quotesEsign.openEsign')}
              </Link>
            )}
          </div>
        }
      />

      {Boolean(data.errors.quotesEsign) && (
        <LoadError error={data.errors.quotesEsign} refetch={data.refetch.quotesEsign} isFetching={data.loading.quotesEsign} />
      )}

      {data.loading.quotesEsign ? (
        <StreamRowSkeleton rows={4} />
      ) : totalItems === 0 && !data.errors.quotesEsign ? (
        <Empty title={t('quotesEsign.emptyTitle')} hint={t('quotesEsign.emptyHint')} />
      ) : totalItems === 0 ? null : (
        <div className="space-y-4">
          {crmOn && data.quotes.length > 0 && (
            <Card className="p-4">
              <h2 className="mb-3 text-sm font-semibold text-foreground">{t('quotesEsign.quotesHeading')}</h2>
              <ul className="divide-y divide-border/70">
                {data.quotes.map((quote) => (
                  <li key={quote.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                    <div className="min-w-0 flex-1">
                      <Link
                        to="/$slug/deals/$dealId"
                        params={{ slug, dealId: quote.dealId }}
                        className="inline-flex min-h-11 max-w-full items-center truncate rounded-sm text-sm font-medium text-foreground hover:text-link focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-0"
                      >
                        {quote.number ? `${quote.number} · ` : ''}
                        {quote.partyName}
                      </Link>
                      <p className="truncate text-xs text-muted-foreground">
                        {quote.dealTitle} · {f.money(quote.total, quote.currency ?? bookCurrency)}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="text-xs text-subtle-foreground tabular-nums">{f.dateTime(quote.updatedAt)}</span>
                      <Badge variant={quote.status === 'declined' ? 'destructive' : 'secondary'}>
                        {quote.status === 'declined' ? t('quotesEsign.quoteDeclined') : t('quotesEsign.quoteSent')}
                      </Badge>
                    </div>
                  </li>
                ))}
              </ul>
            </Card>
          )}

          {signOn && data.signEnvelopes.length > 0 && (
            <Card className="p-4">
              <h2 className="mb-3 text-sm font-semibold text-foreground">{t('quotesEsign.esignHeading')}</h2>
              <ul className="divide-y divide-border/70">
                {data.signEnvelopes.map((env) => (
                  <li key={env.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                    <div className="min-w-0 flex-1">
                      <Link
                        to="/$slug/sign/envelopes/$id"
                        params={{ slug, id: env.id }}
                        className="inline-flex min-h-11 max-w-full items-center truncate rounded-sm text-sm font-medium text-foreground hover:text-link focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-0"
                      >
                        {env.title}
                      </Link>
                      <p className="text-xs text-muted-foreground">{t('quotesEsign.esignReviewHint')}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="text-xs text-subtle-foreground tabular-nums">{f.dateTime(env.updatedAt)}</span>
                      <Badge variant={env.status === 'declined' ? 'destructive' : 'secondary'}>
                        {t(`quotesEsign.signStatuses.${env.status}` as 'quotesEsign.signStatuses.sent')}
                      </Badge>
                    </div>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}
