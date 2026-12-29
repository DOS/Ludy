// SPDX-License-Identifier: AGPL-3.0-only
// Persistent 40px slim Global Top Bar for desktop (>= md) across every org screen (#4923 Phase 2, #4926, #7958, #13300, #13345):
// left Logo (Vy home link) + optional `[` collapse toggle, center Cmd+K search trigger, and compact right utility
// cluster (conditional AI meter pill, slim icon-only Vy drawer trigger on non-/vy screens, universal `+` quick-create, Notifications bell).
import type { Ref } from 'react';
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import type { AiMeter } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import { parseOrgPathname } from '../lib/org-path.ts';
import type { QuickCreateItem } from '../lib/quick-create.ts';
import { isVyWorkspacePath, showTopBarAiPill } from '../lib/vy.ts';
import { DesktopNotetakerPill } from './desktop-notetaker-controls.tsx';
import { QuickCreateMenu } from './quick-create-menu.tsx';
import { Logo } from './ui.tsx';

export interface GlobalTopBarProps {
  slug: string;
  pathname: string;
  hasSecondary?: boolean | undefined;
  secondaryCollapsed: boolean;
  onToggleSecondary?: (() => void) | undefined;
  onOpenPalette: () => void;
  paletteKeys: string;
  quickCreateItems: readonly QuickCreateItem[];
  onOpenQuickCapture?: (() => void) | undefined;
  vyOpen: boolean;
  onOpenVy: () => void;
  canUseVy: boolean;
  gmName: string;
  unreadNotices?: string | null | undefined;
  aiMeter?: AiMeter | undefined;
  canViewAiBudgets: boolean;
  identityPending?: boolean | undefined;
  headerRef?: Ref<HTMLElement>;
  toggleRef?: Ref<HTMLButtonElement>;
}

const iconLinkClass = (active: boolean) =>
  cn(
    'relative inline-flex size-7 shrink-0 items-center justify-center rounded-lg transition-colors motion-reduce:transition-none hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
    active ? 'bg-primary/15 text-foreground' : 'text-muted-foreground',
  );

const AI_PILL_TONE = {
  ok: 'border-border bg-background text-muted-foreground hover:text-foreground',
  warn: 'border-warning/40 bg-warning/10 text-warning',
  stop: 'border-destructive/40 bg-destructive/10 text-destructive',
} as const;

function isNotificationsPath(pathname: string): boolean {
  const parsed = parseOrgPathname(pathname);
  return Boolean(parsed?.slug) && parsed?.segments[0]?.toLowerCase() === 'notifications';
}

export function GlobalTopBar({
  slug,
  pathname,
  hasSecondary = true,
  secondaryCollapsed,
  onToggleSecondary,
  onOpenPalette,
  paletteKeys,
  quickCreateItems,
  onOpenQuickCapture,
  vyOpen,
  onOpenVy,
  canUseVy,
  gmName,
  unreadNotices = null,
  aiMeter,
  canViewAiBudgets,
  identityPending = false,
  headerRef,
  toggleRef,
}: GlobalTopBarProps) {
  const t = useTranslations('nav');
  const tp = useTranslations('palette');
  const notificationsSelected = isNotificationsPath(pathname);
  const bellLabel = unreadNotices ? `${t('bell')} (${unreadNotices})` : t('bell');
  const isVyWorkspace = isVyWorkspacePath(pathname);
  const aiState = aiMeter?.aiOn ? aiMeter.state : 'off';
  const showAiPill = showTopBarAiPill(aiMeter);

  const aiPillTitle = showAiPill
    ? t(
        aiMeter.state === 'stop'
          ? 'aiPill.stop'
          : aiMeter.state === 'warn'
            ? 'aiPill.warn'
            : 'aiPill.label',
        { percent: String(aiMeter.percent) },
      )
    : undefined;

  const aiPillTone =
    showAiPill && aiMeter.state !== 'none'
      ? AI_PILL_TONE[aiMeter.state]
      : AI_PILL_TONE.ok;

  return (
    <header
      ref={headerRef}
      data-testid="global-top-bar"
      className="hidden h-10 shrink-0 items-center justify-between gap-3 bg-sidebar px-3 md:flex print:hidden"
    >
      {/* Left slot: persistent Logo -> /vy + optional `[` secondary menu toggle */}
      <div className="flex shrink-0 items-center gap-1">
        <Tooltip>
          <TooltipTrigger
            render={
              <Link
                to="/$slug/vy"
                params={{ slug }}
                data-testid="topbar-home-link"
                className="inline-flex h-7 items-center rounded-lg px-1.5 hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
              />
            }
          >
            <Logo />
            <span className="sr-only">, {gmName}</span>
          </TooltipTrigger>
          <TooltipContent>{gmName}</TooltipContent>
        </Tooltip>
        {hasSecondary && onToggleSecondary && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  ref={toggleRef}
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={onToggleSecondary}
                  aria-label={secondaryCollapsed ? t('expandSidebar') : t('collapseSidebar')}
                  aria-expanded={!secondaryCollapsed}
                  data-testid="sidebar-toggle-btn"
                  className="size-7 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
                />
              }
            >
              <NavIcon name={secondaryCollapsed ? 'sidebarExpand' : 'sidebarCollapse'} className="size-4" />
            </TooltipTrigger>
            <TooltipContent>{secondaryCollapsed ? t('expandSidebar') : t('collapseSidebar')}</TooltipContent>
          </Tooltip>
        )}
      </div>

      {/* Center slot: global Cmd+K / Ctrl K search trigger */}
      <div className="flex min-w-0 flex-1 justify-center px-2">
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                onClick={onOpenPalette}
                data-testid="topbar-search-btn"
                className="flex h-7 w-full max-w-md items-center justify-between gap-2 rounded-lg border border-field-border bg-background px-2.5 text-left text-xs text-subtle-foreground shadow-2xs transition-colors hover:text-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none"
              />
            }
          >
            <span className="flex min-w-0 items-center gap-2">
              <NavIcon name="search" className="size-3.5 shrink-0" />
              <span className="truncate">{tp('open')}</span>
              <span className="sr-only"> ({paletteKeys})</span>
            </span>
            <kbd aria-hidden="true" className="shrink-0 rounded-sm border bg-muted/50 px-1.5 py-0.5 font-mono text-xs leading-none whitespace-nowrap text-muted-foreground">
              {paletteKeys}
            </kbd>
          </TooltipTrigger>
          <TooltipContent>{`${tp('open')} (${paletteKeys})`}</TooltipContent>
        </Tooltip>
      </div>

      {/* Right compact utility cluster: desktop Notetaker pill -> conditional AI budget pill -> slim icon-only Vy (non-/vy) -> + quick create -> Notifications bell */}
      <div className="flex shrink-0 items-center gap-1" data-testid="topbar-utility-cluster">
        <DesktopNotetakerPill slug={slug} />
        {showAiPill &&
          (canViewAiBudgets ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Link
                    to="/$slug/ai-usage"
                    params={{ slug }}
                    data-testid="topbar-ai-meter"
                    data-state={aiMeter.state}
                    className={cn(
                      'inline-flex h-6 shrink-0 items-center gap-1 rounded-full border px-2 font-mono text-xs font-medium tabular-nums transition-colors motion-reduce:transition-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
                      aiPillTone,
                    )}
                  />
                }
              >
                <NavIcon name="appAi" className="size-3.5" />
                <span aria-hidden="true">{t('aiPill.short', { percent: String(aiMeter.percent) })}</span>
                <span className="sr-only">{aiPillTitle}</span>
              </TooltipTrigger>
              {aiPillTitle && <TooltipContent>{aiPillTitle}</TooltipContent>}
            </Tooltip>
          ) : (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    data-testid="topbar-ai-meter"
                    data-state={aiMeter.state}
                    className={cn(
                      'inline-flex h-6 shrink-0 items-center gap-1 rounded-full border px-2 font-mono text-xs font-medium tabular-nums',
                      aiPillTone,
                    )}
                  />
                }
              >
                <NavIcon name="appAi" className="size-3.5" />
                <span aria-hidden="true">{t('aiPill.short', { percent: String(aiMeter.percent) })}</span>
                <span className="sr-only">{aiPillTitle}</span>
              </TooltipTrigger>
              {aiPillTitle && <TooltipContent>{aiPillTitle}</TooltipContent>}
            </Tooltip>
          ))}

        {!isVyWorkspace && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={onOpenVy}
                  aria-label={t('vyDrawer.trigger', { name: gmName })}
                  aria-expanded={vyOpen}
                  data-testid="topbar-vy-btn"
                  data-vy-allowed={canUseVy ? 'true' : 'false'}
                  data-ai-state={aiState}
                  className="size-7 text-foreground hover:bg-sidebar-accent"
                />
              }
            >
              <NavIcon
                name="appAi"
                className={cn(
                  'size-4',
                  canUseVy && aiMeter?.aiOn && aiMeter.state !== 'stop' ? 'text-proposal' : 'text-muted-foreground',
                )}
              />
            </TooltipTrigger>
            <TooltipContent>{t('vyDrawer.trigger', { name: gmName })}</TooltipContent>
          </Tooltip>
        )}

        {quickCreateItems.length > 0 ? (
          <QuickCreateMenu
            slug={slug}
            items={quickCreateItems}
            onOpenQuickCapture={onOpenQuickCapture}
            variant="topbar"
            testId="shell-quick-capture-btn"
          />
        ) : identityPending ? (
          <span
            aria-hidden="true"
            data-testid="topbar-quick-create-slot"
            className="inline-block size-7 shrink-0 rounded-lg"
          />
        ) : null}

        <Tooltip>
          <TooltipTrigger
            render={
              <Link
                to="/$slug/notifications"
                params={{ slug }}
                activeOptions={{ exact: true }}
                aria-current={notificationsSelected ? 'page' : undefined}
                data-testid="topbar-notifications-link"
                className={iconLinkClass(notificationsSelected)}
              />
            }
          >
            <span className="sr-only">{bellLabel}</span>
            <NavIcon name="alerts" className="size-4" />
            {unreadNotices && (
              <span
                aria-hidden="true"
                data-testid="topbar-notifications-badge"
                className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 font-mono text-xs leading-none font-semibold text-primary-foreground tabular-nums ring-2 ring-sidebar"
              >
                {unreadNotices}
              </span>
            )}
          </TooltipTrigger>
          <TooltipContent side="bottom" align="end">{bellLabel}</TooltipContent>
        </Tooltip>
      </div>
    </header>
  );
}
