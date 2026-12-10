import { useEffect, useId, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode, type Ref } from 'react';
import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLinkItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@ludy/ui/components/dropdown-menu';
import { NavIcon, type NavIconName } from '@ludy/ui/components/nav-icon';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Sheet, SheetClose, SheetContent } from '@ludy/ui/components/sheet';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import { LocaleSwitcher } from '../i18n/provider.tsx';
import { APP_ICON, menuIcon } from '../lib/menu-icons.ts';
import {
  ADMIN_ITEMS,
  BELL_ITEM,
  SETTINGS_ITEMS,
  TOP_ITEMS,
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
import { installedItems } from '../lib/modules.ts';
import { installedModules } from '../lib/org-modules.ts';
import type { QuickCreateItem } from '../lib/quick-create.ts';
import { signOut } from '../lib/session-actions.ts';
import { hasSecondaryNav } from '../lib/sidebar-rail.ts';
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
import {
  activeEngageContactsItem,
  activeEngageInboxBucket,
  activeEngageSocialItem,
  useEngageSidebarGroupExpanded,
} from '../lib/engage-nav-prefs.ts';
import {
  activeFinanceBooksItem,
  activeFinanceDocumentsItem,
  activeFinanceSalesItem,
  activeFinanceStockItem,
  activeFinanceTaxItem,
  useFinanceSidebarGroupExpanded,
} from '../lib/finance-nav-prefs.ts';
import type { ProjectViewMode } from '../lib/projects.ts';
import { AppSidebarTree } from './app-sidebar-tree.tsx';
import { ProjectNavCustomizeDialog } from './project-nav-customize-dialog.tsx';
import { StatusLink } from './status-link.tsx';
import { SupportLink } from './support-link.tsx';
import { EntitySwitcher } from './entity-switcher.tsx';
import { QuickCreateMenu } from './quick-create-menu.tsx';
import { ThemeSwitcher } from './theme-switcher.tsx';
import { Logo } from './ui.tsx';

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
  notesEnabled?: boolean | undefined;
  orgs: readonly { orgId: string; slug: string; name: string }[];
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

// Resolves the optimistic pathname when a sidebar navigation is in flight, falling back to the router's pathname (#7905).
export function resolveOptimisticPath(pathname: string, pendingPath: string | null): string {
  return pendingPath ?? pathname;
}

const railItemClass = (selected: boolean) =>
  `relative flex min-h-14 w-14 flex-col items-center justify-center gap-0.5 rounded-lg px-0.5 py-1.5 text-center text-xs leading-tight hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-10 md:py-0.5 md:leading-[1.15] ${selected ? 'bg-primary/15 font-medium text-primary hover:text-primary' : 'text-muted-foreground hover:text-foreground'}`;

// What the desktop sidebar and mobile phone drawer hold (#1245, #1528, #4926, #7958):
// Desktop (>= md) rail holds navigation destinations (`Tổng quan`, active org Apps, and bottom-pinned `Cài đặt`) with constant md:py-3 padding,
// while GlobalTopBar owns Logo, `[` toggle, Search, Vy, `+`, Bell, AI meter, and AccountPopover.
// Mobile drawer (< md) holds the full rail (including Bell & Settings), Search, `+`, submenu, and AccountPopover with >= 44px targets.
export function ShellNav({
  slug,
  apps,
  app,
  settingsItems,
  appDots,
  badges,
  sidebarProjects,
  sidebarMyWork,
  sidebarNotes,
  sidebarEngage,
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
}: ShellNavProps) {
  const t = useTranslations('nav');
  const tp = useTranslations('palette');
  const tmw = useTranslations('myWork');
  const navigate = useNavigate();
  const groupIdBase = useId();
  const hasBadge = (items: readonly NavItem[]) => items.some((item) => Boolean(badges[item.label]));
  // Exactly one item is marked current: the one of the longest path that holds the screen, a tab keeping its menu item (#3225).
  // The router's own fuzzy match would also mark Engage's Posts (`social`) on the Inbox (`social/inbox`), so it is turned off below.
  const { pathname, searchStr } = useLocation();
  const [pendingPath, setPendingPath] = useState<string | null>(null);
  useEffect(() => {
    setPendingPath(null);
  }, [pathname]);
  useEffect(() => {
    if (pendingPath === null) return;
    const timer = setTimeout(() => {
      setPendingPath(null);
    }, PENDING_NAV_RESET_MS);
    return () => clearTimeout(timer);
  }, [pendingPath]);
  const effectivePathname = resolveOptimisticPath(pathname, pendingPath);
  const effectiveApp = pendingPath ? appOfPath(pendingPath) : app;
  const current = effectiveApp === null ? undefined : apps.find((a) => a.id === effectiveApp);
  const currentTo = currentMenuItem(effectivePathname);
  const settingsSelected = current === undefined && isSettingsPath(effectivePathname);
  const hasSecondary = hasSecondaryNav(effectiveApp, apps, effectivePathname);
  const railOnly = mode === 'sidebar' && (!hasSecondary || secondaryCollapsed);
  const isDrawer = mode === 'drawer';
  const markPendingPath = (targetPath: string, event: ClickModifierEvent) => {
    if (isPlainLeftClick(event) && targetPath !== pathname) {
      setPendingPath(targetPath);
    }
  };
  const encodedSlug = encodeURIComponent(slug);
  const resolveRoutePath = (to: string) => to.replaceAll('$slug', encodedSlug);
  const [projectNavMode] = useProjectNavMode();
  const [automationsTabEnabled] = useProjectAutomationsTabEnabled();
  const [projectsExpanded, setProjectsExpanded] = useProjectsSidebarExpanded();
  const [myWorkExpanded, setMyWorkExpanded] = useMyWorkSidebarExpanded();
  const [notesExpanded, setNotesExpanded] = useNotesSidebarExpanded();
  const [engageInboxExpanded, setEngageInboxExpanded] = useEngageSidebarGroupExpanded('inbox');
  const [engageContactsExpanded, setEngageContactsExpanded] = useEngageSidebarGroupExpanded('contacts');
  const [engageSocialExpanded, setEngageSocialExpanded] = useEngageSidebarGroupExpanded('social');
  const [financeDocumentsExpanded, setFinanceDocumentsExpanded] = useFinanceSidebarGroupExpanded('documents');
  const [financeSalesExpanded, setFinanceSalesExpanded] = useFinanceSidebarGroupExpanded('sales');
  const [financeTaxExpanded, setFinanceTaxExpanded] = useFinanceSidebarGroupExpanded('tax');
  const [financeStockExpanded, setFinanceStockExpanded] = useFinanceSidebarGroupExpanded('stock');
  const [financeBooksExpanded, setFinanceBooksExpanded] = useFinanceSidebarGroupExpanded('books');
  const [customizeNavOpen, setCustomizeNavOpen] = useState(false);
  const activeProjectId = activeProjectIdFromPath(effectivePathname);
  const activeProjectView = useActiveProjectView(activeProjectId, searchStr);
  const onMyWorkRoute = isMyWorkPath(effectivePathname);
  const activeMyWorkNav = useActiveMyWorkNavSelection(effectivePathname, searchStr);
  const onNotesRoute = isNotesPath(effectivePathname);
  const activeNotesNav = useActiveNotesNavSelection(effectivePathname, searchStr);
  const activeEngageInbox = activeEngageInboxBucket(effectivePathname, searchStr);
  const activeEngageContacts = activeEngageContactsItem(effectivePathname);
  const activeEngageSocial = activeEngageSocialItem(effectivePathname);
  const activeFinanceDocuments = activeFinanceDocumentsItem(effectivePathname);
  const activeFinanceSales = activeFinanceSalesItem(effectivePathname);
  const activeFinanceTax = activeFinanceTaxItem(effectivePathname);
  const activeFinanceStock = activeFinanceStockItem(effectivePathname);
  const activeFinanceBooks = activeFinanceBooksItem(effectivePathname);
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
    current.groups.some((group) => group.items.some((item) => item.to === '/o/$slug/projects'));
  const accordionTabs: ReadonlyArray<{
    key: ProjectViewMode;
    label: string;
    icon: 'board' | 'comms' | 'filters' | 'file' | 'clock' | 'trendingUp' | 'link' | 'repeat';
    isActive: (v: string | null) => boolean;
  }> = [
    { key: 'board', label: t('projectTabs.workItems'), icon: 'board', isActive: (v) => !v || v === 'board' || v === 'list' || v === 'timeline' },
    { key: 'comms', label: t('projectTabs.comms'), icon: 'comms', isActive: (v) => v === 'comms' },
    { key: 'triage', label: t('projectTabs.triage'), icon: 'filters', isActive: (v) => v === 'triage' },
    ...(notesEnabled ? [{ key: 'notes' as const, label: t('projectTabs.notes'), icon: 'file' as const, isActive: (v: string | null) => v === 'notes' }] : []),
    { key: 'time', label: t('projectTabs.time'), icon: 'clock', isActive: (v) => v === 'time' },
    { key: 'analytics', label: t('projectTabs.analytics'), icon: 'trendingUp', isActive: (v) => v === 'analytics' },
    { key: 'portal', label: t('projectTabs.portal'), icon: 'link', isActive: (v) => v === 'portal' },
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
      void navigate({ to: '/o/$slug/my-work', params: { slug } });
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
      void navigate({ to: '/o/$slug/notes', params: { slug } });
    }
    onNavigate?.();
  };
  // The item rows of one group; the "Thêm" group draws the same rows (#4790).
  const itemRows = (items: readonly (NavItem | SettingsNavItem)[]) =>
    items.map((item) => {
      const badge = badges[item.label];
      const isCurrent = item.to === currentTo;
      const isProjectsRoot = item.to === '/o/$slug/projects' && current?.id === 'teamwork';
      const nestedProjects = isProjectsRoot && sidebarProjects && sidebarProjects.length > 0 ? sidebarProjects : null;
      const nestedListId = `${groupIdBase}-nested-projects`;
      const isMyWorkRoot = item.to === '/o/$slug/tasks' && current?.id === 'teamwork' && notesEnabled;
      const nestedMyWorkId = `${groupIdBase}-nested-my-work`;
      const isNotesRoot = item.to === '/o/$slug/notes' && current?.id === 'teamwork' && notesEnabled;
      const nestedNotesId = `${groupIdBase}-nested-notes`;
      const isEngageInboxRoot = item.to === '/o/$slug/social/inbox' && current?.id === 'engage';
      const nestedEngageInboxId = `${groupIdBase}-nested-engage-inbox`;
      const isEngageContactsRoot = item.to === '/o/$slug/contacts' && current?.id === 'engage';
      const nestedEngageContactsId = `${groupIdBase}-nested-engage-contacts`;
      const isEngageSocialRoot = item.to === '/o/$slug/social' && current?.id === 'engage';
      const nestedEngageSocialId = `${groupIdBase}-nested-engage-social`;
      const isFinanceApp = current?.id === 'finance';
      const isFinanceDocumentsRoot = item.to === '/o/$slug/inbox' && isFinanceApp;
      const isFinanceSalesRoot = item.to === '/o/$slug/sales-invoices' && isFinanceApp;
      const isFinanceTaxRoot = item.to === '/o/$slug/vat' && isFinanceApp;
      const isFinanceStockRoot = item.to === '/o/$slug/stock' && isFinanceApp;
      const isFinanceBooksRoot = item.to === '/o/$slug/journal' && isFinanceApp;
      const hasActiveMyWorkChild = isMyWorkRoot && myWorkExpanded && onMyWorkRoute && activeMyWorkNav !== null;
      const hasActiveNotesChild = isNotesRoot && notesExpanded && onNotesRoute && activeNotesNav !== null;
      const hasActiveNestedChild =
        (isProjectsRoot && Boolean(activeProjectId)) ||
        hasActiveMyWorkChild ||
        hasActiveNotesChild ||
        (isEngageInboxRoot && engageInboxExpanded && activeEngageInbox !== null) ||
        (isEngageContactsRoot && engageContactsExpanded && activeEngageContacts !== null) ||
        (isEngageSocialRoot && engageSocialExpanded && activeEngageSocial !== null) ||
        (isFinanceDocumentsRoot && financeDocumentsExpanded && activeFinanceDocuments !== null) ||
        (isFinanceSalesRoot && financeSalesExpanded && activeFinanceSales !== null) ||
        (isFinanceTaxRoot && financeTaxExpanded && activeFinanceTax !== null) ||
        (isFinanceStockRoot && financeStockExpanded && activeFinanceStock !== null) ||
        (isFinanceBooksRoot && financeBooksExpanded && activeFinanceBooks !== null);
      const engageInboxItems: ReadonlyArray<{
        key: 'new' | 'pending' | 'resolved';
        label: string;
        search: { status?: 'pending' | 'resolved' };
        count?: number | undefined;
      }> = [
        { key: 'new', label: t('engageSidebar.inboxNew'), search: {}, count: sidebarEngage?.newCount },
        { key: 'pending', label: t('engageSidebar.inboxPending'), search: { status: 'pending' }, count: sidebarEngage?.pendingCount },
        { key: 'resolved', label: t('engageSidebar.inboxResolved'), search: { status: 'resolved' } },
      ];
      const engageContactItems: ReadonlyArray<{
        key: 'contacts' | 'companies';
        to: '/o/$slug/contacts' | '/o/$slug/companies';
        label: string;
        testId: string;
      }> = [
        { key: 'contacts', to: '/o/$slug/contacts', label: t('engageSidebar.contactsPeople'), testId: 'sidebar-engage-contacts-people' },
        { key: 'companies', to: '/o/$slug/companies', label: t('engageSidebar.contactsCompanies'), testId: 'sidebar-engage-contacts-companies' },
      ];
      const engageSocialItems: ReadonlyArray<{
        key: 'calendar' | 'channels' | 'ideas' | 'bio' | 'feeds';
        to: '/o/$slug/social' | '/o/$slug/social/channels' | '/o/$slug/social/ideas' | '/o/$slug/social/bio' | '/o/$slug/social/feeds';
        label: string;
        icon: 'calendar' | 'link' | 'sparkles' | 'file' | 'list';
      }> = [
        { key: 'calendar', to: '/o/$slug/social', label: t('engageSidebar.socialCalendar'), icon: 'calendar' },
        { key: 'channels', to: '/o/$slug/social/channels', label: t('engageSidebar.socialChannels'), icon: 'link' },
        { key: 'ideas', to: '/o/$slug/social/ideas', label: t('engageSidebar.socialIdeas'), icon: 'sparkles' },
        { key: 'bio', to: '/o/$slug/social/bio', label: t('engageSidebar.socialBio'), icon: 'file' },
        { key: 'feeds', to: '/o/$slug/social/feeds', label: t('engageSidebar.socialFeeds'), icon: 'list' },
      ];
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
      const rootLink = (
        <Link
          to={item.to}
          params={{ slug }}
          {...(isFinanceApp ? { preload: 'intent' as const } : {})}
          onClick={(event) => {
            markPendingPath(resolveRoutePath(item.to), event);
            onNavigate?.();
          }}
          className={`flex min-h-11 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-3 py-1.5 text-sm hover:bg-sidebar-accent hover:text-foreground md:min-h-0 md:py-0.5 ${isCurrent && !hasActiveNestedChild ? 'bg-primary/15 text-foreground' : isCurrent && hasActiveNestedChild ? 'font-medium text-foreground' : 'text-muted-foreground'}`}
          activeOptions={{ exact: true }}
          {...(isCurrent && !activeProjectId && !hasActiveMyWorkChild && !hasActiveNotesChild ? { 'aria-current': 'page' as const } : {})}
        >
          <NavIcon name={menuIcon(item.label)} />
          <span className="min-w-0 flex-1 truncate">{t(IN_MENU_LABEL[item.label as NavLabel] ?? item.label)}</span>
          {badge ? <span className="rounded-full bg-primary px-1.5 text-xs text-primary-foreground tabular-nums">{badge}</span> : null}
        </Link>
      );

      type FinanceChildEntry = {
        key: string;
        to:
          | '/o/$slug/inbox'
          | '/o/$slug/documents'
          | '/o/$slug/vouchers'
          | '/o/$slug/sales-invoices'
          | '/o/$slug/customers'
          | '/o/$slug/payment-reminders'
          | '/o/$slug/vat'
          | '/o/$slug/portal-invoices'
          | '/o/$slug/household'
          | '/o/$slug/stock'
          | '/o/$slug/marketplace'
          | '/o/$slug/journal'
          | '/o/$slug/ledger'
          | '/o/$slug/fixed-assets';
        label: string;
        icon: NavIconName;
        testId: string;
        active: boolean;
      };
      const renderFinanceTree = (config: {
        groupKey: string;
        expanded: boolean;
        onExpandedChange: (next: boolean) => void;
        toggleLabel: string;
        entries: readonly FinanceChildEntry[];
      }) => (
        <li key={item.to}>
          <AppSidebarTree
            treeId={`finance:${config.groupKey}`}
            expanded={config.expanded}
            onExpandedChange={config.onExpandedChange}
            toggleLabel={config.toggleLabel}
            toggleTestId={`sidebar-finance-${config.groupKey}-toggle`}
            listTestId={`sidebar-finance-${config.groupKey}-list`}
            listId={`${groupIdBase}-nested-finance-${config.groupKey}`}
            trigger={rootLink}
          >
            {config.entries.map((entry) => (
              <li key={entry.key}>
                <Link
                  to={entry.to}
                  params={{ slug }}
                  preload="intent"
                  onClick={onNavigate}
                  data-testid={entry.testId}
                  data-active={entry.active ? 'true' : undefined}
                  className={cn(
                    'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:py-0.5',
                    entry.active ? 'bg-primary/15 font-medium text-foreground' : 'text-muted-foreground',
                  )}
                  activeOptions={{ exact: true }}
                  activeProps={{ 'aria-current': 'location' as const }}
                  {...(entry.active ? { 'aria-current': 'location' as const } : {})}
                >
                  <NavIcon name={entry.icon} className="size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                </Link>
              </li>
            ))}
          </AppSidebarTree>
        </li>
      );

      if (isFinanceDocumentsRoot) {
        return renderFinanceTree({
          groupKey: 'documents',
          expanded: financeDocumentsExpanded,
          onExpandedChange: setFinanceDocumentsExpanded,
          toggleLabel: t('financeSidebar.toggleDocuments'),
          entries: [
            { key: 'inbox', to: '/o/$slug/inbox', label: t('financeSidebar.documentsInbox'), icon: 'inbox', testId: 'sidebar-finance-documents-inbox', active: activeFinanceDocuments === 'inbox' },
            { key: 'documents', to: '/o/$slug/documents', label: t('financeSidebar.documentsAll'), icon: 'documents', testId: 'sidebar-finance-documents-all', active: activeFinanceDocuments === 'documents' },
            { key: 'vouchers', to: '/o/$slug/vouchers', label: t('financeSidebar.documentsVouchers'), icon: 'vouchers', testId: 'sidebar-finance-documents-vouchers', active: activeFinanceDocuments === 'vouchers' },
          ],
        });
      }

      if (isFinanceSalesRoot) {
        return renderFinanceTree({
          groupKey: 'sales',
          expanded: financeSalesExpanded,
          onExpandedChange: setFinanceSalesExpanded,
          toggleLabel: t('financeSidebar.toggleSales'),
          entries: [
            { key: 'salesInvoices', to: '/o/$slug/sales-invoices', label: t('financeSidebar.salesInvoices'), icon: 'salesInvoices', testId: 'sidebar-finance-sales-invoices', active: activeFinanceSales === 'salesInvoices' },
            { key: 'customers', to: '/o/$slug/customers', label: t('financeSidebar.salesCustomers'), icon: 'customers', testId: 'sidebar-finance-sales-customers', active: activeFinanceSales === 'customers' },
            { key: 'paymentReminders', to: '/o/$slug/payment-reminders', label: t('financeSidebar.salesReminders'), icon: 'alerts', testId: 'sidebar-finance-sales-reminders', active: activeFinanceSales === 'paymentReminders' },
          ],
        });
      }

      if (isFinanceTaxRoot) {
        return renderFinanceTree({
          groupKey: 'tax',
          expanded: financeTaxExpanded,
          onExpandedChange: setFinanceTaxExpanded,
          toggleLabel: t('financeSidebar.toggleTax'),
          entries: [
            { key: 'vat', to: '/o/$slug/vat', label: t('financeSidebar.taxVat'), icon: 'vat', testId: 'sidebar-finance-tax-vat', active: activeFinanceTax === 'vat' },
            { key: 'portalInvoices', to: '/o/$slug/portal-invoices', label: t('financeSidebar.taxPortal'), icon: 'portalList', testId: 'sidebar-finance-tax-portal', active: activeFinanceTax === 'portalInvoices' },
            { key: 'household', to: '/o/$slug/household', label: t('financeSidebar.taxHousehold'), icon: 'appHome', testId: 'sidebar-finance-tax-household', active: activeFinanceTax === 'household' },
          ],
        });
      }

      if (isFinanceStockRoot) {
        return renderFinanceTree({
          groupKey: 'stock',
          expanded: financeStockExpanded,
          onExpandedChange: setFinanceStockExpanded,
          toggleLabel: t('financeSidebar.toggleStock'),
          entries: [
            { key: 'stock', to: '/o/$slug/stock', label: t('financeSidebar.stockLevels'), icon: 'stock', testId: 'sidebar-finance-stock-levels', active: activeFinanceStock === 'stock' },
            { key: 'marketplace', to: '/o/$slug/marketplace', label: t('financeSidebar.stockMarketplace'), icon: 'settingsSales', testId: 'sidebar-finance-stock-marketplace', active: activeFinanceStock === 'marketplace' },
          ],
        });
      }

      if (isFinanceBooksRoot) {
        return renderFinanceTree({
          groupKey: 'books',
          expanded: financeBooksExpanded,
          onExpandedChange: setFinanceBooksExpanded,
          toggleLabel: t('financeSidebar.toggleBooks'),
          entries: [
            { key: 'journal', to: '/o/$slug/journal', label: t('financeSidebar.booksJournal'), icon: 'journal', testId: 'sidebar-finance-books-journal', active: activeFinanceBooks === 'journal' },
            { key: 'ledger', to: '/o/$slug/ledger', label: t('financeSidebar.booksLedger'), icon: 'ledger', testId: 'sidebar-finance-books-ledger', active: activeFinanceBooks === 'ledger' },
            { key: 'fixedAssets', to: '/o/$slug/fixed-assets', label: t('financeSidebar.booksFixedAssets'), icon: 'fixedAssets', testId: 'sidebar-finance-books-fixed-assets', active: activeFinanceBooks === 'fixedAssets' },
          ],
        });
      }

      if (isEngageInboxRoot) {
        return (
          <li key={item.to}>
            <AppSidebarTree
              treeId="engage:inbox"
              expanded={engageInboxExpanded}
              onExpandedChange={setEngageInboxExpanded}
              toggleLabel={t('engageSidebar.toggleInbox')}
              toggleTestId="sidebar-engage-inbox-toggle"
              listTestId="sidebar-engage-inbox-list"
              listId={nestedEngageInboxId}
              trigger={rootLink}
            >
              {engageInboxItems.map((bucket) => {
                const isBucketActive = activeEngageInbox === bucket.key;
                const href = `/o/${encodeURIComponent(slug)}/social/inbox${bucket.search.status ? `?status=${bucket.search.status}` : ''}`;
                return (
                  <li key={bucket.key}>
                    <a
                      href={href}
                      onClick={(event) => {
                        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) {
                          return;
                        }
                        event.preventDefault();
                        void navigate({ to: '/o/$slug/social/inbox', params: { slug }, search: bucket.search });
                        onNavigate?.();
                      }}
                      data-testid={`sidebar-engage-inbox-${bucket.key}`}
                      data-active={isBucketActive ? 'true' : undefined}
                      className={cn(
                        'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:py-0.5',
                        isBucketActive ? 'bg-primary/15 font-medium text-foreground' : 'text-muted-foreground',
                      )}
                      {...(isBucketActive ? { 'aria-current': 'location' as const } : {})}
                    >
                      {bucket.key === 'new' ? (
                        <NavIcon name="inbox" className="size-3.5 shrink-0" />
                      ) : (
                        <ProjectIcon name={bucket.key === 'pending' ? 'clock' : 'check'} className="size-3.5 shrink-0" />
                      )}
                      <span className="min-w-0 flex-1 truncate">{bucket.label}</span>
                      {typeof bucket.count === 'number' && bucket.count > 0 && (
                        <span className="text-xs text-subtle-foreground tabular-nums">{bucket.count}</span>
                      )}
                    </a>
                  </li>
                );
              })}
            </AppSidebarTree>
          </li>
        );
      }

      if (isEngageContactsRoot) {
        return (
          <li key={item.to}>
            <AppSidebarTree
              treeId="engage:contacts"
              expanded={engageContactsExpanded}
              onExpandedChange={setEngageContactsExpanded}
              toggleLabel={t('engageSidebar.toggleContacts')}
              toggleTestId="sidebar-engage-contacts-toggle"
              listTestId="sidebar-engage-contacts-list"
              listId={nestedEngageContactsId}
              trigger={rootLink}
            >
              {engageContactItems.map((entry) => {
                const isEntryActive = activeEngageContacts === entry.key;
                const href = entry.to.replace('$slug', encodeURIComponent(slug));
                return (
                  <li key={entry.key}>
                    <a
                      href={href}
                      onClick={(event) => {
                        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) {
                          return;
                        }
                        event.preventDefault();
                        void navigate({ to: entry.to, params: { slug } });
                        onNavigate?.();
                      }}
                      data-testid={entry.testId}
                      data-active={isEntryActive ? 'true' : undefined}
                      className={cn(
                        'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:py-0.5',
                        isEntryActive ? 'bg-primary/15 font-medium text-foreground' : 'text-muted-foreground',
                      )}
                      {...(isEntryActive ? { 'aria-current': 'location' as const } : {})}
                    >
                      {entry.key === 'contacts' ? (
                        <ProjectIcon name="user" className="size-3.5 shrink-0" />
                      ) : (
                        <NavIcon name="companies" className="size-3.5 shrink-0" />
                      )}
                      <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                    </a>
                  </li>
                );
              })}
            </AppSidebarTree>
          </li>
        );
      }

      if (isEngageSocialRoot) {
        return (
          <li key={item.to}>
            <AppSidebarTree
              treeId="engage:social"
              expanded={engageSocialExpanded}
              onExpandedChange={setEngageSocialExpanded}
              toggleLabel={t('engageSidebar.toggleSocial')}
              toggleTestId="sidebar-engage-social-toggle"
              listTestId="sidebar-engage-social-list"
              listId={nestedEngageSocialId}
              trigger={rootLink}
            >
              {engageSocialItems.map((entry) => {
                const isEntryActive = activeEngageSocial === entry.key;
                const href = entry.to.replace('$slug', encodeURIComponent(slug));
                return (
                  <li key={entry.key}>
                    <a
                      href={href}
                      onClick={(event) => {
                        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) {
                          return;
                        }
                        event.preventDefault();
                        void navigate({ to: entry.to, params: { slug } });
                        onNavigate?.();
                      }}
                      data-testid={`sidebar-engage-social-${entry.key}`}
                      data-active={isEntryActive ? 'true' : undefined}
                      className={cn(
                        'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:py-0.5',
                        isEntryActive ? 'bg-primary/15 font-medium text-foreground' : 'text-muted-foreground',
                      )}
                      {...(isEntryActive ? { 'aria-current': 'location' as const } : {})}
                    >
                      <ProjectIcon name={entry.icon} className="size-3.5 shrink-0" />
                      <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                    </a>
                  </li>
                );
              })}
            </AppSidebarTree>
          </li>
        );
      }

      if (isMyWorkRoot) {
        return (
          <li key={item.to}>
            <AppSidebarTree
              treeId="teamwork:my-work"
              expanded={myWorkExpanded}
              onExpandedChange={setMyWorkExpanded}
              toggleLabel={t('myWorkSidebar.toggleList')}
              toggleTestId="sidebar-my-work-toggle"
              listTestId="sidebar-my-work-list"
              listId={nestedMyWorkId}
              trigger={rootLink}
            >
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
                        'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:py-0.5',
                        isBucketActive ? 'bg-primary/15 font-medium text-foreground' : 'text-muted-foreground',
                      )}
                      {...(isBucketActive ? { 'aria-current': 'page' as const } : {})}
                    >
                      <ProjectIcon name={bucket.icon} className="size-3.5 shrink-0" />
                      <span className="min-w-0 flex-1 truncate">{bucket.label}</span>
                      {typeof bucket.count === 'number' && bucket.count > 0 && (
                        <span className="text-xs text-subtle-foreground tabular-nums">{bucket.count}</span>
                      )}
                    </a>
                  </li>
                );
              })}
              {sidebarMyWork && sidebarMyWork.lists.length > 0 && (
                <>
                  <li aria-hidden="true" className="px-2 pt-1.5 pb-0.5 text-xs font-medium tracking-wide text-subtle-foreground uppercase">
                    {t('myWorkSidebar.listsHeading')}
                  </li>
                  {sidebarMyWork.lists.map((todoList) => {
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
                            'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:py-0.5',
                            isListActive ? 'bg-primary/15 font-medium text-foreground' : 'text-muted-foreground',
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
                            <span className="text-xs text-subtle-foreground tabular-nums">{todoList.openCount}</span>
                          )}
                        </a>
                      </li>
                    );
                  })}
                </>
              )}
            </AppSidebarTree>
          </li>
        );
      }

      if (isNotesRoot) {
        return (
          <li key={item.to}>
            <AppSidebarTree
              treeId="teamwork:notes"
              expanded={notesExpanded}
              onExpandedChange={setNotesExpanded}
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
                        'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:py-0.5',
                        isBucketActive ? 'bg-primary/15 font-medium text-foreground' : 'text-muted-foreground',
                      )}
                      {...(isBucketActive ? { 'aria-current': 'page' as const } : {})}
                    >
                      <ProjectIcon name={bucket.icon} className="size-3.5 shrink-0" />
                      <span className="min-w-0 flex-1 truncate">{bucket.label}</span>
                      {typeof bucket.count === 'number' && bucket.count > 0 && (
                        <span className="text-xs text-subtle-foreground tabular-nums">{bucket.count}</span>
                      )}
                    </a>
                  </li>
                );
              })}
              {sidebarNotes && sidebarNotes.notebooks.length > 0 && (
                <>
                  <li aria-hidden="true" className="px-2 pt-1.5 pb-0.5 text-xs font-medium tracking-wide text-subtle-foreground uppercase">
                    {t('notesSidebar.notebooksHeading')}
                  </li>
                  {sidebarNotes.notebooks.map((notebook) => {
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
                            'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:py-0.5',
                            isNotebookActive ? 'bg-primary/15 font-medium text-foreground' : 'text-muted-foreground',
                          )}
                          {...(isNotebookActive ? { 'aria-current': 'page' as const } : {})}
                        >
                          <ProjectIcon name="folderTree" className="size-3.5 shrink-0" />
                          <span className="min-w-0 flex-1 truncate" title={displayLabel}>
                            {notebook.name}
                          </span>
                          {typeof notebook.noteCount === 'number' && notebook.noteCount > 0 && (
                            <span className="text-xs text-subtle-foreground tabular-nums">{notebook.noteCount}</span>
                          )}
                        </a>
                      </li>
                    );
                  })}
                </>
              )}
            </AppSidebarTree>
          </li>
        );
      }

      if (nestedProjects) {
        return (
          <li key={item.to}>
            <AppSidebarTree
              treeId="teamwork:projects"
              expanded={projectsExpanded}
              onExpandedChange={setProjectsExpanded}
              toggleLabel={t('projectNavCustomize.toggleProjectsList')}
              toggleTestId="sidebar-projects-toggle"
              listTestId="sidebar-projects-list"
              listId={nestedListId}
              trigger={rootLink}
            >
              {nestedProjects.map((proj) => {
                const isProjActive = activeProjectId === proj.id;
                const projExpanded = projectNavMode === 'accordion' && isProjectAccordionExpanded(proj.id);
                const projSubListId = `${groupIdBase}-proj-${proj.id}`;
                const projectTrigger = (
                  <Link
                    to="/o/$slug/projects/$id"
                    params={{ slug, id: proj.id }}
                    onClick={(event) => {
                      markPendingPath(`/o/${encodedSlug}/projects/${encodeURIComponent(proj.id)}`, event);
                      onNavigate?.();
                    }}
                    data-testid={`sidebar-project-item-${proj.id}`}
                    className={cn(
                      'flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1 text-xs hover:bg-sidebar-accent hover:text-foreground md:min-h-7 md:py-0.5',
                      isProjActive ? 'bg-primary/15 font-medium text-foreground' : 'text-muted-foreground',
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
                        const tabHref = `/o/${encodeURIComponent(slug)}/projects/${encodeURIComponent(proj.id)}${tab.key === 'board' ? '' : `?view=${tab.key}`}`;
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
                                  void navigate({ to: '/o/$slug/projects/$id', params: { slug, id: proj.id } });
                                }
                                onNavigate?.();
                              }}
                              data-testid={`sidebar-project-tab-${proj.id}-${tab.key}`}
                              className={cn(
                                'flex min-h-11 items-center gap-2 rounded-md px-2 py-1 text-xs hover:bg-sidebar-accent hover:text-foreground md:min-h-6 md:py-0.5',
                                tabActive ? 'bg-primary/10 font-medium text-primary' : 'text-muted-foreground',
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
  const menuTitle = current ? t(`appNames.${current.id}`) : settingsSelected ? t('settings') : null;
  const menuGroups: ReadonlyArray<{ id: string; heading: HeadedGroupId | null; ariaLabel?: string; items: readonly (NavItem | SettingsNavItem)[] }> = current
    ? current.groups.map((group) => {
        const heading = isHeadedGroup(group.id) ? group.id : null;
        return {
          id: group.id,
          heading,
          ...(heading && group.id !== MORE_GROUP ? {} : { ariaLabel: t(`appNames.${current.id}`) }),
          items: group.items,
        };
      })
    : [];
  const railLink = (item: NavItem, name: string, badge?: string | number | null) => (
    <li key={item.to}>
      <Link
        to={item.to}
        params={{ slug }}
        onClick={(event) => {
          markPendingPath(resolveRoutePath(item.to), event);
          onNavigate?.();
        }}
        className={railItemClass(item.to === currentTo)}
        activeOptions={{ exact: true }}
        {...(item.to === currentTo ? { 'aria-current': 'page' as const } : {})}
      >
        <NavIcon name={menuIcon(item.label)} className="size-5 md:size-4" />
        <span className="whitespace-nowrap">{name}</span>
        {badge ? <span className="absolute top-1.5 right-2.5 size-2 rounded-full bg-primary md:top-1" aria-hidden="true" /> : null}
      </Link>
    </li>
  );
  return (
    // One landmark for the whole menu, the switcher included, so "the menu" is one place for a screen reader.
    // On a phone the whole column scrolls as one (rail, menu, account; #3588): the nav scrolls, and the row inside it is at least as high as
    // the drawer and as high as its content, so a long menu (Tài chính has four groups) is never cut off behind the account block. From md
    // up the row vanishes (`contents`) and the sidebar keeps constant md:py-3 vertical padding across all routes (#4926).
    <nav aria-label={t('menu')} className="flex min-h-0 min-w-0 flex-1 max-md:items-start max-md:overflow-y-auto">
      <div className="flex min-w-0 flex-1 max-md:min-h-full md:contents">
        <div className={cn('flex min-h-0 shrink-0 flex-col py-3 md:py-3', railOnly ? 'w-full' : 'w-16 border-r')}>
          <ul aria-label={t('appsLabel')} className="flex min-h-0 flex-col items-center gap-1 md:flex-1 md:gap-0.5 md:overflow-y-auto">
            {TOP_ITEMS.map((item) => railLink(item, t(item.label)))}
            {apps.map((a) => {
              const selected = a.id === current?.id;
              return (
                <li key={a.id}>
                  <Link
                    to={a.home}
                    params={{ slug }}
                    onClick={(event) => {
                      markPendingPath(resolveRoutePath(a.home), event);
                    }}
                    // Switching apps keeps the phone drawer open, so the new app's menu is there to pick from.
                    aria-current={selected ? 'true' : undefined}
                    className={railItemClass(selected)}
                  >
                    <NavIcon name={APP_ICON[a.id]} className="size-5 md:size-4" />
                    <span className="whitespace-nowrap">{t(`apps.${a.id}`)}</span>
                    {(hasBadge(a.groups.flatMap((g) => g.items)) || appDots?.[a.id] === true) && <span className="absolute top-1.5 right-2.5 size-2 rounded-full bg-primary md:top-1" aria-hidden="true" />}
                  </Link>
                </li>
              );
            })}
          </ul>
          <div className="mt-auto flex shrink-0 flex-col items-center gap-1 pt-2">
            <ul className="flex flex-col items-center gap-1">
              {isDrawer && BELL_ITEM && railLink(BELL_ITEM, t('bell'), badges[BELL_ITEM.label] as string | number | null | undefined)}
              {ADMIN_ITEMS.map((item) => {
                if (item.to !== '/o/$slug/settings') return railLink(item, t(item.label));
                // Use a plain anchor with router navigate so TanStack Router does not overwrite aria-current="true"
                // to "page" on /o/<slug>/settings, and omit onNavigate so the phone drawer stays open (#4499, #7958).
                return (
                  <li key={item.to}>
                    <a
                      href={`/o/${encodeURIComponent(slug)}/settings`}
                      data-testid="rail-settings-link"
                      aria-current={settingsSelected ? 'true' : undefined}
                      onClick={(event) => {
                        if (!isPlainLeftClick(event)) return;
                        markPendingPath(resolveRoutePath(item.to), event);
                        event.preventDefault();
                        void navigate({ to: item.to, params: { slug } });
                      }}
                      className={railItemClass(settingsSelected)}
                    >
                      <NavIcon name={menuIcon(item.label)} className="size-5 md:size-4" />
                      <span className="whitespace-nowrap">{t(item.label)}</span>
                    </a>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
        {!railOnly && (
          <div ref={secondaryRef} className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 px-3 py-0 md:py-3">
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
            {/* On desktop Overview, Notifications, Audit and Personal Data there is no secondary menu, only the 80px rail (#3588, #4926, #6924);
                Apps and Settings show their contextual 208px menu. On a phone the nav drawer scrolls as one column. */}
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto max-md:overflow-y-visible">
              {menuTitle && (
                <p className="px-3 pb-1.5 text-sm font-semibold text-foreground">{menuTitle}</p>
              )}
              {settingsSelected ? (
                <section aria-label={t('settings')}>
                  {settingsPersonalItems.length > 0 && (
                    <div>
                      <p className="px-3 pb-1 text-xs font-medium text-subtle-foreground">{t('settingsGroups.personal')}</p>
                      <ul className="flex flex-col gap-0.5">{itemRows(settingsPersonalItems)}</ul>
                    </div>
                  )}
                  {settingsOrgItems.length > 0 && (
                    <div className={settingsPersonalItems.length > 0 ? 'mt-3 md:mt-2' : ''}>
                      <p className="px-3 pb-1 text-xs font-medium text-subtle-foreground">{t('settingsGroups.organization')}</p>
                      <ul className="flex flex-col gap-0.5">{itemRows(settingsOrgItems)}</ul>
                    </div>
                  )}
                </section>
              ) : (
                menuGroups.map((group, index) => {
                  const labelId = `${groupIdBase}-${group.id}`;
                  const sectionClass = index === 0 ? '' : 'mt-3 md:mt-2';
                  // An app whose only group is "Thêm" has nothing else to fold it under: its items show, no toggle.
                  if (group.id === MORE_GROUP && menuGroups.length > 1) {
                    // Keyed by app, so switching apps starts the next app's group folded.
                    return (
                      <MoreGroup key={`${current?.id}-${group.id}`} id={labelId} className={sectionClass} label={t('groups.more')} containsCurrent={group.items.some((item) => item.to === currentTo)} hasBadge={hasBadge(group.items as readonly NavItem[])}>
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
                        <p id={labelId} className="px-3 pb-1 text-xs font-medium text-subtle-foreground">
                          {t(`groups.${heading}`)}
                        </p>
                      )}
                      <ul className="flex flex-col gap-0.5">{itemRows(group.items)}</ul>
                    </section>
                  );
                })
              )}
            </div>
            {showProjectsCustomize && (
              <div className="border-t border-sidebar-border pt-2">
                <button
                  type="button"
                  onClick={() => setCustomizeNavOpen(true)}
                  data-testid="project-nav-customize-trigger"
                  className="flex min-h-11 w-full items-center gap-2 rounded-lg px-3 py-1.5 text-left text-xs font-medium text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:py-1"
                >
                  <ProjectIcon name="filters" className="size-3.5 shrink-0" />
                  <span className="truncate">{t('projectNavCustomize.trigger')}</span>
                </button>
                <ProjectNavCustomizeDialog open={customizeNavOpen} onOpenChange={setCustomizeNavOpen} />
              </div>
            )}
            {isDrawer && <AccountPopover slug={slug} orgs={orgs} email={email} variant="drawer" onNavigate={onNavigate} />}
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
        className="flex min-h-11 w-full items-center justify-between gap-2 rounded-lg px-3 py-1.5 text-left text-xs font-medium text-subtle-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-0 md:py-1"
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

// Picking an org in the org menu: the phone drawer closes first, then the org's overview opens, as the native select did.
export function switchOrg(navigate: (to: { to: '/o/$slug/overview'; params: { slug: string } }) => unknown, onNavigate: (() => void) | undefined, slug: string): void {
  onNavigate?.();
  void navigate({ to: '/o/$slug/overview', params: { slug } });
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
        {orgs.length > 1 && (
          <Link
            to="/clients"
            onClick={onNavigate}
            className="flex min-h-11 items-center rounded-md px-2 text-sm text-link hover:bg-accent hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-8"
          >
            {t('allClients')}
          </Link>
        )}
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

// The account menu at the foot of the navigation (#4502): keeps subtle active-org context visible on the trigger and
// houses OrgMenu, theme/language segmented controls, support/status links, and sign-out inside a clean Popover.
export function AccountPopover({
  slug,
  orgs,
  email,
  compact = false,
  variant = 'sidebar',
  onNavigate,
}: {
  slug: string;
  orgs: readonly ShellOrg[];
  email: string | undefined;
  compact?: boolean;
  variant?: 'sidebar' | 'topbar' | 'drawer';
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
  const isCompact = !isTopBar && compact;
  const closeAndNavigate = () => {
    setOpen(false);
    onNavigate?.();
  };
  return (
    <div
      ref={host}
      className={
        isTopBar
          ? 'relative shrink-0'
          : isCompact
            ? 'mt-1 flex w-full shrink-0 justify-center border-t pt-1.5'
            : 'mt-3 shrink-0 border-t pt-2'
      }
    >
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          data-testid="account-menu-trigger"
          title={isTopBar || isCompact ? compactLabel : undefined}
          className={
            isTopBar
              ? 'group/account inline-flex h-8 max-w-52 items-center gap-1.5 rounded-lg px-2 text-left outline-none hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 data-popup-open:bg-sidebar-accent'
              : isCompact
                ? 'flex size-9 items-center justify-center rounded-lg outline-none hover:bg-sidebar-accent focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 data-popup-open:bg-sidebar-accent'
                : 'group/account flex min-h-11 w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left outline-none hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 data-popup-open:bg-sidebar-accent md:min-h-10'
          }
        >
          {isTopBar ? (
            <>
              <span className="sr-only">{`${t('account')}: ${email ? `${email} · ` : ''}`}</span>
              <span aria-hidden="true" className="grid size-6 shrink-0 place-items-center rounded-full bg-primary/15 text-xs font-semibold text-primary">
                {initial}
              </span>
              <span className="hidden min-w-0 truncate text-xs font-medium text-foreground lg:inline">
                {orgName}
              </span>
              <span className="sr-only lg:hidden">{orgName}</span>
              <NavIcon
                name="expand"
                className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-popup-open/account:rotate-180 motion-reduce:transition-none"
              />
            </>
          ) : isCompact ? (
            <>
              <span className="sr-only">{`${t('account')}: ${compactLabel}`}</span>
              <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center rounded-full bg-primary/15 text-xs font-semibold text-primary">
                {initial}
              </span>
            </>
          ) : (
            <>
              <span className="sr-only">{t('account')}: </span>
              <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center rounded-full bg-primary/15 text-xs font-semibold text-primary">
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
        <PopoverContent
          container={host}
          side={isTopBar ? 'bottom' : isCompact ? 'right' : 'top'}
          align={isTopBar || isCompact ? 'end' : 'start'}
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
