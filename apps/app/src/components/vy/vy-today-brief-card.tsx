// SPDX-License-Identifier: AGPL-3.0-only
// Calm, collapsible Claude-Duet-style daily brief card at the top of /$slug/vy (#10889).
// Works 100% deterministically when AI is off or canUseVy === false, with zero filler copy.
import { useId, type MouseEvent, type ReactNode } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import {
  todayCount,
  todayCoworkerKey,
  type TodayCoworkers,
  type TodayItem,
} from '@ludy/kernel-contract';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { TODAY_ICON } from '../../lib/today.ts';
import { useVyBriefCollapsed } from '../../lib/shell-cache.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import { safeTodayItemPath, timeOfDayGreetingKey, topBriefTodayItems } from '../../lib/vy-today.ts';
import { entityRefOfPath, type VyEntityRef } from '../../lib/vy-tool-trace.ts';
import { TodayBrief } from '../today-brief.tsx';

export interface VyTodayBriefCardProps {
  slug: string;
  userName?: string | undefined;
  orgName?: string | undefined;
  gmName: string;
  canUseVy: boolean;
  aiOn: boolean;
  todayItems: readonly TodayItem[];
  coworkers: TodayCoworkers;
  todayPending: boolean;
  todayError?: unknown;
  openTaskCount: number;
  financeOn: boolean;
  resolveTodayTitle: (item: TodayItem) => string;
  /** Opens a task or proposal in the workspace's drawer instead of leaving the page (#13586). */
  onOpenEntity?: ((entity: VyEntityRef) => void) | undefined;
  /** Optional override for deterministic unit tests. */
  now?: Date;
  /** Optional controlled collapsed state (defaults to persisted useVyBriefCollapsed store). */
  collapsed?: boolean | undefined;
  /** Optional toggle callback invoked when the user clicks the expand/collapse button. */
  onToggleCollapsed?: ((nextCollapsed: boolean) => void) | undefined;
  /** Visual chrome variant: standalone card (default) or ultra-slim full-width workspace strip (#13277). */
  variant?: 'card' | 'strip' | undefined;
  /** Optional leading controls placed inside the slim strip header (e.g. left sidebar reopen button). */
  leadingSlot?: ReactNode;
  /** Optional trailing controls placed inside the slim strip header (e.g. right rail toggle button). */
  trailingSlot?: ReactNode;
}

export function VyTodayBriefCard({
  slug,
  userName,
  orgName,
  gmName,
  canUseVy,
  aiOn,
  todayItems,
  coworkers,
  todayPending,
  todayError,
  openTaskCount,
  financeOn,
  resolveTodayTitle,
  onOpenEntity,
  now,
  collapsed: controlledCollapsed,
  onToggleCollapsed,
  variant = 'card',
  leadingSlot,
  trailingSlot,
}: VyTodayBriefCardProps) {
  const t = useTranslations('vyWorkspace.briefCard');
  const tToday = useTranslations('today');
  const f = useFormat();
  const navigate = useNavigate();
  const [storedCollapsed, setStoredCollapsed] = useVyBriefCollapsed();
  const collapsed = controlledCollapsed ?? storedCollapsed;
  const contentId = useId();

  const handleToggle = () => {
    const nextCollapsed = !collapsed;
    if (onToggleCollapsed) {
      onToggleCollapsed(nextCollapsed);
    } else {
      setStoredCollapsed(nextCollapsed);
    }
  };

  const period = timeOfDayGreetingKey(now);
  const displayName = userName?.trim() || orgName?.trim() || '';
  const greeting = displayName ? t(`greeting.${period}Named`, { name: displayName }) : t(`greeting.${period}`);

  const topItems = topBriefTodayItems(todayItems, 3);
  const totalCount = todayCount(todayItems);
  const hasLoadError = Boolean(todayError) && topItems.length === 0;
  const isDay1Empty = !todayPending && !hasLoadError && topItems.length === 0 && openTaskCount === 0;
  const allowAiBrief = canUseVy && aiOn && topItems.length > 0;

  const navigateInApp = (event: MouseEvent<HTMLAnchorElement>, path: string) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    const entity = onOpenEntity ? entityRefOfPath(path) : null;
    if (entity && onOpenEntity) {
      onOpenEntity(entity);
      return;
    }
    void navigate({ href: path });
  };

  const isStrip = variant === 'strip';

  return (
    <section
      data-testid="vy-today-brief-card"
      data-collapsed={collapsed ? 'true' : 'false'}
      data-variant={variant}
      aria-labelledby={`${contentId}-heading`}
      className={cn(
        'shrink-0',
        isStrip
          ? cn(
              'border-b border-border/70 bg-background/90',
              collapsed ? 'px-3 md:px-5' : 'max-h-[28vh] overflow-y-auto px-3 pb-2.5 md:px-5',
            )
          : cn(
              'rounded-2xl border border-border/80 bg-card/80 shadow-xs',
              collapsed ? 'px-3.5 py-1.5' : 'max-h-[28vh] overflow-y-auto px-4 py-2.5',
            ),
      )}
    >
      <div className={cn('flex items-center justify-between gap-2', isStrip && 'mx-auto min-h-12 w-full max-w-3xl lg:h-12')}>
        <div className="flex min-w-0 items-center gap-2">
          {leadingSlot}
          <h1 id={`${contentId}-heading`} className="truncate text-sm font-semibold tracking-tight text-foreground sm:text-base">
            {greeting}
          </h1>
          {!todayPending && totalCount > 0 && (
            <span
              data-testid="vy-brief-count"
              className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-primary/10 px-1.5 font-mono text-xs font-medium text-primary tabular-nums"
            >
              {totalCount}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Link
            to="/$slug/overview"
            params={{ slug }}
            data-testid="vy-overview-link"
            className={cn(
              'inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
              PHONE_TARGET,
            )}
          >
            <span>{t('detailedDashboard')}</span>
            <NavIcon name="chevronRight" className="size-3.5" />
          </Link>
          <button
            type="button"
            aria-expanded={!collapsed}
            {...(!hasLoadError ? { 'aria-controls': contentId } : {})}
            aria-label={collapsed ? t('expand') : t('collapse')}
            data-testid="vy-brief-toggle"
            onClick={handleToggle}
            className={cn(
              'inline-flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-w-11',
              PHONE_TARGET,
            )}
          >
            <NavIcon
              name="expand"
              className={cn(
                'size-4 transition-transform motion-reduce:transition-none',
                !collapsed && 'rotate-180',
              )}
            />
          </button>
          {trailingSlot}
        </div>
      </div>

      {hasLoadError && (
        <p
          role="alert"
          data-testid="vy-brief-error"
          className={cn('mt-1.5 text-sm text-destructive', isStrip && 'mx-auto w-full max-w-3xl')}
        >
          {t('loadError')}
        </p>
      )}

      {!hasLoadError && (
        <div
          id={contentId}
          hidden={collapsed}
          className={cn('mt-2 min-h-10 space-y-2', isStrip && 'mx-auto w-full max-w-3xl')}
        >
          {todayPending ? (
            <div aria-busy="true" data-testid="vy-brief-skeleton" className="min-h-28 space-y-2">
              <span className="sr-only">{t('loading')}</span>
              <div className="h-4 w-56 max-w-full animate-pulse rounded-md bg-muted/50 motion-reduce:animate-none" />
              <div className="h-10 w-full animate-pulse rounded-xl bg-muted/40 motion-reduce:animate-none" />
              <div className="h-10 w-full animate-pulse rounded-xl bg-muted/35 motion-reduce:animate-none" />
            </div>
          ) : isDay1Empty ? (
          <div
            data-testid="vy-brief-day1"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-muted/30 px-3 py-2 text-sm text-muted-foreground"
          >
            <span>{t('day1Empty')}</span>
            <Link
              to={financeOn ? '/$slug/guide' : '/$slug/tasks'}
              params={{ slug }}
              data-testid="vy-brief-quickstart-link"
              className={cn(
                'inline-flex items-center gap-1 rounded-md px-1.5 text-xs font-medium text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                PHONE_TARGET,
              )}
            >
              <span>{financeOn ? t('day1GuideLink') : t('day1TasksLink')}</span>
              <NavIcon name="chevronRight" className="size-3.5" />
            </Link>
          </div>
        ) : topItems.length === 0 ? (
          <p data-testid="vy-brief-summary" className="text-sm text-muted-foreground">
            {t('clearTodayWithTasks', { count: f.number(openTaskCount) })}
          </p>
        ) : (
          <>
            {allowAiBrief ? (
              !collapsed ? (
                <div
                  data-testid="vy-brief-ai-host"
                  className={cn(
                    'empty:hidden',
                    '[&>[data-testid="today-brief"]]:rounded-xl [&>[data-testid="today-brief"]]:border-border/60 [&>[data-testid="today-brief"]]:bg-muted/25 [&>[data-testid="today-brief"]]:p-3 [&>[data-testid="today-brief"]]:shadow-none',
                  )}
                >
                  <TodayBrief slug={slug} items={todayItems} name={gmName} />
                </div>
              ) : null
            ) : (
              <p data-testid="vy-brief-summary" className="text-sm text-foreground">
                {t('deterministicSummary', { count: f.number(totalCount) })}
              </p>
            )}

            <ul className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/60 bg-background/70">
              {topItems.map((item) => {
                const path = safeTodayItemPath(slug, item);
                if (path === null) return null;
                const title = resolveTodayTitle(item);
                const coworkerName = coworkers[todayCoworkerKey(item.app)];
                return (
                  <li key={`${item.app}:${item.id}`}>
                    <a
                      href={path}
                      data-testid="vy-brief-action-link"
                      onClick={(event) => navigateInApp(event, path)}
                      className={cn(
                        'flex min-w-0 items-center gap-2.5 px-3 py-2 text-sm transition-colors motion-reduce:transition-none hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none',
                        PHONE_TARGET,
                      )}
                    >
                      <NavIcon name={TODAY_ICON[item.kind]} className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate font-medium text-foreground">{title}</span>
                      <span className="hidden shrink-0 items-center gap-2 text-xs text-muted-foreground sm:inline-flex">
                        <span data-testid="vy-brief-coworker">{tToday('from', { name: coworkerName })}</span>
                        {item.amount !== undefined && (
                          <span className="font-mono tabular-nums text-foreground">
                            {f.money(item.amount, item.currency)}
                          </span>
                        )}
                        {item.dueAt !== undefined && (
                          <span className="tabular-nums">
                            {item.kind === 'message' ? f.dateTime(item.dueAt) : f.date(item.dueAt)}
                          </span>
                        )}
                      </span>
                      <NavIcon name="chevronRight" className="size-3.5 shrink-0 text-muted-foreground" />
                    </a>
                  </li>
                );
              })}
            </ul>
          </>
        )}
        </div>
      )}
    </section>
  );
}
