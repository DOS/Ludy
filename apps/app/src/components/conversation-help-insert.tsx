// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic AI-off "Insert help article" picker for the Inbox reply composer (#13306).
// Searches published Help Center articles and appends a clean title + public URL snippet into the reply draft.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { HELP_CENTER_SEARCH_QUERY_MAX } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { errorMessage, orpc } from '../lib/api.ts';
import { TOUCH_BUTTON } from '../lib/conversation-touch.ts';
import { formatHelpArticleInboxSnippet, publicHelpArticleUrl } from '../lib/help-center-public.ts';
import { toast } from '../lib/toast.ts';
import { activeOrg } from './conversation-drafts.tsx';
import { ErrorText } from './ui.tsx';

export function ConversationHelpInsert({
  onInsert,
}: {
  onInsert: (snippet: string) => boolean;
}) {
  const t = useTranslations('helpCenter.inboxInsert');
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const orgSlug = activeOrg();

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => setDebounced(search.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [open, search]);

  const settingsQuery = useQuery({
    ...orpc.crm.helpCenter.settingsGet.queryOptions({ input: {} }),
    enabled: open && Boolean(orgSlug),
    staleTime: 60_000,
  });

  const articlesQuery = useQuery({
    ...orpc.crm.helpCenter.articleList.queryOptions({
      input: {
        status: 'published',
        publicOnly: true,
        limit: 25,
        ...(debounced ? { q: debounced } : {}),
      },
    }),
    enabled: open && Boolean(orgSlug),
    staleTime: 15_000,
  });

  const resolvedOrgSlug = settingsQuery.data?.orgSlug || orgSlug || '';
  const portalEnabled = settingsQuery.data?.enabled === true;
  const items = articlesQuery.data?.items ?? [];

  const handleSelect = (title: string, articleSlug: string) => {
    if (!resolvedOrgSlug || !portalEnabled) return;
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const url = publicHelpArticleUrl(origin, resolvedOrgSlug, articleSlug);
    const inserted = onInsert(formatHelpArticleInboxSnippet(title, url));
    if (!inserted) return;
    setOpen(false);
    toast(t('inserted'), 'success');
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={cn('h-7 gap-1.5 rounded-lg text-xs', TOUCH_BUTTON)}
            data-testid="conversation-help-insert-trigger"
          />
        }
      >
        <NavIcon name="helpCenter" className="size-3.5" />
        <span>{t('button')}</span>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" className="w-80 space-y-3 p-3" data-testid="conversation-help-insert-popover">
        <div className="flex items-center justify-between gap-2">
          <PopoverTitle className="text-xs font-semibold">{t('title')}</PopoverTitle>
          {resolvedOrgSlug && (
            <Link
              to="/$slug/help-center"
              params={{ slug: resolvedOrgSlug }}
              className="inline-flex min-h-11 items-center text-xs font-medium text-primary hover:underline md:min-h-0"
              onClick={() => setOpen(false)}
            >
              {t('openManage')}
            </Link>
          )}
        </div>

        {settingsQuery.data && !settingsQuery.data.enabled && (
          <p className="rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground">
            {t('portalOffHint')}
          </p>
        )}

        <Input
          type="search"
          aria-label={t('searchLabel')}
          placeholder={t('searchPlaceholder')}
          maxLength={HELP_CENTER_SEARCH_QUERY_MAX}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="min-h-11 text-xs md:h-9 md:min-h-9"
          data-testid="conversation-help-insert-search"
        />

        {articlesQuery.isPending && (
          <div className="space-y-2 py-2" aria-busy="true">
            <Skeleton className="h-9 w-full rounded-md" />
            <Skeleton className="h-9 w-full rounded-md" />
            <Skeleton className="h-9 w-full rounded-md" />
          </div>
        )}

        {articlesQuery.error && <ErrorText>{errorMessage(articlesQuery.error)}</ErrorText>}

        {!articlesQuery.isPending && !articlesQuery.error && items.length === 0 && (
          <p className="py-3 text-center text-xs text-muted-foreground" data-testid="conversation-help-insert-empty">
            {debounced ? t('emptySearch') : t('empty')}
          </p>
        )}

        {!articlesQuery.isPending && items.length > 0 && (
          <ul className="max-h-56 space-y-1 overflow-y-auto" data-testid="conversation-help-insert-list">
            {items.map((article) => (
              <li key={article.id}>
                <button
                  type="button"
                  disabled={!portalEnabled}
                  onClick={() => handleSelect(article.title, article.slug)}
                  className="flex min-h-11 w-full flex-col items-start rounded-md px-2.5 py-2 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 md:min-h-9"
                  data-testid={`conversation-help-insert-item-${article.slug}`}
                >
                  <span className="line-clamp-1 text-xs font-medium text-foreground">{article.title}</span>
                  {article.summary && (
                    <span className="line-clamp-1 text-xs text-muted-foreground">{article.summary}</span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  );
}
