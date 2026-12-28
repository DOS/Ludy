import { useEffect, useId, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode, type Ref } from 'react';
import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLinkItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@ludy/ui/components/dropdown-menu';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Sheet, SheetClose, SheetContent } from '@ludy/ui/components/sheet';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import { LocaleSwitcher } from '../i18n/provider.tsx';
import { menuIcon } from '../lib/menu-icons.ts';
import {
  ADMIN_ITEMS,
  ALL_NAV,
  BELL_ITEM,
  SETTINGS_ITEMS,
  appOfPath,
  currentMenuItem,
  MENU_JOB_NAME,
  MORE_GROUP,
  isHeadedGroup,
  isSettingsPath,
  type AppId,
  type HeadedGroupId,
  type InstalledApp,
  type NavItem,
  type NavLabel,
  type NavMessage,
  type SettingsNavItem,
} from '../lib/apps.ts';
import { isCanonicalPinnablePath } from '../lib/app-rail-pins.ts';
import { installedItems } from '../lib/modules.ts';
import { installedModules } from '../lib/org-modules.ts';
import type { QuickCreateItem } from '../lib/quick-create.ts';
import { signOut } from '../lib/session-actions.ts';
import {
  activeProjectIdFromPath,
  notifyProjectViewSelect,
  setPendingProjectView,
  useActiveProjectView,
  useProjectAutomationsTabEnabled,
  useProjectNavMode,
  useProjectsSidebarExpanded,
} from '../lib/project-nav-prefs.ts';
import {
  buildMyWorkHref,
  isMyWorkPath,
  notifyMyWorkNavSelect,
  setPendingMyWorkNav,
  useActiveMyWorkNavSelection,
  useMyWorkSidebarExpanded,
  type MyWorkNavSelection,
} from '../lib/my-work-prefs.ts';
import {
  buildNotesHref,
  isNotesPath,
  notifyNotesNavSelect,
  setPendingNotesNav,
  useActiveNotesNavSelection,
  useNotesSidebarExpanded,
  type NotesNavSelection,
} from '../lib/notes-nav-prefs.ts';
import type { ProjectViewMode } from '../lib/projects.ts';
import {
  buildSignEnvelopesHref,
  notifySignSidebarNav,
  useActiveSignSidebarState,
  type SignSidebarShortcutSearch,
} from '../lib/sign-dashboard-layout.ts';
import { AppSidebarTree } from './app-sidebar-tree.tsx';
import { ProjectNavCustomizeDialog } from './project-nav-customize-dialog.tsx';
import { StatusLink } from './status-link.tsx';
import { SupportLink } from './support-link.tsx';
import { EntitySwitcher } from './entity-switcher.tsx';
import { QuickCreateMenu } from './quick-create-menu.tsx';
import { isVyWorkspacePath } from '../lib/vy.ts';
import { MoreHorizontalIcon } from './sign/sign-icons.tsx';
import { ThemeSwitcher } from './theme-switcher.tsx';
import { Logo } from './ui.tsx';

const SIDEBAR_SUBITEM_CLASS = 'flex min-h-11 min-w-0 items-center gap-2 rounded-xl px-2.5 py-1 text-[13px] leading-5 transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-8 md:py-1';


// Clearer names inside the menu: Engage's posts item says what it holds, since the app itself is named "Engage" in the
// switcher; Tài chính names its jobs (lean nav F2, #4792): the sales invoices open Bán hàng (with the customers and the reminders as tabs), the vendors are Mua hàng, the journal opens Sổ sách (with the ledger and the
// assets as tabs). Ctrl K and the tabs keep the screens' own names. None may contain another item's name: a link is found by its name (e2e), and a name inside another matches both.
const IN_MENU_LABEL: Partial<Record<NavLabel, NavMessage>> = { ...MENU_JOB_NAME };

export interface SidebarProjectItem {
  id: string;
  name: string;
  unreadCommsCount?: number | undefined;
}

export interface SidebarTodoListItem {
  id: string;
  name: string;
  color?: string | null | undefined;
  openCount?: number | undefined;
}

export interface SidebarMyWorkData {
  inboxCount?: number | undefined;
  lists: readonly SidebarTodoListItem[];
}

export interface SidebarNotebookItem {
  id: string;
  name: string;
  stackName?: string | null | undefined;
  noteCount?: number | undefined;
}

export interface SidebarNotesData {
  allCount?: number | undefined;
  notebooks: readonly SidebarNotebookItem[];
}

export interface SidebarEngageData {
  newCount?: number | undefined;
  pendingCount?: number | undefined;
}

export interface SidebarSignFolderItem {
  id: string;
  name: string;
  envelopeCount?: number | undefined;
}

export interface SidebarSignData {
  canWrite?: boolean | undefined;
  actionNeededCount?: number | undefined;
  waitingCount?: number | undefined;
  scheduledCount?: number | undefined;
  completedCount?: number | undefined;
  draftCount?: number | undefined;
  starredCount?: number | undefined;
  folders: readonly SidebarSignFolderItem[];
}

const SIDEBAR_TODO_LIST_DOT: Record<string, string> = {
  slate: 'bg-muted-foreground',
  blue: 'bg-label-blue',
  emerald: 'bg-label-green',
  amber: 'bg-label-yellow',
  rose: 'bg-label-red',
  violet: 'bg-label-purple',
};

export interface ShellNavProps {
  slug: string;
  // The installed apps (#1528) and the one whose menu shows: the app of the screen. On the org's own screens (Overview,
  // Notifications, the activity log) `app` is null: no app is marked and no app menu shows (#3588), only the rail. On
  // Settings screens `app` is null too, while the Settings secondary menu shows (#4499).
  apps: readonly InstalledApp[];
  app: AppId | null;
  // Installed Settings sub-pages (#4499); defaults from installedModules() when omitted in standalone component renders.
  settingsItems?: readonly SettingsNavItem[];
  // Module- and role-filtered nav entries from OrgLayout so 2-level submenus never expose uninstalled or unauthorized routes (#7972).
  visibleNav?: readonly NavItem[];
  // Apps that show the dot on their rail icon for a count that sits on a tab, not on a menu item (the unread post updates on Engage's Bài đăng, lean nav F5, #4795).
  appDots?: Partial<Record<AppId, boolean>>;
  // The count shown on an item (pending proposals on the inbox, unread notifications); an app with a count gets a dot.
  badges: Partial<Record<string, string | number | null | undefined>>;
  // Active projects nested directly under the Projects item in Ludy Cong tac (Wave 14B #6946, DESIGN.md §3.8).
  sidebarProjects?: readonly SidebarProjectItem[] | undefined;
  // My Work smart buckets and personal lists nested directly under Viec in Ludy Cong tac (Wave 14C #6950, DESIGN.md §3.8).
  sidebarMyWork?: SidebarMyWorkData | undefined;
  // Notes smart buckets and notebooks nested directly under Ghi chu in Ludy Cong tac (Wave 14D #6953, DESIGN.md §3.8).
  sidebarNotes?: SidebarNotesData | undefined;
  // Live conversation counts for the nested Engage secondary sidebar tree.
  sidebarEngage?: SidebarEngageData | undefined;
  // Live status counts, write flag, and org folders for the eSign secondary sidebar CTA & shortcuts (Slice 86 #8762).
  sidebarSign?: SidebarSignData | undefined;
  notesEnabled?: boolean | undefined;
  orgs: readonly { orgId: string; slug: string; name: string; externallySynced?: boolean | undefined }[];
  email: string | undefined;
  onOpenPalette: () => void;
  paletteKeys: string;
  quickCreateItems?: readonly QuickCreateItem[] | undefined;
  onOpenQuickCapture?: (() => void) | undefined;
  // Called after a link or the org switch navigates: the phone drawer closes then.
  onNavigate?: () => void;
  // Desktop sidebar mode renders navigation destinations on the 64px rail (Tổng quan, org Apps, and bottom-pinned Settings) and contextual 224px submenus (#4926, #6924, #7958).
  // Mobile drawer mode always stays expanded with full labels, Bell, Settings, Search, `+`, AccountPopover, and 44px targets.
  mode?: 'sidebar' | 'drawer';
  secondaryCollapsed?: boolean;
  secondaryRef?: Ref<HTMLDivElement>;
  manager?: boolean | undefined;
  isGlobalPack?: boolean | undefined;
  pinnedPaths?: ReadonlySet<string> | undefined;
  onTogglePin?: ((to: NavItem['to']) => void) | undefined;
}

export type ClickModifierEvent = Pick<
  ReactMouseEvent,
  'defaultPrevented' | 'button' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'
>;

// Returns true only for unmodified primary-button clicks so Cmd/Ctrl/Shift/Alt/middle-clicks keep current highlight (#7905).
export function isPlainLeftClick(event: ClickModifierEvent): boolean {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

// Fallback reset delay if a navigation blocker (useBlocker) keeps the user on the current pathname (#7905).
export const PENDING_NAV_RESET_MS = 1_500;

// Keeps the Work Items section active across all task-layout modes (Wave 19C Slice 1, #8917).
export function isProjectWorkItemsView(view: string | null): boolean {
  return !view || view === 'board' || view === 'list' || view === 'table' || view === 'calendar' || view === 'timeline';
}

// Resolves the optimistic pathname when a sidebar navigation is in flight, falling back to the router's pathname (#7905).
export function resolveOptimisticPath(pathname: string, pendingPath: string | null): string {
  return pendingPath ?? pathname;
}

const MAX_SIDEBAR_DYNAMIC_ITEMS = 6;

// Nav items moved from the primary app list into each app's bottom-pinned settings footer (Navigation & Shell v2 Slice 2, #13301; unified Apps & AI Hub, #13388).
const FOOTER_PINNED_NAV_PATHS: ReadonlySet<string> = new Set([
  '/$slug/sign/settings',
  '/$slug/ai-usage',
  '/$slug/ai-connections',
]);

function isTasksPath(pathname: string): boolean {
  const match = /^(?:\/o)?\/[^/]+\/(.+)$/i.exec(pathname.replace(/\/+$/, ''));
  const rel = match?.[1]?.toLowerCase();
  return rel === 'tasks' || Boolean(rel?.startsWith('tasks/'));
}

function isProjectsPath(pathname: string): boolean {
  const match = /^(?:\/o)?\/[^/]+\/(.+)$/i.exec(pathname.replace(/\/+$/, ''));
  const rel = match?.[1]?.toLowerCase();
  return rel === 'projects' || Boolean(rel?.startsWith('projects/'));
}

function isMarketingSettingsRoute(pathname: string, searchStr: string): boolean {
  const match = /^(?:\/o)?\/[^/]+\/(.+)$/i.exec(pathname.replace(/\/+$/, ''));
  const rel = match?.[1]?.toLowerCase();
  if (!rel) return false;
  if (rel === 'social/channels' || rel === 'social/snippets' || rel === 'social/labels') return true;
  if (rel === 'email') {
    const tab = new URLSearchParams(searchStr).get('tab');
    return tab === 'domains' || tab === 'messages' || tab === 'api';
  }
  return false;
}

const SIDEBAR_ACTIVE_PILL_CLASS =
  'bg-primary/10 font-medium text-primary hover:bg-primary/15 hover:text-primary dark:bg-foreground/10 dark:text-foreground dark:hover:bg-foreground/15 dark:hover:text-foreground';

const sidebarRowClass = (active: boolean) =>
  cn(
    'flex min-h-11 min-w-0 items-center gap-2.5 rounded-xl px-3 py-1.5 text-sm transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-9 md:py-1.5',
    active ? SIDEBAR_ACTIVE_PILL_CLASS : 'text-muted-foreground',
  );

function NavItemPinMenu({
  itemTo,
  itemLabel,
  labelKey,
  pinned,
  isDrawer,
  onTogglePin,
  children,
}: {
  itemTo: NavItem['to'];
  itemLabel: string;
  labelKey: string;
  pinned: boolean;
  isDrawer: boolean;
  onTogglePin: (to: NavItem['to']) => void;
  children: (props: { onContextMenu: (event: ReactMouseEvent<HTMLAnchorElement>) => void }) => ReactNode;
}) {
  const t = useTranslations('nav');
  const [open, setOpen] = useState(false);
  const hostRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={hostRef} className="group/nav-item relative flex min-w-0 flex-1 items-center">
      {children({
        onContextMenu: (event) => {
          event.preventDefault();
          setOpen(true);
        },
      })}
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger
          type="button"
          data-testid={`nav-pin-trigger-${labelKey}`}
          aria-label={t('pinMenu.actions', { name: itemLabel })}
          className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-opacity hover:bg-foreground/[0.06] hover:text-foreground focus-visible:opacity-100 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none data-popup-open:opacity-100 md:pointer-events-none md:absolute md:top-1/2 md:right-1 md:z-10 md:size-6 md:min-h-0 md:min-w-0 md:-translate-y-1/2 md:bg-background/95 md:opacity-0 md:group-hover/nav-item:pointer-events-auto md:group-hover/nav-item:opacity-100 md:group-focus-within/nav-item:pointer-events-auto md:group-focus-within/nav-item:opacity-100 md:data-popup-open:pointer-events-auto md:data-popup-open:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 motion-reduce:transition-none"
        >
          <MoreHorizontalIcon className="size-3.5" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          {...(isDrawer ? { container: hostRef } : {})}
          side="right"
          align="start"
          sideOffset={4}
          className="w-48 min-w-48"
        >
          <DropdownMenuItem
            data-testid={`nav-pin-toggle-${labelKey}`}
            onClick={() => onTogglePin(itemTo)}
          >
            <NavIcon name={pinned ? 'close' : 'add'} className="size-3.5" />
            {pinned ? t('pinMenu.unpin') : t('pinMenu.pin')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

// What the desktop 224px (w-56) contextual sub-sidebar and mobile phone drawer hold (#1245, #1528, #4926, #7958, #7972, #13300):
// Desktop (>= md) renders a unified 224px contextual submenu beside the AppRail.
// Mobile drawer (< md) renders the single-column App Switcher, Search, `+`, submenu, Bell, Settings, and
// AccountPopover with >= 44px touch targets.
export function ShellNav({
  slug,
  apps,
  app,
  settingsItems,
  visibleNav,
  badges,
  sidebarProjects,
  sidebarMyWork,
  sidebarNotes,
  sidebarEngage: _sidebarEngage,
  sidebarSign,
  notesEnabled = false,
  orgs,
  email,
  onOpenPalette,
  paletteKeys,
  quickCreateItems,
  onOpenQuickCapture,
  onNavigate,
  mode = 'sidebar',
  secondaryCollapsed = false,
  secondaryRef,
  manager = false,
  isGlobalPack: _isGlobalPack = false,
  pinnedPaths,
  onTogglePin,
}: ShellNavProps) {
  const t = useTranslations('nav');
  const tp = useTranslations('palette');
  const tmw = useTranslations('myWork');
  const navigate = useNavigate();
  const groupIdBase = useId();
  const [treeOverrides, setTreeOverrides] = useState<Record<string, boolean>>({});
  const hasBadge = (items: readonly NavItem[]) => items.some((item) => Boolean(badges[item.label]));
  // Exactly one item is marked current: the one of the longest path that holds the screen, a tab keeping its menu item (#3225).
  // The router's own fuzzy match would also mark Engage's Posts (`social`) on the Inbox (`social/inbox`), so it is turned off below.
  const { pathname, searchStr } = useLocation();
  const [pendingPath, setPendingPath] = useState<string | null>(null);
  const [pendingSearch, setPendingSearch] = useState<string | null>(null);
  useEffect(() => {
    setPendingPath(null);
    setPendingSearch(null);
  }, [pathname, searchStr]);
  useEffect(() => {
    if (pendingPath === null && pendingSearch === null) return;
    const timer = setTimeout(() => {
      setPendingPath(null);
      setPendingSearch(null);
    }, PENDING_NAV_RESET_MS);
    return () => clearTimeout(timer);
  }, [pendingPath, pendingSearch]);
  const effectivePathname = resolveOptimisticPath(pathname, pendingPath);
  const effectiveSearchStr = pendingSearch ?? searchStr;
  useEffect(() => {
    setTreeOverrides({});
  }, [effectivePathname]);
  const effectiveApp = pendingPath ? appOfPath(pendingPath) : app;
  const current = effectiveApp === null ? undefined : apps.find((a) => a.id === effectiveApp);
  const currentTo = currentMenuItem(effectivePathname);
  const settingsSelected = current === undefined && isSettingsPath(effectivePathname);
  const isDrawer = mode === 'drawer';
  const visibleNavPaths = useMemo(
    () => new Set<string>((visibleNav ?? installedItems(installedModules(), ALL_NAV)).map((entry) => entry.to)),
    [visibleNav],
  );
  const isPathVisible = (to: string) => visibleNavPaths.has(to);
  const markPendingPath = (targetPath: string, event: ClickModifierEvent, targetSearch?: string) => {
    if (!isPlainLeftClick(event)) return;
    if (targetPath !== pathname) {
      setPendingPath(targetPath);
      setPendingSearch(targetSearch ?? null);
    } else {
      setPendingPath(null);
      setPendingSearch(targetSearch !== undefined && targetSearch !== searchStr ? targetSearch : null);
    }
  };
  const encodedSlug = encodeURIComponent(slug);
  const resolveRoutePath = (to: string) => to.replaceAll('$slug', encodedSlug);
  const [projectNavMode] = useProjectNavMode();
  const [automationsTabEnabled] = useProjectAutomationsTabEnabled();
  const [, setProjectsExpanded] = useProjectsSidebarExpanded();
  const [, setMyWorkExpanded] = useMyWorkSidebarExpanded();
  const [, setNotesExpanded] = useNotesSidebarExpanded();
  const [customizeNavOpen, setCustomizeNavOpen] = useState(false);
  const [signFoldersOpen, setSignFoldersOpen] = useState(true);
  const marketingSettingsHostRef = useRef<HTMLDivElement>(null);
  const activeProjectId = activeProjectIdFromPath(effectivePathname);
  const activeProjectView = useActiveProjectView(activeProjectId, searchStr);
  const onProjectsRoute = isProjectsPath(effectivePathname);
  const onTasksRoute = isTasksPath(effectivePathname);
  const onMyWorkRoute = isMyWorkPath(effectivePathname);
  const activeMyWorkNav = useActiveMyWorkNavSelection(effectivePathname, searchStr);
  const onNotesRoute = isNotesPath(effectivePathname);
  const activeNotesNav = useActiveNotesNavSelection(effectivePathname, searchStr);
  const signSidebarState = useActiveSignSidebarState(effectivePathname, searchStr);
  const marketingSettingsActive = current?.id === 'marketing' && isMarketingSettingsRoute(effectivePathname, effectiveSearchStr);
  const resolveDynamicTreeExpanded = (treeId: string, activeOnRoute: boolean): boolean => {
    if (Object.hasOwn(treeOverrides, treeId)) return Boolean(treeOverrides[treeId]);
    return activeOnRoute;
  };
  const handleTreeExpandedChange = (treeId: string, setter: (next: boolean) => void) => (next: boolean) => {
    setTreeOverrides((prev) => ({ ...prev, [treeId]: next }));
    setter(next);
  };
  const [expandedProjectIds, setExpandedProjectIds] = useState<Record<string, boolean>>({});
  const isProjectAccordionExpanded = (projectId: string) =>
    expandedProjectIds[projectId] ?? (activeProjectId === projectId);
  const toggleProjectAccordion = (projectId: string) => {
    setExpandedProjectIds((prev) => ({
      ...prev,
      [projectId]: !(prev[projectId] ?? (activeProjectId === projectId)),
    }));
  };
  const showProjectsCustomize =
    current?.id === 'teamwork' &&
    current.groups.some((group) => group.items.some((item) => item.to === '/$slug/projects'));
  const accordionTabs: ReadonlyArray<{
    key: ProjectViewMode;
    label: string;
    icon: 'board' | 'comms' | 'filters' | 'file' | 'clock' | 'trendingUp' | 'link' | 'checklist' | 'calendar' | 'wrench' | 'repeat';
    isActive: (v: string | null) => boolean;
  }> = [
    { key: 'board', label: t('projectTabs.workItems'), icon: 'board', isActive: isProjectWorkItemsView },
    { key: 'comms', label: t('projectTabs.comms'), icon: 'comms', isActive: (v) => v === 'comms' },
    { key: 'triage', label: t('projectTabs.triage'), icon: 'filters', isActive: (v) => v === 'triage' },
    ...(notesEnabled ? [{ key: 'notes' as const, label: t('projectTabs.notes'), icon: 'file' as const, isActive: (v: string | null) => v === 'notes' }] : []),
    { key: 'time', label: t('projectTabs.time'), icon: 'clock', isActive: (v) => v === 'time' },
    { key: 'analytics', label: t('projectTabs.analytics'), icon: 'trendingUp', isActive: (v) => v === 'analytics' },
    { key: 'portal', label: t('projectTabs.portal'), icon: 'link', isActive: (v) => v === 'portal' },
    {
      key: 'proofs',
      label: t('projectTabs.proofs'),
      icon: 'checklist',
      isActive: (v) => v === 'proofs',
    },
    {
      key: 'site_logs',
      label: t('projectTabs.siteLogs'),
      icon: 'calendar',
      isActive: (v) => v === 'site_logs',
    },
    {
      key: 'snags_warranty',
      label: t('projectTabs.snagsWarranty'),
      icon: 'wrench',
      isActive: (v) => v === 'snags_warranty',
    },
    ...(automationsTabEnabled
      ? [
          {
            key: 'automations' as const,
            label: t('projectTabs.automations'),
            icon: 'repeat' as const,
            isActive: (v: string | null) => v === 'automations',
          },
        ]
      : []),
  ];
  const navigateMyWorkBucket = (selection: MyWorkNavSelection) => {
    const href = buildMyWorkHref(slug, selection);
    if (onMyWorkRoute) {
      if (typeof window !== 'undefined' && typeof window.history?.pushState === 'function') {
        window.history.pushState(window.history.state, '', href);
      }
      notifyMyWorkNavSelect(selection);
    } else {
      setPendingMyWorkNav(selection);
      void navigate({ to: '/$slug/my-work', params: { slug } });
    }
    onNavigate?.();
  };
  const navigateNotesView = (selection: NotesNavSelection) => {
    const href = buildNotesHref(slug, selection);
    if (onNotesRoute) {
      if (typeof window !== 'undefined' && typeof window.history?.pushState === 'function') {
        window.history.pushState(window.history.state, '', href);
      }
      notifyNotesNavSelect(selection);
    } else {
      setPendingNotesNav(selection);
      void navigate({ to: '/$slug/notes', params: { slug } });
    }
    onNavigate?.();
  };
  const navigateSignShortcut = (search: SignSidebarShortcutSearch, event: ReactMouseEvent<HTMLAnchorElement>) => {
    if (!isPlainLeftClick(event)) return;
    event.preventDefault();
    const href = buildSignEnvelopesHref(slug, search);
    if (signSidebarState.isEnvelopesRoute) {
      if (typeof window !== 'undefined' && typeof window.history?.pushState === 'function') {
        window.history.pushState(window.history.state, '', href);
      }
      notifySignSidebarNav(search);
    } else {
      markPendingPath(resolveRoutePath('/$slug/sign/envelopes'), event);
      void navigate({ href });
    }
    onNavigate?.();
  };
  // The item rows of one group; the "Thêm" group draws the same rows (#4790).
  const itemRows = (items: readonly (NavItem | SettingsNavItem)[]) =>
    items.map((item) => {
      const badge = badges[item.label];
      const isCurrent = item.to === currentTo && !marketingSettingsActive;
      const isFinanceApp = current?.id === 'finance';
      const isProjectsRoot = item.to === '/$slug/projects' && current?.id === 'teamwork';
      const nestedProjects = isProjectsRoot && sidebarProjects && sidebarProjects.length > 0 ? sidebarProjects : null;
      const nestedListId = `${groupIdBase}-nested-projects`;
      const isMyWorkRoot = item.to === '/$slug/tasks' && current?.id === 'teamwork' && notesEnabled && isPathVisible('/$slug/my-work');
      const nestedMyWorkId = `${groupIdBase}-nested-my-work`;
      const isNotesRoot = item.to === '/$slug/notes' && current?.id === 'teamwork' && notesEnabled;
      const nestedNotesId = `${groupIdBase}-nested-notes`;
      const tasksTreeExpanded = resolveDynamicTreeExpanded('teamwork:my-work', onTasksRoute || onMyWorkRoute);
      const notesTreeExpanded = resolveDynamicTreeExpanded('teamwork:notes', onNotesRoute);
      const projectsTreeExpanded = resolveDynamicTreeExpanded('teamwork:projects', onProjectsRoute || Boolean(activeProjectId));
      const hasActiveMyWorkChild = isMyWorkRoot && tasksTreeExpanded && onMyWorkRoute;
      const hasActiveTasksChild = isMyWorkRoot && tasksTreeExpanded && (onTasksRoute || onMyWorkRoute);
      const hasActiveNotesChild = isNotesRoot && notesTreeExpanded && onNotesRoute && activeNotesNav !== null;
      const hasActiveNestedChild =
        (isProjectsRoot && projectsTreeExpanded && Boolean(activeProjectId)) ||
        hasActiveTasksChild ||
        hasActiveNotesChild;
      const notesSmartBuckets: ReadonlyArray<{
        key: 'all' | 'daily' | 'meetings';
        label: string;
        icon: 'file' | 'calendar' | 'users';
        count?: number | undefined;
      }> = [
        { key: 'all', label: t('notesSidebar.all'), icon: 'file', count: sidebarNotes?.allCount },
        { key: 'daily', label: t('notesSidebar.daily'), icon: 'calendar' },
        { key: 'meetings', label: t('notesSidebar.meetings'), icon: 'users' },
      ];
      const myWorkSmartBuckets: ReadonlyArray<{
        key: 'inbox' | 'today' | 'upcoming';
        label: string;
        icon: 'list' | 'calendar' | 'clock';
        count?: number | undefined;
      }> = [
        { key: 'inbox', label: t('myWorkSidebar.inbox'), icon: 'list', count: sidebarMyWork?.inboxCount },
        { key: 'today', label: t('myWorkSidebar.today'), icon: 'calendar' },
        { key: 'upcoming', label: t('myWorkSidebar.upcoming'), icon: 'clock' },
      ];
      const itemDisplayLabel = t(IN_MENU_LABEL[item.label as NavLabel] ?? item.label);
      const canPin = Boolean(onTogglePin) && isCanonicalPinnablePath(item.to);
      const buildRootLink = (onContextMenu?: (event: ReactMouseEvent<HTMLAnchorElement>) => void) => (
        <Link
          to={item.to}
          params={{ slug }}
          {...(isFinanceApp ? { preload: 'intent' as const } : {})}
          onClick={(event) => {
            markPendingPath(resolveRoutePath(item.to), event);
            onNavigate?.();
          }}
          onContextMenu={onContextMenu}
          className={cn(
            'flex min-h-11 min-w-0 flex-1 items-center gap-2.5 rounded-xl px-3 py-1.5 text-sm transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-9 md:py-1.5',
            isCurrent && !hasActiveNestedChild
              ? SIDEBAR_ACTIVE_PILL_CLASS
              : isCurrent && hasActiveNestedChild
                ? 'font-medium text-foreground'
                : 'text-muted-foreground',
          )}
          activeOptions={{ exact: true }}
          {...(isCurrent && !activeProjectId && !hasActiveMyWorkChild && !hasActiveNotesChild ? { 'aria-current': 'page' as const } : {})}
        >
          <NavIcon name={menuIcon(item.label)} className={cn('size-4 shrink-0', isCurrent && 'text-primary')} />
          <span className="min-w-0 flex-1 truncate">{itemDisplayLabel}</span>
          {badge ? <span className="rounded-full bg-primary px-1.5 text-xs text-primary-foreground tabular-nums">{badge}</span> : null}
        </Link>
      );
      const rootLink =
        canPin && onTogglePin ? (
          <NavItemPinMenu
            itemTo={item.to as NavItem['to']}
            itemLabel={itemDisplayLabel}
            labelKey={item.label}
            pinned={Boolean(pinnedPaths?.has(item.to))}
            isDrawer={isDrawer}
            onTogglePin={onTogglePin}
          >
            {({ onContextMenu }) => buildRootLink(onContextMenu)}
          </NavItemPinMenu>
        ) : (
          buildRootLink()
        );

      if (isMyWorkRoot) {
        const visibleTodoLists = sidebarMyWork ? sidebarMyWork.lists.slice(0, MAX_SIDEBAR_DYNAMIC_ITEMS) : [];
        const hasMoreTodoLists = Boolean(sidebarMyWork && sidebarMyWork.lists.length > MAX_SIDEBAR_DYNAMIC_ITEMS);
        return (
          <li key={item.to}>
            <AppSidebarTree
              treeId="teamwork:my-work"
              expanded={tasksTreeExpanded}
              onExpandedChange={handleTreeExpandedChange('teamwork:my-work', setMyWorkExpanded)}
              toggleLabel={t('myWorkSidebar.toggleList')}
              toggleTestId="sidebar-my-work-toggle"
              listTestId="sidebar-my-work-list"
              listId={nestedMyWorkId}
              trigger={rootLink}
            >
              <li>
                <Link
                  to="/$slug/tasks"
                  params={{ slug }}
                  onClick={(event) => {
                    markPendingPath(resolveRoutePath('/$slug/tasks'), event);
                    onNavigate?.();
                  }}
                  data-testid="sidebar-tasks-team"
                  data-active={onTasksRoute ? 'true' : undefined}
                  className={cn(
                    SIDEBAR_SUBITEM_CLASS,
                    onTasksRoute ? SIDEBAR_ACTIVE_PILL_CLASS : 'text-muted-foreground',
                  )}
                  activeOptions={{ exact: true }}
                  activeProps={{ 'aria-current': 'location' as const }}
                  {...(onTasksRoute ? { 'aria-current': 'location' as const } : {})}
                >
                  <NavIcon name="tasks" className={cn('size-3.5 shrink-0', onTasksRoute && 'text-primary')} />
                  <span className="min-w-0 flex-1 truncate">{t('myWorkSidebar.teamTasks')}</span>
                </Link>
              </li>
              <li>
                <Link
                  to="/$slug/my-work"
                  params={{ slug }}
                  onClick={(event) => {
                    markPendingPath(resolveRoutePath('/$slug/my-work'), event);
                    onNavigate?.();
                  }}
                  data-testid="sidebar-tasks-my-work"
                  data-active={onMyWorkRoute && activeMyWorkNav === null ? 'true' : undefined}
                  className={cn(
                    SIDEBAR_SUBITEM_CLASS,
                    onMyWorkRoute && activeMyWorkNav === null ? SIDEBAR_ACTIVE_PILL_CLASS : 'text-muted-foreground',
                  )}
                  activeOptions={{ exact: true }}
                  {...(onMyWorkRoute && activeMyWorkNav === null ? { 'aria-current': 'page' as const } : {})}
                >
                  <NavIcon name="myWork" className={cn('size-3.5 shrink-0', onMyWorkRoute && activeMyWorkNav === null && 'text-primary')} />
                  <span className="min-w-0 flex-1 truncate">{t('myWorkSidebar.myWork')}</span>
                </Link>
              </li>
              {myWorkSmartBuckets.map((bucket) => {
                const isBucketActive = onMyWorkRoute && activeMyWorkNav?.bucket === bucket.key;
                const selection: MyWorkNavSelection = { bucket: bucket.key };
                const href = buildMyWorkHref(slug, selection);
                return (
                  <li key={bucket.key}>
                    <a
                      href={href}
                      data-testid={`sidebar-my-work-${bucket.key}`}
                      onClick={(event) => {
                        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) {
                          return;
                        }
                        event.preventDefault();
                        navigateMyWorkBucket(selection);
                      }}
                      className={cn(
                        SIDEBAR_SUBITEM_CLASS,
                        isBucketActive ? SIDEBAR_ACTIVE_PILL_CLASS : 'text-muted-foreground',
                      )}
                      {...(isBucketActive ? { 'aria-current': 'page' as const } : {})}
                    >
                      <ProjectIcon name={bucket.icon} className={cn('size-3.5 shrink-0', isBucketActive && 'text-primary')} />
                      <span className="min-w-0 flex-1 truncate">{bucket.label}</span>
                      {typeof bucket.count === 'number' && bucket.count > 0 && (
                        <span className={cn('text-xs tabular-nums', isBucketActive ? 'text-current' : 'text-subtle-foreground')}>{bucket.count}</span>
                      )}
                    </a>
                  </li>
                );
              })}
              {visibleTodoLists.length > 0 && (
                <>
                  <li aria-hidden="true" className="px-2 pt-1.5 pb-0.5 text-xs font-medium tracking-wide text-subtle-foreground uppercase">
                    {t('myWorkSidebar.listsHeading')}
                  </li>
                  {visibleTodoLists.map((todoList) => {
                    const isListActive = onMyWorkRoute && activeMyWorkNav?.bucket === 'list' && activeMyWorkNav.listId === todoList.id;
                    const selection: MyWorkNavSelection = { bucket: 'list', listId: todoList.id };
                    const href = buildMyWorkHref(slug, selection);
                    return (
                      <li key={todoList.id}>
                        <a
                          href={href}
                          data-testid={`sidebar-my-work-list-${todoList.id}`}
                          onClick={(event) => {
                            if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) {
                              return;
                            }
                            event.preventDefault();
                            navigateMyWorkBucket(selection);
                          }}
                          className={cn(
                            SIDEBAR_SUBITEM_CLASS,
                            isListActive ? SIDEBAR_ACTIVE_PILL_CLASS : 'text-muted-foreground',
                          )}
                          {...(isListActive ? { 'aria-current': 'page' as const } : {})}
                        >
                          <span
                            aria-hidden="true"
                            className={cn('size-2 shrink-0 rounded-full', SIDEBAR_TODO_LIST_DOT[todoList.color ?? 'slate'] ?? 'bg-muted-foreground')}
                          />
                          <span className="min-w-0 flex-1 truncate" title={todoList.name}>
                            {todoList.name}
                          </span>
                          {typeof todoList.openCount === 'number' && todoList.openCount > 0 && (
                            <span className={cn('text-xs tabular-nums', isListActive ? 'text-current' : 'text-subtle-foreground')}>{todoList.openCount}</span>
                          )}
                        </a>
                      </li>
                    );
                  })}
                  {hasMoreTodoLists && (
                    <li>
                      <a
                        href={buildMyWorkHref(slug, { bucket: 'all' })}
                        onClick={(event) => {
                          if (!isPlainLeftClick(event)) return;
                          event.preventDefault();
                          navigateMyWorkBucket({ bucket: 'all' });
                        }}
                        data-testid="sidebar-my-work-view-all"
                        className={cn(SIDEBAR_SUBITEM_CLASS, 'text-xs font-medium text-primary')}
                      >
                        <span className="min-w-0 flex-1 truncate">{t('appSettings.viewAll')}</span>
                      </a>
                    </li>
                  )}
                </>
              )}
            </AppSidebarTree>
          </li>
        );
      }

      if (isNotesRoot) {
        const visibleNotebooks = sidebarNotes ? sidebarNotes.notebooks.slice(0, MAX_SIDEBAR_DYNAMIC_ITEMS) : [];
        const hasMoreNotebooks = Boolean(sidebarNotes && sidebarNotes.notebooks.length > MAX_SIDEBAR_DYNAMIC_ITEMS);
        return (
          <li key={item.to}>
            <AppSidebarTree
              treeId="teamwork:notes"
              expanded={notesTreeExpanded}
              onExpandedChange={handleTreeExpandedChange('teamwork:notes', setNotesExpanded)}
              toggleLabel={t('notesSidebar.toggleList')}
              toggleTestId="sidebar-notes-toggle"
              listTestId="sidebar-notes-list"
              listId={nestedNotesId}
              trigger={rootLink}
            >
              {notesSmartBuckets.map((bucket) => {
                const isBucketActive = onNotesRoute && activeNotesNav?.view === bucket.key;
                const selection: NotesNavSelection = { view: bucket.key };
                const href = buildNotesHref(slug, selection);
                return (
                  <li key={bucket.key}>
                    <a
                      href={href}
                      data-testid={`sidebar-notes-${bucket.key}`}
                      onClick={(event) => {
                        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) {
                          return;
                        }
                        event.preventDefault();
                        navigateNotesView(selection);
                      }}
                      className={cn(
                        SIDEBAR_SUBITEM_CLASS,
                        isBucketActive ? SIDEBAR_ACTIVE_PILL_CLASS : 'text-muted-foreground',
                      )}
                      {...(isBucketActive ? { 'aria-current': 'page' as const } : {})}
                    >
                      <ProjectIcon name={bucket.icon} className="size-3.5 shrink-0" />
                      <span className="min-w-0 flex-1 truncate">{bucket.label}</span>
                      {typeof bucket.count === 'number' && bucket.count > 0 && (
                        <span className={cn('text-xs tabular-nums', isBucketActive ? 'text-current' : 'text-subtle-foreground')}>{bucket.count}</span>
                      )}
                    </a>
                  </li>
                );
              })}
              {visibleNotebooks.length > 0 && (
                <>
                  <li aria-hidden="true" className="px-2 pt-1.5 pb-0.5 text-xs font-medium tracking-wide text-subtle-foreground uppercase">
                    {t('notesSidebar.notebooksHeading')}
                  </li>
                  {visibleNotebooks.map((notebook) => {
                    const isNotebookActive = onNotesRoute && activeNotesNav?.view === 'notebook' && activeNotesNav.notebookId === notebook.id;
                    const selection: NotesNavSelection = { view: 'notebook', notebookId: notebook.id };
                    const href = buildNotesHref(slug, selection);
                    const displayLabel = notebook.stackName ? `${notebook.stackName} / ${notebook.name}` : notebook.name;
                    return (
                      <li key={notebook.id}>
                        <a
                          href={href}
                          data-testid={`sidebar-notes-notebook-${notebook.id}`}
                          onClick={(event) => {
                            if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) {
                              return;
                            }
                            event.preventDefault();
                            navigateNotesView(selection);
                          }}
                          className={cn(
                            SIDEBAR_SUBITEM_CLASS,
                            isNotebookActive ? SIDEBAR_ACTIVE_PILL_CLASS : 'text-muted-foreground',
                          )}
                          {...(isNotebookActive ? { 'aria-current': 'page' as const } : {})}
                        >
                          <ProjectIcon name="folderTree" className="size-3.5 shrink-0" />
                          <span className="min-w-0 flex-1 truncate" title={displayLabel}>
                            {notebook.name}
                          </span>
                          {typeof notebook.noteCount === 'number' && notebook.noteCount > 0 && (
                            <span className={cn('text-xs tabular-nums', isNotebookActive ? 'text-current' : 'text-subtle-foreground')}>{notebook.noteCount}</span>
                          )}
                        </a>
                      </li>
                    );
                  })}
                  {hasMoreNotebooks && (
                    <li>
                      <a
                        href={buildNotesHref(slug, { view: 'all' })}
                        onClick={(event) => {
                          if (!isPlainLeftClick(event)) return;
                          event.preventDefault();
                          navigateNotesView({ view: 'all' });
                        }}
                        data-testid="sidebar-notes-view-all"
                        className={cn(SIDEBAR_SUBITEM_CLASS, 'text-xs font-medium text-primary')}
                      >
                        <span className="min-w-0 flex-1 truncate">{t('appSettings.viewAll')}</span>
                      </a>
                    </li>
                  )}
                </>
              )}
            </AppSidebarTree>
          </li>
        );
      }

      if (nestedProjects) {
        const visibleProjects = nestedProjects.slice(0, MAX_SIDEBAR_DYNAMIC_ITEMS);
        const hasMoreProjects = nestedProjects.length > MAX_SIDEBAR_DYNAMIC_ITEMS;
        return (
          <li key={item.to}>
            <AppSidebarTree
              treeId="teamwork:projects"
              expanded={projectsTreeExpanded}
              onExpandedChange={handleTreeExpandedChange('teamwork:projects', setProjectsExpanded)}
              toggleLabel={t('projectNavCustomize.toggleProjectsList')}
              toggleTestId="sidebar-projects-toggle"
              listTestId="sidebar-projects-list"
              listId={nestedListId}
              trigger={rootLink}
            >
              {visibleProjects.map((proj) => {
                const isProjActive = activeProjectId === proj.id;
                const projExpanded = projectNavMode === 'accordion' && isProjectAccordionExpanded(proj.id);
                const projSubListId = `${groupIdBase}-proj-${proj.id}`;
                const projectTrigger = (
                  <Link
                    to="/$slug/projects/$id"
                    params={{ slug, id: proj.id }}
                    onClick={(event) => {
                      markPendingPath(`/${encodedSlug}/projects/${encodeURIComponent(proj.id)}`, event);
                      onNavigate?.();
                    }}
                    data-testid={`sidebar-project-item-${proj.id}`}
                    className={cn(
                      cn(SIDEBAR_SUBITEM_CLASS, 'flex-1'),
                      isProjActive ? SIDEBAR_ACTIVE_PILL_CLASS : 'text-muted-foreground',
                    )}
                    {...(isProjActive ? { 'aria-current': 'page' as const } : {})}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'size-1.5 shrink-0 rounded-full',
                        isProjActive ? 'bg-primary' : 'bg-muted-foreground/50',
                      )}
                    />
                    <span className="min-w-0 flex-1 truncate" title={proj.name}>
                      {proj.name}
                    </span>
                    {(proj.unreadCommsCount ?? 0) > 0 && (
                      <span
                        data-testid={`sidebar-project-unread-${proj.id}`}
                        className="shrink-0 rounded-full bg-primary/15 px-1.5 py-0.5 text-xs font-medium text-primary tabular-nums"
                      >
                        {proj.unreadCommsCount}
                      </span>
                    )}
                  </Link>
                );
                return (
                  <li key={proj.id}>
                    <AppSidebarTree
                      treeId={`teamwork:project:${proj.id}`}
                      expanded={projExpanded}
                      onExpandedChange={() => toggleProjectAccordion(proj.id)}
                      collapsible={projectNavMode === 'accordion'}
                      toggleLabel={t('projectNavCustomize.toggleProjectSections', { name: proj.name })}
                      toggleTestId={`sidebar-project-accordion-toggle-${proj.id}`}
                      listTestId={`sidebar-project-accordion-${proj.id}`}
                      listId={projSubListId}
                      chevronClassName="size-3"
                      listClassName="ml-3"
                      trigger={projectTrigger}
                    >
                      {accordionTabs.map((tab) => {
                        const tabActive = isProjActive && tab.isActive(activeProjectView);
                        const tabHref = `/${encodeURIComponent(slug)}/projects/${encodeURIComponent(proj.id)}${tab.key === 'board' ? '' : `?view=${tab.key}`}`;
                        return (
                          <li key={tab.key}>
                            <a
                              href={tabHref}
                              onClick={(event) => {
                                if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) {
                                  return;
                                }
                                event.preventDefault();
                                if (isProjActive) {
                                  if (typeof window !== 'undefined') {
                                    window.history.pushState(window.history.state, '', tabHref);
                                  }
                                  notifyProjectViewSelect(proj.id, tab.key);
                                } else {
                                  setPendingProjectView(proj.id, tab.key);
                                  void navigate({ to: '/$slug/projects/$id', params: { slug, id: proj.id } });
                                }
                                onNavigate?.();
                              }}
                              data-testid={`sidebar-project-tab-${proj.id}-${tab.key}`}
                              className={cn(
                                SIDEBAR_SUBITEM_CLASS,
                                tabActive ? SIDEBAR_ACTIVE_PILL_CLASS : 'text-muted-foreground',
                              )}
                            >
                              {tab.icon === 'comms' ? (
                                <NavIcon name="comments" className="size-3.5 shrink-0" />
                              ) : (
                                <ProjectIcon name={tab.icon} className="size-3.5 shrink-0" />
                              )}
                              <span className="min-w-0 flex-1 truncate">{tab.label}</span>
                              {tab.key === 'comms' && (proj.unreadCommsCount ?? 0) > 0 && (
                                <span
                                  data-testid={`sidebar-project-tab-unread-${proj.id}-comms`}
                                  className="shrink-0 rounded-full bg-primary/15 px-1.5 text-xs font-medium text-primary tabular-nums"
                                >
                                  {proj.unreadCommsCount}
                                </span>
                              )}
                            </a>
                          </li>
                        );
                      })}
                    </AppSidebarTree>
                  </li>
                );
              })}
              {hasMoreProjects && (
                <li>
                  <Link
                    to="/$slug/projects"
                    params={{ slug }}
                    onClick={(event) => {
                      markPendingPath(resolveRoutePath('/$slug/projects'), event);
                      onNavigate?.();
                    }}
                    data-testid="sidebar-projects-view-all"
                    className={cn(SIDEBAR_SUBITEM_CLASS, 'text-xs font-medium text-primary')}
                  >
                    <span className="min-w-0 flex-1 truncate">{t('appSettings.viewAll')}</span>
                  </Link>
                </li>
              )}
            </AppSidebarTree>
          </li>
        );
      }

      return (
        <li key={item.to}>
          <div className="flex items-center gap-0.5">{rootLink}</div>
        </li>
      );
    });
  const resolvedSettingsItems = settingsItems ?? installedItems(installedModules(), SETTINGS_ITEMS);
  const settingsPersonalItems = resolvedSettingsItems.filter((item) => item.group === 'personal');
  const settingsOrgItems = resolvedSettingsItems.filter((item) => item.group !== 'personal');
  const currentAppItems = current ? current.groups.flatMap((group) => group.items) : [];
  const hasSignSettingsItem = current?.id === 'sign' && currentAppItems.some((item) => item.to === '/$slug/sign/settings');
  const hasAiUsageItem = current?.id === 'ai' && currentAppItems.some((item) => item.to === '/$slug/ai-usage');
  const hasAiConnectionsItem = current?.id === 'ai' && currentAppItems.some((item) => item.to === '/$slug/ai-connections');
  const hasMarketingSocial = current?.id === 'marketing' && currentAppItems.some((item) => item.to === '/$slug/social');
  const hasMarketingEmail = current?.id === 'marketing' && currentAppItems.some((item) => item.to === '/$slug/email');
  const hasCrmSettings = current?.id === 'crm' && manager && resolvedSettingsItems.some((item) => item.to === '/$slug/settings/sales');
  const hasFinanceSettings = current?.id === 'finance' && manager && resolvedSettingsItems.some((item) => item.to === '/$slug/settings/accounting');
  const hasHrManagerSettings = current?.id === 'hr' && manager && currentAppItems.some((item) => item.to === '/$slug/hr/employees');
  const hasTeamworkSettingsLink = current?.id === 'teamwork' && manager && resolvedSettingsItems.some((item) => item.to === '/$slug/settings/security');
  const marketingSocialSetupItems: ReadonlyArray<{
    key: string;
    to: '/$slug/social/channels' | '/$slug/social/snippets' | '/$slug/social/labels';
    label: string;
    testId: string;
  }> =
    hasMarketingSocial && manager
      ? [
          { key: 'channels', to: '/$slug/social/channels', label: t('socialChannels'), testId: 'sidebar-marketing-settings-channels' },
          { key: 'snippets', to: '/$slug/social/snippets', label: t('socialSnippets'), testId: 'sidebar-marketing-settings-snippets' },
          { key: 'labels', to: '/$slug/social/labels', label: t('socialLabels'), testId: 'sidebar-marketing-settings-labels' },
        ]
      : [];
  const marketingEmailSetupItems: ReadonlyArray<{
    key: 'domains' | 'messages' | 'api';
    label: string;
    testId: string;
  }> =
    hasMarketingEmail && manager
      ? [
          { key: 'domains', label: t('engageSidebar.emailDomains'), testId: 'sidebar-marketing-settings-domains' },
          { key: 'messages', label: t('engageSidebar.emailMessages'), testId: 'sidebar-marketing-settings-messages' },
          { key: 'api', label: t('engageSidebar.emailApi'), testId: 'sidebar-marketing-settings-api' },
        ]
      : [];
  const showMarketingSettingsFooter =
    current?.id === 'marketing' && (marketingSocialSetupItems.length > 0 || marketingEmailSetupItems.length > 0);
  const menuGroups: ReadonlyArray<{ id: string; heading: HeadedGroupId | null; ariaLabel?: string; items: readonly (NavItem | SettingsNavItem)[] }> = current
    ? current.groups
        .map((group) => {
          const heading = isHeadedGroup(group.id) ? group.id : null;
          const items = group.items.filter((entry) => !FOOTER_PINNED_NAV_PATHS.has(entry.to));
          return {
            id: group.id,
            heading,
            ...(heading && group.id !== MORE_GROUP ? {} : { ariaLabel: t(`appNames.${current.id}`) }),
            items,
          };
        })
        .filter((group) => group.items.length > 0)
    : [];

  if (mode === 'sidebar' && (secondaryCollapsed || app === 'messenger' || app === 'analytics' || isVyWorkspacePath(pathname))) return null;

  return (
    // One landmark for the whole menu, the App Switcher included, so "the menu" is one place for a screen reader.
    // On a phone the whole column scrolls as one (#3588); on desktop the unified 224px (w-56) column scrolls its middle section
    // while AppRail hosts the persistent top-level apps and bottom utility cluster (#7958, #7972, #13300).
    <nav aria-label={t('menu')} className="flex min-h-0 min-w-0 flex-1 max-md:items-start max-md:overflow-y-auto">
      <div ref={secondaryRef} className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 px-3 py-0 max-md:min-h-full md:py-3">
        {isDrawer && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={onOpenPalette}
              className="flex min-h-11 min-w-0 flex-1 items-center justify-between gap-1.5 rounded-lg border bg-background px-2.5 py-1.5 text-left text-sm text-subtle-foreground hover:text-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-0"
            >
              <span className="min-w-0 truncate">{tp('open')}</span>
              <kbd className="shrink-0 rounded-sm border px-1 font-mono text-xs whitespace-nowrap">{paletteKeys}</kbd>
            </button>
            {quickCreateItems ? (
              <QuickCreateMenu
                slug={slug}
                items={quickCreateItems}
                onOpenQuickCapture={onOpenQuickCapture}
                onNavigate={onNavigate}
                variant="drawer"
                testId="drawer-quick-capture-btn"
              />
            ) : (
              onOpenQuickCapture && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        onClick={onOpenQuickCapture}
                        aria-label={tmw('quickCaptureTrigger')}
                        data-testid="drawer-quick-capture-btn"
                        className="min-h-11 min-w-11 shrink-0 md:size-8 md:min-h-0 md:min-w-0"
                      />
                    }
                  >
                    <ProjectIcon name="plus" className="size-4" />
                  </TooltipTrigger>
                  <TooltipContent>{tmw('quickCaptureTrigger')}</TooltipContent>
                </Tooltip>
              )
            )}
          </div>
        )}
        {/* The legal entity of the finance books (#1486), when the caller sees more than one. */}
        <EntitySwitcher slug={slug} />
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto max-md:overflow-y-visible">
          {settingsSelected ? (
            <section aria-label={t('settings')}>
              {settingsPersonalItems.length > 0 && (
                <div>
                  <p className="px-2.5 pb-1 text-xs font-medium text-subtle-foreground">{t('settingsGroups.personal')}</p>
                  <ul className="flex flex-col gap-0.5">{itemRows(settingsPersonalItems)}</ul>
                </div>
              )}
              {settingsOrgItems.length > 0 && (
                <div className={settingsPersonalItems.length > 0 ? 'mt-3 md:mt-2' : ''}>
                  <p className="px-2.5 pb-1 text-xs font-medium text-subtle-foreground">{t('settingsGroups.organization')}</p>
                  <ul className="flex flex-col gap-0.5">{itemRows(settingsOrgItems)}</ul>
                </div>
              )}
            </section>
          ) : current ? (
            <>
              {current.id === 'sign' && sidebarSign?.canWrite && (
                <div className="mb-2.5">
                  <a
                    href={buildSignEnvelopesHref(slug, { create: '1' })}
                    onClick={(event) => navigateSignShortcut({ create: '1' }, event)}
                    data-testid="sidebar-sign-create-btn"
                    className={cn(buttonVariants({ variant: 'default' }), 'min-h-11 w-full justify-center')}
                  >
                    {t('signSidebar.createCta')}
                  </a>
                </div>
              )}
              {menuGroups.map((group, index) => {
                const labelId = `${groupIdBase}-${group.id}`;
                const sectionClass = index === 0 ? '' : 'mt-3 md:mt-2';
                // An app whose only group is "Thêm" has nothing else to fold it under: its items show, no toggle.
                if (group.id === MORE_GROUP && menuGroups.length > 1) {
                  // Keyed by app, so switching apps starts the next app's group folded.
                  return (
                    <MoreGroup key={`${current.id}-${group.id}`} id={labelId} className={sectionClass} label={t('groups.more')} containsCurrent={group.items.some((item) => item.to === currentTo)} hasBadge={hasBadge(group.items as readonly NavItem[])}>
                      {itemRows(group.items)}
                    </MoreGroup>
                  );
                }
                const heading = group.id === MORE_GROUP ? null : group.heading;
                return (
                  <section
                    key={group.id}
                    className={sectionClass}
                    {...(heading ? { 'aria-labelledby': labelId } : { 'aria-label': group.ariaLabel })}
                  >
                    {heading && (
                      // A label, not a heading: the page's own heading stays the only one with a screen's name ("Khách hàng").
                      <p id={labelId} className="px-2.5 pb-1 text-xs font-medium text-subtle-foreground">
                        {t(`groups.${heading}`)}
                      </p>
                    )}
                    <ul className="flex flex-col gap-0.5">{itemRows(group.items)}</ul>
                  </section>
                );
              })}
              {current.id === 'sign' && sidebarSign && sidebarSign.folders.length > 0 && (
                <section
                  aria-labelledby={`${groupIdBase}-sign-folders`}
                  data-testid="sidebar-sign-folders"
                  className="mt-3 border-t border-border/60 pt-2.5"
                >
                  <button
                    type="button"
                    id={`${groupIdBase}-sign-folders`}
                    data-testid="sidebar-sign-folders-toggle"
                    aria-expanded={signFoldersOpen}
                    aria-controls={`${groupIdBase}-sign-folders-list`}
                    onClick={() => setSignFoldersOpen((prev) => !prev)}
                    className="flex min-h-11 w-full items-center justify-between gap-2 rounded-xl px-3 py-1 text-left text-xs font-medium text-subtle-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-7"
                  >
                    <span>{t('signSidebar.foldersHeading')}</span>
                    <NavIcon
                      name="expand"
                      className={cn('size-3.5 shrink-0 transition-transform motion-reduce:transition-none', signFoldersOpen && 'rotate-180')}
                    />
                  </button>
                  <ul id={`${groupIdBase}-sign-folders-list`} hidden={!signFoldersOpen} className="mt-0.5 flex flex-col gap-0.5">
                    {sidebarSign.folders.slice(0, MAX_SIDEBAR_DYNAMIC_ITEMS).map((folder) => {
                      const isFolderActive =
                        signSidebarState.isEnvelopesRoute && signSidebarState.folderId === folder.id;
                      return (
                        <li key={folder.id}>
                          <a
                            href={buildSignEnvelopesHref(slug, { folder: folder.id })}
                            onClick={(event) => navigateSignShortcut({ folder: folder.id }, event)}
                            data-testid={`sidebar-sign-folder-${folder.id}`}
                            {...(isFolderActive ? { 'aria-current': 'page' as const } : {})}
                            className={cn(
                              SIDEBAR_SUBITEM_CLASS,
                              isFolderActive ? SIDEBAR_ACTIVE_PILL_CLASS : 'text-muted-foreground',
                            )}
                          >
                            <ProjectIcon name="folderTree" className="size-3.5 shrink-0" aria-hidden="true" />
                            <span className="min-w-0 flex-1 truncate">{folder.name}</span>
                            {typeof folder.envelopeCount === 'number' && folder.envelopeCount > 0 && (
                              <span className={cn('text-xs tabular-nums', isFolderActive ? 'text-current' : 'text-subtle-foreground')}>
                                {folder.envelopeCount}
                              </span>
                            )}
                          </a>
                        </li>
                      );
                    })}
                    {sidebarSign.folders.length > MAX_SIDEBAR_DYNAMIC_ITEMS && (
                      <li>
                        <a
                          href={buildSignEnvelopesHref(slug, {})}
                          onClick={(event) => navigateSignShortcut({}, event)}
                          data-testid="sidebar-sign-folders-view-all"
                          className={cn(SIDEBAR_SUBITEM_CLASS, 'text-xs font-medium text-primary')}
                        >
                          <span className="min-w-0 flex-1 truncate">{t('appSettings.viewAll')}</span>
                        </a>
                      </li>
                    )}
                  </ul>
                </section>
              )}
            </>
          ) : null}
        </div>
        {showMarketingSettingsFooter && (
          <div ref={marketingSettingsHostRef} className="shrink-0 border-t border-border/60 pt-2">
            <DropdownMenu>
              <DropdownMenuTrigger
                type="button"
                data-testid="sidebar-marketing-settings-trigger"
                data-active={marketingSettingsActive ? 'true' : undefined}
                {...(marketingSettingsActive ? { 'aria-current': 'page' as const } : {})}
                className={cn(sidebarRowClass(marketingSettingsActive), 'w-full justify-start text-left')}
              >
                <NavIcon name="settings" className={cn('size-4 shrink-0', marketingSettingsActive && 'text-primary')} />
                <span className="min-w-0 flex-1 truncate">{t('appSettings.marketing')}</span>
                <NavIcon name="expand" className="size-3.5 shrink-0 opacity-60" />
              </DropdownMenuTrigger>
              <DropdownMenuContent {...(isDrawer ? { container: marketingSettingsHostRef } : {})} side="top" align="start" className="w-56">
                {marketingSocialSetupItems.length > 0 && (
                  <>
                    <div role="presentation" className="px-2 py-1 text-xs font-medium text-muted-foreground">
                      {t('appSettings.marketingGroupSocial')}
                    </div>
                    {marketingSocialSetupItems.map((entry) => (
                      <DropdownMenuLinkItem
                        key={entry.key}
                        data-testid={entry.testId}
                        render={
                          <Link
                            to={entry.to}
                            params={{ slug }}
                            onClick={(event) => {
                              markPendingPath(resolveRoutePath(entry.to), event);
                              onNavigate?.();
                            }}
                          />
                        }
                      >
                        <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                      </DropdownMenuLinkItem>
                    ))}
                  </>
                )}
                {marketingSocialSetupItems.length > 0 && marketingEmailSetupItems.length > 0 && <DropdownMenuSeparator />}
                {marketingEmailSetupItems.length > 0 && (
                  <>
                    <div role="presentation" className="px-2 py-1 text-xs font-medium text-muted-foreground">
                      {t('appSettings.marketingGroupEmail')}
                    </div>
                    {marketingEmailSetupItems.map((entry) => (
                      <DropdownMenuLinkItem
                        key={entry.key}
                        data-testid={entry.testId}
                        render={
                          <Link
                            to="/$slug/email"
                            params={{ slug }}
                            search={{ tab: entry.key }}
                            onClick={(event) => {
                              markPendingPath(resolveRoutePath('/$slug/email'), event, `?tab=${entry.key}`);
                              onNavigate?.();
                            }}
                          />
                        }
                      >
                        <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                      </DropdownMenuLinkItem>
                    ))}
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
        {hasCrmSettings && (
          <div className="shrink-0 border-t border-border/60 pt-2">
            <Link
              to="/$slug/settings/sales"
              params={{ slug }}
              onClick={(event) => {
                markPendingPath(resolveRoutePath('/$slug/settings/sales'), event);
                onNavigate?.();
              }}
              data-testid="sidebar-app-settings-link"
              data-app-settings="crm"
              className={sidebarRowClass(false)}
            >
              <NavIcon name="settings" className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{t('appSettings.crm')}</span>
            </Link>
          </div>
        )}
        {hasFinanceSettings && (
          <div className="shrink-0 border-t border-border/60 pt-2">
            <Link
              to="/$slug/settings/accounting"
              params={{ slug }}
              onClick={(event) => {
                markPendingPath(resolveRoutePath('/$slug/settings/accounting'), event);
                onNavigate?.();
              }}
              data-testid="sidebar-app-settings-link"
              data-app-settings="finance"
              className={sidebarRowClass(false)}
            >
              <NavIcon name="settings" className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{t('appSettings.finance')}</span>
            </Link>
          </div>
        )}
        {hasHrManagerSettings && (
          <div className="shrink-0 border-t border-border/60 pt-2">
            <Link
              to="/$slug/hr/employees"
              params={{ slug }}
              search={{ tab: 'settings' }}
              onClick={(event) => {
                markPendingPath(resolveRoutePath('/$slug/hr/employees'), event, '?tab=settings');
                onNavigate?.();
              }}
              data-testid="sidebar-app-settings-link"
              data-app-settings="hr"
              className={sidebarRowClass(false)}
            >
              <NavIcon name="settings" className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{t('appSettings.hr')}</span>
            </Link>
          </div>
        )}
        {current?.id === 'teamwork' && (showProjectsCustomize || hasTeamworkSettingsLink) && (
          <div className="shrink-0 space-y-0.5 border-t border-border/60 pt-2" data-testid="sidebar-teamwork-settings-footer">
            {showProjectsCustomize && (
              <>
                <button
                  type="button"
                  onClick={() => setCustomizeNavOpen(true)}
                  data-testid="project-nav-customize-trigger"
                  className="flex min-h-11 w-full items-center gap-2 rounded-xl px-3 py-1.5 text-left text-[13px] leading-5 font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-8 md:py-1"
                >
                  <ProjectIcon name="filters" className="size-3.5 shrink-0" />
                  <span className="truncate">{t('projectNavCustomize.trigger')}</span>
                </button>
                <ProjectNavCustomizeDialog open={customizeNavOpen} onOpenChange={setCustomizeNavOpen} />
              </>
            )}
            {hasTeamworkSettingsLink && (
              <Link
                to="/$slug/settings/security"
                params={{ slug }}
                hash="meeting-platforms"
                onClick={(event) => {
                  markPendingPath(resolveRoutePath('/$slug/settings/security'), event);
                  onNavigate?.();
                }}
                data-testid="sidebar-app-settings-link"
                data-app-settings="teamwork"
                className={sidebarRowClass(false)}
              >
                <NavIcon name="settings" className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{t('appSettings.teamwork')}</span>
              </Link>
            )}
          </div>
        )}
        {hasSignSettingsItem && (
          <div className="shrink-0 border-t border-border/60 pt-2">
            <Link
              to="/$slug/sign/settings"
              params={{ slug }}
              onClick={(event) => {
                markPendingPath(resolveRoutePath('/$slug/sign/settings'), event);
                onNavigate?.();
              }}
              data-testid="sidebar-app-settings-link"
              data-app-settings="sign"
              activeOptions={{ exact: true }}
              {...(currentTo === '/$slug/sign/settings' ? { 'aria-current': 'page' as const } : {})}
              className={sidebarRowClass(currentTo === '/$slug/sign/settings')}
            >
              <NavIcon name="settings" className={cn('size-4 shrink-0', currentTo === '/$slug/sign/settings' && 'text-primary')} />
              <span className="min-w-0 flex-1 truncate">{t('appSettings.sign')}</span>
            </Link>
          </div>
        )}
        {(hasAiUsageItem || hasAiConnectionsItem) && (
          <div className="shrink-0 space-y-0.5 border-t border-border/60 pt-2" data-testid="sidebar-ai-footer">
            {hasAiUsageItem && (
              <Link
                to="/$slug/ai-usage"
                params={{ slug }}
                onClick={(event) => {
                  markPendingPath(resolveRoutePath('/$slug/ai-usage'), event);
                  onNavigate?.();
                }}
                data-testid="sidebar-ai-usage-link"
                activeOptions={{ exact: true }}
                {...(currentTo === '/$slug/ai-usage' ? { 'aria-current': 'page' as const } : {})}
                className={sidebarRowClass(currentTo === '/$slug/ai-usage')}
              >
                <NavIcon name="aiUsage" className={cn('size-4 shrink-0', currentTo === '/$slug/ai-usage' && 'text-primary')} />
                <span className="min-w-0 flex-1 truncate">{t('aiUsage')}</span>
              </Link>
            )}
            {hasAiConnectionsItem && (
              <Link
                to="/$slug/ai-connections"
                params={{ slug }}
                onClick={(event) => {
                  markPendingPath(resolveRoutePath('/$slug/ai-connections'), event);
                  onNavigate?.();
                }}
                data-testid="sidebar-app-settings-link"
                data-app-settings="ai"
                activeOptions={{ exact: true }}
                {...(currentTo === '/$slug/ai-connections' ? { 'aria-current': 'page' as const } : {})}
                className={sidebarRowClass(currentTo === '/$slug/ai-connections')}
              >
                <NavIcon name="aiConnections" className={cn('size-4 shrink-0', currentTo === '/$slug/ai-connections' && 'text-primary')} />
                <span className="min-w-0 flex-1 truncate">{t('appSettings.ai')}</span>
              </Link>
            )}
          </div>
        )}
        {isDrawer && (
          <div className="mt-auto shrink-0 border-t border-sidebar-border/60 pt-2">
            <ul className="flex flex-col gap-0.5">
              {BELL_ITEM && ((bellItem) => {
                const bellCurrent = bellItem.to === currentTo;
                const bellBadge = badges[bellItem.label] as string | number | null | undefined;
                return (
                  <li key={bellItem.to}>
                    <Link
                      to={bellItem.to}
                      params={{ slug }}
                      onClick={(event) => {
                        markPendingPath(resolveRoutePath(bellItem.to), event);
                        onNavigate?.();
                      }}
                      activeOptions={{ exact: true }}
                      {...(bellCurrent ? { 'aria-current': 'page' as const } : {})}
                      className={sidebarRowClass(bellCurrent)}
                    >
                      <NavIcon name={menuIcon(bellItem.label)} className={cn('size-4 shrink-0', bellCurrent && 'text-primary')} />
                      <span className="min-w-0 flex-1 truncate">{t('bell')}</span>
                      {bellBadge ? (
                        <span className="rounded-full bg-primary px-1.5 text-xs text-primary-foreground tabular-nums">{bellBadge}</span>
                      ) : null}
                    </Link>
                  </li>
                );
              })(BELL_ITEM)}
              {ADMIN_ITEMS.map((item) => {
                if (item.to !== '/$slug/settings') {
                  const isItemCurrent = item.to === currentTo;
                  return (
                    <li key={item.to}>
                      <Link
                        to={item.to}
                        params={{ slug }}
                        onClick={(event) => {
                          markPendingPath(resolveRoutePath(item.to), event);
                          onNavigate?.();
                        }}
                        activeOptions={{ exact: true }}
                        {...(isItemCurrent ? { 'aria-current': 'page' as const } : {})}
                        className={sidebarRowClass(isItemCurrent)}
                      >
                        <NavIcon name={menuIcon(item.label)} className={cn('size-4 shrink-0', isItemCurrent && 'text-primary')} />
                        <span className="min-w-0 flex-1 truncate">{t(item.label)}</span>
                      </Link>
                    </li>
                  );
                }
                // Use a plain anchor with router navigate so TanStack Router does not overwrite aria-current="true"
                // to "page" on /<slug>/settings, and omit onNavigate so the phone drawer stays open (#4499, #7958).
                return (
                  <li key={item.to}>
                    <a
                      href={`/${encodeURIComponent(slug)}/settings`}
                      data-testid="rail-settings-link"
                      aria-current={settingsSelected ? 'true' : undefined}
                      onClick={(event) => {
                        if (!isPlainLeftClick(event)) return;
                        markPendingPath(resolveRoutePath(item.to), event);
                        event.preventDefault();
                        void navigate({ to: item.to, params: { slug } });
                      }}
                      className={sidebarRowClass(settingsSelected)}
                    >
                      <NavIcon name={menuIcon(item.label)} className={cn('size-4 shrink-0', settingsSelected && 'text-primary')} />
                      <span className="min-w-0 flex-1 truncate">{t(item.label)}</span>
                    </a>
                  </li>
                );
              })}
            </ul>
            <AccountPopover slug={slug} orgs={orgs} email={email} variant="drawer" onNavigate={onNavigate} />
          </div>
        )}
      </div>
    </nav>
  );
}

// The "Thêm" group at the foot of an app menu (#4790): a disclosure button for the heading, collapsed until the current screen is one of its items. Collapsed, the list is `hidden`, so it is out of the
// tab order and the reading order; the button says whether it is open (aria-expanded) and what it controls. Its target is 44px on a phone, as the rows are. The group is not on the rail.
function MoreGroup({ id, className, label, containsCurrent, hasBadge, children }: { id: string; className: string; label: string; containsCurrent: boolean; hasBadge: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(containsCurrent);
  // Reaching one of its screens by Ctrl K, a link or the address opens it. Closing it again by hand while on one of its screens stays closed until the next such arrival.
  useEffect(() => {
    if (containsCurrent) setOpen(true);
  }, [containsCurrent]);
  const listId = `${id}-list`;
  return (
    <section className={className} aria-labelledby={id}>
      <button
        type="button"
        id={id}
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((value) => !value)}
        className="flex min-h-11 w-full items-center justify-between gap-2 rounded-xl px-3 py-1.5 text-left text-xs font-medium text-subtle-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-0 md:py-1"
      >
        <span>{label}</span>
        {/* A count on a folded item would be out of sight: a dot on the closed button says something waits inside, as the rail's dot does. */}
        {hasBadge && !open && <span className="ml-auto size-2 rounded-full bg-primary" aria-hidden="true" />}
        <NavIcon name="expand" className={cn('shrink-0 transition-transform motion-reduce:transition-none', open && 'rotate-180')} />
      </button>
      <ul id={listId} hidden={!open} className="flex flex-col gap-0.5">
        {children}
      </ul>
    </section>
  );
}

type ShellOrg = ShellNavProps['orgs'][number];

// Picking an org in the org menu: the phone drawer closes first, then the org's Vy home opens (#10889).
export function switchOrg(navigate: (to: { to: '/$slug/vy'; params: { slug: string } }) => unknown, onNavigate: (() => void) | undefined, slug: string): void {
  onNavigate?.();
  void navigate({ to: '/$slug/vy', params: { slug } });
}

// The org switch (#3579): a button with the current org's name opens a menu of every org the caller belongs to, the
// current one checked, and "Thêm tổ chức" at its foot, where a firm adds its next client company (#324). It replaced a
// native select, whose OS popup covered the field on macOS, and the separate link under it. The popup renders next to
// the button, inside the nav, so it also works in the phone drawer (a modal dialog).
export function OrgMenu({ slug, orgs, onNavigate }: { slug: string; orgs: readonly ShellOrg[]; onNavigate?: (() => void) | undefined }) {
  const t = useTranslations('nav');
  const navigate = useNavigate();
  const host = useRef<HTMLDivElement>(null);
  const current = orgs.find((o) => o.slug === slug);
  return (
    <div ref={host}>
      <DropdownMenu
        onOpenChange={(open, details) => {
          // Restore focus to the trigger immediately on Escape before MenuPopup unmounts, so a parent
          // PopoverPopup (restoreFocus="popup") never sees a transient document.body focus and steal focus.
          if (!open && details.reason === 'escape-key') {
            host.current?.querySelector<HTMLButtonElement>('[data-testid="org-menu"]')?.focus({ preventScroll: true });
          }
        }}
      >
        <DropdownMenuTrigger
          data-testid="org-menu"
          className="flex min-h-11 w-full items-center gap-2 rounded-lg border border-field-border bg-transparent px-2.5 py-1.5 text-left text-sm font-medium text-foreground outline-none hover:bg-sidebar-accent focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 data-popup-open:bg-sidebar-accent md:min-h-8 md:py-1 dark:bg-input/30"
        >
          <span className="sr-only">{t('org')}: </span>
          {/* The full name is the tooltip when a long company name is cut off (#3588). */}
          <span className="min-w-0 flex-1 truncate" title={current?.name ?? slug}>
            {current?.name ?? slug}
          </span>
          <NavIcon name="expand" className="shrink-0 text-muted-foreground" />
        </DropdownMenuTrigger>
        {/* Base UI names the menu by its button ("Tổ chức: DOS"). */}
        <DropdownMenuContent container={host}>
          <DropdownMenuRadioGroup value={slug} onValueChange={(next: string) => next !== slug && switchOrg(navigate, onNavigate, next)}>
            {orgs.map((o) => (
              <DropdownMenuRadioItem key={o.orgId} value={o.slug} label={o.name}>
                {/* A long company name wraps here, so two similar names stay told apart; the button cuts it off. */}
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{o.name}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuLinkItem render={<Link to="/onboarding" onClick={onNavigate} />} className="text-link">
            <NavIcon name="add" />
            {t('addOrg')}
          </DropdownMenuLinkItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

// The account popover body (DESIGN.md 3.8, #4502): identity, active org switcher, segmented theme and language
// toggles, help/status links, and sign-out. Exported separately so SSR unit tests can inspect the panel contents.
export function AccountPanel({
  slug,
  orgs,
  email,
  onNavigate,
  onSignOut,
}: {
  slug: string;
  orgs: readonly ShellOrg[];
  email: string | undefined;
  onNavigate?: (() => void) | undefined;
  onSignOut: () => void;
}) {
  const t = useTranslations('nav');
  const tc = useTranslations('common');
  return (
    <div className="space-y-3">
      {email && (
        <div className="border-b px-1 pb-2.5">
          <p className="text-xs font-medium text-foreground [overflow-wrap:anywhere]" title={email}>
            {email}
          </p>
        </div>
      )}
      <div className="space-y-1.5">
        <p aria-hidden="true" className="px-1 text-xs font-medium text-muted-foreground">
          {t('org')}
        </p>
        <OrgMenu slug={slug} orgs={orgs} onNavigate={onNavigate} />
      </div>
      <div className="space-y-2 border-t pt-2.5">
        <div className="flex items-center justify-between gap-2 px-1">
          <span aria-hidden="true" className="text-xs font-medium text-muted-foreground">
            {tc('theme')}
          </span>
          <ThemeSwitcher />
        </div>
        <div className="flex items-center justify-between gap-2 px-1">
          <span aria-hidden="true" className="text-xs font-medium text-muted-foreground">
            {tc('language')}
          </span>
          <LocaleSwitcher />
        </div>
      </div>
      <div className="space-y-0.5 border-t pt-2">
        <SupportLink className="flex min-h-11 items-center rounded-md px-2 text-sm text-link hover:bg-accent hover:text-link hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-8" />
        <StatusLink className="flex min-h-11 items-center rounded-md px-2 text-sm text-link hover:bg-accent hover:text-link hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-8" />
        <button
          type="button"
          className="flex min-h-11 w-full items-center rounded-md px-2 text-left text-sm text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-8"
          onClick={onSignOut}
        >
          {tc('signOut')}
        </button>
      </div>
    </div>
  );
}

// The account menu at the foot of the navigation (#4502, #13300): keeps active-org context visible on the trigger and
// houses OrgMenu, theme/language segmented controls, support/status links, and sign-out inside a clean Popover.
export function AccountPopover({
  slug,
  orgs,
  email,
  identityPending = false,
  compact = false,
  variant = 'sidebar',
  onNavigate,
}: {
  slug: string;
  orgs: readonly ShellOrg[];
  email: string | undefined;
  identityPending?: boolean | undefined;
  compact?: boolean;
  variant?: 'sidebar' | 'topbar' | 'drawer' | 'rail';
  onNavigate?: (() => void) | undefined;
}) {
  const t = useTranslations('nav');
  const [open, setOpen] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const current = orgs.find((o) => o.slug === slug);
  const orgName = current?.name ?? slug;
  const initial = (email?.trim()[0] ?? orgName.trim()[0] ?? 'L').toUpperCase();
  const compactLabel = email ? `${email} · ${orgName}` : orgName;
  const isTopBar = variant === 'topbar';
  const isRail = variant === 'rail';
  const showSkeleton = (isTopBar || isRail) && identityPending && !current && !email;
  const isCompact = !isTopBar && !isRail && compact;
  const closeAndNavigate = () => {
    setOpen(false);
    onNavigate?.();
  };

  const triggerElement = (
    <PopoverTrigger
      data-testid="account-menu-trigger"
      aria-busy={showSkeleton || undefined}
      title={isTopBar || isRail || isCompact ? (showSkeleton ? t('account') : compactLabel) : undefined}
      className={
        isTopBar
          ? 'group/account inline-flex h-8 max-w-52 items-center gap-1.5 rounded-lg px-2 text-left outline-none hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 data-popup-open:bg-sidebar-accent lg:min-w-28'
          : isRail
            ? compact
              ? 'group/account flex min-h-[42px] w-full shrink-0 items-center justify-center rounded-xl transition-colors outline-none hover:bg-foreground/[0.06] focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset data-popup-open:bg-foreground/[0.08] motion-reduce:transition-none'
              : 'group/account flex h-10 w-full shrink-0 items-center gap-2.5 rounded-xl px-2.5 text-left transition-colors outline-none hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 data-popup-open:bg-sidebar-accent motion-reduce:transition-none'
            : isCompact
              ? 'flex size-9 items-center justify-center rounded-lg outline-none hover:bg-sidebar-accent focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 data-popup-open:bg-sidebar-accent'
              : 'group/account flex min-h-11 w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left outline-none hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 data-popup-open:bg-sidebar-accent md:min-h-10'
      }
    >
      {isTopBar ? (
        showSkeleton ? (
          <>
            <span className="sr-only">{t('account')}</span>
            <span
              aria-hidden="true"
              data-testid="account-menu-skeleton"
              className="size-6 shrink-0 animate-pulse bg-muted/70 rounded-full motion-reduce:animate-none"
            />
            <span
              aria-hidden="true"
              className="hidden h-3.5 w-16 shrink-0 animate-pulse rounded bg-muted/70 motion-reduce:animate-none lg:inline-block"
            />
            <NavIcon
              name="expand"
              className="ml-auto size-3.5 shrink-0 text-muted-foreground"
            />
          </>
        ) : (
          <>
            <span className="sr-only">{`${t('account')}: ${email ? `${email} · ` : ''}`}</span>
            <span aria-hidden="true" className="grid size-6 shrink-0 place-items-center bg-primary/15 text-xs font-semibold text-primary rounded-full">
              {initial}
            </span>
            <span className="hidden min-w-0 flex-1 truncate text-xs font-medium text-foreground lg:inline">
              {orgName}
            </span>
            <span className="sr-only lg:hidden">{orgName}</span>
            <NavIcon
              name="expand"
              className="ml-auto size-3.5 shrink-0 text-muted-foreground transition-transform group-data-popup-open/account:rotate-180 motion-reduce:transition-none"
            />
          </>
        )
      ) : isRail ? (
        compact ? (
          showSkeleton ? (
            <>
              <span className="sr-only">{t('account')}</span>
              <span
                aria-hidden="true"
                data-testid="account-menu-skeleton"
                className="size-8 shrink-0 animate-pulse bg-muted/70 rounded-full motion-reduce:animate-none"
              />
            </>
          ) : (
            <>
              <span className="sr-only">{`${t('account')}: ${compactLabel}`}</span>
              <span aria-hidden="true" className="grid size-8 shrink-0 place-items-center bg-primary/15 text-xs font-semibold text-primary rounded-full">
                {initial}
              </span>
            </>
          )
        ) : showSkeleton ? (
          <>
            <span className="sr-only">{t('account')}</span>
            <span
              aria-hidden="true"
              data-testid="account-menu-skeleton"
              className="size-7 shrink-0 animate-pulse bg-muted/70 rounded-full motion-reduce:animate-none"
            />
            <span
              aria-hidden="true"
              className="h-3.5 w-20 shrink-0 animate-pulse rounded bg-muted/70 motion-reduce:animate-none"
            />
            <NavIcon
              name="expand"
              className="ml-auto size-3.5 shrink-0 text-muted-foreground"
            />
          </>
        ) : (
          <>
            <span className="sr-only">{t('account')}: </span>
            <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center bg-primary/15 text-xs font-semibold text-primary rounded-full">
              {initial}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-xs font-medium text-foreground">
                {orgName}
              </span>
              {email && (
                <span className="block truncate text-xs text-muted-foreground">
                  {email}
                </span>
              )}
            </span>
            <NavIcon
              name="expand"
              className="ml-auto size-3.5 shrink-0 text-muted-foreground transition-transform group-data-popup-open/account:rotate-180 motion-reduce:transition-none"
            />
          </>
        )
      ) : isCompact ? (
        <>
          <span className="sr-only">{`${t('account')}: ${compactLabel}`}</span>
          <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center bg-primary/15 text-xs font-semibold text-primary rounded-full">
            {initial}
          </span>
        </>
      ) : (
        <>
          <span className="sr-only">{t('account')}: </span>
          <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center bg-primary/15 text-xs font-semibold text-primary rounded-full">
            {initial}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-xs font-medium text-foreground" title={email}>
              {email ?? t('account')}
            </span>{' '}
            <span className="block truncate text-xs text-muted-foreground" title={orgName}>
              {orgName}
            </span>
          </span>
          <NavIcon
            name="expand"
            className="shrink-0 text-muted-foreground transition-transform group-data-popup-open/account:rotate-180 motion-reduce:transition-none"
          />
        </>
      )}
    </PopoverTrigger>
  );

  return (
    <div
      ref={host}
      className={
        isTopBar
          ? 'relative shrink-0'
          : isRail
            ? 'relative w-full shrink-0'
            : isCompact
              ? 'mt-1 flex w-full shrink-0 justify-center border-t pt-1.5'
              : 'mt-3 shrink-0 border-t pt-2'
      }
    >
      <Popover open={open} onOpenChange={setOpen}>
        {isRail && compact ? (
          <Tooltip>
            <TooltipTrigger render={triggerElement} />
            <TooltipContent side="right">{showSkeleton ? t('account') : compactLabel}</TooltipContent>
          </Tooltip>
        ) : (
          triggerElement
        )}
        <PopoverContent
          container={host}
          side={isTopBar ? 'bottom' : isRail || isCompact ? 'right' : 'top'}
          align={isTopBar || isRail || isCompact ? 'end' : 'start'}
          sideOffset={8}
          aria-label={t('account')}
          className="w-72 p-3"
          data-testid="account-popover"
        >
          <AccountPanel
            slug={slug}
            orgs={orgs}
            email={email}
            onNavigate={closeAndNavigate}
            onSignOut={() => {
              setOpen(false);
              void signOut();
            }}
          />
        </PopoverContent>
      </Popover>
    </div>
  );
}

// The phone's menu (issue #1245, #7771): a left-aligned Base UI Sheet with the same content as the sidebar.
// Escape and backdrop click close it and return focus to the menu button.
export function NavDrawer({ open, onOpenChange, children }: { open: boolean; onOpenChange: (open: boolean) => void; children: ReactNode }) {
  const t = useTranslations('nav');
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="left"
        showCloseButton={false}
        closeLabel={t('closeMenu')}
        aria-label={t('menu')}
        className="w-[min(20rem,90vw)] max-w-none overflow-hidden bg-sidebar p-0 text-foreground sm:max-w-none"
      >
        <div className="flex h-full flex-col px-3 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))]">
          <div className="mb-4 flex items-center justify-between px-2">
            <Logo />
            <SheetClose
              aria-label={t('closeMenu')}
              className="grid size-11 place-items-center rounded-lg text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              <NavIcon name="close" className="size-5" />
            </SheetClose>
          </div>
          {open && children}
        </div>
      </SheetContent>
    </Sheet>
  );
}
