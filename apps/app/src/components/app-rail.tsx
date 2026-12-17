// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslations } from 'use-intl';
import { Link, useNavigate, useLocation } from '@tanstack/react-router';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import { type AppId, type InstalledApp, TOP_ITEMS } from '../lib/apps.ts';
import { APP_ICON, menuIcon } from '../lib/menu-icons.ts';
import { useAppRailCollapsed } from '../lib/app-rail-prefs.ts';

export interface AppRailProps {
  slug: string;
  apps: readonly InstalledApp[];
  currentAppId: AppId | null;
  badges: Partial<Record<string, number | string | null>>;
  appDots: Partial<Record<string, boolean>>;
  vyOpen: boolean;
  onOpenVy: () => void;
  canUseVy: boolean;
  gmName: string;
}

export function AppRail({
  slug,
  apps,
  currentAppId,
  badges,
  appDots,
  vyOpen,
  onOpenVy,
  canUseVy,
  gmName,
}: AppRailProps) {
  const t = useTranslations('nav');
  const navigate = useNavigate();
  const pathname = useLocation({ select: (s) => s.pathname });
  const [collapsed, setCollapsed] = useAppRailCollapsed();

  const handleAppClick = (home: string, e: import("react").MouseEvent) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || e.button !== 0) return;
    if (
      typeof document !== 'undefined' &&
      'startViewTransition' in document &&
      typeof document.startViewTransition === 'function' &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      e.preventDefault();
      document.startViewTransition(() => {
        return navigate({ to: home, params: { slug } }).catch(() => {});
      });
    }
  };

  const appSwitcherLabel = (id: AppId) => (id === 'sign' ? t('appNames.sign') : t(`apps.${id}`));

  return (
    <nav 
      aria-label={t('appsLabel')}
      className={cn(
        "flex flex-col border-r border-sidebar-border bg-sidebar transition-[width] duration-300 ease-out z-40 print:hidden motion-reduce:transition-none",
        "md:sticky md:top-12 md:h-[calc(100dvh-3rem)] md:shrink-0",
        collapsed ? "w-14" : "w-[240px]",
        // Mobile layout: bottom bar
        "max-md:fixed max-md:bottom-0 max-md:left-0 max-md:right-0 max-md:h-[60px] max-md:w-full max-md:flex-row max-md:overflow-x-auto max-md:justify-start max-md:border-t max-md:border-r-0 max-md:z-50"
      )}
      onKeyDown={(e) => {
        const items = Array.from(e.currentTarget.querySelectorAll('a[href], button:not([disabled])')).filter(el => (el as HTMLElement).offsetParent !== null) as HTMLElement[];
        const index = items.indexOf(e.target as HTMLElement);
        if (index === -1) return;
        const isMobile = window.innerWidth < 768;
        let nextIndex = index;
        if (e.key === (isMobile ? 'ArrowRight' : 'ArrowDown')) {
          e.preventDefault();
          nextIndex = (index + 1) % items.length;
        } else if (e.key === (isMobile ? 'ArrowLeft' : 'ArrowUp')) {
          e.preventDefault();
          nextIndex = (index - 1 + items.length) % items.length;
        } else if (e.key === 'Home') {
          e.preventDefault();
          nextIndex = 0;
        } else if (e.key === 'End') {
          e.preventDefault();
          nextIndex = items.length - 1;
        }
        if (nextIndex !== index) {
          items[nextIndex]?.focus();
        }
      }}
    >
      <div className={cn("flex flex-1 flex-col gap-2 max-md:flex-row max-md:justify-start max-md:p-1 max-md:items-center", collapsed ? "md:px-1 py-2 md:items-center" : "p-2")}>
        {canUseVy && (
          <Tooltip>
            <TooltipTrigger render={
              <button
                type="button"
                onClick={onOpenVy}
                aria-expanded={vyOpen}
                aria-label={gmName}
                className={cn(
                  "group relative flex items-center rounded-xl p-2 hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none transition-colors motion-reduce:transition-none",
                  collapsed ? "justify-center" : "gap-3 max-md:justify-center",
                  vyOpen ? "bg-primary/15 text-primary" : "text-muted-foreground"
                )}
                style={{ minHeight: '44px', minWidth: '44px' }}
              >
                <NavIcon name="appAi" className={cn("size-6 shrink-0 transition-colors motion-reduce:transition-none", vyOpen ? "text-primary" : "text-muted-foreground group-hover:text-foreground")} />
                {!collapsed && (
                  <span aria-hidden="true" className="font-medium max-md:hidden truncate">{gmName}</span>
                )}
              </button>}
            />
            {collapsed && <TooltipContent side="right" className="max-md:hidden">{gmName}</TooltipContent>}
          </Tooltip>
        )}

        {TOP_ITEMS.map((item) => {
          const resolvedPath = item.to.replace('/$slug', `/${slug}`);
          const isSelected = currentAppId === null && (pathname === resolvedPath || (item.to.endsWith('/overview') && pathname === `/${slug}`));
          return (
            <Tooltip key={item.to}>
              <TooltipTrigger render={
                <Link
                  to={item.to}
                  params={{ slug }}
                  onClick={(e) => handleAppClick(item.to, e)}
                  aria-current={isSelected ? 'page' : undefined}
                  aria-label={t(item.label)}
                  className={cn(
                    "group relative flex items-center rounded-xl p-2 hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none transition-colors motion-reduce:transition-none",
                    collapsed ? "md:px-1 md:items-center max-md:justify-start" : "gap-3 max-md:justify-start md:p-2",
                    isSelected ? "bg-sidebar-accent text-foreground" : "text-muted-foreground"
                  )}
                  style={{ minHeight: '44px', minWidth: '44px' }}
                >
                  <NavIcon name={menuIcon(item.label)} className={cn("size-6 shrink-0 transition-transform group-hover:scale-105 motion-reduce:transition-none", isSelected ? "text-primary" : "group-hover:text-foreground")} />
                  {!collapsed && (
                    <span aria-hidden="true" className="font-medium max-md:hidden truncate">{t(item.label)}</span>
                  )}
                </Link>}
              />
              {collapsed && <TooltipContent side="right" className="max-md:hidden">{t(item.label)}</TooltipContent>}
            </Tooltip>
          );
        })}
        
        {apps.map((a) => {
          const selected = a.id === currentAppId;
          const showDot = appDots?.[a.id] === true;
          const badgeValues = a.groups.flatMap(g => g.items).map(item => badges[item.label as keyof typeof badges]).filter(b => b != null && b !== 0 && b !== '');
          const badgeCount = badgeValues.length > 0 ? (badgeValues.every(b => typeof b === 'number') ? badgeValues.reduce((sum, b) => (sum as number) + (b as number), 0) : badgeValues[0]) : null;
          
          const fullAriaLabel = `${appSwitcherLabel(a.id)} ${badgeCount ? `(${badgeCount})` : showDot ? `(${t('unreadBadge')})` : ''}`.trim();

          return (
            <Tooltip key={a.id}>
              <TooltipTrigger render={
                <Link
                  to={a.home}
                  params={{ slug }}
                  onClick={(e) => handleAppClick(a.home, e)}
                  aria-current={selected ? 'page' : undefined}
                  aria-label={fullAriaLabel}
                  className={cn(
                    "group relative flex items-center rounded-xl p-2 hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none transition-colors motion-reduce:transition-none",
                    collapsed ? "justify-center" : "gap-3 max-md:justify-center",
                    selected ? "bg-sidebar-accent text-foreground" : "text-muted-foreground"
                  )}
                  style={{ minHeight: '44px', minWidth: '44px' }}
                >
                  <NavIcon name={APP_ICON[a.id]} className={cn("size-6 shrink-0 transition-transform group-hover:scale-105 motion-reduce:transition-none", selected ? "text-primary" : "group-hover:text-foreground")} />
                  {!collapsed && (
                    <span aria-hidden="true" className="font-medium max-md:hidden truncate">{appSwitcherLabel(a.id)}</span>
                  )}
                  {(showDot || badgeCount) && (
                    <span 
                      className="absolute right-1.5 top-1.5 flex h-3 min-w-[12px] items-center justify-center rounded-full bg-primary px-1 text-[9px] font-bold text-primary-foreground ring-2 ring-sidebar"
                      aria-hidden="true"
                    >
                      {badgeCount || ''}
                    </span>
                  )}
                </Link>}
              />
              {collapsed && <TooltipContent side="right" className="max-md:hidden">{appSwitcherLabel(a.id)}</TooltipContent>}
            </Tooltip>
          );
        })}
      </div>

      <div className={cn("max-md:hidden", collapsed ? "md:px-1 py-2 md:flex md:justify-center" : "p-2")}>
        <Tooltip>
          <TooltipTrigger render={
            <button
              type="button"
              onClick={() => setCollapsed(c => !c)}
              aria-label={collapsed ? t('expandAppRail') : t('collapseAppRail')}
              className="flex w-full items-center justify-center rounded-lg p-2 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none transition-colors motion-reduce:transition-none"
              style={{ minHeight: '44px' }}
            >
              <NavIcon name={collapsed ? 'sidebarExpand' : 'sidebarCollapse'} className="size-5" />
            </button>}
            />
          <TooltipContent side="right" className="max-md:hidden">{collapsed ? t('expandAppRail') : t('collapseAppRail')}</TooltipContent>
        </Tooltip>
      </div>
    </nav>
  );
}
