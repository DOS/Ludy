// SPDX-License-Identifier: AGPL-3.0-only
// Quick per-post performance preview and deterministic top-performing indicator (#10272) for Calendar, Posts list,
// and Board. Uses one batched social.metrics.forPosts read per screen (zero calls when no published posts are visible)
// and computes engagement rates with @ludy/mod-social/contract so every surface matches Reports.
import { keepPreviousData, useQueries } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { SOCIAL_POST_METRICS_MAX, type SocialPostPerformance, type SocialPostPerformanceVariant } from '@ludy/kernel-contract';
import { engagementRate, engagementRateOf, engagementRatePercent, type EngagementRate } from '@ludy/mod-social/contract';
import { Badge } from '@ludy/ui/components/badge';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { cn } from '@ludy/ui/lib/utils';
import { PlatformBrandIcon } from './platform-brand-icon.tsx';
import { FORMAT_LOCALE, type Locale } from '../i18n/locale.ts';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { providerName } from '../lib/social.ts';

const STALE_MS = 60_000;
const EMPTY_MAP: ReadonlyMap<string, SocialPostPerformance> = new Map();

export type PerformancePreviewMode = 'default' | 'compact' | 'chip-condensed' | 'chip-month';

export interface PerformancePreviewPost {
  id: string;
  variants: ReadonlyArray<{
    id: string;
    connectionId: string;
    provider: string;
    status: string;
    outperforming?: boolean | undefined;
  }>;
}

/** Deduplicated, sorted IDs of posts that have at least one published variant. */
export function publishedPostIdsOf(posts: readonly PerformancePreviewPost[]): string[] {
  const ids = new Set<string>();
  for (const post of posts) {
    if (post.variants.some((v) => v.status === 'published')) ids.add(post.id);
  }
  return [...ids].sort();
}

/** Splits deduplicated, sorted post IDs into bounded chunks accepted by social.metrics.forPosts. */
export function chunkPostIds(postIds: readonly string[]): string[][] {
  const unique = [...new Set(postIds.filter((id) => id.length > 0))].sort();
  if (unique.length === 0) return [];
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += SOCIAL_POST_METRICS_MAX) {
    chunks.push(unique.slice(i, i + SOCIAL_POST_METRICS_MAX));
  }
  return chunks;
}

const compactFormats = new Map<string, Intl.NumberFormat>();
function compactDecimalFormat(locale: Locale, maxDigits: number): Intl.NumberFormat {
  const key = `${locale}|${maxDigits}`;
  let fmt = compactFormats.get(key);
  if (!fmt) {
    fmt = new Intl.NumberFormat(FORMAT_LOCALE[locale], { maximumFractionDigits: maxDigits });
    compactFormats.set(key, fmt);
  }
  return fmt;
}

/** Compact count for dense strips ("420", "1,2K" in vi / "1.2K" in en, "12K", "1,5M"). */
export function formatCompactCount(value: number, locale: Locale): string {
  if (!Number.isFinite(value)) return '-';
  const abs = Math.abs(value);
  if (abs < 1000) return compactDecimalFormat(locale, 0).format(Math.round(value));
  if (abs < 999_500) {
    const thousands = value / 1000;
    const digits = Math.abs(thousands) < 10 ? 1 : 0;
    return `${compactDecimalFormat(locale, digits).format(thousands)}K`;
  }
  const millions = value / 1_000_000;
  const digits = Math.abs(millions) < 10 ? 1 : 0;
  return `${compactDecimalFormat(locale, digits).format(millions)}M`;
}

export type PrimaryReachMetric = { kind: 'reach' | 'views' | 'impressions'; value: number };

/** Chooses the headline exposure count for a post or variant: reach first, then views, then impressions. */
export function primaryReachMetric(counts: { reach?: number | null; views?: number | null; impressions?: number | null }): PrimaryReachMetric | null {
  if (typeof counts.reach === 'number' && Number.isFinite(counts.reach)) return { kind: 'reach', value: counts.reach };
  if (typeof counts.views === 'number' && Number.isFinite(counts.views)) return { kind: 'views', value: counts.views };
  if (typeof counts.impressions === 'number' && Number.isFinite(counts.impressions)) return { kind: 'impressions', value: counts.impressions };
  return null;
}

/**
 * Batched lookup of latest post performance for visible published posts.
 * Deduplicates and sorts IDs, issues 0 RPC calls when publishedPostIds is empty or orgSlug is blank.
 */
export function usePostPerformanceMap(orgSlug: string, publishedPostIds: readonly string[]): ReadonlyMap<string, SocialPostPerformance> {
  const normalizedKey = useMemo(() => [...new Set(publishedPostIds.filter((id) => id.length > 0))].sort().join(','), [publishedPostIds]);
  const chunks = useMemo(() => (orgSlug && normalizedKey ? chunkPostIds(normalizedKey.split(',')) : []), [orgSlug, normalizedKey]);
  const answers = useQueries({
    queries: chunks.map((postIds) => ({
      ...orpc.social.metrics.forPosts.queryOptions({ input: { postIds } }),
      retry: false,
      staleTime: STALE_MS,
      placeholderData: keepPreviousData,
    })),
  });
  const fresh = answers.map((a) => `${a.dataUpdatedAt}:${a.status}:${a.isPlaceholderData ? 'p' : ''}`).join(',');
  return useMemo(() => {
    if (chunks.length === 0) return EMPTY_MAP;
    const map = new Map<string, SocialPostPerformance>();
    for (const answer of answers) {
      if (answer.isError || !answer.data) continue;
      for (const item of answer.data) map.set(item.postId, item);
    }
    return map;
    // answers is a fresh array every render; normalizedKey and fresh track post set, dataUpdatedAt, status, and placeholder transitions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [normalizedKey, chunks.length, fresh]);
}

const PostPerformanceContext = createContext<ReadonlyMap<string, SocialPostPerformance>>(EMPTY_MAP);

export function PostPerformanceProvider({ slug, posts, children }: { slug: string; posts: readonly PerformancePreviewPost[]; children: ReactNode }) {
  const publishedIds = useMemo(() => publishedPostIdsOf(posts), [posts]);
  const byPost = usePostPerformanceMap(slug, publishedIds);
  return <PostPerformanceContext.Provider value={byPost}>{children}</PostPerformanceContext.Provider>;
}

export function usePostPerformance(postId: string): SocialPostPerformance | undefined {
  return useContext(PostPerformanceContext).get(postId);
}

function SparkIcon({ className }: { className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="currentColor" className={cn('size-3 shrink-0', className)}>
      <path d="M8 1.5l1.65 4.2 4.35.65-3.2 3.05.8 4.35L8 11.65l-3.6 2.1.8-4.35L2 6.35l4.35-.65L8 1.5z" />
    </svg>
  );
}

function EyeIcon({ className }: { className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className={cn('size-3 shrink-0', className)}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M1.5 8s2.5-4.25 6.5-4.25S14.5 8 14.5 8s-2.5 4.25-6.5 4.25S1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="2" />
    </svg>
  );
}

function HeartIcon({ className }: { className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className={cn('size-3 shrink-0', className)}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M8 13.25S2.25 9.7 2.25 5.65A3.15 3.15 0 0 1 8 3.9a3.15 3.15 0 0 1 5.75 1.75C13.75 9.7 8 13.25 8 13.25z" />
    </svg>
  );
}

function LinkIcon({ className }: { className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className={cn('size-3 shrink-0', className)}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M6.5 9.5l3-3m-4.25.25L3.7 8.3a2.5 2.5 0 1 0 3.54 3.54l1.55-1.55m-.04-4.54l1.55-1.55a2.5 2.5 0 1 1 3.54 3.54l-1.55 1.55" />
    </svg>
  );
}

const VARIANT_METRIC_KEYS = ['reach', 'views', 'impressions', 'reactions', 'comments', 'shares', 'saves', 'clicks'] as const;

function formatRateText(rate: EngagementRate | null | undefined, formatNumber: (n: number) => string): string | null {
  if (!rate || !Number.isFinite(rate.rate)) return null;
  return `${formatNumber(engagementRatePercent(rate))}%`;
}

function VariantBreakdown({
  variant,
  names,
}: {
  variant: SocialPostPerformanceVariant;
  names: ReadonlyMap<string, string>;
}) {
  const t = useTranslations('social');
  const f = useFormat();
  const channelLabel = variant.channelName || names.get(variant.connectionId) || providerName(variant.provider);
  const rate = engagementRate(variant.metrics);
  const rateText = formatRateText(rate, f.number);
  const visibleMetrics = VARIANT_METRIC_KEYS.filter((k) => typeof variant.metrics[k] === 'number' && Number.isFinite(variant.metrics[k]));
  const hasAny = visibleMetrics.length > 0 || (variant.shortLinkClicks !== null && variant.shortLinkClicks > 0);
  return (
    <li className="space-y-1.5 rounded-md border bg-muted/30 p-2.5" data-testid="post-performance-channel-row">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <PlatformBrandIcon provider={variant.provider} size="sm" className="size-3.5 shrink-0" />
          <span className="truncate text-xs font-medium text-foreground">{channelLabel}</span>
        </div>
        {variant.outperforming && (
          <Badge variant="success" className="h-5 px-1.5 py-0 text-xs">
            <SparkIcon className="size-3" />
            {t('postPerformance.topBadge')}
          </Badge>
        )}
      </div>
      {hasAny ? (
        <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
          {visibleMetrics.map((key) => (
            <div key={key} className="flex items-baseline justify-between gap-1">
              <dt className="truncate text-subtle-foreground">{t(`metric.${key}`)}</dt>
              <dd className="font-medium text-foreground tabular-nums">{f.number(variant.metrics[key] as number)}</dd>
            </div>
          ))}
          {variant.shortLinkClicks !== null && (
            <div className="flex items-baseline justify-between gap-1">
              <dt className="truncate text-subtle-foreground">{t('postPerformance.shortLinkClicks')}</dt>
              <dd className="font-medium text-foreground tabular-nums">{f.number(variant.shortLinkClicks)}</dd>
            </div>
          )}
          {rateText && (
            <div className="col-span-2 flex items-baseline justify-between gap-1 border-t border-border/60 pt-1">
              <dt className="text-subtle-foreground">
                {t('engagementRate.label')}
                {rate?.basis === 'impressions' ? ` (${t('engagementRate.byImpressions')})` : ''}
              </dt>
              <dd className="font-semibold text-foreground tabular-nums">{rateText}</dd>
            </div>
          )}
        </dl>
      ) : (
        <p className="text-xs text-subtle-foreground">{t('postPerformance.pending')}</p>
      )}
      {variant.capturedAt && <p className="text-xs text-subtle-foreground">{t('postPerformance.updatedAt', { when: f.dateTime(variant.capturedAt) })}</p>}
    </li>
  );
}

/**
 * Compact inline performance preview + deterministic "Nổi bật" / "Top" indicator + accessible breakdown popover
 * for published posts on Posts list, Calendar (Chip, DayDialog), and Board.
 */
export function SocialPostPerformancePreview({
  post,
  slug,
  names,
  performance,
  mode = 'default',
  interactive = true,
  className,
}: {
  post: PerformancePreviewPost;
  slug: string;
  names: ReadonlyMap<string, string>;
  performance?: SocialPostPerformance | null | undefined;
  mode?: PerformancePreviewMode;
  interactive?: boolean;
  className?: string;
}) {
  const t = useTranslations('social');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const fromContext = usePostPerformance(post.id);
  const perf = performance !== undefined ? (performance ?? undefined) : fromContext;

  const hasPublished = post.variants.some((v) => v.status === 'published');
  if (!hasPublished && !perf) return null;

  const isOutperforming = Boolean(perf?.outperforming || post.variants.some((v) => v.status === 'published' && v.outperforming === true));
  const hasMetrics = Boolean(perf?.hasMetrics);
  const primary = perf ? primaryReachMetric(perf) : null;
  const engagementValue = perf?.engagement ?? null;
  const fallbackClicks = engagementValue === null && perf !== undefined && perf.shortLinkClicks !== null && perf.shortLinkClicks > 0 ? perf.shortLinkClicks : null;
  const rate = perf ? (perf.engagementRate ?? (perf.variants.length > 0 ? engagementRateOf(perf.variants.map((v) => v.metrics)) : null)) : null;
  const rateText = formatRateText(rate, f.number);

  const primaryCompact = primary ? formatCompactCount(primary.value, locale) : null;
  const engagementCompact = engagementValue !== null ? formatCompactCount(engagementValue, locale) : fallbackClicks !== null ? formatCompactCount(fallbackClicks, locale) : null;
  const hasVisiblePill = isOutperforming || Boolean(primaryCompact) || Boolean(engagementCompact) || Boolean(rateText);

  if ((!hasMetrics && !isOutperforming) || !hasVisiblePill) {
    if (mode !== 'default' || perf === undefined) return null;
    const pendingContent = (
      <span className="inline-flex items-center gap-1 text-xs text-subtle-foreground" data-testid="post-performance-pending">
        {t('postPerformance.pending')}
      </span>
    );
    if (!interactive) return pendingContent;
    return (
      <Popover>
        <PopoverTrigger
          render={
            <button
              type="button"
              data-testid="post-performance-trigger"
              aria-label={t('postPerformance.openPendingLabel')}
              className={cn(
                'inline-flex items-center justify-center gap-1 rounded-full border border-border/70 bg-muted/40 px-2 py-0.5 text-xs text-subtle-foreground transition-colors hover:border-ring/60 hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none pointer-coarse:min-h-11 pointer-coarse:min-w-11 max-md:min-h-11 max-md:min-w-11',
                className,
              )}
            />
          }
        >
          {pendingContent}
        </PopoverTrigger>
        <PopoverContent align="end" data-testid="post-performance-popover" className="space-y-3 p-3.5">
          <PopoverTitle>{t('postPerformance.title')}</PopoverTitle>
          <p className="text-xs text-muted-foreground">{t('postPerformance.pendingHint')}</p>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2.5 text-xs">
            <Link to="/$slug/social/$id" params={{ slug, id: post.id }} className="inline-flex items-center font-medium text-link hover:underline pointer-coarse:min-h-11 max-md:min-h-11">
              {t('postPerformance.viewPost')}
            </Link>
            <Link to="/$slug/reports" params={{ slug }} search={{ area: 'posts' }} className="inline-flex items-center text-muted-foreground hover:text-foreground hover:underline pointer-coarse:min-h-11 max-md:min-h-11">
              {t('postPerformance.viewReports')}
            </Link>
          </div>
        </PopoverContent>
      </Popover>
    );
  }

  const summaryParts: string[] = [];
  if (isOutperforming) summaryParts.push(t('postPerformance.topBadge'));
  if (primary && primaryCompact) {
    const key = primary.kind === 'reach' ? 'postPerformance.reachShort' : primary.kind === 'views' ? 'postPerformance.viewsShort' : 'postPerformance.impressionsShort';
    summaryParts.push(t(key, { value: primaryCompact }));
  }
  if (engagementValue !== null && engagementCompact) {
    summaryParts.push(t('postPerformance.engagementShort', { value: engagementCompact }));
  } else if (fallbackClicks !== null && engagementCompact) {
    summaryParts.push(t('postPerformance.shortLinkClicksShort', { value: engagementCompact }));
  }
  if (rateText) summaryParts.push(t('postPerformance.rateShort', { rate: rateText }));
  const summaryLabel = summaryParts.join(' · ');

  const isMonthChip = mode === 'chip-month';
  const isChip = mode === 'chip-month' || mode === 'chip-condensed';
  const isFallbackClick = engagementValue === null && fallbackClicks !== null;

  const pillInner = (
    <>
      {isOutperforming && (
        <Badge variant="success" data-testid="post-outperforming-badge" className="h-5 shrink-0 gap-0.5 px-1.5 py-0 text-xs">
          <SparkIcon className="size-3" />
          <span>{t('postPerformance.topBadge')}</span>
        </Badge>
      )}
      {primary && primaryCompact && (
        <span className="inline-flex shrink-0 items-center gap-0.5 tabular-nums" data-testid="post-performance-reach">
          <EyeIcon className={isChip ? 'size-2.5 text-subtle-foreground' : 'size-3 text-subtle-foreground'} />
          <span>{primaryCompact}</span>
        </span>
      )}
      {!isMonthChip && engagementCompact && (
        <span
          className="inline-flex shrink-0 items-center gap-0.5 tabular-nums"
          data-testid={isFallbackClick ? 'post-performance-clicks' : 'post-performance-engagement'}
        >
          {isFallbackClick ? (
            <LinkIcon className={isChip ? 'size-2.5 text-subtle-foreground' : 'size-3 text-subtle-foreground'} />
          ) : (
            <HeartIcon className={isChip ? 'size-2.5 text-subtle-foreground' : 'size-3 text-subtle-foreground'} />
          )}
          <span>{engagementCompact}</span>
        </span>
      )}
      {isMonthChip && !primaryCompact && engagementCompact && (
        <span
          className="inline-flex shrink-0 items-center gap-0.5 tabular-nums"
          data-testid={isFallbackClick ? 'post-performance-clicks' : 'post-performance-engagement'}
        >
          {isFallbackClick ? <LinkIcon className="size-2.5 text-subtle-foreground" /> : <HeartIcon className="size-2.5 text-subtle-foreground" />}
          <span>{engagementCompact}</span>
        </span>
      )}
      {!isMonthChip && rateText && (
        <span className="shrink-0 font-medium text-muted-foreground tabular-nums" data-testid="post-performance-er">
          {rateText}
        </span>
      )}
    </>
  );

  if (!interactive) {
    return (
      <span
        data-testid="post-performance-strip"
        aria-label={summaryLabel}
        className={cn(
          'inline-flex max-w-full flex-wrap items-center gap-1.5 overflow-hidden text-xs text-foreground',
          isChip && 'gap-1 leading-tight',
          className,
        )}
      >
        {pillInner}
      </span>
    );
  }

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-testid="post-performance-trigger"
            aria-label={t('postPerformance.openLabel', { summary: summaryLabel })}
            className={cn(
              'inline-flex max-w-full items-center justify-center gap-1.5 overflow-hidden rounded-full border border-border/80 bg-muted/40 text-xs text-foreground transition-colors hover:border-ring/60 hover:bg-muted/70 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none pointer-coarse:min-h-11 pointer-coarse:min-w-11 max-md:min-h-11 max-md:min-w-11',
              isChip ? 'gap-1 rounded-md px-1.5 py-0.5 leading-tight' : 'px-2 py-0.5',
              className,
            )}
          />
        }
      >
        {pillInner}
      </PopoverTrigger>
      <PopoverContent align={isChip ? 'start' : 'end'} data-testid="post-performance-popover" className="w-80 space-y-3 p-3.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            <PopoverTitle>{t('postPerformance.title')}</PopoverTitle>
            {isOutperforming && <p className="text-xs text-success">{t('postPerformance.topHint')}</p>}
          </div>
          {isOutperforming && (
            <Badge variant="success" className="shrink-0 gap-0.5">
              <SparkIcon className="size-3" />
              {t('postPerformance.topBadge')}
            </Badge>
          )}
        </div>

        {perf && perf.hasMetrics ? (
          <>
            <dl className="grid grid-cols-3 gap-2 rounded-md border bg-card p-2 text-xs">
              <div>
                <dt className="truncate text-xs text-subtle-foreground">
                  {primary ? t(`metric.${primary.kind}`) : t('metric.reach')}
                </dt>
                <dd className="mt-0.5 font-semibold text-foreground tabular-nums">{primary ? f.number(primary.value) : '-'}</dd>
              </div>
              <div>
                <dt className="truncate text-xs text-subtle-foreground">{t('postPerformance.engagement')}</dt>
                <dd className="mt-0.5 font-semibold text-foreground tabular-nums">{engagementValue !== null ? f.number(engagementValue) : '-'}</dd>
              </div>
              <div>
                <dt className="truncate text-xs text-subtle-foreground">{t('engagementRate.label')}</dt>
                <dd className="mt-0.5 font-semibold text-foreground tabular-nums">
                  {rateText ?? '-'}
                  {rate?.basis === 'impressions' && <span className="block text-xs font-normal text-subtle-foreground">{t('engagementRate.byImpressions')}</span>}
                </dd>
              </div>
            </dl>

            {perf.shortLinkClicks !== null && (
              <div className="flex items-center justify-between text-xs">
                <span className="text-subtle-foreground">{t('postPerformance.shortLinkClicks')}</span>
                <span className="font-medium text-foreground tabular-nums">{f.number(perf.shortLinkClicks)}</span>
              </div>
            )}

            {perf.variants.length > 0 && (
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-subtle-foreground">{t('postPerformance.byChannel')}</p>
                <ul className="space-y-1.5">
                  {perf.variants.map((variant) => (
                    <VariantBreakdown key={variant.variantId} variant={variant} names={names} />
                  ))}
                </ul>
              </div>
            )}

            {perf.capturedAt && <p className="text-xs text-subtle-foreground">{t('postPerformance.updatedAt', { when: f.dateTime(perf.capturedAt) })}</p>}
          </>
        ) : (
          <p className="text-xs text-muted-foreground">{perf === undefined ? t('postPerformance.loadingHint') : t('postPerformance.pendingHint')}</p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2.5 text-xs">
          <Link to="/$slug/social/$id" params={{ slug, id: post.id }} className="inline-flex items-center font-medium text-link hover:underline pointer-coarse:min-h-11 max-md:min-h-11">
            {t('postPerformance.viewPost')}
          </Link>
          <Link to="/$slug/reports" params={{ slug }} search={{ area: 'posts' }} className="inline-flex items-center text-muted-foreground hover:text-foreground hover:underline pointer-coarse:min-h-11 max-md:min-h-11">
            {t('postPerformance.viewReports')}
          </Link>
        </div>
      </PopoverContent>
    </Popover>
  );
}
