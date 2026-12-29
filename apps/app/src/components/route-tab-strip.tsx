// SPDX-License-Identifier: AGPL-3.0-only
// Shared horizontal route-backed tab strip (Navigation & Shell v2 Slice 2, #13301).
// Backed directly by TAB_GROUPS in apps/app/src/lib/apps.ts so every sibling workflow route
// stays 1 click away horizontally while subsidebars remain flat 1-level lists.
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLinkItem,
  DropdownMenuTrigger,
} from '@ludy/ui/components/dropdown-menu';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { cn } from '@ludy/ui/lib/utils';
import {
  ALL_NAV,
  TAB_GROUPS,
  currentMenuItem,
  isShellItemHidden,
  tabGroupOfPath,
  type NavItem,
  type ShellVisibility,
  type Tab,
  type TabGroup,
} from '../lib/apps.ts';
import { installedItems } from '../lib/modules.ts';
import { parseOrgPathname } from '../lib/org-path.ts';

export const DEFAULT_SKIP_ROUTE_TAB_MENUS: ReadonlySet<string> = new Set([
  // Deals / Quotes / Sales Orders already render DealsWorkspaceTabs inside their own page header (#10657).
  'deals',
]);

export interface RouteTabBadges {
  documents?: number | null | undefined;
  socialNotifications?: number | null | undefined;
}

export interface ResolvedRouteTabs {
  group: TabGroup;
  activeScreen: string;
  primaryTabs: readonly Tab[];
  overflowTabs: readonly Tab[];
  allTabs: readonly Tab[];
}

const MAX_PRIMARY_TABS = 5;

// Screens under /social/* that belong to Marketing settings footer or CRM redirect,
// never to the Bài đăng workflow RouteTabStrip.
const NON_TAB_SCREENS: ReadonlySet<string> = new Set([
  'social/channels',
  'social/snippets',
  'social/labels',
  'social/comments',
]);

function matchTabGroupForPath(pathname: string): TabGroup | null {
  const exact = tabGroupOfPath(pathname);
  if (exact) return exact;
  const parsed = parseOrgPathname(pathname);
  if (!parsed || parsed.segments.length === 0) return null;
  const screen = parsed.screen.toLowerCase();
  for (const excluded of NON_TAB_SCREENS) {
    if (screen === excluded || screen.startsWith(`${excluded}/`)) return null;
  }
  const ownerMenu = currentMenuItem(pathname);
  if (!ownerMenu) return null;
  let bestGroup: TabGroup | null = null;
  let bestPrefixLen = -1;
  for (const group of TAB_GROUPS) {
    if (`/$slug/${group.menu}` !== ownerMenu) continue;
    for (const tab of group.tabs) {
      const lowerPath = tab.path.toLowerCase();
      if (screen === lowerPath || screen.startsWith(`${lowerPath}/`)) {
        if (lowerPath.length > bestPrefixLen) {
          bestPrefixLen = lowerPath.length;
          bestGroup = group;
        }
      }
    }
  }
  return bestGroup;
}

function tabTestId(path: string): string {
  return `route-tab-${path.replace(/[^a-zA-Z0-9]+/g, '-')}`;
}

function badgeForTab(path: string, badges?: RouteTabBadges): number | null {
  if (!badges) return null;
  if (path === 'inbox') {
    return typeof badges.documents === 'number' && badges.documents > 0 ? badges.documents : null;
  }
  if (path === 'social/notifications') {
    return typeof badges.socialNotifications === 'number' && badges.socialNotifications > 0
      ? badges.socialNotifications
      : null;
  }
  return null;
}

/**
 * Resolves the visible primary and overflow tabs for the current route.
 * Automatically respects installed modules, role visibility, and Global vs VN pack filtering.
 */
export function resolveRouteTabs(
  pathname: string,
  modules: readonly string[],
  visibility: ShellVisibility,
  skipMenus: ReadonlySet<string> = DEFAULT_SKIP_ROUTE_TAB_MENUS,
): ResolvedRouteTabs | null {
  const group = matchTabGroupForPath(pathname);
  if (!group || skipMenus.has(group.menu)) return null;
  const activeScreen = parseOrgPathname(pathname)?.screen.toLowerCase() ?? '';

  // Map every installed ALL_NAV path (first declaration wins so module guards like inbox->finance stay authoritative).
  const installedByPath = new Map<string, NavItem>();
  for (const navItem of installedItems(modules, ALL_NAV)) {
    if (!installedByPath.has(navItem.to)) {
      installedByPath.set(navItem.to, navItem);
    }
  }

  const visibleTabs = group.tabs.filter((tab) => {
    const to = `/$slug/${tab.path}` as NavItem['to'];
    const navItem = installedByPath.get(to);
    if (!navItem) return false;
    return !isShellItemHidden(navItem, visibility);
  });

  if (visibleTabs.length < 2) return null;

  // Match the active tab using longest prefix match so nested sub-routes (e.g. /social/campaigns/123,
  // /journal/opening-balances, /sales-invoices/0190-abc) highlight their parent workflow tab cleanly.
  let matchedTabPath: string | null = null;
  for (const tab of visibleTabs) {
    const lowerPath = tab.path.toLowerCase();
    if (activeScreen === lowerPath || activeScreen.startsWith(`${lowerPath}/`)) {
      if (matchedTabPath === null || tab.path.length > matchedTabPath.length) {
        matchedTabPath = tab.path;
      }
    }
  }

  const flaggedPrimary = visibleTabs.filter((tab) => !tab.secondary);
  const flaggedSecondary = visibleTabs.filter((tab) => tab.secondary);

  // Only fold into overflow when total visible tabs exceed MAX_PRIMARY_TABS or at least 2 secondary utility tabs exist.
  const shouldFoldSecondary =
    flaggedSecondary.length > 0 &&
    (visibleTabs.length > MAX_PRIMARY_TABS || flaggedSecondary.length >= 2);

  let primaryTabs: Tab[];
  let overflowTabs: Tab[];
  if (shouldFoldSecondary) {
    primaryTabs = flaggedPrimary.slice(0, MAX_PRIMARY_TABS);
    overflowTabs = [...flaggedPrimary.slice(MAX_PRIMARY_TABS), ...flaggedSecondary];
  } else if (visibleTabs.length > MAX_PRIMARY_TABS) {
    primaryTabs = visibleTabs.slice(0, MAX_PRIMARY_TABS);
    overflowTabs = visibleTabs.slice(MAX_PRIMARY_TABS);
  } else {
    primaryTabs = [...visibleTabs];
    overflowTabs = [];
  }

  return {
    group,
    activeScreen: matchedTabPath ?? activeScreen,
    primaryTabs,
    overflowTabs,
    allTabs: visibleTabs,
  };
}

export interface RouteTabStripProps {
  slug: string;
  pathname: string;
  modules: readonly string[];
  visibility: ShellVisibility;
  badges?: RouteTabBadges | undefined;
  fullBleed?: boolean | undefined;
  skipMenus?: ReadonlySet<string> | undefined;
  className?: string | undefined;
}

export function RouteTabStrip({
  slug,
  pathname,
  modules,
  visibility,
  badges,
  fullBleed = false,
  skipMenus = DEFAULT_SKIP_ROUTE_TAB_MENUS,
  className,
}: RouteTabStripProps) {
  const t = useTranslations('nav');
  const resolved = resolveRouteTabs(pathname, modules, visibility, skipMenus);
  if (!resolved) return null;

  const { group, activeScreen, primaryTabs, overflowTabs } = resolved;
  const activeOverflow = overflowTabs.find((tab) => tab.path === activeScreen) ?? null;
  const overflowBadgeTotal = overflowTabs.reduce((sum, tab) => sum + (badgeForTab(tab.path, badges) ?? 0), 0);

  return (
    <nav
      aria-label={t('tabsLabel')}
      data-testid="route-tab-strip"
      data-tab-group={group.menu}
      className={cn(
        'border-b border-border bg-background print:hidden',
        fullBleed ? 'px-4 md:px-6' : '-mx-4 mb-4 px-4 md:-mx-6 md:px-6',
        className,
      )}
    >
      <div className="scroll-fade-x scroll-fade-6 flex min-w-0 items-center gap-1 overflow-x-auto pe-6 [scroll-padding-inline:1.5rem]">
        {primaryTabs.map((tab) => {
          const active = tab.path === activeScreen;
          const badge = badgeForTab(tab.path, badges);
          return (
            <Link
              key={tab.path}
              to={`/$slug/${tab.path}` as '/$slug/tasks'}
              params={{ slug }}
              activeOptions={{ exact: true }}
              data-testid={tabTestId(tab.path)}
              data-active={active ? 'true' : undefined}
              aria-current={active ? 'page' : undefined}
              className={cn(
                'inline-flex min-h-11 shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 text-sm transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50 md:min-h-9',
                active
                  ? 'border-primary font-medium text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              <span>{t(tab.label)}</span>
              {badge !== null && (
                <span
                  data-testid={`${tabTestId(tab.path)}-badge`}
                  className={cn(
                    'inline-flex min-w-5 items-center justify-center rounded-full px-1.5 py-0.5 text-xs font-medium tabular-nums leading-none',
                    active ? 'bg-primary/12 text-primary' : 'bg-muted text-muted-foreground',
                  )}
                >
                  {badge > 99 ? '99+' : badge}
                </span>
              )}
            </Link>
          );
        })}

        {overflowTabs.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger
              type="button"
              data-testid="route-tab-strip-more"
              data-active={activeOverflow ? 'true' : undefined}
              {...(activeOverflow ? { 'aria-label': `${t(activeOverflow.label)} (${t('routeTabsMore')})` } : {})}
              className={cn(
                'inline-flex min-h-11 shrink-0 items-center gap-1 whitespace-nowrap border-b-2 px-3 text-sm transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50 md:min-h-9',
                activeOverflow
                  ? 'border-primary font-medium text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              <span>{activeOverflow ? t(activeOverflow.label) : t('routeTabsMore')}</span>
              {overflowBadgeTotal > 0 && (
                <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-muted px-1.5 py-0.5 text-xs font-medium tabular-nums leading-none text-muted-foreground">
                  {overflowBadgeTotal > 99 ? '99+' : overflowBadgeTotal}
                </span>
              )}
              <NavIcon name="expand" className="size-3.5 opacity-70" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-56">
              {overflowTabs.map((tab) => {
                const active = tab.path === activeScreen;
                const badge = badgeForTab(tab.path, badges);
                return (
                  <DropdownMenuLinkItem
                    key={tab.path}
                    data-testid={tabTestId(tab.path)}
                    data-active={active ? 'true' : undefined}
                    aria-current={active ? 'page' : undefined}
                    className={cn(active && 'bg-accent font-medium text-accent-foreground')}
                    render={
                      <Link
                        to={`/$slug/${tab.path}` as '/$slug/tasks'}
                        params={{ slug }}
                        activeOptions={{ exact: true }}
                      />
                    }
                  >
                    <span className="min-w-0 flex-1 truncate">{t(tab.label)}</span>
                    {badge !== null && (
                      <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-muted px-1.5 py-0.5 text-xs font-medium tabular-nums leading-none text-muted-foreground">
                        {badge > 99 ? '99+' : badge}
                      </span>
                    )}
                  </DropdownMenuLinkItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    </nav>
  );
}
