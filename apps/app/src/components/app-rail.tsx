// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Link, useLocation, useNavigate, useRouter } from '@tanstack/react-router';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@ludy/ui/components/dropdown-menu';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import {
  ADMIN_ITEMS,
  MENU_JOB_NAME,
  TOP_ITEMS,
  currentMenuItem,
  isSettingsPath,
  type AppId,
  type InstalledApp,
  type NavItem,
} from '../lib/apps.ts';
import { APP_ICON, menuIcon } from '../lib/menu-icons.ts';
import { useAppRailCollapsed } from '../lib/app-rail-prefs.ts';
import { ROUTE_PREFETCH_DELAY_MS } from '../lib/route-prefetch.ts';
import { isVyWorkspacePath } from '../lib/vy.ts';
import { MoreHorizontalIcon } from './sign/sign-icons.tsx';

export interface AppRailProps {
  variant?: 'desktop' | 'drawer';
  slug: string;
  apps: readonly InstalledApp[];
  pinnedItems?: readonly NavItem[] | undefined;
  currentAppId: AppId | null;
  badges: Partial<Record<string, number | string | null>>;
  appDots: Partial<Record<string, boolean>>;
  vyOpen?: boolean | undefined;
  onOpenVy?: (() => void) | undefined;
  onNavigate?: (() => void) | undefined;
  onUnpinItem?: ((to: NavItem['to']) => void) | undefined;
  onReorderPin?: ((to: NavItem['to'], direction: 'up' | 'down') => void) | undefined;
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

function PinnedRailItem({
  item,
  slug,
  encodedSlug,
  layout,
  isDrawer,
  isCollapsed,
  isSelected,
  badge,
  index,
  total,
  onSelect,
  onUnpinItem,
  onReorderPin,
}: {
  item: NavItem;
  slug: string;
  encodedSlug: string;
  layout: RailLayout;
  isDrawer: boolean;
  isCollapsed: boolean;
  isSelected: boolean;
  badge: number | string | null | undefined;
  index: number;
  total: number;
  onSelect: (to: NavItem['to']) => void;
  onUnpinItem?: ((to: NavItem['to']) => void) | undefined;
  onReorderPin?: ((to: NavItem['to'], direction: 'up' | 'down') => void) | undefined;
}) {
  const t = useTranslations('nav');
  const router = useRouter();
  const [menuOpen, setMenuOpen] = useState(false);
  const preloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelPreload = () => {
    if (preloadTimerRef.current !== null) {
      clearTimeout(preloadTimerRef.current);
      preloadTimerRef.current = null;
    }
  };
  const schedulePreload = () => {
    cancelPreload();
    preloadTimerRef.current = setTimeout(() => {
      preloadTimerRef.current = null;
      if (typeof router?.preloadRoute === 'function') {
        void router.preloadRoute({ to: item.to, params: { slug } }).catch(() => {});
      }
    }, ROUTE_PREFETCH_DELAY_MS);
  };
  useEffect(() => cancelPreload, []);
  const label = t(MENU_JOB_NAME[item.label] ?? item.label);
  const hasBadge = badge != null && badge !== 0 && badge !== '';
  const fullAriaLabel = hasBadge ? `${label} (${badge})` : label;
  const hasActions = !isDrawer && Boolean(onUnpinItem || onReorderPin);
  const canMoveUp = Boolean(onReorderPin) && index > 0;
  const canMoveDown = Boolean(onReorderPin) && index < total - 1;
  const itemSizeClass = RAIL_ITEM_CLASS[layout];
  const href = item.to.replace('$slug', encodedSlug || slug);

  return (
    <div
      data-testid={`rail-pinned-item-${item.label}`}
      className={cn('group/pin relative shrink-0', isDrawer ? 'flex justify-center' : 'w-full')}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            // Use a plain anchor with router navigate so TanStack Router's fuzzy Link matching
            // never injects aria-current="page" on sub-paths (e.g. /social matching /social/inbox).
            <a
              href={href}
              aria-current={isSelected ? 'page' : undefined}
              aria-label={fullAriaLabel}
              onMouseEnter={schedulePreload}
              onMouseLeave={cancelPreload}
              onFocus={schedulePreload}
              onBlur={cancelPreload}
              onClick={(event) => {
                if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
                  return;
                }
                event.preventDefault();
                cancelPreload();
                onSelect(item.to);
              }}
              onContextMenu={
                hasActions
                  ? (event) => {
                      event.preventDefault();
                      setMenuOpen(true);
                    }
                  : undefined
              }
              className={cn(
                'group relative flex shrink-0 items-center rounded-xl transition-colors hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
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
                badge={
                  hasBadge && (
                    <span
                      className={cn(
                        'absolute flex h-3 min-w-[12px] items-center justify-center rounded-full bg-primary px-1 text-[9px] font-bold text-primary-foreground ring-2 ring-sidebar',
                        layout === 'stacked' ? '-top-1 left-3' : 'right-1.5 top-1.5',
                      )}
                      aria-hidden="true"
                    >
                      {badge}
                    </span>
                  )
                }
              />
            </a>
          }
        />
        {!isDrawer && isCollapsed && <TooltipContent side="right">{label}</TooltipContent>}
      </Tooltip>
      {hasActions && (
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger
            type="button"
            data-rail-item-action="true"
            data-testid={`rail-pin-actions-${item.label}`}
            aria-label={t('pinMenu.actions', { name: label })}
            className={cn(
              'absolute z-10 flex items-center justify-center rounded-md bg-sidebar/90 text-muted-foreground opacity-0 transition-opacity hover:bg-sidebar-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none group-hover/pin:opacity-100 group-focus-within/pin:opacity-100 data-popup-open:opacity-100 motion-reduce:transition-none',
              layout === 'stacked' ? 'top-0.5 right-0.5 size-5' : 'top-1/2 right-1 size-6 -translate-y-1/2',
            )}
          >
            <MoreHorizontalIcon className="size-3.5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent side="right" align="start" sideOffset={6} className="w-44 min-w-44">
            {onReorderPin && (
              <>
                <DropdownMenuItem
                  disabled={!canMoveUp}
                  data-testid={`rail-pin-move-up-${item.label}`}
                  onClick={() => onReorderPin(item.to, 'up')}
                >
                  <ProjectIcon name="arrowUp" className="size-3.5" />
                  {t('pinMenu.moveUp')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!canMoveDown}
                  data-testid={`rail-pin-move-down-${item.label}`}
                  onClick={() => onReorderPin(item.to, 'down')}
                >
                  <ProjectIcon name="arrowDown" className="size-3.5" />
                  {t('pinMenu.moveDown')}
                </DropdownMenuItem>
              </>
            )}
            {onReorderPin && onUnpinItem && <DropdownMenuSeparator />}
            {onUnpinItem && (
              <DropdownMenuItem
                data-testid={`rail-pin-unpin-${item.label}`}
                onClick={() => onUnpinItem(item.to)}
              >
                <NavIcon name="close" className="size-3.5" />
                {t('pinMenu.unpin')}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

export function AppRail({
  variant = 'desktop',
  slug,
  apps,
  pinnedItems = [],
  currentAppId,
  badges,
  appDots,
  onNavigate,
  onUnpinItem,
  onReorderPin,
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
  const currentTo = currentMenuItem(pathname);
  const activePinnedTo = pinnedItems.some((item) => item.to === currentTo) ? currentTo : null;
  const isHomeOrOverview =
    currentAppId === null &&
    (pathname === `/${slug}` ||
      pathname === `/${encodedSlug}` ||
      pathname === `/${slug}/` ||
      pathname === `/${encodedSlug}/` ||
      pathname === `/${slug}/overview` ||
      pathname === `/${encodedSlug}/overview`);
  const isVyCurrent = activePinnedTo === null && (isVyWorkspacePath(pathname) || isHomeOrOverview);
  const settingsSelected = activePinnedTo === null && currentAppId === null && isSettingsPath(pathname);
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
        const target = e.target as HTMLElement | null;
        if (target?.closest('[role="menu"], [data-slot="dropdown-menu-content"]')) return;
        const items = Array.from(
          e.currentTarget.querySelectorAll('a[href], button:not([disabled]):not([data-rail-item-action])'),
        ).filter((el) => (el as HTMLElement).offsetParent !== null) as HTMLElement[];
        const index = items.indexOf(target as HTMLElement);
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
          !isDrawer && 'min-h-0 overflow-y-auto overscroll-contain scroll-smooth',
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
                  'group relative flex shrink-0 items-center rounded-xl transition-colors hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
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

        {topItems.map((item) => {
          const resolvedPath = item.to.replace('/$slug', `/${slug}`);
          const isSelected = activePinnedTo === null && currentAppId === null && pathname === resolvedPath;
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
                      'group relative flex shrink-0 items-center rounded-xl transition-colors hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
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

        {pinnedItems.length > 0 && (
          <div
            role="group"
            aria-label={t('pinMenu.sectionLabel')}
            data-testid="rail-pinned-section"
            className={cn(
              'my-1 flex shrink-0 flex-col border-y border-sidebar-border/60 py-1',
              isDrawer ? 'w-full items-center gap-1' : isCollapsed ? 'gap-0.5' : 'gap-1',
            )}
          >
            {layout === 'row' && (
              <p aria-hidden="true" className="px-2.5 pt-0.5 pb-0.5 text-xs font-medium text-subtle-foreground">
                {t('pinMenu.sectionLabel')}
              </p>
            )}
            {pinnedItems.map((item, index) => (
              <PinnedRailItem
                key={item.to}
                item={item}
                slug={slug}
                encodedSlug={encodedSlug}
                layout={layout}
                isDrawer={isDrawer}
                isCollapsed={isCollapsed}
                isSelected={activePinnedTo === item.to}
                badge={badges[item.label]}
                index={index}
                total={pinnedItems.length}
                onSelect={(to) => {
                  void navigate({ to, params: { slug } });
                  onNavigate?.();
                }}
                onUnpinItem={onUnpinItem}
                onReorderPin={onReorderPin}
              />
            ))}
          </div>
        )}

        {apps.map((a) => {
          const selected = activePinnedTo === null && a.id === currentAppId;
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
                  // Plain anchor with router navigate so TanStack Router never overwrites aria-current="page"
                  // onto a parent app icon when its home sub-app is pinned and active (#12161).
                  <a
                    href={a.home.replace('$slug', encodedSlug)}
                    aria-current={selected ? 'page' : undefined}
                    aria-label={fullAriaLabel}
                    onClick={(event) => {
                      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
                        return;
                      }
                      event.preventDefault();
                      void navigate({ to: a.home, params: { slug } });
                    }}
                    className={cn(
                      'group relative flex shrink-0 items-center rounded-xl transition-colors hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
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
                  </a>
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
