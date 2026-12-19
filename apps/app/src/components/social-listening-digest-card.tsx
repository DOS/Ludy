// SPDX-License-Identifier: AGPL-3.0-only
// Compact in-app Weekly Sentiment & Review Digest card for /$slug/social/listening (#10226).
// Deterministic only: works 100% with AI off, zero coworker chat UI.
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { SocialListeningWeeklyDigest } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { LoadError } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { formatWeeklyListeningDigestText, getWeeklyDigestTakeawayKey } from '../lib/social-listening.ts';

function StarIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn('size-3.5 shrink-0', className)}
    >
      <polygon points="12 2.5 14.9 8.4 21.4 9.3 16.7 13.9 17.8 20.4 12 17.3 6.2 20.4 7.3 13.9 2.6 9.3 9.1 8.4 12 2.5" />
    </svg>
  );
}

function CopyIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn('size-3.5 shrink-0', className)}
    >
      <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </svg>
  );
}

function CheckIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn('size-3.5 shrink-0', className)}
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

function formatDeltaInt(delta: number, formatNumber: (n: number) => string): string {
  if (delta > 0) return `+${formatNumber(delta)}`;
  if (delta < 0) return `-${formatNumber(Math.abs(delta))}`;
  return '0';
}

function formatDeltaRating(delta: number): string {
  const fixed = Math.abs(delta).toFixed(1);
  if (delta > 0) return `+${fixed}`;
  if (delta < 0) return `-${fixed}`;
  return '0.0';
}

export function SocialListeningDigestCard({
  slug,
  digest,
  isLoading,
  error,
  isFetching,
  onRetry,
  onInspectItem,
  onSelectKeyword,
  activeKeyword,
}: {
  slug: string;
  digest: SocialListeningWeeklyDigest | undefined;
  isLoading: boolean;
  error: unknown;
  isFetching: boolean;
  onRetry: () => void;
  onInspectItem: (itemId: string) => void;
  onSelectKeyword?: ((keyword: string) => void) | undefined;
  activeKeyword?: string | undefined;
}) {
  const t = useTranslations('social.listening');
  const localeRaw = useLocale();
  const locale: 'vi' | 'en' = localeRaw.startsWith('en') ? 'en' : 'vi';
  const f = useFormat();
  const [expanded, setExpanded] = useState(true);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopySummary = async () => {
    if (!digest) return;
    const summaryText = formatWeeklyListeningDigestText(digest, locale);
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(summaryText);
        setCopied(true);
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          setCopied(false);
          copyTimerRef.current = null;
        }, 2500);
      }
    } catch {
      // Clipboard unavailable in restricted contexts.
    }
  };

  const isEmpty = Boolean(digest && digest.total === 0 && digest.unresolvedUrgentCount === 0);
  const takeawayKey = digest ? getWeeklyDigestTakeawayKey(digest) : null;
  const bodyId = 'listening-weekly-digest-body';

  return (
    <Card className="block p-4" data-testid="listening-digest-card">
      <section aria-labelledby="listening-weekly-digest-heading" className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-0.5">
            <h2 id="listening-weekly-digest-heading" className="text-sm font-semibold text-foreground">
              {t('digest.heading')}
            </h2>
            <p className="text-xs text-muted-foreground">
              {digest
                ? t('digest.windowRange', {
                    from: f.date(digest.windowStart),
                    to: f.date(digest.windowEnd),
                  })
                : t('digest.subtitle')}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {digest && !isEmpty && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11"
                data-testid="listening-digest-copy-button"
                onClick={() => {
                  void handleCopySummary();
                }}
              >
                {copied ? <CheckIcon className="mr-1.5" /> : <CopyIcon className="mr-1.5" />}
                {copied ? t('digest.copiedButton') : t('digest.copyButton')}
              </Button>
            )}
            <Link
              to="/$slug/social/notifications"
              params={{ slug }}
              className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'max-md:min-h-11')}
              data-testid="listening-digest-notifications-link"
            >
              {t('digest.emailSettingsLink')}
            </Link>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="max-md:min-h-11"
              aria-expanded={expanded}
              aria-controls={expanded ? bodyId : undefined}
              data-testid="listening-digest-toggle"
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded ? t('digest.collapse') : t('digest.expand')}
            </Button>
          </div>
        </div>

        <span role="status" aria-live="polite" className="sr-only" data-testid="listening-digest-copy-status">
          {copied ? t('digest.copiedAnnouncement') : ''}
        </span>

        {expanded && (
          <div id={bodyId} className="space-y-4">
            {isLoading ? (
              <div className="space-y-3" data-testid="listening-digest-loading">
                <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                  <Skeleton className="h-16 w-full" />
                  <Skeleton className="h-16 w-full" />
                  <Skeleton className="h-16 w-full" />
                  <Skeleton className="h-16 w-full" />
                </div>
              </div>
            ) : error ? (
              <LoadError error={error} refetch={onRetry} isFetching={isFetching} />
            ) : !digest || isEmpty ? (
              <div
                className="rounded-lg border border-dashed border-border bg-muted/20 px-4 py-5 text-center"
                data-testid="listening-digest-empty"
              >
                <p className="text-sm font-medium text-foreground">{t('digest.emptyTitle')}</p>
                <p className="mt-1 text-xs text-muted-foreground">{t('digest.emptyHint')}</p>
              </div>
            ) : (
              <>
                {takeawayKey && takeawayKey !== 'empty' && (
                  <p
                    className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-foreground"
                    data-testid="listening-digest-takeaway"
                  >
                    {t(`digest.takeaways.${takeawayKey}`, {
                      unresolved: digest.unresolvedUrgentCount,
                      negativeDelta: Math.abs(digest.negativeDelta),
                      total: digest.total,
                    })}
                  </p>
                )}

                {/* 7d vs prior 7d summary metrics */}
                <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4" data-testid="listening-digest-metrics">
                  <div className="rounded-lg border border-border bg-muted/30 px-3 py-2.5">
                    <p className="text-xs text-muted-foreground">{t('digest.totalLabel')}</p>
                    <div className="mt-1 flex flex-wrap items-baseline gap-2">
                      <span
                        className="text-lg font-semibold tabular-nums text-foreground"
                        data-testid="listening-digest-total"
                      >
                        {f.number(digest.total)}
                      </span>
                      <Badge variant="secondary" className="tabular-nums" data-testid="listening-digest-total-delta">
                        {t('digest.vsPrior7d', { delta: formatDeltaInt(digest.totalDelta, f.number) })}
                      </Badge>
                    </div>
                  </div>

                  <div className="rounded-lg border border-border bg-muted/30 px-3 py-2.5">
                    <p className="text-xs text-muted-foreground">{t('digest.negativeLabel')}</p>
                    <div className="mt-1 flex flex-wrap items-baseline gap-2">
                      <span
                        className={cn(
                          'text-lg font-semibold tabular-nums',
                          digest.negativeAndUrgent > 0 ? 'text-destructive' : 'text-foreground',
                        )}
                        data-testid="listening-digest-negative"
                      >
                        {f.number(digest.negativeAndUrgent)}
                      </span>
                      <Badge
                        variant={
                          digest.negativeDelta > 0
                            ? 'destructive'
                            : digest.negativeDelta < 0
                              ? 'success'
                              : 'secondary'
                        }
                        className="tabular-nums"
                        data-testid="listening-digest-negative-delta"
                      >
                        {t('digest.vsPrior7d', { delta: formatDeltaInt(digest.negativeDelta, f.number) })}
                      </Badge>
                    </div>
                  </div>

                  <div className="rounded-lg border border-border bg-muted/30 px-3 py-2.5">
                    <p className="text-xs text-muted-foreground">{t('digest.avgRatingLabel')}</p>
                    {digest.avgRating !== null && digest.reviewCount > 0 ? (
                      <div className="mt-1 flex flex-wrap items-center gap-1.5" data-testid="listening-digest-rating">
                        <StarIcon className="text-warning" />
                        <span className="text-lg font-semibold tabular-nums text-foreground">
                          {digest.avgRating.toFixed(1)} / 5
                        </span>
                        <span className="text-xs text-muted-foreground">
                          ({t('trends.ratedCount', { count: digest.reviewCount })})
                        </span>
                        {digest.ratingDelta !== null && (
                          <Badge
                            variant={
                              digest.ratingDelta > 0
                                ? 'success'
                                : digest.ratingDelta < 0
                                  ? 'warning'
                                  : 'secondary'
                            }
                            className="tabular-nums"
                            data-testid="listening-digest-rating-delta"
                          >
                            {formatDeltaRating(digest.ratingDelta)}
                          </Badge>
                        )}
                      </div>
                    ) : (
                      <p className="mt-1 text-sm text-muted-foreground" data-testid="listening-digest-rating-empty">
                        {t('trends.noRatings')}
                      </p>
                    )}
                  </div>

                  <div className="rounded-lg border border-border bg-muted/30 px-3 py-2.5">
                    <p className="text-xs text-muted-foreground">{t('digest.unresolvedLabel')}</p>
                    <div className="mt-1 flex flex-wrap items-baseline gap-2">
                      <span
                        className={cn(
                          'text-lg font-semibold tabular-nums',
                          digest.unresolvedUrgentCount > 0 ? 'text-destructive' : 'text-foreground',
                        )}
                        data-testid="listening-digest-unresolved"
                      >
                        {f.number(digest.unresolvedUrgentCount)}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {digest.unresolvedUrgentCount > 0
                          ? t('digest.unresolvedActionHint')
                          : t('digest.unresolvedClear')}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Compact sentiment breakdown */}
                <div className="flex flex-wrap items-center gap-1.5" data-testid="listening-digest-sentiments">
                  <Badge variant="success" className="tabular-nums">
                    {t('sentiments.positive')}: {f.number(digest.sentiment.positive)}
                  </Badge>
                  <Badge variant="secondary" className="tabular-nums">
                    {t('sentiments.neutral')}: {f.number(digest.sentiment.neutral)}
                  </Badge>
                  <Badge variant="warning" className="tabular-nums">
                    {t('sentiments.negative')}: {f.number(digest.sentiment.negative)}
                  </Badge>
                  <Badge variant="destructive" className="tabular-nums">
                    {t('sentiments.urgent_complaint')}: {f.number(digest.sentiment.urgent_complaint)}
                  </Badge>
                  {digest.sentiment.unclassified > 0 && (
                    <Badge variant="outline" className="tabular-nums">
                      {t('sentiments.unclassified')}: {f.number(digest.sentiment.unclassified)}
                    </Badge>
                  )}
                </div>

                {/* Top unresolved urgent / negative items (click to inspect in ListeningDetailSheet) */}
                {digest.topUrgentItems.length > 0 && (
                  <div className="space-y-2 border-t border-border pt-3" data-testid="listening-digest-urgent-section">
                    <h3 className="text-xs font-semibold text-foreground">{t('digest.topUrgentHeading')}</h3>
                    <ul className="space-y-2" data-testid="listening-digest-urgent-list">
                      {digest.topUrgentItems.map((item) => (
                        <li key={item.id}>
                          <button
                            type="button"
                            className="flex w-full flex-col gap-1.5 rounded-lg border border-border bg-background p-3 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
                            data-testid={`listening-digest-urgent-item-${item.id}`}
                            onClick={() => onInspectItem(item.id)}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant={item.sentiment === 'urgent_complaint' ? 'destructive' : 'warning'}>
                                  {t(`sentiments.${item.sentiment}`)}
                                </Badge>
                                <Badge variant="outline">{item.platform}</Badge>
                                <Badge variant="outline">{t(`itemKinds.${item.itemKind}`)}</Badge>
                                {item.rating !== null && (
                                  <Badge
                                    variant={item.rating <= 2 ? 'destructive' : 'secondary'}
                                    aria-label={t('ratingAria', { rating: item.rating })}
                                  >
                                    <StarIcon className="size-3" />
                                    <span>{item.rating}/5</span>
                                  </Badge>
                                )}
                              </div>
                              <span className="text-xs text-subtle-foreground">{f.dateTime(item.publishedAt)}</span>
                            </div>
                            <p className="line-clamp-2 text-sm break-words text-foreground">{item.snippet}</p>
                            {item.authorName && (
                              <span className="text-xs text-muted-foreground">{item.authorName}</span>
                            )}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* Top 5 keywords & top 5 platforms */}
                {(digest.topKeywords.length > 0 || digest.topPlatforms.length > 0) && (
                  <div className="grid gap-3 border-t border-border pt-3 sm:grid-cols-2">
                    <div className="space-y-1.5" data-testid="listening-digest-keywords">
                      <h3 className="text-xs font-semibold text-foreground">{t('digest.topKeywordsHeading')}</h3>
                      {digest.topKeywords.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5">
                          {digest.topKeywords.map((entry) => {
                            const isActive =
                              Boolean(activeKeyword) &&
                              activeKeyword!.trim().toLowerCase() === entry.keyword.trim().toLowerCase();
                            return onSelectKeyword ? (
                              <Button
                                key={entry.keyword}
                                type="button"
                                size="sm"
                                variant={isActive ? 'secondary' : 'outline'}
                                aria-pressed={isActive}
                                className="max-md:min-h-11 gap-1.5"
                                data-testid={`listening-digest-keyword-${entry.keyword}`}
                                onClick={() => onSelectKeyword(entry.keyword)}
                              >
                                <span>{entry.keyword}</span>
                                <Badge variant={isActive ? 'brand' : 'secondary'} className="tabular-nums">
                                  {f.number(entry.count)}
                                </Badge>
                              </Button>
                            ) : (
                              <Badge key={entry.keyword} variant="secondary" className="tabular-nums">
                                {entry.keyword} ({f.number(entry.count)})
                              </Badge>
                            );
                          })}
                        </div>
                      ) : (
                        <p className="text-xs text-muted-foreground">{t('trends.noKeywords')}</p>
                      )}
                    </div>

                    <div className="space-y-1.5" data-testid="listening-digest-platforms">
                      <h3 className="text-xs font-semibold text-foreground">{t('digest.topPlatformsHeading')}</h3>
                      {digest.topPlatforms.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5">
                          {digest.topPlatforms.map((entry) => (
                            <Badge key={entry.platform} variant="outline" className="tabular-nums">
                              {entry.platform}: {f.number(entry.count)}
                            </Badge>
                          ))}
                        </div>
                      ) : (
                        <p className="text-xs text-muted-foreground">{t('trends.noPlatforms')}</p>
                      )}
                    </div>
                  </div>
                )}

                <p className="text-xs text-muted-foreground">{t('digest.mondayEmailNote')}</p>
              </>
            )}
          </div>
        )}
      </section>
    </Card>
  );
}
