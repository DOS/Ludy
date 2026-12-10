// SPDX-License-Identifier: AGPL-3.0-only
// Global Top Bar Vy quick drawer (#4926, #7940): renders a non-modal docked right rail on desktop (>= 1024px)
// so main content reflows side-by-side without a dimmed backdrop, and falls back to a slide-over Sheet on
// mobile/tablet (< 1024px). Grounded in `vy.use` and AI meter state, with deterministic shortcuts when AI is off.
import { useEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { todayCount, type AiMeter as AiMeterData, type TodayItem } from '@ludy/kernel-contract';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import type { Role } from '../lib/members.ts';
import { countMatchingTodayForPrompt, matchHomeVyTargets } from '../lib/home-vy.ts';
import { resolveVyDrawerStatus } from '../lib/vy.ts';
import { AiMeter } from './ai-meter.tsx';
import { CoworkerChatPanel } from './coworker-chat-drawer.tsx';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { ErrorText } from './ui.tsx';

const DESKTOP_LG_QUERY = '(min-width: 1024px)';

export function isDesktopLgViewport(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(DESKTOP_LG_QUERY).matches
    : false;
}

// SSR-safe desktop breakpoint hook (>= 1024px) so only one VyDrawer mode mounts at a time (#7940).
export function useIsDesktopLg(): boolean {
  const [isDesktop, setIsDesktop] = useState<boolean>(isDesktopLgViewport);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia(DESKTOP_LG_QUERY);
    setIsDesktop(mql.matches);
    const onChange = (event: MediaQueryListEvent) => setIsDesktop(event.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    return undefined;
  }, []);

  return isDesktop;
}

export function VyDrawerBody({
  orgId,
  slug,
  open,
  onClose,
  gmName,
  canUseVy,
  permissionsLoaded,
  canViewAiBudgets,
  aiMeter,
  todayItems,
  todayLoading = false,
  todayError = null,
  role,
  modules,
  prompt = null,
  canApproveFinance = false,
}: {
  orgId?: string | undefined;
  slug: string;
  open: boolean;
  onClose?: (() => void) | undefined;
  gmName: string;
  canUseVy: boolean;
  permissionsLoaded: boolean;
  canViewAiBudgets: boolean;
  aiMeter: AiMeterData | undefined;
  todayItems: readonly TodayItem[];
  todayLoading?: boolean | undefined;
  todayError?: string | null | undefined;
  role: Role | undefined;
  modules: readonly string[];
  prompt?: string | null | undefined;
  canApproveFinance?: boolean | undefined;
}) {
  const t = useTranslations('nav.vyDrawer');
  const tv = useTranslations('overview.vy.chips');
  const status = resolveVyDrawerStatus({ canUseVy, permissionsLoaded, meter: aiMeter });
  const totalToday = todayCount(todayItems);
  const notesOn = modules.includes('notes');
  const financeOn = modules.includes('finance');
  const canWrite = role === 'owner' || role === 'admin' || role === 'member';
  const matchedTargets = prompt ? matchHomeVyTargets(prompt, { modules, role, canApproveFinance }) : [];
  const promptMatchCount = prompt
    ? countMatchingTodayForPrompt(prompt, todayItems, { modules, role, canApproveFinance })
    : 0;

  const linkClass = cn(
    buttonVariants({ variant: 'outline', size: 'sm' }),
    'w-full justify-start gap-2',
  );

  return (
    <div data-slot="vy-drawer-body" className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
      {prompt && status !== 'noPermission' && (
        <ProposalSurface proposed={false} className="space-y-2 p-3" data-testid="vy-drawer-prompt">
          <h3 className="text-xs font-medium text-subtle-foreground">{t('promptHeading')}</h3>
          <p className="text-sm font-medium text-foreground">{prompt}</p>
          {!todayLoading && !todayError && (
            <p className="text-xs text-foreground" data-testid="vy-drawer-prompt-summary">
              {promptMatchCount > 0 ? t('promptMatches', { count: promptMatchCount }) : t('promptMatchesEmpty')}
            </p>
          )}
          <p className="text-xs text-muted-foreground">{t('promptHint')}</p>
          {matchedTargets.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-1">
              {matchedTargets.map((chip) => (
                <Link
                  key={chip.id}
                  to={chip.to}
                  params={{ slug }}
                  onClick={onClose}
                  className={buttonVariants({ variant: 'outline', size: 'xs' })}
                >
                  {tv(chip.id)}
                </Link>
              ))}
            </div>
          )}
        </ProposalSurface>
      )}
      {orgId ? (
        <CoworkerChatPanel
          key={orgId}
          orgId={orgId}
          slug={slug}
          open={open}
          canUseVy={canUseVy}
          permissionsLoaded={permissionsLoaded}
          aiMeter={aiMeter}
          initialPrompt={prompt}
          onClose={onClose}
        />
      ) : null}
      <ProposalSurface proposed={false} className="space-y-2 p-3" data-testid="vy-drawer-status">
        {status === 'noPermission' ? (
          <p className="text-sm text-muted-foreground" data-testid="vy-drawer-no-permission">
            {t('noPermission', { name: gmName })}
          </p>
        ) : status === 'aiOff' ? (
          <p className="text-sm text-muted-foreground" data-testid="vy-drawer-ai-off">
            {t('aiOff')}
          </p>
        ) : status === 'budgetStop' ? (
          <>
            <p className="text-sm text-destructive" data-testid="vy-drawer-budget-stop">
              {t('budgetStop', { name: gmName })}
            </p>
            {open && <AiMeter />}
          </>
        ) : (
          <>
            <p className="text-sm text-foreground" data-testid="vy-drawer-ready">
              {t('readyHint', { name: gmName })}
            </p>
            {open && <AiMeter />}
          </>
        )}
      </ProposalSurface>

      <section className="space-y-2 rounded-xl border bg-card p-3" aria-label={t('todayHeading')}>
        <h3 className="text-sm font-semibold text-foreground">{t('todayHeading')}</h3>
        {todayError ? (
          <div data-testid="vy-drawer-today-error">
            <ErrorText>{todayError}</ErrorText>
          </div>
        ) : todayLoading ? (
          <Skeleton className="h-4 w-48" data-testid="vy-drawer-today-loading" />
        ) : (
          <p className="text-sm text-muted-foreground" data-testid="vy-drawer-today-summary">
            {totalToday > 0 ? t('todayCount', { count: totalToday }) : t('todayEmpty')}
          </p>
        )}
        <Link to="/o/$slug/overview" params={{ slug }} onClick={onClose} className={linkClass}>
          <NavIcon name="overview" />
          <span>{t('openOverview')}</span>
        </Link>
      </section>

      <section className="space-y-2" aria-label={t('shortcutsHeading')}>
        <h3 className="text-xs font-medium text-subtle-foreground">{t('shortcutsHeading')}</h3>
        <div className="space-y-1.5">
          {notesOn && canWrite && canUseVy && (
            <Link to="/o/$slug/my-work" params={{ slug }} onClick={onClose} className={linkClass}>
              <NavIcon name="myWork" />
              <span>{t('openMyWorkPlanner', { name: gmName })}</span>
            </Link>
          )}
          {notesOn && (
            <Link to="/o/$slug/notes" params={{ slug }} onClick={onClose} className={linkClass}>
              <NavIcon name="notes" />
              <span>{t('openNotes')}</span>
            </Link>
          )}
          {financeOn && (
            <Link to="/o/$slug/inbox" params={{ slug }} onClick={onClose} className={linkClass}>
              <NavIcon name="inbox" />
              <span>{t('openInbox')}</span>
            </Link>
          )}
          <Link to="/o/$slug/agents" params={{ slug }} onClick={onClose} className={linkClass}>
            <NavIcon name="agents" />
            <span>{t('openAgents')}</span>
          </Link>
          {canViewAiBudgets && (
            <Link to="/o/$slug/ai-usage" params={{ slug }} onClick={onClose} className={linkClass}>
              <NavIcon name="aiUsage" />
              <span>{t('openAiUsage')}</span>
            </Link>
          )}
        </div>
      </section>
    </div>
  );
}

export function VyDrawer({
  orgId,
  slug,
  open,
  onOpenChange,
  gmName,
  canUseVy,
  permissionsLoaded,
  canViewAiBudgets,
  aiMeter,
  todayItems,
  todayLoading = false,
  todayError = null,
  role,
  modules,
  prompt = null,
  canApproveFinance = false,
}: {
  orgId?: string | undefined;
  slug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  gmName: string;
  canUseVy: boolean;
  permissionsLoaded: boolean;
  canViewAiBudgets: boolean;
  aiMeter: AiMeterData | undefined;
  todayItems: readonly TodayItem[];
  todayLoading?: boolean | undefined;
  todayError?: string | null | undefined;
  role: Role | undefined;
  modules: readonly string[];
  prompt?: string | null | undefined;
  canApproveFinance?: boolean | undefined;
}) {
  const t = useTranslations('nav.vyDrawer');
  const tc = useTranslations('common');
  const isDesktop = useIsDesktopLg();
  const asideRef = useRef<HTMLElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const close = () => onOpenChange(false);

  useEffect(() => {
    if (open && isDesktop && typeof document !== 'undefined') {
      const active = document.activeElement;
      openerRef.current = active instanceof HTMLElement ? active : null;
    }
  }, [open, isDesktop]);

  const closeDocked = () => {
    const hadFocus =
      typeof document !== 'undefined' &&
      asideRef.current !== null &&
      asideRef.current.contains(document.activeElement);
    onOpenChange(false);
    if (hadFocus && typeof document !== 'undefined') {
      const opener = openerRef.current;
      requestAnimationFrame(() => {
        if (opener && opener.isConnected) {
          opener.focus({ preventScroll: true });
          return;
        }
        const trigger = document.querySelector<HTMLElement>('[data-testid="topbar-vy-btn"]');
        trigger?.focus({ preventScroll: true });
      });
    }
  };

  if (isDesktop) {
    if (!open) return null;
    return (
      <aside
        ref={asideRef}
        data-testid="vy-drawer"
        data-mode="docked"
        aria-label={t('title', { name: gmName })}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
            event.stopPropagation();
            closeDocked();
          }
        }}
        className="sticky top-12 flex h-[calc(100dvh-3rem)] w-[380px] shrink-0 flex-col border-l border-border bg-card xl:w-[420px] print:hidden"
      >
        <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
          <div className="flex min-w-0 flex-col gap-1">
            <CoworkerAttribution coworker="gm" name={gmName} showRole />
            <h2 className="text-base leading-snug font-medium text-foreground">{t('title', { name: gmName })}</h2>
            <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={closeDocked}
            aria-label={tc('close')}
            data-testid="vy-drawer-close"
            className="min-h-11 min-w-11 shrink-0"
          >
            <NavIcon name="close" className="size-4" aria-hidden="true" />
          </Button>
        </div>
        <VyDrawerBody
          orgId={orgId}
          slug={slug}
          open={open}
          gmName={gmName}
          canUseVy={canUseVy}
          permissionsLoaded={permissionsLoaded}
          canViewAiBudgets={canViewAiBudgets}
          aiMeter={aiMeter}
          todayItems={todayItems}
          todayLoading={todayLoading}
          todayError={todayError}
          role={role}
          modules={modules}
          prompt={prompt}
          canApproveFinance={canApproveFinance}
        />
      </aside>
    );
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent closeLabel={tc('close')} className="sm:max-w-lg" data-testid="vy-drawer" data-mode="sheet">
        <SheetHeader>
          <CoworkerAttribution coworker="gm" name={gmName} showRole />
          <SheetTitle>{t('title', { name: gmName })}</SheetTitle>
          <SheetDescription>{t('subtitle')}</SheetDescription>
        </SheetHeader>
        <VyDrawerBody
          orgId={orgId}
          slug={slug}
          open={open}
          onClose={close}
          gmName={gmName}
          canUseVy={canUseVy}
          permissionsLoaded={permissionsLoaded}
          canViewAiBudgets={canViewAiBudgets}
          aiMeter={aiMeter}
          todayItems={todayItems}
          todayLoading={todayLoading}
          todayError={todayError}
          role={role}
          modules={modules}
          prompt={prompt}
          canApproveFinance={canApproveFinance}
        />
      </SheetContent>
    </Sheet>
  );
}
