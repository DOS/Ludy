// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslations } from 'use-intl';
import { Link, useNavigate } from '@tanstack/react-router';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import { type AppId, type InstalledApp, APP_ICON } from '../lib/apps.ts';
import { useAppRailCollapsed } from '../lib/app-rail-prefs.ts';

export interface AppRailProps {
  slug: string;
  apps: readonly InstalledApp[];
  currentAppId: AppId | null;
  badges: Record<string, number | string | null>;
  appDots: Record<string, boolean>;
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
  const [collapsed, setCollapsed] = useAppRailCollapsed();

  const handleAppClick = (home: string, e: React.MouseEvent) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || e.button !== 0) return;
    if (typeof document !== 'undefined' && 'startViewTransition' in document) {
      e.preventDefault();
      // @ts-ignore
      document.startViewTransition(() => navigate({ to: home, params: { slug } }));
    }
  };

  const appSwitcherLabel = (id: AppId) => (id === 'sign' ? t('appNames.sign') : t(`apps.${id}`));

  return (
    <nav 
      aria-label={t('appsLabel')}
      className={cn(
        "flex flex-col border-r border-sidebar-border bg-sidebar transition-[width] duration-300 ease-out z-40 print:hidden",
        collapsed ? "w-[60px]" : "w-[240px]",
        // Mobile layout: bottom bar
        "max-md:fixed max-md:bottom-0 max-md:left-0 max-md:right-0 max-md:h-[60px] max-md:w-full max-md:flex-row max-md:border-t max-md:border-r-0 max-md:z-50"
      )}
    >
      <div className="flex flex-1 flex-col gap-2 p-2 max-md:flex-row max-md:justify-around max-md:p-1 max-md:items-center">
        {canUseVy && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={onOpenVy}
                aria-expanded={vyOpen}
                className={cn(
                  "group relative flex items-center rounded-xl p-2 hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none",
                  collapsed || false /* mobile */ ? "justify-center" : "gap-3",
                  vyOpen ? "bg-primary/15 text-primary" : "text-muted-foreground"
                )}
                style={{ minHeight: '44px', minWidth: '44px' }}
              >
                <NavIcon name="appAi" className={cn("size-6 shrink-0", vyOpen ? "text-primary" : "text-muted-foreground group-hover:text-foreground")} />
                {!collapsed && (
                  <span className="font-medium max-md:hidden truncate">{gmName}</span>
                )}
              </button>
            </TooltipTrigger>
            {collapsed && <TooltipContent side="right" className="max-md:hidden">{gmName}</TooltipContent>}
          </Tooltip>
        )}
        
        {apps.map((a) => {
          const selected = a.id === currentAppId;
          const showDot = appDots?.[a.id] === true;
          const badgeCount = Object.keys(badges).some(k => k === a.id) ? badges[a.id] : null;

          return (
            <Tooltip key={a.id}>
              <TooltipTrigger asChild>
                <Link
                  to={a.home}
                  params={{ slug }}
                  onClick={(e) => handleAppClick(a.home, e)}
                  aria-current={selected ? 'page' : undefined}
                  className={cn(
                    "group relative flex items-center rounded-xl p-2 hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none transition-colors",
                    collapsed ? "justify-center" : "gap-3",
                    selected ? "bg-sidebar-accent text-foreground" : "text-muted-foreground"
                  )}
                  style={{ minHeight: '44px', minWidth: '44px' }}
                >
                  <NavIcon name={APP_ICON[a.id]} className={cn("size-6 shrink-0 transition-transform group-hover:scale-105", selected ? "text-primary" : "group-hover:text-foreground")} />
                  {!collapsed && (
                    <span className="font-medium max-md:hidden truncate">{appSwitcherLabel(a.id)}</span>
                  )}
                  {(showDot || badgeCount) && (
                    <span 
                      className="absolute right-1.5 top-1.5 flex h-3 min-w-[12px] items-center justify-center rounded-full bg-primary px-1 text-[9px] font-bold text-primary-foreground ring-2 ring-sidebar"
                      aria-hidden="true"
                    >
                      {badgeCount || ''}
                    </span>
                  )}
                  {(showDot || badgeCount) && (
                    <span className="sr-only">
                      {appSwitcherLabel(a.id)} {badgeCount ? `(${badgeCount})` : showDot ? '(Unread)' : ''}
                    </span>
                  )}
                </Link>
              </TooltipTrigger>
              {collapsed && <TooltipContent side="right" className="max-md:hidden">{appSwitcherLabel(a.id)}</TooltipContent>}
            </Tooltip>
          );
        })}
      </div>

      <div className="p-2 max-md:hidden">
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={() => setCollapsed(c => !c)}
              className="flex w-full items-center justify-center rounded-lg p-2 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
              style={{ minHeight: '44px' }}
            >
              <NavIcon name={collapsed ? 'expand' : 'collapse'} className="size-5" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="right" className="max-md:hidden">{collapsed ? t('expand') : t('collapse')}</TooltipContent>
        </Tooltip>
      </div>
    </nav>
  );
}
