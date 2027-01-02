// SPDX-License-Identifier: AGPL-3.0-only
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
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
import {
  APP_RAIL_COMPACT_WIDTH,
  APP_RAIL_EXPANDED_DEFAULT_WIDTH,
  APP_RAIL_EXPANDED_MAX_WIDTH,
  APP_RAIL_EXPANDED_MIN_WIDTH,
  APP_RAIL_SNAP_THRESHOLD,
  clampAppRailExpandedWidth,
  resolveAppRailDragSnap,
  useAppRailCollapsed,
  useAppRailHidden,
  useAppRailOrder,
  useAppRailWidth,
} from '../lib/app-rail-prefs.ts';
import { ROUTE_PREFETCH_DELAY_MS } from '../lib/route-prefetch.ts';
import { isVyWorkspacePath } from '../lib/vy.ts';
import { AccountPopover } from './app-nav.tsx';
import { MoreHorizontalIcon } from './sign/sign-icons.tsx';
import { resolveWorkplaceAppBadge } from './workplace-launcher.tsx';

export interface AppRailProps {
  variant?: 'desktop' | 'drawer';
  slug: string;
  /**
   * Verified org key for personal AppRail order & pin/unpin persistence.
   * Pass `null` when org tenancy is unverified (fail-closed); defaults to `slug` when omitted.
   */
  prefOrgKey?: string | null | undefined;
  apps: readonly InstalledApp[];
  pinnedItems?: readonly NavItem[] | undefined;
  pinnedPaths?: ReadonlySet<string> | undefined;
  currentAppId: AppId | null;
  badges: Partial<Record<string, number | string | null>>;
  appDots: Partial<Record<string, boolean>>;
  vyOpen?: boolean | undefined;
  onOpenVy?: (() => void) | undefined;
  onNavigate?: (() => void) | undefined;
  onTogglePin?: ((to: NavItem['to']) => void) | undefined;
  onUnpinItem?: ((to: NavItem['to']) => void) | undefined;
  onReorderPin?: ((to: NavItem['to'], direction: 'up' | 'down') => void) | undefined;
  onAppUnpinned?: ((appId: AppId) => void) | undefined;
  canUseVy: boolean;
  canManageOrgApps?: boolean | undefined;
  gmName: string;
  orgs?: readonly { orgId: string; slug: string; name: string; externallySynced?: boolean | undefined }[] | undefined;
  email?: string | undefined;
  identityPending?: boolean | undefined;
}

type RailLayout = 'icon' | 'stacked' | 'row';

const RAIL_ITEM_CLASS: Record<RailLayout, string> = {
  // Mobile drawer: icon only, 44px targets; the names are in the menu beside it.
  icon: 'min-h-[44px] min-w-[44px] justify-center',
  // Collapsed desktop rail: compact vertical rhythm like WeCom so ~13-14 apps fit without scrolling (#13971),
  // keeping every touch/click target at >= 44px on shorter viewports (<= 900px tall).
  stacked:
    'min-h-[46px] w-full flex-col justify-center gap-0.5 px-0.5 py-1 focus-visible:ring-inset [@media(max-height:900px)]:min-h-[44px] [@media(max-height:900px)]:gap-0.5 [@media(max-height:900px)]:py-0.5',
  // Expanded desktop rail.
  row: 'h-10 w-full gap-3 px-2.5',
};

const APP_RAIL_DRAG_MIME = 'application/x-ludy-app-rail-id';

function railItemClass(layout: RailLayout, isSelected: boolean): string {
  return cn(
    'group relative flex shrink-0 items-center rounded-xl transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
    RAIL_ITEM_CLASS[layout],
    layout === 'stacked' || layout === 'row'
      ? isSelected
        ? 'bg-card font-medium text-foreground shadow-xs ring-1 ring-border/70 dark:bg-foreground/10 dark:text-foreground dark:ring-foreground/10'
        : 'text-muted-foreground hover:bg-sidebar-accent hover:text-foreground'
      : isSelected
        ? 'bg-primary/10 font-medium text-primary dark:bg-foreground/10 dark:text-foreground'
        : 'text-muted-foreground hover:bg-sidebar-accent hover:text-foreground',
  );
}

function railFooterItemClass(isCollapsed: boolean, isSelected: boolean): string {
  if (!isCollapsed) return railItemClass('row', isSelected);
  return cn(
    'group relative flex min-h-[42px] w-full shrink-0 items-center justify-center rounded-xl transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset focus-visible:outline-none motion-reduce:transition-none',
    isSelected
      ? 'bg-card text-foreground shadow-xs ring-1 ring-border/70 dark:bg-foreground/10 dark:text-foreground dark:ring-foreground/10'
      : 'text-muted-foreground hover:bg-sidebar-accent hover:text-foreground',
  );
}

function railIconClass(layout: RailLayout, isSelected: boolean, animateHover = true): string {
  return cn(
    layout === 'stacked' ? 'size-[18px]' : 'size-5',
    'shrink-0 motion-reduce:transition-none',
    animateHover ? 'transition-transform group-hover:scale-105' : 'transition-colors',
    layout !== 'stacked' && (isSelected ? 'text-primary dark:text-foreground' : 'text-muted-foreground group-hover:text-foreground'),
  );
}

function railBadgeClass(layout: RailLayout, isDotOnly = false): string {
  if (isDotOnly) {
    return cn(
      'absolute rounded-full bg-primary ring-2 ring-sidebar',
      layout === 'stacked' ? '-top-0.5 -right-1 size-2.5' : 'top-1.5 right-1.5 size-2.5',
    );
  }
  return cn(
    'absolute flex h-4 min-w-[16px] items-center justify-center rounded-full bg-primary px-1 text-xs leading-none font-semibold text-primary-foreground tabular-nums ring-2 ring-sidebar',
    layout === 'stacked' ? '-top-1 -right-2' : 'top-1.5 right-1.5',
  );
}

/** The inside of one rail item. A stacked item centers its icon inside a 24x24 slot to anchor badges cleanly above the label without nested boxes (#13236, #13971). */
function RailItemBody({
  layout,
  icon,
  label,
  badge,
  isSelected = false,
  labelRef,
}: {
  layout: RailLayout;
  icon: ReactNode;
  label: string;
  badge?: ReactNode;
  isSelected?: boolean;
  labelRef?: ((el: HTMLSpanElement | null) => void) | undefined;
}) {
  if (layout === 'stacked') {
    return (
      <>
        <span
          className={cn(
            'relative flex size-6 shrink-0 items-center justify-center transition-colors motion-reduce:transition-none',
            isSelected ? 'text-primary' : 'text-muted-foreground group-hover:text-foreground',
          )}
        >
          {icon}
          {badge}
        </span>
        <span
          ref={labelRef}
          className={cn(
            'w-full truncate text-center text-xs leading-[14px] tracking-[-0.01em]',
            isSelected ? 'font-semibold text-foreground' : 'font-medium',
          )}
        >
          {label}
        </span>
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
  const [isLabelTruncated, setIsLabelTruncated] = useState(false);
  const labelSpanRef = useRef<HTMLSpanElement | null>(null);
  const preloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const checkTruncated = () => {
    if (layout !== 'stacked') {
      if (isLabelTruncated) setIsLabelTruncated(false);
      return;
    }
    const el = labelSpanRef.current;
    setIsLabelTruncated(Boolean(el && el.scrollWidth > el.clientWidth));
  };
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
  const href = item.to.replace('$slug', encodedSlug || slug);

  const anchor = (
    // Use a plain anchor with router navigate so TanStack Router's fuzzy Link matching
    // never injects aria-current="page" on sub-paths (e.g. /social matching /social/inbox).
    <a
      href={href}
      aria-current={isSelected ? 'page' : undefined}
      aria-label={fullAriaLabel}
      onMouseEnter={() => {
        checkTruncated();
        schedulePreload();
      }}
      onMouseLeave={cancelPreload}
      onFocus={() => {
        checkTruncated();
        schedulePreload();
      }}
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
      className={railItemClass(layout, isSelected)}
    >
      <RailItemBody
        layout={layout}
        label={label}
        isSelected={isSelected}
        labelRef={(el) => {
          labelSpanRef.current = el;
        }}
        icon={
          <NavIcon
            name={menuIcon(item.label)}
            strokeWidth={isSelected ? 2 : 1.85}
            className={railIconClass(layout, isSelected)}
          />
        }
        badge={
          hasBadge && (
            <span className={railBadgeClass(layout)} aria-hidden="true">
              {badge}
            </span>
          )
        }
      />
    </a>
  );

  return (
    <div
      data-testid={`rail-pinned-item-${item.label}`}
      className={cn('group/pin relative shrink-0', isDrawer ? 'flex justify-center' : 'w-full')}
    >
      {layout === 'stacked' ? (
        <Tooltip>
          <TooltipTrigger render={anchor} />
          {isLabelTruncated && <TooltipContent side="right">{label}</TooltipContent>}
        </Tooltip>
      ) : (
        anchor
      )}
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

function AppRailItem({
  app,
  encodedSlug,
  layout,
  isDrawer,
  isSelected,
  showDot,
  badgeCount,
  index,
  total,
  hasCustomOrder,
  canUnpinFromRail,
  isDragging,
  dropPosition,
  setAnchorRef,
  onNavigateApp,
  onShouldSuppressClick,
  onMove,
  onUnpinFromRail,
  onResetOrder,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
}: {
  app: InstalledApp;
  encodedSlug: string;
  layout: RailLayout;
  isDrawer: boolean;
  isSelected: boolean;
  showDot: boolean;
  badgeCount: number | string | null;
  index: number;
  total: number;
  hasCustomOrder: boolean;
  canUnpinFromRail: boolean;
  isDragging: boolean;
  dropPosition: 'before' | 'after' | null;
  setAnchorRef: (el: HTMLAnchorElement | null) => void;
  onNavigateApp: (to: NavItem['to']) => void;
  onShouldSuppressClick: () => boolean;
  onMove: (id: AppId, direction: 'up' | 'down', restoreFocus: boolean) => void;
  onUnpinFromRail: (id: AppId) => void;
  onResetOrder: (focusId: AppId) => void;
  onDragStart: (id: AppId, event: DragEvent<HTMLAnchorElement>) => void;
  onDragOver: (id: AppId, event: DragEvent<HTMLDivElement>) => void;
  onDrop: (id: AppId, event: DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
}) {
  const t = useTranslations('nav');
  const [menuOpen, setMenuOpen] = useState(false);
  const anchorRef = useRef<HTMLAnchorElement | null>(null);
  const setAnchorRefLatest = useRef(setAnchorRef);
  useEffect(() => {
    setAnchorRefLatest.current = setAnchorRef;
  }, [setAnchorRef]);
  const assignAnchorRef = useCallback((el: HTMLAnchorElement | null) => {
    anchorRef.current = el;
    setAnchorRefLatest.current(el);
  }, []);

  const label = t(`apps.${app.id}`);
  const fullAriaLabel = badgeCount
    ? `${label} (${badgeCount})`
    : showDot
      ? `${label} (${t('unreadBadge')})`
      : label;
  const href = app.home.replace('$slug', encodedSlug);
  const canReorder = !isDrawer && canUnpinFromRail && total > 1;
  const canShowMenu = !isDrawer && canUnpinFromRail;
  const canMoveUp = index > 0;
  const canMoveDown = index < total - 1;

  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (onShouldSuppressClick()) {
      event.preventDefault();
      return;
    }
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    onNavigateApp(app.home);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLAnchorElement>) => {
    if (!canReorder || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    event.stopPropagation();
    onMove(app.id, event.key === 'ArrowUp' ? 'up' : 'down', true);
  };

  const anchor = (
    // Plain anchor with router navigate so TanStack Router never overwrites aria-current="page"
    // onto a parent app icon when its home sub-app is pinned and active (#12161).
    <a
      ref={assignAnchorRef}
      href={href}
      data-testid={`rail-app-link-${app.id}`}
      draggable={isDrawer ? undefined : canReorder}
      aria-current={isSelected ? 'page' : undefined}
      aria-label={fullAriaLabel}
      onClick={handleClick}
      onKeyDown={isDrawer ? undefined : handleKeyDown}
      onContextMenu={
        canShowMenu
          ? (event) => {
              event.preventDefault();
              setMenuOpen(true);
            }
          : undefined
      }
      onDragStart={isDrawer ? undefined : (event) => onDragStart(app.id, event)}
      onDragEnd={isDrawer ? undefined : onDragEnd}
      className={cn(railItemClass(layout, isSelected), isDragging && 'opacity-50')}
    >
      <RailItemBody
        layout={layout}
        label={label}
        isSelected={isSelected}
        icon={
          <NavIcon
            name={APP_ICON[app.id]}
            strokeWidth={isSelected ? 2 : 1.85}
            className={railIconClass(layout, isSelected)}
          />
        }
        badge={
          (showDot || badgeCount) && (
            <span className={railBadgeClass(layout, !badgeCount)} aria-hidden="true">
              {badgeCount || ''}
            </span>
          )
        }
      />
    </a>
  );

  if (isDrawer) return anchor;

  return (
    <div
      data-testid={`rail-app-item-${app.id}`}
      data-app-id={app.id}
      data-dragging={isDragging ? 'true' : undefined}
      data-drop-position={dropPosition ?? undefined}
      onDragOver={(event) => onDragOver(app.id, event)}
      onDrop={(event) => onDrop(app.id, event)}
      className="group/app relative w-full shrink-0"
    >
      {dropPosition === 'before' && (
        <span
          aria-hidden="true"
          data-testid={`rail-drop-indicator-before-${app.id}`}
          className="pointer-events-none absolute inset-x-1 -top-[3px] z-20 h-0.5 rounded-full bg-primary"
        />
      )}
      {anchor}
      {dropPosition === 'after' && (
        <span
          aria-hidden="true"
          data-testid={`rail-drop-indicator-after-${app.id}`}
          className="pointer-events-none absolute inset-x-1 -bottom-[3px] z-20 h-0.5 rounded-full bg-primary"
        />
      )}
      {canShowMenu && (
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            data-rail-item-action="true"
            className="pointer-events-none absolute inset-0 opacity-0"
          />
          <DropdownMenuContent
            side="right"
            align="start"
            sideOffset={6}
            finalFocus={() => (anchorRef.current?.isConnected ? anchorRef.current : false)}
            className="w-52 min-w-52"
          >
            {total > 1 && (
              <>
                <DropdownMenuItem
                  disabled={!canMoveUp}
                  data-testid={`rail-app-move-up-${app.id}`}
                  onClick={() => onMove(app.id, 'up', true)}
                >
                  <ProjectIcon name="arrowUp" className="size-3.5" />
                  {t('appOrderMenu.moveUp')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!canMoveDown}
                  data-testid={`rail-app-move-down-${app.id}`}
                  onClick={() => onMove(app.id, 'down', true)}
                >
                  <ProjectIcon name="arrowDown" className="size-3.5" />
                  {t('appOrderMenu.moveDown')}
                </DropdownMenuItem>
              </>
            )}
            {canUnpinFromRail && (
              <>
                {total > 1 && <DropdownMenuSeparator />}
                <DropdownMenuItem
                  data-testid={`rail-app-unpin-${app.id}`}
                  onClick={() => onUnpinFromRail(app.id)}
                >
                  <ProjectIcon name="pinOff" className="size-3.5" />
                  {t('appOrderMenu.unpinFromRail')}
                </DropdownMenuItem>
              </>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={!hasCustomOrder}
              data-testid={`rail-app-reset-order-${app.id}`}
              onClick={() => onResetOrder(app.id)}
            >
              <ProjectIcon name="repeat" className="size-3.5" />
              {t('appOrderMenu.resetDefault')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

function TransientAppRailItem({
  app,
  encodedSlug,
  layout,
  isDrawer,
  showDot,
  badgeCount,
  canPinToRail,
  setAnchorRef,
  onNavigateApp,
  onPinToRail,
}: {
  app: InstalledApp;
  encodedSlug: string;
  layout: RailLayout;
  isDrawer: boolean;
  showDot: boolean;
  badgeCount: number | string | null;
  canPinToRail: boolean;
  setAnchorRef: (el: HTMLAnchorElement | null) => void;
  onNavigateApp: (to: NavItem['to']) => void;
  onPinToRail: (id: AppId) => void;
}) {
  const t = useTranslations('nav');
  const [menuOpen, setMenuOpen] = useState(false);
  const anchorRef = useRef<HTMLAnchorElement | null>(null);
  const setAnchorRefLatest = useRef(setAnchorRef);
  useEffect(() => {
    setAnchorRefLatest.current = setAnchorRef;
  }, [setAnchorRef]);
  const assignAnchorRef = useCallback((el: HTMLAnchorElement | null) => {
    anchorRef.current = el;
    setAnchorRefLatest.current(el);
  }, []);
  const label = t(`apps.${app.id}`);
  const transientHint = t('workplace.transientSlotLabel');
  const fullAriaLabel = badgeCount
    ? `${label} (${badgeCount}, ${transientHint})`
    : showDot
      ? `${label} (${t('unreadBadge')}, ${transientHint})`
      : `${label} (${transientHint})`;
  const href = app.home.replace('$slug', encodedSlug);
  const canShowMenu = !isDrawer && canPinToRail;

  const anchor = (
    <a
      ref={assignAnchorRef}
      href={href}
      data-testid={`rail-app-transient-link-${app.id}`}
      draggable={false}
      aria-current="page"
      aria-label={fullAriaLabel}
      onClick={(event) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
          return;
        }
        event.preventDefault();
        onNavigateApp(app.home);
      }}
      onContextMenu={
        canShowMenu
          ? (event) => {
              event.preventDefault();
              setMenuOpen(true);
            }
          : undefined
      }
      className={cn(
        railItemClass(layout, true),
        'border border-dashed border-primary/50 bg-primary/5 shadow-none ring-0 dark:border-primary/50 dark:bg-foreground/10',
      )}
    >
      <RailItemBody
        layout={layout}
        label={label}
        isSelected={true}
        icon={
          <NavIcon
            name={APP_ICON[app.id]}
            strokeWidth={2}
            className={railIconClass(layout, true)}
          />
        }
        badge={
          (showDot || badgeCount) && (
            <span className={railBadgeClass(layout, !badgeCount)} aria-hidden="true">
              {badgeCount || ''}
            </span>
          )
        }
      />
    </a>
  );

  return (
    <div
      data-testid={`rail-app-transient-${app.id}`}
      className={cn(
        'relative shrink-0 border-t border-dashed border-sidebar-border/80 pt-1.5',
        isDrawer ? 'flex w-full justify-center' : 'w-full',
      )}
    >
      {isDrawer ? (
        anchor
      ) : (
        <Tooltip>
          <TooltipTrigger render={anchor} />
          <TooltipContent side="right">{`${label} (${transientHint})`}</TooltipContent>
        </Tooltip>
      )}
      {canShowMenu && (
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            data-rail-item-action="true"
            className="pointer-events-none absolute inset-0 opacity-0"
          />
          <DropdownMenuContent
            side="right"
            align="start"
            sideOffset={6}
            finalFocus={() => (anchorRef.current?.isConnected ? anchorRef.current : false)}
            className="w-48 min-w-48"
          >
            <DropdownMenuItem
              data-testid={`rail-app-pin-${app.id}`}
              onClick={() => onPinToRail(app.id)}
            >
              <ProjectIcon name="pin" className="size-3.5" />
              {t('appOrderMenu.pinToRail')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

export function AppRail({
  variant = 'desktop',
  slug,
  prefOrgKey,
  apps,
  pinnedItems = [],
  pinnedPaths: _pinnedPaths,
  currentAppId,
  badges,
  appDots,
  onNavigate,
  onTogglePin: _onTogglePin,
  onUnpinItem,
  onReorderPin,
  onAppUnpinned,
  canUseVy: _canUseVy,
  canManageOrgApps: _canManageOrgApps = false,
  gmName,
  orgs = [],
  email,
  identityPending = false,
}: AppRailProps) {
  const t = useTranslations('nav');
  const navigate = useNavigate();
  const locationOrPath = useLocation({ select: (s) => s.pathname }) as string | { pathname?: string } | undefined;
  const pathname = typeof locationOrPath === 'string' ? locationOrPath : (locationOrPath?.pathname ?? '');
  const [collapsed, setCollapsed] = useAppRailCollapsed();
  const [expandedWidth, setExpandedWidth] = useAppRailWidth();
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const isDrawer = variant === 'drawer';
  const isResizing = !isDrawer && dragWidth !== null;
  const isCollapsed = isDrawer ? true : dragWidth !== null ? dragWidth < APP_RAIL_SNAP_THRESHOLD : collapsed;
  const currentDesktopWidth = isResizing
    ? dragWidth
    : collapsed
      ? APP_RAIL_COMPACT_WIDTH
      : expandedWidth;
  const useCustomDesktopWidth =
    !isDrawer && (isResizing || (!isCollapsed && expandedWidth !== APP_RAIL_EXPANDED_DEFAULT_WIDTH));
  const desktopWidthStyle = useCustomDesktopWidth
    ? ({ '--app-rail-w': `${currentDesktopWidth}px` } as CSSProperties)
    : undefined;
  const effectivePrefOrgKey = prefOrgKey === undefined ? slug : prefOrgKey;
  const canCustomizeRail = Boolean(effectivePrefOrgKey && effectivePrefOrgKey.trim());
  const {
    hiddenSet,
    toggle: toggleAppHidden,
  } = useAppRailHidden(effectivePrefOrgKey);
  // Consolidate Ludy AI (`ai`) and the Apps launcher into one always-visible unified rail anchor (#13388).
  const workspaceApps = useMemo(() => apps.filter((a) => a.id !== 'ai'), [apps]);
  const aiApp = useMemo(() => apps.find((a) => a.id === 'ai') ?? null, [apps]);
  const pinnedApps = useMemo(() => workspaceApps.filter((a) => !hiddenSet.has(a.id)), [workspaceApps, hiddenSet]);
  const {
    orderedApps,
    hasCustomOrder,
    reorder: reorderAppOrder,
    move: moveAppOrder,
    reset: resetAppOrder,
  } = useAppRailOrder(effectivePrefOrgKey, pinnedApps, workspaceApps);
  const [draggingAppId, setDraggingAppId] = useState<AppId | null>(null);
  const [dropIndicator, setDropIndicator] = useState<{ targetId: AppId; position: 'before' | 'after' } | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const suppressNextClickRef = useRef(false);
  const clearSuppressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const appAnchorRefs = useRef<Partial<Record<AppId, HTMLAnchorElement | null>>>({});
  const transientAnchorRef = useRef<HTMLAnchorElement | null>(null);
  const appsHubAnchorRef = useRef<HTMLAnchorElement | null>(null);

  useEffect(
    () => () => {
      if (clearSuppressTimerRef.current !== null) {
        clearTimeout(clearSuppressTimerRef.current);
        clearSuppressTimerRef.current = null;
      }
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    },
    [],
  );

  const announceRailMode = (nextCollapsed: boolean) => {
    setAnnouncement(
      t(nextCollapsed ? 'railResize.collapsedAnnouncement' : 'railResize.expandedAnnouncement'),
    );
  };

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (isDrawer || event.button !== 0) return;
    event.preventDefault();
    resizeCleanupRef.current?.();

    const startX = event.clientX;
    const startCollapsed = collapsed;
    const startWidth = startCollapsed ? APP_RAIL_COMPACT_WIDTH : expandedWidth;
    const rect =
      typeof navRef.current?.getBoundingClientRect === 'function'
        ? navRef.current.getBoundingClientRect()
        : null;
    const hasMeasuredRect = Boolean(rect && rect.width > 0);

    const computeCandidateWidth = (clientX: number): number => {
      const raw = hasMeasuredRect && rect ? clientX - rect.left : startWidth + (clientX - startX);
      return Math.max(APP_RAIL_COMPACT_WIDTH, Math.min(APP_RAIL_EXPANDED_MAX_WIDTH, Math.round(raw)));
    };

    let didDrag = false;
    let lastWidth = startWidth;
    const prevBodyCursor =
      typeof document !== 'undefined' && document.body?.style ? document.body.style.cursor : null;

    const cleanup = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('keydown', onEscapeKey);
      if (prevBodyCursor !== null && typeof document !== 'undefined' && document.body?.style) {
        document.body.style.cursor = prevBodyCursor;
      }
      if (resizeCleanupRef.current === cleanup) {
        resizeCleanupRef.current = null;
      }
      setDragWidth(null);
    };

    const onPointerMove = (moveEvent: PointerEvent) => {
      if (!didDrag && Math.abs(moveEvent.clientX - startX) < 3) return;
      if (!didDrag && typeof document !== 'undefined' && document.body?.style) {
        document.body.style.cursor = 'col-resize';
      }
      didDrag = true;
      const candidate = computeCandidateWidth(moveEvent.clientX);
      lastWidth = candidate;
      setDragWidth(candidate);
    };

    const onPointerUp = () => {
      cleanup();
      if (!didDrag) return;
      const snapped = resolveAppRailDragSnap(lastWidth);
      if (snapped.collapsed) {
        setCollapsed(true);
        if (!startCollapsed) announceRailMode(true);
      } else {
        setExpandedWidth(snapped.width);
        setCollapsed(false);
        if (startCollapsed) announceRailMode(false);
      }
    };

    const onPointerCancel = () => {
      cleanup();
    };

    const onEscapeKey = (keyEvent: globalThis.KeyboardEvent) => {
      if (keyEvent.key === 'Escape') {
        keyEvent.preventDefault();
        cleanup();
      }
    };

    resizeCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('keydown', onEscapeKey);
  };

  const handleResizeDoubleClick = () => {
    if (isDrawer) return;
    const nextCollapsed = !collapsed;
    setCollapsed(nextCollapsed);
    announceRailMode(nextCollapsed);
  };

  const handleResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isDrawer || event.altKey || event.ctrlKey || event.metaKey) return;
    const step = 12;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      const nextCollapsed = !collapsed;
      setCollapsed(nextCollapsed);
      announceRailMode(nextCollapsed);
      return;
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      event.stopPropagation();
      if (collapsed) {
        setCollapsed(false);
        announceRailMode(false);
      } else {
        setExpandedWidth((prev) => clampAppRailExpandedWidth(prev + step));
      }
      return;
    }
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      event.stopPropagation();
      if (!collapsed) {
        if (expandedWidth - step >= APP_RAIL_EXPANDED_MIN_WIDTH) {
          setExpandedWidth((prev) => clampAppRailExpandedWidth(prev - step));
        } else {
          setCollapsed(true);
          announceRailMode(true);
        }
      }
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      event.stopPropagation();
      if (!collapsed) {
        setCollapsed(true);
        announceRailMode(true);
      }
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      event.stopPropagation();
      setExpandedWidth(APP_RAIL_EXPANDED_MAX_WIDTH);
      if (collapsed) {
        setCollapsed(false);
        announceRailMode(false);
      }
    }
  };

  const scheduleClearSuppressClick = () => {
    if (clearSuppressTimerRef.current !== null) clearTimeout(clearSuppressTimerRef.current);
    clearSuppressTimerRef.current = setTimeout(() => {
      suppressNextClickRef.current = false;
      clearSuppressTimerRef.current = null;
    }, 0);
  };

  const scheduleAppFocus = (appId: AppId) => {
    const focusAnchor = () => {
      appAnchorRefs.current[appId]?.focus({ preventScroll: true });
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(focusAnchor);
    } else {
      queueMicrotask(focusAnchor);
    }
  };

  const announceAppMoved = (appId: AppId, position: number, total: number) => {
    setAnnouncement(
      t('appOrderMenu.movedAnnouncement', {
        name: t(`apps.${appId}`),
        position: String(position),
        total: String(total),
      }),
    );
  };

  const computeDropPosition = (
    sourceId: AppId | null,
    targetId: AppId,
    event: DragEvent<HTMLDivElement>,
  ): 'before' | 'after' => {
    const rect =
      typeof event.currentTarget.getBoundingClientRect === 'function'
        ? event.currentTarget.getBoundingClientRect()
        : null;
    if (rect && rect.height > 0 && typeof event.clientY === 'number') {
      return event.clientY >= rect.top + rect.height / 2 ? 'after' : 'before';
    }
    if (sourceId) {
      const fromIndex = orderedApps.findIndex((a) => a.id === sourceId);
      const toIndex = orderedApps.findIndex((a) => a.id === targetId);
      if (fromIndex >= 0 && toIndex > fromIndex) return 'after';
    }
    return 'before';
  };

  const handleMoveApp = (appId: AppId, direction: 'up' | 'down', restoreFocus: boolean) => {
    const prevIndex = orderedApps.findIndex((a) => a.id === appId);
    const nextIds = moveAppOrder(appId, direction);
    const nextIndex = nextIds.indexOf(appId);
    if (nextIndex !== -1 && nextIndex !== prevIndex) {
      announceAppMoved(appId, nextIndex + 1, nextIds.length);
      if (restoreFocus) scheduleAppFocus(appId);
    }
  };

  const handleResetAppOrder = (focusId: AppId) => {
    resetAppOrder();
    setAnnouncement(t('appOrderMenu.resetAnnouncement'));
    scheduleAppFocus(focusId);
  };

  const scheduleFocusElement = (getEl: () => HTMLElement | null | undefined) => {
    const focusEl = () => {
      getEl()?.focus({ preventScroll: true });
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(focusEl);
    } else {
      queueMicrotask(focusEl);
    }
  };

  const handleToggleHiddenApp = (appId: AppId, restoreFocus = false) => {
    if (!canCustomizeRail) return;
    const wasHidden = hiddenSet.has(appId);
    toggleAppHidden(appId);
    if (!wasHidden) onAppUnpinned?.(appId);
    setAnnouncement(
      t(wasHidden ? 'appOrderMenu.pinnedAnnouncement' : 'appOrderMenu.unpinnedAnnouncement', {
        name: t(`apps.${appId}`),
      }),
    );
    if (!restoreFocus) return;
    if (wasHidden) {
      scheduleAppFocus(appId);
    } else {
      scheduleFocusElement(() =>
        appId === currentAppId ? transientAnchorRef.current ?? appsHubAnchorRef.current : appsHubAnchorRef.current,
      );
    }
  };

  const handleAppDragStart = (appId: AppId, event: DragEvent<HTMLAnchorElement>) => {
    if (isDrawer || !canCustomizeRail || orderedApps.length <= 1) {
      event.preventDefault();
      return;
    }
    setDraggingAppId(appId);
    setDropIndicator(null);
    suppressNextClickRef.current = true;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData(APP_RAIL_DRAG_MIME, appId);
      event.dataTransfer.setData('text/plain', appId);
    }
  };

  const handleAppDragOver = (targetId: AppId, event: DragEvent<HTMLDivElement>) => {
    const hasRailMime =
      typeof event.dataTransfer?.types !== 'undefined' &&
      Array.from(event.dataTransfer.types).includes(APP_RAIL_DRAG_MIME);
    if (draggingAppId === null && !hasRailMime) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    if (draggingAppId === targetId) {
      if (dropIndicator !== null) setDropIndicator(null);
      return;
    }
    const position = computeDropPosition(draggingAppId, targetId, event);
    if (dropIndicator?.targetId !== targetId || dropIndicator.position !== position) {
      setDropIndicator({ targetId, position });
    }
  };

  const commitAppDrop = (
    targetId: AppId,
    position: 'before' | 'after',
    event: DragEvent<HTMLDivElement>,
  ) => {
    const rawSource =
      draggingAppId ??
      ((event.dataTransfer?.getData(APP_RAIL_DRAG_MIME) || event.dataTransfer?.getData('text/plain')) as AppId | '');
    const sourceId = rawSource && orderedApps.some((a) => a.id === rawSource) ? rawSource : null;
    if (!sourceId) return;
    event.preventDefault();
    event.stopPropagation();
    setDraggingAppId(null);
    setDropIndicator(null);
    scheduleClearSuppressClick();
    if (sourceId === targetId) return;
    const prevIndex = orderedApps.findIndex((a) => a.id === sourceId);
    const nextIds = reorderAppOrder(sourceId, targetId, position);
    const nextIndex = nextIds.indexOf(sourceId);
    if (nextIndex !== -1 && nextIndex !== prevIndex) {
      announceAppMoved(sourceId, nextIndex + 1, nextIds.length);
    }
  };

  const handleAppDrop = (targetId: AppId, event: DragEvent<HTMLDivElement>) => {
    const rawSource =
      draggingAppId ??
      ((event.dataTransfer?.getData(APP_RAIL_DRAG_MIME) || event.dataTransfer?.getData('text/plain')) as AppId | '');
    const sourceId = rawSource && orderedApps.some((a) => a.id === rawSource) ? rawSource : null;
    if (!sourceId) return;
    const position =
      dropIndicator?.targetId === targetId
        ? dropIndicator.position
        : computeDropPosition(sourceId, targetId, event);
    commitAppDrop(targetId, position, event);
  };

  const handleAppsContainerDragOver = (event: DragEvent<HTMLDivElement>) => {
    const hasRailMime =
      typeof event.dataTransfer?.types !== 'undefined' &&
      Array.from(event.dataTransfer.types).includes(APP_RAIL_DRAG_MIME);
    if (draggingAppId === null && !hasRailMime) return;
    // Allow dropping smoothly when pointer rests in the vertical gap between two app items.
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  };

  const handleAppsContainerDragLeave = (event: DragEvent<HTMLDivElement>) => {
    const related = event.relatedTarget as Node | null;
    if (related && event.currentTarget.contains(related)) return;
    setDropIndicator(null);
  };

  const handleAppsContainerDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!dropIndicator) return;
    commitAppDrop(dropIndicator.targetId, dropIndicator.position, event);
  };

  const handleAppDragEnd = () => {
    setDraggingAppId(null);
    setDropIndicator(null);
    scheduleClearSuppressClick();
  };

  const consumeSuppressClick = (): boolean => {
    if (!suppressNextClickRef.current) return false;
    suppressNextClickRef.current = false;
    return true;
  };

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
  const transientActiveApp = useMemo(() => {
    if (currentAppId === null || currentAppId === 'ai' || activePinnedTo !== null || !hiddenSet.has(currentAppId)) return null;
    return workspaceApps.find((a) => a.id === currentAppId) ?? null;
  }, [workspaceApps, currentAppId, activePinnedTo, hiddenSet]);
  const appsHubTo = (aiApp?.home ?? '/$slug/apps') as NavItem['to'];
  const appsHubHref = appsHubTo.replace('$slug', encodedSlug);
  const appsHubSelected = activePinnedTo === null && currentAppId === 'ai';
  const appsHubLabel = t('apps.ai');
  const appsHubShortLabel = t('appsHub');
  const hiddenWorkspaceApps = useMemo(
    () => workspaceApps.filter((a) => hiddenSet.has(a.id) && a.id !== transientActiveApp?.id),
    [workspaceApps, hiddenSet, transientActiveApp],
  );
  const appsHubBadge = useMemo(() => {
    const parseBadgeValue = (value: number | string | null) => {
      if (typeof value === 'number') {
        return { count: Number.isFinite(value) && value > 0 ? value : 0, overflow: false, other: null as string | null };
      }
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (/^\d+\+$/.test(trimmed)) return { count: 0, overflow: true, other: null as string | null };
        if (/^\d+$/.test(trimmed)) return { count: Number(trimmed), overflow: false, other: null as string | null };
        if (trimmed.length > 0) return { count: 0, overflow: false, other: trimmed };
      }
      return { count: 0, overflow: false, other: null as string | null };
    };
    const summaries = [
      aiApp ? resolveWorkplaceAppBadge(aiApp, badges, appDots) : { badgeCount: null, showDot: false },
      ...hiddenWorkspaceApps.map((hiddenApp) => resolveWorkplaceAppBadge(hiddenApp, badges, appDots)),
    ];
    let showDot = false;
    let numericTotal = 0;
    let hasOverflow = false;
    let otherStringBadge: string | null = null;
    for (const summary of summaries) {
      if (summary.showDot) showDot = true;
      const parsed = parseBadgeValue(summary.badgeCount);
      numericTotal += parsed.count;
      if (parsed.overflow) hasOverflow = true;
      if (parsed.other && !otherStringBadge) otherStringBadge = parsed.other;
    }
    const badgeCount: number | string | null =
      hasOverflow || numericTotal > 99
        ? '99+'
        : numericTotal > 0
          ? numericTotal
          : otherStringBadge;
    return { badgeCount, showDot };
  }, [aiApp, hiddenWorkspaceApps, badges, appDots]);
  const appsHubAriaLabel = appsHubBadge.badgeCount
    ? `${appsHubLabel} (${appsHubBadge.badgeCount})`
    : appsHubBadge.showDot
      ? `${appsHubLabel} (${t('unreadBadge')})`
      : appsHubLabel;

  const layout: RailLayout = isDrawer ? 'icon' : isCollapsed ? 'stacked' : 'row';

  return (
    <nav
      ref={navRef}
      aria-label={t('appsLabel')}
      style={desktopWidthStyle}
      className={cn(
        'print:hidden',
        isDrawer
          ? 'flex w-14 shrink-0 flex-col items-center overflow-y-auto border-r border-sidebar-border bg-muted/55 py-1 pr-1.5 dark:bg-background/95'
          : cn(
              'relative hidden flex-col bg-sidebar z-40 motion-reduce:transition-none md:sticky md:top-10 md:flex md:h-[calc(100dvh-var(--shell-topbar-h))] md:shrink-0',
              isResizing ? 'transition-none' : 'transition-[width] duration-300 ease-out',
              useCustomDesktopWidth
                ? 'md:w-[var(--app-rail-w)]'
                : isCollapsed
                  ? 'md:w-[76px]'
                  : 'md:w-[200px]',
            ),
      )}
      onKeyDown={(e) => {
        if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
        const navEl = e.currentTarget;
        const target = e.target as HTMLElement | null;
        if (!target || !navEl.contains(target)) return;
        if (target.getAttribute('role') === 'separator') return;
        const overlaySelector =
          '[role="menu"], [role="dialog"], [data-slot="dropdown-menu-content"], [data-slot="popover-content"], [data-slot="sheet-content"]';
        const isInsideNestedOverlay = (node: HTMLElement): boolean => {
          const overlay = node.closest(overlaySelector);
          return Boolean(overlay && overlay !== navEl && navEl.contains(overlay));
        };
        if (isInsideNestedOverlay(target)) {
          return;
        }
        const items = Array.from(
          navEl.querySelectorAll('a[href], button:not([disabled]):not([data-rail-item-action])'),
        ).filter((el) => {
          const htmlEl = el as HTMLElement;
          return htmlEl.offsetParent !== null && !isInsideNestedOverlay(htmlEl);
        }) as HTMLElement[];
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
      {!isDrawer && (
        <div aria-live="polite" aria-atomic="true" className="sr-only" data-testid="rail-order-announcement">
          {announcement}
        </div>
      )}
      <div
        className={cn(
          'flex flex-1 flex-col',
          !isDrawer && 'min-h-0 overflow-y-auto overscroll-contain scroll-smooth',
          isDrawer
            ? 'items-center gap-1'
            : isCollapsed
              ? 'gap-0.5 px-1 py-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
              : 'gap-1 p-2',
        )}
      >
        <Link
          to="/$slug/vy"
          params={{ slug }}
          data-testid="rail-vy-link"
          draggable={false}
          aria-current={isVyCurrent ? 'page' : undefined}
          aria-label={gmName}
          onClick={onNavigate}
          className={railItemClass(layout, isVyCurrent)}
        >
          <RailItemBody
            layout={layout}
            label={gmName}
            isSelected={isVyCurrent}
            icon={
              <NavIcon
                name="appAi"
                strokeWidth={isVyCurrent ? 2 : 1.85}
                className={railIconClass(layout, isVyCurrent, false)}
              />
            }
          />
        </Link>

        {topItems.map((item) => {
          const resolvedPath = item.to.replace('/$slug', `/${slug}`);
          const isSelected = activePinnedTo === null && currentAppId === null && pathname === resolvedPath;
          const label = t(item.label);
          return (
            <Link
              key={item.to}
              to={item.to}
              params={{ slug }}
              aria-current={isSelected ? 'page' : undefined}
              aria-label={label}
              className={railItemClass(layout, isSelected)}
            >
              <RailItemBody
                layout={layout}
                label={label}
                isSelected={isSelected}
                icon={
                  <NavIcon
                    name={menuIcon(item.label)}
                    strokeWidth={isSelected ? 2 : 1.85}
                    className={railIconClass(layout, isSelected)}
                  />
                }
              />
            </Link>
          );
        })}

        {pinnedItems.length > 0 && (
          <div
            role="group"
            aria-label={t('pinMenu.sectionLabel')}
            data-testid="rail-pinned-section"
            className={cn(
              'my-1 flex shrink-0 flex-col border-y border-sidebar-border/60 py-1.5',
              isDrawer
                ? 'w-full items-center gap-1'
                : isCollapsed
                  ? 'gap-0.5 [@media(max-height:900px)]:py-0.5'
                  : 'gap-1',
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

        <div
          data-testid="rail-apps-list"
          onDragOver={isDrawer ? undefined : handleAppsContainerDragOver}
          onDragLeave={isDrawer ? undefined : handleAppsContainerDragLeave}
          onDrop={isDrawer ? undefined : handleAppsContainerDrop}
          className={cn(
            'flex shrink-0 flex-col',
            isDrawer
              ? 'w-full items-center gap-1'
              : isCollapsed
                ? 'gap-0.5'
                : 'gap-1',
          )}
        >
          {orderedApps.map((a, index) => {
            const selected = activePinnedTo === null && a.id === currentAppId;
            const { badgeCount, showDot } = resolveWorkplaceAppBadge(a, badges, appDots);

            return (
              <AppRailItem
                key={a.id}
                app={a}
                encodedSlug={encodedSlug}
                layout={layout}
                isDrawer={isDrawer}
                isSelected={selected}
                showDot={showDot}
                badgeCount={badgeCount}
                index={index}
                total={orderedApps.length}
                hasCustomOrder={hasCustomOrder}
                canUnpinFromRail={canCustomizeRail}
                isDragging={draggingAppId === a.id}
                dropPosition={dropIndicator?.targetId === a.id ? dropIndicator.position : null}
                setAnchorRef={(el) => {
                  appAnchorRefs.current[a.id] = el;
                }}
                onNavigateApp={(to) => {
                  void navigate({ to, params: { slug } });
                }}
                onShouldSuppressClick={consumeSuppressClick}
                onMove={handleMoveApp}
                onUnpinFromRail={(id) => handleToggleHiddenApp(id, true)}
                onResetOrder={handleResetAppOrder}
                onDragStart={handleAppDragStart}
                onDragOver={handleAppDragOver}
                onDrop={handleAppDrop}
                onDragEnd={handleAppDragEnd}
              />
            );
          })}
        </div>

        {transientActiveApp && (
          <TransientAppRailItem
            app={transientActiveApp}
            encodedSlug={encodedSlug}
            layout={layout}
            isDrawer={isDrawer}
            {...resolveWorkplaceAppBadge(transientActiveApp, badges, appDots)}
            canPinToRail={canCustomizeRail}
            setAnchorRef={(el) => {
              transientAnchorRef.current = el;
            }}
            onNavigateApp={(to) => {
              void navigate({ to, params: { slug } });
            }}
            onPinToRail={(id) => handleToggleHiddenApp(id, true)}
          />
        )}

        {apps.length > 0 && (orderedApps.length > 0 || transientActiveApp !== null) && (
          <div
            aria-hidden="true"
            data-testid="rail-apps-hub-divider"
            className={cn(
              'shrink-0 border-t border-sidebar-border/70',
              isDrawer ? 'my-0.5 w-6' : 'mx-2 my-1',
            )}
          />
        )}

        {apps.length > 0 && (() => {
          const appsHubAnchor = (
            <a
              ref={appsHubAnchorRef}
              href={appsHubHref}
              data-testid="rail-app-link-ai"
              draggable={false}
              aria-current={appsHubSelected ? 'page' : undefined}
              aria-label={appsHubAriaLabel}
              onClick={(event) => {
                if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
                  return;
                }
                event.preventDefault();
                void navigate({ to: appsHubTo, params: { slug } });
                onNavigate?.();
              }}
              className={railItemClass(layout, appsHubSelected)}
            >
              <RailItemBody
                layout={layout}
                label={layout === 'stacked' ? appsHubShortLabel : appsHubLabel}
                isSelected={appsHubSelected}
                icon={
                  <NavIcon
                    name={APP_ICON.ai}
                    strokeWidth={appsHubSelected ? 2 : 1.85}
                    className={railIconClass(layout, appsHubSelected)}
                  />
                }
                badge={
                  (appsHubBadge.showDot || appsHubBadge.badgeCount) && (
                    <span className={railBadgeClass(layout, !appsHubBadge.badgeCount)} aria-hidden="true">
                      {appsHubBadge.badgeCount || ''}
                    </span>
                  )
                }
              />
            </a>
          );
          return layout === 'stacked' ? (
            <Tooltip>
              <TooltipTrigger render={appsHubAnchor} />
              <TooltipContent side="right">{appsHubLabel}</TooltipContent>
            </Tooltip>
          ) : (
            appsHubAnchor
          );
        })()}
      </div>

      {!isDrawer && (
        <div
          data-testid="rail-footer-utilities"
          className={cn(
            'flex shrink-0 flex-col border-t border-sidebar-border/60',
            isCollapsed ? 'gap-0.5 px-1 py-1.5' : 'gap-1 p-2',
          )}
        >
          {ADMIN_ITEMS.map((item) => {
            const label = t(item.label);
            if (item.to !== '/$slug/settings') {
              const resolvedPath = item.to.replace('/$slug', `/${encodedSlug}`);
              const isItemCurrent = pathname === resolvedPath;
              const adminLink = (
                <Link
                  key={item.to}
                  to={item.to}
                  params={{ slug }}
                  aria-current={isItemCurrent ? 'page' : undefined}
                  aria-label={label}
                  className={railFooterItemClass(isCollapsed, isItemCurrent)}
                >
                  {isCollapsed ? (
                    <span
                      className={cn(
                        'relative flex size-8 shrink-0 items-center justify-center transition-colors motion-reduce:transition-none',
                        isItemCurrent ? 'text-primary' : 'text-muted-foreground group-hover:text-foreground',
                      )}
                    >
                      <NavIcon
                        name={menuIcon(item.label)}
                        strokeWidth={isItemCurrent ? 2 : 1.85}
                        className="size-[18px] shrink-0"
                      />
                    </span>
                  ) : (
                    <RailItemBody
                      layout="row"
                      label={label}
                      isSelected={isItemCurrent}
                      icon={
                        <NavIcon
                          name={menuIcon(item.label)}
                          strokeWidth={isItemCurrent ? 2 : 1.85}
                          className={railIconClass('row', isItemCurrent)}
                        />
                      }
                    />
                  )}
                </Link>
              );
              return isCollapsed ? (
                <Tooltip key={item.to}>
                  <TooltipTrigger render={adminLink} />
                  <TooltipContent side="right">{label}</TooltipContent>
                </Tooltip>
              ) : (
                adminLink
              );
            }
            // Use a plain anchor with router navigate so TanStack Router does not overwrite aria-current="true"
            // to "page" on /<slug>/settings while Settings sub-pages hold aria-current="page" (#4499, #10087).
            const settingsAnchor = (
              <a
                key={item.to}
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
                className={railFooterItemClass(isCollapsed, settingsSelected)}
              >
                {isCollapsed ? (
                  <span
                    className={cn(
                      'relative flex size-8 shrink-0 items-center justify-center transition-colors motion-reduce:transition-none',
                      settingsSelected ? 'text-primary' : 'text-muted-foreground group-hover:text-foreground',
                    )}
                  >
                    <NavIcon
                      name={menuIcon(item.label)}
                      strokeWidth={settingsSelected ? 2 : 1.85}
                      className="size-[18px] shrink-0"
                    />
                  </span>
                ) : (
                  <RailItemBody
                    layout="row"
                    label={label}
                    isSelected={settingsSelected}
                    icon={
                      <NavIcon
                        name={menuIcon(item.label)}
                        strokeWidth={settingsSelected ? 2 : 1.85}
                        className={railIconClass('row', settingsSelected)}
                      />
                    }
                  />
                )}
              </a>
            );
            return isCollapsed ? (
              <Tooltip key={item.to}>
                <TooltipTrigger render={settingsAnchor} />
                <TooltipContent side="right">{label}</TooltipContent>
              </Tooltip>
            ) : (
              settingsAnchor
            );
          })}

          <AccountPopover
            slug={slug}
            orgs={orgs}
            email={email}
            identityPending={identityPending}
            compact={isCollapsed}
            variant="rail"
          />
        </div>
      )}

      {!isDrawer && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t('railResize.label')}
          aria-valuemin={APP_RAIL_COMPACT_WIDTH}
          aria-valuemax={APP_RAIL_EXPANDED_MAX_WIDTH}
          aria-valuenow={currentDesktopWidth}
          aria-valuetext={
            isCollapsed
              ? t('railResize.compact', { width: String(APP_RAIL_COMPACT_WIDTH) })
              : t('railResize.expanded', { width: String(currentDesktopWidth) })
          }
          tabIndex={0}
          data-testid="app-rail-resize-handle"
          data-dragging={isResizing ? 'true' : undefined}
          onPointerDown={handleResizePointerDown}
          onDoubleClick={handleResizeDoubleClick}
          onKeyDown={handleResizeKeyDown}
          className="group/resize absolute top-0 -right-1.5 bottom-0 z-50 hidden w-3 cursor-col-resize touch-none select-none items-center justify-center focus-visible:outline-none md:flex"
        >
          <span
            aria-hidden="true"
            className={cn(
              'h-full w-0.5 rounded-full transition-colors motion-reduce:transition-none',
              isResizing
                ? 'bg-primary'
                : 'bg-transparent group-hover/resize:bg-primary/50 group-focus-visible/resize:bg-primary',
            )}
          />
        </div>
      )}
    </nav>
  );
}
