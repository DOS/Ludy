// SPDX-License-Identifier: AGPL-3.0-only
import type { ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import { ADMIN_ITEMS, isSettingsPath, TOP_ITEMS, type AppId, type InstalledApp } from '../lib/apps.ts';
import { APP_ICON, menuIcon } from '../lib/menu-icons.ts';
import { useAppRailCollapsed } from '../lib/app-rail-prefs.ts';
import { isInboxWorkspacePath } from '../lib/unified-inbox.ts';
import { isVyWorkspacePath } from '../lib/vy.ts';

export interface AppRailProps {
  variant?: 'desktop' | 'drawer';
  slug: string;
  apps: readonly InstalledApp[];
  currentAppId: AppId | null;
  badges: Partial<Record<string, number | string | null>>;
  appDots: Partial<Record<string, boolean>>;
  vyOpen?: boolean | undefined;
  onOpenVy?: (() => void) | undefined;
  onNavigate?: (() => void) | undefined;
  canUseVy: boolean;
  gmName: string;
}

type RailLayout = 'icon' | 'stacked' | 'row';

const RAIL_ITEM_CLASS: Record<RailLayout, string> = {
  // Mobile drawer: icon only, 44px targets; the names are in the menu beside it.
  icon: 'min-h-[44px] min-w-[44px] justify-center',
  // Collapsed desktop rail: the icon with its name underneath (#11755).
  stacked: 'h-11 w-full flex-col justify-center gap-0.5 focus-visible:ring-inset',
  // Expanded desktop rail.
  row: 'h-10 w-full gap-3 px-2.5',
};

/** The inside of one rail item. A stacked item hangs its badge on the icon, so the badge never covers the name. */
function RailItemBody({ layout, icon, label, badge }: { layout: RailLayout; icon: ReactNode; label: string; badge?: ReactNode }) {
  if (layout === 'stacked') {
    return (
      <>
        <span className="relative flex shrink-0">
          {icon}
          {badge}
        </span>
        <span className="w-full truncate text-center text-xs leading-4 font-medium">{label}</span>
      </>
    );
  }
  return (
    <>
      {icon}
      {layout === 'row' && <span className="truncate text-sm font-medium">{label}</span>}
      {badge}
    </>
  );
}

export function AppRail({
  variant = 'desktop',
  slug,
  apps,
  currentAppId,
  badges,
  appDots,
  onNavigate,
  canUseVy: _canUseVy,
  gmName,
}: AppRailProps) {
  const t = useTranslations('nav');
  const navigate = useNavigate();
  const locationOrPath = useLocation({ select: (s) => s.pathname }) as string | { pathname?: string } | undefined;
  const pathname = typeof locationOrPath === 'string' ? locationOrPath : (locationOrPath?.pathname ?? '');
  const [collapsed, setCollapsed] = useAppRailCollapsed();
  const isDrawer = variant === 'drawer';
  const isCollapsed = isDrawer ? true : collapsed;
  const encodedSlug = encodeURIComponent(slug);
  const isHomeOrOverview =
    currentAppId === null &&
    (pathname === `/${slug}` ||
      pathname === `/${encodedSlug}` ||
      pathname === `/${slug}/` ||
      pathname === `/${encodedSlug}/` ||
      pathname === `/${slug}/overview` ||
      pathname === `/${encodedSlug}/overview`);
  const isVyCurrent = isVyWorkspacePath(pathname) || isHomeOrOverview;
  const isInboxCurrent = isInboxWorkspacePath(pathname);
  const inboxLabel = t('inboxRail');
  const rawInboxBadge = badges.inbox;
  const inboxBadge = rawInboxBadge != null && rawInboxBadge !== 0 && rawInboxBadge !== '' ? rawInboxBadge : null;
  const inboxAriaLabel = inboxBadge ? `${inboxLabel} (${inboxBadge})` : inboxLabel;
  const settingsSelected = currentAppId === null && isSettingsPath(pathname);
  const topItems = TOP_ITEMS.filter((item) => item.label !== 'overview');

  const layout: RailLayout = isDrawer ? 'icon' : isCollapsed ? 'stacked' : 'row';
  const itemSizeClass = RAIL_ITEM_CLASS[layout];

  return (
    <nav
      aria-label={t('appsLabel')}
      className={cn(
        'border-r border-sidebar-border bg-sidebar print:hidden',
        isDrawer
          ? 'flex w-14 shrink-0 flex-col items-center overflow-y-auto py-1 pr-1.5'
          : cn(
              'hidden flex-col transition-[width] duration-300 ease-out z-40 motion-reduce:transition-none md:sticky md:top-12 md:flex md:h-[calc(100dvh-3rem)] md:shrink-0',
              isCollapsed ? 'md:w-[72px]' : 'md:w-[200px]',
            ),
      )}
      onKeyDown={(e) => {
        const items = Array.from(e.currentTarget.querySelectorAll('a[href], button:not([disabled])')).filter(
          (el) => (el as HTMLElement).offsetParent !== null,
        ) as HTMLElement[];
        const index = items.indexOf(e.target as HTMLElement);
        if (index === -1) return;
        let nextIndex = index;
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          nextIndex = (index + 1) % items.length;
        } else if (e.key === 'ArrowUp') {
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
      <div
        className={cn(
          'flex flex-1 flex-col gap-1',
          !isDrawer && 'min-h-0 overflow-y-auto',
          isDrawer ? 'items-center' : isCollapsed ? 'gap-0.5 px-0.5 py-2 [scrollbar-width:none]' : 'p-2',
        )}
      >
        <Tooltip>
          <TooltipTrigger
            render={
              <Link
                to="/$slug/vy"
                params={{ slug }}
                data-testid="rail-vy-link"
                aria-current={isVyCurrent ? 'page' : undefined}
                aria-label={gmName}
                onClick={onNavigate}
                className={cn(
                  'group relative flex items-center rounded-xl transition-colors hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
                  itemSizeClass,
                  isVyCurrent ? 'bg-primary/15 text-primary' : 'text-muted-foreground',
                )}
              >
                <RailItemBody
                  layout={layout}
                  label={gmName}
                  icon={
                    <NavIcon
                      name="appAi"
                      className={cn(
                        'size-5 shrink-0 transition-colors motion-reduce:transition-none',
                        isVyCurrent ? 'text-primary' : 'text-muted-foreground group-hover:text-foreground',
                      )}
                    />
                  }
                />
              </Link>
            }
          />
          {!isDrawer && isCollapsed && <TooltipContent side="right">{gmName}</TooltipContent>}
        </Tooltip>

        <Tooltip>
          <TooltipTrigger
            render={
              <Link
                to="/$slug/inbox"
                params={{ slug }}
                data-testid="rail-inbox-link"
                aria-current={isInboxCurrent ? 'page' : undefined}
                aria-label={layout === 'icon' ? inboxAriaLabel : undefined}
                onClick={onNavigate}
                className={cn(
                  'group relative flex items-center rounded-xl transition-colors hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
                  itemSizeClass,
                  isInboxCurrent ? 'bg-sidebar-accent text-foreground' : 'text-muted-foreground',
                )}
              >
                <RailItemBody
                  layout={layout}
                  label={inboxLabel}
                  icon={
                    <NavIcon
                      name="inbox"
                      className={cn(
                        'size-5 shrink-0 transition-transform group-hover:scale-105 motion-reduce:transition-none',
                        isInboxCurrent ? 'text-primary' : 'group-hover:text-foreground',
                      )}
                    />
                  }
                  badge={
                    inboxBadge !== null && (
                      <span
                        data-testid="rail-inbox-badge"
                        className={cn(
                          'absolute flex h-3 min-w-[12px] items-center justify-center rounded-full bg-primary px-1 text-[9px] font-bold text-primary-foreground ring-2 ring-sidebar',
                          layout === 'stacked' ? '-top-1 left-3' : 'right-1.5 top-1.5',
                        )}
                        aria-hidden="true"
                      >
                        {inboxBadge}
                      </span>
                    )
                  }
                />
                {layout !== 'icon' && inboxBadge !== null && <span className="sr-only">{` (${inboxBadge})`}</span>}
              </Link>
            }
          />
          {!isDrawer && isCollapsed && <TooltipContent side="right">{inboxLabel}</TooltipContent>}
        </Tooltip>

        {topItems.map((item) => {
          const resolvedPath = item.to.replace('/$slug', `/${slug}`);
          const isSelected = currentAppId === null && pathname === resolvedPath;
          const label = t(item.label);
          return (
            <Tooltip key={item.to}>
              <TooltipTrigger
                render={
                  <Link
                    to={item.to}
                    params={{ slug }}
                    aria-current={isSelected ? 'page' : undefined}
                    aria-label={label}
                    className={cn(
                      'group relative flex items-center rounded-xl transition-colors hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
                      itemSizeClass,
                      isSelected ? 'bg-sidebar-accent text-foreground' : 'text-muted-foreground',
                    )}
                  >
                    <RailItemBody
                      layout={layout}
                      label={label}
                      icon={
                        <NavIcon
                          name={menuIcon(item.label)}
                          className={cn(
                            'size-5 shrink-0 transition-transform group-hover:scale-105 motion-reduce:transition-none',
                            isSelected ? 'text-primary' : 'group-hover:text-foreground',
                          )}
                        />
                      }
                    />
                  </Link>
                }
              />
              {!isDrawer && isCollapsed && <TooltipContent side="right">{label}</TooltipContent>}
            </Tooltip>
          );
        })}

        {apps.map((a) => {
          const selected = a.id === currentAppId && !isInboxCurrent;
          const showDot = appDots?.[a.id] === true;
          const badgeValues = a.groups
            .flatMap((g) => g.items)
            .map((item) => badges[item.label as keyof typeof badges])
            .filter((b) => b != null && b !== 0 && b !== '');
          const badgeCount =
            badgeValues.length > 0
              ? badgeValues.every((b) => typeof b === 'number')
                ? badgeValues.reduce((sum, b) => (sum as number) + (b as number), 0)
                : badgeValues[0]
              : null;

          const label = t(`apps.${a.id}`);
          const fullAriaLabel = badgeCount
            ? `${label} (${badgeCount})`
            : showDot
              ? `${label} (${t('unreadBadge')})`
              : label;

          return (
            <Tooltip key={a.id}>
              <TooltipTrigger
                render={
                  <Link
                    to={a.home}
                    params={{ slug }}
                    aria-current={selected ? 'page' : undefined}
                    aria-label={fullAriaLabel}
                    className={cn(
                      'group relative flex items-center rounded-xl transition-colors hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
                      itemSizeClass,
                      selected ? 'bg-sidebar-accent text-foreground' : 'text-muted-foreground',
                    )}
                  >
                    <RailItemBody
                      layout={layout}
                      label={label}
                      icon={
                        <NavIcon
                          name={APP_ICON[a.id]}
                          className={cn(
                            'size-5 shrink-0 transition-transform group-hover:scale-105 motion-reduce:transition-none',
                            selected ? 'text-primary' : 'group-hover:text-foreground',
                          )}
                        />
                      }
                      badge={
                        (showDot || badgeCount) && (
                          <span
                            className={cn(
                              'absolute flex h-3 min-w-[12px] items-center justify-center rounded-full bg-primary px-1 text-[9px] font-bold text-primary-foreground ring-2 ring-sidebar',
                              layout === 'stacked' ? '-top-1 left-3' : 'right-1.5 top-1.5',
                            )}
                            aria-hidden="true"
                          >
                            {badgeCount || ''}
                          </span>
                        )
                      }
                    />
                  </Link>
                }
              />
              {!isDrawer && isCollapsed && <TooltipContent side="right">{label}</TooltipContent>}
            </Tooltip>
          );
        })}
      </div>

      {!isDrawer && (
        <div className={cn('flex shrink-0 flex-col gap-1 border-t border-sidebar-border/60', isCollapsed ? 'gap-0.5 px-0.5 py-2' : 'p-2')}>
          {ADMIN_ITEMS.map((item) => {
            const label = t(item.label);
            if (item.to !== '/$slug/settings') {
              const resolvedPath = item.to.replace('/$slug', `/${encodedSlug}`);
              const isItemCurrent = pathname === resolvedPath;
              return (
                <Tooltip key={item.to}>
                  <TooltipTrigger
                    render={
                      <Link
                        to={item.to}
                        params={{ slug }}
                        aria-current={isItemCurrent ? 'page' : undefined}
                        aria-label={label}
                        className={cn(
                          'group relative flex items-center rounded-xl transition-colors hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
                          itemSizeClass,
                          isItemCurrent ? 'bg-sidebar-accent text-foreground' : 'text-muted-foreground',
                        )}
                      >
                        <RailItemBody
                          layout={layout}
                          label={label}
                          icon={
                            <NavIcon
                              name={menuIcon(item.label)}
                              className={cn(
                                'size-5 shrink-0 transition-transform group-hover:scale-105 motion-reduce:transition-none',
                                isItemCurrent ? 'text-primary' : 'group-hover:text-foreground',
                              )}
                            />
                          }
                        />
                      </Link>
                    }
                  />
                  {isCollapsed && <TooltipContent side="right">{label}</TooltipContent>}
                </Tooltip>
              );
            }
            // Use a plain anchor with router navigate so TanStack Router does not overwrite aria-current="true"
            // to "page" on /<slug>/settings while Settings sub-pages hold aria-current="page" (#4499, #10087).
            return (
              <Tooltip key={item.to}>
                <TooltipTrigger
                  render={
                    <a
                      href={`/${encodedSlug}/settings`}
                      data-testid="rail-settings-link"
                      aria-current={settingsSelected ? 'true' : undefined}
                      aria-label={label}
                      onClick={(event) => {
                        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
                          return;
                        }
                        event.preventDefault();
                        void navigate({ to: item.to, params: { slug } });
                      }}
                      className={cn(
                        'group relative flex items-center rounded-xl transition-colors hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
                        itemSizeClass,
                        settingsSelected ? 'bg-sidebar-accent text-foreground' : 'text-muted-foreground',
                      )}
                    >
                      <RailItemBody
                        layout={layout}
                        label={label}
                        icon={
                          <NavIcon
                            name={menuIcon(item.label)}
                            className={cn(
                              'size-5 shrink-0 transition-transform group-hover:scale-105 motion-reduce:transition-none',
                              settingsSelected ? 'text-primary' : 'group-hover:text-foreground',
                            )}
                          />
                        }
                      />
                    </a>
                  }
                />
                {isCollapsed && <TooltipContent side="right">{label}</TooltipContent>}
              </Tooltip>
            );
          })}
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  onClick={() => setCollapsed((c) => !c)}
                  aria-label={isCollapsed ? t('expandAppRail') : t('collapseAppRail')}
                  className={cn(
                    'group relative flex items-center rounded-xl text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
                    itemSizeClass,
                  )}
                >
                  <RailItemBody
                    layout={layout}
                    label={isCollapsed ? t('expandAppRailShort') : t('collapseAppRailShort')}
                    icon={<NavIcon name={isCollapsed ? 'sidebarExpand' : 'sidebarCollapse'} className="size-5 shrink-0" />}
                  />
                </button>
              }
            />
            <TooltipContent side="right">{isCollapsed ? t('expandAppRail') : t('collapseAppRail')}</TooltipContent>
          </Tooltip>
        </div>
      )}
    </nav>
  );
}
