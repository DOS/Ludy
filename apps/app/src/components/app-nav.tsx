import { useEffect, useId, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode, type Ref } from 'react';
import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Badge } from '@ludy/ui/components/badge';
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
  ALL_NAV,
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
  activeEngageAdsItem,
  activeEngageContactsItem,
  activeEngageEmailItem,
  activeEngageInboxBucket,
  activeEngageSocialItem,
  useEngageSidebarGroupExpanded,
  type EngageEmailSubItem,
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
import {
  buildSignEnvelopesHref,
  notifySignSidebarNav,
  useActiveSignSidebarState,
  type SignSidebarShortcutSearch,
} from '../lib/sign-dashboard-layout.ts';
import { AppSidebarTree, useSidebarTreeExpanded } from './app-sidebar-tree.tsx';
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

type HrPayrollSubItem = 'payroll' | 'declarations' | 'bankTemplates';

function activeHrPayrollItem(pathname: string): HrPayrollSubItem | null {
  const match = /^(?:\/o)?\/[^/]+\/(.+)$/i.exec(pathname.replace(/\/+$/, ''));
  const rel = match?.[1]?.toLowerCase();
  if (!rel) return null;
  if (rel === 'hr/declarations' || rel.startsWith('hr/declarations/')) return 'declarations';
  if (rel === 'hr/bank-templates' || rel.startsWith('hr/bank-templates/')) return 'bankTemplates';
  if (rel === 'hr/payroll' || rel.startsWith('hr/payroll/')) return 'payroll';
  return null;
}

function isTasksPath(pathname: string): boolean {
  const match = /^(?:\/o)?\/[^/]+\/(.+)$/i.exec(pathname.replace(/\/+$/, ''));
  const rel = match?.[1]?.toLowerCase();
  return rel === 'tasks' || Boolean(rel?.startsWith('tasks/'));
}

const sidebarRowClass = (active: boolean) =>
  cn(
    'flex min-h-11 min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-8 md:py-1',
    active ? 'bg-sidebar-accent font-medium text-foreground' : 'text-muted-foreground',
  );

// What the desktop 240px single-column sidebar and mobile phone drawer hold (#1245, #1528, #4926, #7958, #7972):
// Desktop (>= md) renders a unified 240px column with the App Switcher at top, contextual 2-level submenus (or direct
// App links on Overview/Notifications/Personal Data) in the middle, and bottom-pinned `Cài đặt` at the foot.
// Mobile drawer (< md) renders the same single-column App Switcher, Search, `+`, 2-level submenu, Bell, Settings, and
// AccountPopover with >= 44px touch targets.
export function ShellNav({
  slug,
  apps,
  app,
  settingsItems,
  visibleNav,
  appDots,
  badges,
  sidebarProjects,
  sidebarMyWork,
  sidebarNotes,
  sidebarEngage,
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
}: ShellNavProps) {
  const t = useTranslations('nav');
  const tp = useTranslations('palette');
  const tmw = useTranslations('myWork');
  const navigate = useNavigate();
  const groupIdBase = useId();
  const switcherHost = useRef<HTMLDivElement>(null);
  const [switcherOpen, setSwitcherOpen] = useState(false);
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
  const [projectsExpanded, setProjectsExpanded] = useProjectsSidebarExpanded();
  const [myWorkExpanded, setMyWorkExpanded] = useMyWorkSidebarExpanded();
  const [notesExpanded, setNotesExpanded] = useNotesSidebarExpanded();
  const [engageInboxExpanded, setEngageInboxExpanded] = useEngageSidebarGroupExpanded('inbox');
  const [engageContactsExpanded, setEngageContactsExpanded] = useEngageSidebarGroupExpanded('contacts');
  const [engageSocialExpanded, setEngageSocialExpanded] = useEngageSidebarGroupExpanded('social');
  const [engageAdsExpanded, setEngageAdsExpanded] = useEngageSidebarGroupExpanded('ads');
  const [engageEmailExpanded, setEngageEmailExpanded] = useEngageSidebarGroupExpanded('email');
  const [financeDocumentsExpanded, setFinanceDocumentsExpanded] = useFinanceSidebarGroupExpanded('documents');
  const [financeSalesExpanded, setFinanceSalesExpanded] = useFinanceSidebarGroupExpanded('sales');
  const [financeTaxExpanded, setFinanceTaxExpanded] = useFinanceSidebarGroupExpanded('tax');
  const [financeStockExpanded, setFinanceStockExpanded] = useFinanceSidebarGroupExpanded('stock');
  const [financeBooksExpanded, setFinanceBooksExpanded] = useFinanceSidebarGroupExpanded('books');
  const [hrPayrollExpanded, setHrPayrollExpanded] = useSidebarTreeExpanded('hr:payroll', false);
  const [customizeNavOpen, setCustomizeNavOpen] = useState(false);
  const activeProjectId = activeProjectIdFromPath(effectivePathname);
  const activeProjectView = useActiveProjectView(activeProjectId, searchStr);
  const onTasksRoute = isTasksPath(effectivePathname);
  const onMyWorkRoute = isMyWorkPath(effectivePathname);
  const activeMyWorkNav = useActiveMyWorkNavSelection(effectivePathname, searchStr);
  const onNotesRoute = isNotesPath(effectivePathname);
  const activeNotesNav = useActiveNotesNavSelection(effectivePathname, searchStr);
  const activeEngageInbox = activeEngageInboxBucket(effectivePathname, effectiveSearchStr);
  const activeEngageContacts = activeEngageContactsItem(effectivePathname);
  const activeEngageSocial = activeEngageSocialItem(effectivePathname);
  const activeEngageAds = activeEngageAdsItem(effectivePathname);
  const activeEngageEmail = activeEngageEmailItem(effectivePathname, effectiveSearchStr);
  const activeFinanceDocuments = activeFinanceDocumentsItem(effectivePathname);
  const activeFinanceSales = activeFinanceSalesItem(effectivePathname);
  const activeFinanceTax = activeFinanceTaxItem(effectivePathname);
  const activeFinanceStock = activeFinanceStockItem(effectivePathname);
  const activeFinanceBooks = activeFinanceBooksItem(effectivePathname);
  const activeHrPayroll = activeHrPayrollItem(effectivePathname);
  const signSidebarState = useActiveSignSidebarState(effectivePathname, searchStr);
  const signScheduledShortcutActive =
    signSidebarState.isEnvelopesRoute &&
    signSidebarState.tab === 'actionNeeded' &&
    signSidebarState.scheduledOnly;
  const resolveTreeExpanded = (treeId: string, persisted: boolean, hasActiveChild: boolean): boolean => {
    if (Object.hasOwn(treeOverrides, treeId)) return Boolean(treeOverrides[treeId]);
    return persisted || hasActiveChild;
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
    icon: 'board' | 'comms' | 'filters' | 'file' | 'clock' | 'trendingUp' | 'link' | 'repeat';
    isActive: (v: string | null) => boolean;
  }> = [
    { key: 'board', label: t('projectTabs.workItems'), icon: 'board', isActive: isProjectWorkItemsView },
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
      const isCurrent = item.to === currentTo;
      const isProjectsRoot = item.to === '/$slug/projects' && current?.id === 'teamwork';
      const nestedProjects = isProjectsRoot && sidebarProjects && sidebarProjects.length > 0 ? sidebarProjects : null;
      const nestedListId = `${groupIdBase}-nested-projects`;
      const isMyWorkRoot = item.to === '/$slug/tasks' && current?.id === 'teamwork' && notesEnabled && isPathVisible('/$slug/my-work');
      const nestedMyWorkId = `${groupIdBase}-nested-my-work`;
      const isNotesRoot = item.to === '/$slug/notes' && current?.id === 'teamwork' && notesEnabled;
      const nestedNotesId = `${groupIdBase}-nested-notes`;
      const isEngageInboxRoot = item.to === '/$slug/social/inbox' && current?.id === 'crm';
      const nestedEngageInboxId = `${groupIdBase}-nested-engage-inbox`;
      const isEngageContactsRoot = item.to === '/$slug/contacts' && current?.id === 'crm';
      const nestedEngageContactsId = `${groupIdBase}-nested-engage-contacts`;
      const isEngageSocialRoot = item.to === '/$slug/social' && current?.id === 'marketing';
      const nestedEngageSocialId = `${groupIdBase}-nested-engage-social`;
      const isEngageAdsRoot = item.to === '/$slug/ads' && current?.id === 'marketing';
      const nestedEngageAdsId = `${groupIdBase}-nested-engage-ads`;
      const isEngageEmailRoot = item.to === '/$slug/email' && current?.id === 'marketing';
      const nestedEngageEmailId = `${groupIdBase}-nested-engage-email`;
      const isFinanceApp = current?.id === 'finance';
      const isFinanceDocumentsRoot = item.to === '/$slug/inbox' && isFinanceApp;
      const isFinanceSalesRoot = item.to === '/$slug/sales-invoices' && isFinanceApp;
      const isFinanceTaxRoot = item.to === '/$slug/vat' && isFinanceApp;
      const isFinanceStockRoot = item.to === '/$slug/stock' && isFinanceApp;
      const isFinanceBooksRoot = item.to === '/$slug/journal' && isFinanceApp;
      const isHrPayrollRoot = item.to === '/$slug/hr/payroll' && current?.id === 'hr';
      const nestedHrPayrollId = `${groupIdBase}-nested-hr-payroll`;
      const tasksTreeExpanded = resolveTreeExpanded('teamwork:my-work', myWorkExpanded, onTasksRoute || onMyWorkRoute);
      const engageInboxTreeExpanded = resolveTreeExpanded('engage:inbox', engageInboxExpanded, activeEngageInbox !== null);
      const engageContactsTreeExpanded = resolveTreeExpanded('engage:contacts', engageContactsExpanded, activeEngageContacts !== null);
      const engageSocialTreeExpanded = resolveTreeExpanded('engage:social', engageSocialExpanded, activeEngageSocial !== null);
      const engageAdsTreeExpanded = resolveTreeExpanded('engage:ads', engageAdsExpanded, activeEngageAds !== null);
      const engageEmailTreeExpanded = resolveTreeExpanded('engage:email', engageEmailExpanded, activeEngageEmail !== null);
      const financeDocumentsTreeExpanded = resolveTreeExpanded('finance:documents', financeDocumentsExpanded, activeFinanceDocuments !== null);
      const financeSalesTreeExpanded = resolveTreeExpanded('finance:sales', financeSalesExpanded, activeFinanceSales !== null);
      const financeTaxTreeExpanded = resolveTreeExpanded('finance:tax', financeTaxExpanded, activeFinanceTax !== null);
      const financeStockTreeExpanded = resolveTreeExpanded('finance:stock', financeStockExpanded, activeFinanceStock !== null);
      const financeBooksTreeExpanded = resolveTreeExpanded('finance:books', financeBooksExpanded, activeFinanceBooks !== null);
      const hrPayrollTreeExpanded = resolveTreeExpanded('hr:payroll', hrPayrollExpanded, activeHrPayroll !== null);
      const hasActiveMyWorkChild = isMyWorkRoot && tasksTreeExpanded && onMyWorkRoute;
      const hasActiveTasksChild = isMyWorkRoot && tasksTreeExpanded && (onTasksRoute || onMyWorkRoute);
      const hasActiveNotesChild = isNotesRoot && notesExpanded && onNotesRoute && activeNotesNav !== null;
      const hasActiveNestedChild =
        (isProjectsRoot && Boolean(activeProjectId)) ||
        hasActiveTasksChild ||
        hasActiveNotesChild ||
        (isEngageInboxRoot && engageInboxTreeExpanded && activeEngageInbox !== null) ||
        (isEngageContactsRoot && engageContactsTreeExpanded && activeEngageContacts !== null) ||
        (isEngageSocialRoot && engageSocialTreeExpanded && activeEngageSocial !== null) ||
        (isEngageAdsRoot && engageAdsTreeExpanded && activeEngageAds !== null) ||
        (isEngageEmailRoot && engageEmailTreeExpanded && activeEngageEmail !== null) ||
        (isFinanceDocumentsRoot && financeDocumentsTreeExpanded && activeFinanceDocuments !== null) ||
        (isFinanceSalesRoot && financeSalesTreeExpanded && activeFinanceSales !== null) ||
        (isFinanceTaxRoot && financeTaxTreeExpanded && activeFinanceTax !== null) ||
        (isFinanceStockRoot && financeStockTreeExpanded && activeFinanceStock !== null) ||
        (isFinanceBooksRoot && financeBooksTreeExpanded && activeFinanceBooks !== null) ||
        (isHrPayrollRoot && hrPayrollTreeExpanded && activeHrPayroll !== null);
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
        to: '/$slug/contacts' | '/$slug/companies';
        label: string;
        testId: string;
      }> = (
        [
          { key: 'contacts', to: '/$slug/contacts', label: t('engageSidebar.contactsPeople'), testId: 'sidebar-engage-contacts-people' },
          { key: 'companies', to: '/$slug/companies', label: t('engageSidebar.contactsCompanies'), testId: 'sidebar-engage-contacts-companies' },
        ] as const
      ).filter((entry) => isPathVisible(entry.to));
      const engageSocialItems: ReadonlyArray<{
        key: 'calendar' | 'notifications' | 'channels' | 'ideas' | 'bio' | 'feeds';
        to: '/$slug/social' | '/$slug/social/notifications' | '/$slug/social/channels' | '/$slug/social/ideas' | '/$slug/social/bio' | '/$slug/social/feeds';
        label: string;
        icon: 'calendar' | 'alerts' | 'link' | 'sparkles' | 'file' | 'list';
        badge?: string | number | null | undefined;
      }> = (
        [
          { key: 'calendar', to: '/$slug/social', label: t('engageSidebar.socialCalendar'), icon: 'calendar' },
          { key: 'notifications', to: '/$slug/social/notifications', label: t('engageSidebar.socialNotifications'), icon: 'alerts', badge: badges.socialNotifications },
          { key: 'channels', to: '/$slug/social/channels', label: t('engageSidebar.socialChannels'), icon: 'link' },
          { key: 'ideas', to: '/$slug/social/ideas', label: t('engageSidebar.socialIdeas'), icon: 'sparkles' },
          { key: 'bio', to: '/$slug/social/bio', label: t('engageSidebar.socialBio'), icon: 'file' },
          { key: 'feeds', to: '/$slug/social/feeds', label: t('engageSidebar.socialFeeds'), icon: 'list' },
        ] as const
      ).filter((entry) => entry.key === 'calendar' || entry.key === 'channels' || entry.key === 'ideas' || entry.key === 'bio' || entry.key === 'feeds' || isPathVisible(entry.to));
      const engageAdsItems: ReadonlyArray<{
        key: 'figures' | 'campaigns';
        to: '/$slug/ads' | '/$slug/ads/campaigns';
        label: string;
        icon: NavIconName;
        testId: string;
      }> = (
        [
          { key: 'figures', to: '/$slug/ads', label: t('engageSidebar.adsFigures'), icon: 'reports', testId: 'sidebar-engage-ads-figures' },
          { key: 'campaigns', to: '/$slug/ads/campaigns', label: t('engageSidebar.adsCampaigns'), icon: 'ads', testId: 'sidebar-engage-ads-campaigns' },
        ] as const
      ).filter((entry) => isPathVisible(entry.to));
      const engageEmailItems: ReadonlyArray<{
        key: EngageEmailSubItem;
        label: string;
        icon: NavIconName;
        search: { tab: EngageEmailSubItem };
        testId: string;
      }> = [
        { key: 'campaigns', label: t('engageSidebar.emailCampaigns'), icon: 'social', search: { tab: 'campaigns' }, testId: 'sidebar-engage-email-campaigns' },
        { key: 'audiences', label: t('engageSidebar.emailAudiences'), icon: 'customers', search: { tab: 'audiences' }, testId: 'sidebar-engage-email-audiences' },
        { key: 'templates', label: t('engageSidebar.emailTemplates'), icon: 'signTemplates', search: { tab: 'templates' }, testId: 'sidebar-engage-email-templates' },
        { key: 'topics', label: t('engageSidebar.emailTopics'), icon: 'declarations', search: { tab: 'topics' }, testId: 'sidebar-engage-email-topics' },
        { key: 'domains', label: t('engageSidebar.emailDomains'), icon: 'signVerify', search: { tab: 'domains' }, testId: 'sidebar-engage-email-domains' },
        { key: 'messages', label: t('engageSidebar.emailMessages'), icon: 'documents', search: { tab: 'messages' }, testId: 'sidebar-engage-email-messages' },
      ];
      const hrPayrollItems: ReadonlyArray<{
        key: HrPayrollSubItem;
        to: '/$slug/hr/payroll' | '/$slug/hr/declarations' | '/$slug/hr/bank-templates';
        label: string;
        icon: NavIconName;
        testId: string;
      }> = (
        [
          { key: 'payroll', to: '/$slug/hr/payroll', label: t('hrSidebar.payrollRuns'), icon: 'payroll', testId: 'sidebar-hr-payroll-runs' },
          { key: 'declarations', to: '/$slug/hr/declarations', label: t('hrSidebar.payrollDeclarations'), icon: 'declarations', testId: 'sidebar-hr-payroll-declarations' },
          { key: 'bankTemplates', to: '/$slug/hr/bank-templates', label: t('hrSidebar.payrollBankTemplates'), icon: 'bank', testId: 'sidebar-hr-payroll-bank-templates' },
        ] as const
      ).filter((entry) => isPathVisible(entry.to));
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
          className={cn(
            'flex min-h-11 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-8 md:py-1',
            isCurrent && !hasActiveNestedChild
              ? 'bg-sidebar-accent font-medium text-foreground'
              : isCurrent && hasActiveNestedChild
                ? 'font-medium text-foreground'
                : 'text-muted-foreground',
          )}
          activeOptions={{ exact: true }}
          {...(isCurrent && !activeProjectId && !hasActiveMyWorkChild && !hasActiveNotesChild ? { 'aria-current': 'page' as const } : {})}
        >
          <NavIcon name={menuIcon(item.label)} className={cn('size-4 shrink-0', isCurrent && 'text-primary')} />
          <span className="min-w-0 flex-1 truncate">{t(IN_MENU_LABEL[item.label as NavLabel] ?? item.label)}</span>
          {badge ? <span className="rounded-full bg-primary px-1.5 text-xs text-primary-foreground tabular-nums">{badge}</span> : null}
        </Link>
      );

      type FinanceChildEntry = {
        key: string;
        to:
          | '/$slug/inbox'
          | '/$slug/documents'
          | '/$slug/vouchers'
          | '/$slug/sales-invoices'
          | '/$slug/customers'
          | '/$slug/payment-reminders'
          | '/$slug/vat'
          | '/$slug/accounting/fct'
          | '/$slug/portal-invoices'
          | '/$slug/household'
          | '/$slug/stock'
          | '/$slug/marketplace'
          | '/$slug/journal'
          | '/$slug/ledger'
          | '/$slug/fixed-assets'
          | '/$slug/budgets'
          | '/$slug/accounting/month-end'
          | '/$slug/accounting/risk-control';
        label: string;
        icon: NavIconName;
        testId: string;
        active: boolean;
        badge?: string | number | null | undefined;
      };
      const renderFinanceTree = (config: {
        groupKey: string;
        expanded: boolean;
        onExpandedChange: (next: boolean) => void;
        toggleLabel: string;
        entries: readonly FinanceChildEntry[];
      }) => {
        const visibleEntries = config.entries.filter((entry) => isPathVisible(entry.to));
        if (visibleEntries.length < 2) {
          return (
            <li key={item.to}>
              <div className="flex items-center gap-0.5">{rootLink}</div>
            </li>
          );
        }
        return (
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
              {visibleEntries.map((entry) => (
                <li key={entry.key}>
                  <Link
                    to={entry.to}
                    params={{ slug }}
                    preload="intent"
                    onClick={(event) => {
                      markPendingPath(resolveRoutePath(entry.to), event);
                      onNavigate?.();
                    }}
                    data-testid={entry.testId}
                    data-active={entry.active ? 'true' : undefined}
                    className={cn(
                      'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:py-0.5',
                      entry.active ? 'bg-sidebar-accent font-medium text-foreground' : 'text-muted-foreground',
                    )}
                    activeOptions={{ exact: true }}
                    activeProps={{ 'aria-current': 'location' as const }}
                    {...(entry.active ? { 'aria-current': 'location' as const } : {})}
                  >
                    <NavIcon name={entry.icon} className={cn('size-3.5 shrink-0', entry.active && 'text-primary')} />
                    <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                    {entry.badge ? (
                      <span className="rounded-full bg-primary px-1.5 text-xs text-primary-foreground tabular-nums">{entry.badge}</span>
                    ) : null}
                  </Link>
                </li>
              ))}
            </AppSidebarTree>
          </li>
        );
      };

      if (isFinanceDocumentsRoot) {
        return renderFinanceTree({
          groupKey: 'documents',
          expanded: financeDocumentsTreeExpanded,
          onExpandedChange: handleTreeExpandedChange('finance:documents', setFinanceDocumentsExpanded),
          toggleLabel: t('financeSidebar.toggleDocuments'),
          entries: [
            { key: 'inbox', to: '/$slug/inbox', label: t('financeSidebar.documentsInbox'), icon: 'inbox', testId: 'sidebar-finance-documents-inbox', active: activeFinanceDocuments === 'inbox', badge: badges.documents },
            { key: 'documents', to: '/$slug/documents', label: t('financeSidebar.documentsAll'), icon: 'documents', testId: 'sidebar-finance-documents-all', active: activeFinanceDocuments === 'documents' },
            { key: 'vouchers', to: '/$slug/vouchers', label: t('financeSidebar.documentsVouchers'), icon: 'vouchers', testId: 'sidebar-finance-documents-vouchers', active: activeFinanceDocuments === 'vouchers' },
          ],
        });
      }

      if (isFinanceSalesRoot) {
        return renderFinanceTree({
          groupKey: 'sales',
          expanded: financeSalesTreeExpanded,
          onExpandedChange: handleTreeExpandedChange('finance:sales', setFinanceSalesExpanded),
          toggleLabel: t('financeSidebar.toggleSales'),
          entries: [
            { key: 'salesInvoices', to: '/$slug/sales-invoices', label: t('financeSidebar.salesInvoices'), icon: 'salesInvoices', testId: 'sidebar-finance-sales-invoices', active: activeFinanceSales === 'salesInvoices' },
            { key: 'customers', to: '/$slug/customers', label: t('financeSidebar.salesCustomers'), icon: 'customers', testId: 'sidebar-finance-sales-customers', active: activeFinanceSales === 'customers' },
            { key: 'paymentReminders', to: '/$slug/payment-reminders', label: t('financeSidebar.salesReminders'), icon: 'alerts', testId: 'sidebar-finance-sales-reminders', active: activeFinanceSales === 'paymentReminders' },
          ],
        });
      }

      if (isFinanceTaxRoot) {
        return renderFinanceTree({
          groupKey: 'tax',
          expanded: financeTaxTreeExpanded,
          onExpandedChange: handleTreeExpandedChange('finance:tax', setFinanceTaxExpanded),
          toggleLabel: t('financeSidebar.toggleTax'),
          entries: [
            { key: 'vat', to: '/$slug/vat', label: t('financeSidebar.taxVat'), icon: 'vat', testId: 'sidebar-finance-tax-vat', active: activeFinanceTax === 'vat' },
            { key: 'fct', to: '/$slug/accounting/fct', label: t('financeSidebar.taxFct'), icon: 'vat', testId: 'sidebar-finance-tax-fct', active: activeFinanceTax === 'fct' },
            { key: 'portalInvoices', to: '/$slug/portal-invoices', label: t('financeSidebar.taxPortal'), icon: 'portalList', testId: 'sidebar-finance-tax-portal', active: activeFinanceTax === 'portalInvoices' },
            { key: 'household', to: '/$slug/household', label: t('financeSidebar.taxHousehold'), icon: 'appHome', testId: 'sidebar-finance-tax-household', active: activeFinanceTax === 'household' },
          ],
        });
      }

      if (isFinanceStockRoot) {
        return renderFinanceTree({
          groupKey: 'stock',
          expanded: financeStockTreeExpanded,
          onExpandedChange: handleTreeExpandedChange('finance:stock', setFinanceStockExpanded),
          toggleLabel: t('financeSidebar.toggleStock'),
          entries: [
            { key: 'stock', to: '/$slug/stock', label: t('financeSidebar.stockLevels'), icon: 'stock', testId: 'sidebar-finance-stock-levels', active: activeFinanceStock === 'stock' },
            { key: 'marketplace', to: '/$slug/marketplace', label: t('financeSidebar.stockMarketplace'), icon: 'settingsSales', testId: 'sidebar-finance-stock-marketplace', active: activeFinanceStock === 'marketplace' },
          ],
        });
      }

      if (isFinanceBooksRoot) {
        return renderFinanceTree({
          groupKey: 'books',
          expanded: financeBooksTreeExpanded,
          onExpandedChange: handleTreeExpandedChange('finance:books', setFinanceBooksExpanded),
          toggleLabel: t('financeSidebar.toggleBooks'),
          entries: [
            { key: 'journal', to: '/$slug/journal', label: t('financeSidebar.booksJournal'), icon: 'journal', testId: 'sidebar-finance-books-journal', active: activeFinanceBooks === 'journal' },
            { key: 'ledger', to: '/$slug/ledger', label: t('financeSidebar.booksLedger'), icon: 'ledger', testId: 'sidebar-finance-books-ledger', active: activeFinanceBooks === 'ledger' },
            { key: 'fixedAssets', to: '/$slug/fixed-assets', label: t('financeSidebar.booksFixedAssets'), icon: 'fixedAssets', testId: 'sidebar-finance-books-fixed-assets', active: activeFinanceBooks === 'fixedAssets' },
            { key: 'budgets', to: '/$slug/budgets', label: t('financeSidebar.booksBudgets'), icon: 'reports', testId: 'sidebar-finance-books-budgets', active: activeFinanceBooks === 'budgets' },
            { key: 'monthEnd', to: '/$slug/accounting/month-end', label: t('financeSidebar.booksMonthEnd'), icon: 'monthEndHub', testId: 'sidebar-finance-books-month-end', active: activeFinanceBooks === 'monthEnd' },
            { key: 'riskControl', to: '/$slug/accounting/risk-control', label: t('financeSidebar.booksRiskControl'), icon: 'monthEndHub', testId: 'sidebar-finance-books-risk-control', active: activeFinanceBooks === 'riskControl' },
          ],
        });
      }

      if (isHrPayrollRoot && hrPayrollItems.length >= 2) {
        return (
          <li key={item.to}>
            <AppSidebarTree
              treeId="hr:payroll"
              expanded={hrPayrollTreeExpanded}
              onExpandedChange={handleTreeExpandedChange('hr:payroll', setHrPayrollExpanded)}
              toggleLabel={t('hrSidebar.togglePayroll')}
              toggleTestId="sidebar-hr-payroll-toggle"
              listTestId="sidebar-hr-payroll-list"
              listId={nestedHrPayrollId}
              trigger={rootLink}
            >
              {hrPayrollItems.map((entry) => {
                const isEntryActive = activeHrPayroll === entry.key;
                return (
                  <li key={entry.key}>
                    <Link
                      to={entry.to}
                      params={{ slug }}
                      onClick={(event) => {
                        markPendingPath(resolveRoutePath(entry.to), event);
                        onNavigate?.();
                      }}
                      data-testid={entry.testId}
                      data-active={isEntryActive ? 'true' : undefined}
                      className={cn(
                        'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:py-0.5',
                        isEntryActive ? 'bg-sidebar-accent font-medium text-foreground' : 'text-muted-foreground',
                      )}
                      activeOptions={{ exact: true }}
                      activeProps={{ 'aria-current': 'location' as const }}
                      {...(isEntryActive ? { 'aria-current': 'location' as const } : {})}
                    >
                      <NavIcon name={entry.icon} className={cn('size-3.5 shrink-0', isEntryActive && 'text-primary')} />
                      <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                    </Link>
                  </li>
                );
              })}
            </AppSidebarTree>
          </li>
        );
      }

      if (isEngageInboxRoot) {
        return (
          <li key={item.to}>
            <AppSidebarTree
              treeId="engage:inbox"
              expanded={engageInboxTreeExpanded}
              onExpandedChange={handleTreeExpandedChange('engage:inbox', setEngageInboxExpanded)}
              toggleLabel={t('engageSidebar.toggleInbox')}
              toggleTestId="sidebar-engage-inbox-toggle"
              listTestId="sidebar-engage-inbox-list"
              listId={nestedEngageInboxId}
              trigger={rootLink}
            >
              {engageInboxItems.map((bucket) => {
                const isBucketActive = activeEngageInbox === bucket.key;
                const href = `/${encodeURIComponent(slug)}/social/inbox${bucket.search.status ? `?status=${bucket.search.status}` : ''}`;
                return (
                  <li key={bucket.key}>
                    <a
                      href={href}
                      onClick={(event) => {
                        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) {
                          return;
                        }
                        event.preventDefault();
                        void navigate({ to: '/$slug/social/inbox', params: { slug }, search: bucket.search });
                        onNavigate?.();
                      }}
                      data-testid={`sidebar-engage-inbox-${bucket.key}`}
                      data-active={isBucketActive ? 'true' : undefined}
                      className={cn(
                        'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:py-0.5',
                        isBucketActive ? 'bg-sidebar-accent font-medium text-foreground' : 'text-muted-foreground',
                      )}
                      {...(isBucketActive ? { 'aria-current': 'location' as const } : {})}
                    >
                      {bucket.key === 'new' ? (
                        <NavIcon name="inbox" className={cn('size-3.5 shrink-0', isBucketActive && 'text-primary')} />
                      ) : (
                        <ProjectIcon name={bucket.key === 'pending' ? 'clock' : 'check'} className={cn('size-3.5 shrink-0', isBucketActive && 'text-primary')} />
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

      if (isEngageContactsRoot && engageContactItems.length >= 2) {
        return (
          <li key={item.to}>
            <AppSidebarTree
              treeId="engage:contacts"
              expanded={engageContactsTreeExpanded}
              onExpandedChange={handleTreeExpandedChange('engage:contacts', setEngageContactsExpanded)}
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
                        markPendingPath(resolveRoutePath(entry.to), event);
                        void navigate({ to: entry.to, params: { slug } });
                        onNavigate?.();
                      }}
                      data-testid={entry.testId}
                      data-active={isEntryActive ? 'true' : undefined}
                      className={cn(
                        'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:py-0.5',
                        isEntryActive ? 'bg-sidebar-accent font-medium text-foreground' : 'text-muted-foreground',
                      )}
                      {...(isEntryActive ? { 'aria-current': 'location' as const } : {})}
                    >
                      {entry.key === 'contacts' ? (
                        <ProjectIcon name="user" className={cn('size-3.5 shrink-0', isEntryActive && 'text-primary')} />
                      ) : (
                        <NavIcon name="companies" className={cn('size-3.5 shrink-0', isEntryActive && 'text-primary')} />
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
              expanded={engageSocialTreeExpanded}
              onExpandedChange={handleTreeExpandedChange('engage:social', setEngageSocialExpanded)}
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
                        markPendingPath(resolveRoutePath(entry.to), event);
                        void navigate({ to: entry.to, params: { slug } });
                        onNavigate?.();
                      }}
                      data-testid={`sidebar-engage-social-${entry.key}`}
                      data-active={isEntryActive ? 'true' : undefined}
                      className={cn(
                        'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:py-0.5',
                        isEntryActive ? 'bg-sidebar-accent font-medium text-foreground' : 'text-muted-foreground',
                      )}
                      {...(isEntryActive ? { 'aria-current': 'location' as const } : {})}
                    >
                      {entry.icon === 'alerts' ? (
                        <NavIcon name="alerts" className={cn('size-3.5 shrink-0', isEntryActive && 'text-primary')} />
                      ) : (
                        <ProjectIcon name={entry.icon} className={cn('size-3.5 shrink-0', isEntryActive && 'text-primary')} />
                      )}
                      <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                      {entry.badge ? (
                        <span className="rounded-full bg-primary px-1.5 text-xs text-primary-foreground tabular-nums">{entry.badge}</span>
                      ) : null}
                    </a>
                  </li>
                );
              })}
            </AppSidebarTree>
          </li>
        );
      }

      if (isEngageAdsRoot && engageAdsItems.length >= 2) {
        return (
          <li key={item.to}>
            <AppSidebarTree
              treeId="engage:ads"
              expanded={engageAdsTreeExpanded}
              onExpandedChange={handleTreeExpandedChange('engage:ads', setEngageAdsExpanded)}
              toggleLabel={t('engageSidebar.toggleAds')}
              toggleTestId="sidebar-engage-ads-toggle"
              listTestId="sidebar-engage-ads-list"
              listId={nestedEngageAdsId}
              trigger={rootLink}
            >
              {engageAdsItems.map((entry) => {
                const isEntryActive = activeEngageAds === entry.key;
                return (
                  <li key={entry.key}>
                    <Link
                      to={entry.to}
                      params={{ slug }}
                      onClick={(event) => {
                        markPendingPath(resolveRoutePath(entry.to), event);
                        onNavigate?.();
                      }}
                      data-testid={entry.testId}
                      data-active={isEntryActive ? 'true' : undefined}
                      className={cn(
                        'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:py-0.5',
                        isEntryActive ? 'bg-sidebar-accent font-medium text-foreground' : 'text-muted-foreground',
                      )}
                      activeOptions={{ exact: true }}
                      activeProps={{ 'aria-current': 'location' as const }}
                      {...(isEntryActive ? { 'aria-current': 'location' as const } : {})}
                    >
                      <NavIcon name={entry.icon} className={cn('size-3.5 shrink-0', isEntryActive && 'text-primary')} />
                      <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                    </Link>
                  </li>
                );
              })}
            </AppSidebarTree>
          </li>
        );
      }

      if (isEngageEmailRoot) {
        return (
          <li key={item.to}>
            <AppSidebarTree
              treeId="engage:email"
              expanded={engageEmailTreeExpanded}
              onExpandedChange={handleTreeExpandedChange('engage:email', setEngageEmailExpanded)}
              toggleLabel={t('engageSidebar.toggleEmail')}
              toggleTestId="sidebar-engage-email-toggle"
              listTestId="sidebar-engage-email-list"
              listId={nestedEngageEmailId}
              trigger={rootLink}
            >
              {engageEmailItems.map((entry) => {
                const isEntryActive = activeEngageEmail === entry.key;
                const href = `/${encodeURIComponent(slug)}/email?tab=${entry.key}`;
                return (
                  <li key={entry.key}>
                    <a
                      href={href}
                      onClick={(event) => {
                        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) {
                          return;
                        }
                        markPendingPath(resolveRoutePath('/$slug/email'), event, `?tab=${entry.key}`);
                        event.preventDefault();
                        void navigate({ to: '/$slug/email', params: { slug }, search: entry.search });
                        onNavigate?.();
                      }}
                      data-testid={entry.testId}
                      data-active={isEntryActive ? 'true' : undefined}
                      className={cn(
                        'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:py-0.5',
                        isEntryActive ? 'bg-sidebar-accent font-medium text-foreground' : 'text-muted-foreground',
                      )}
                      {...(isEntryActive ? { 'aria-current': 'location' as const } : {})}
                    >
                      <NavIcon name={entry.icon} className={cn('size-3.5 shrink-0', isEntryActive && 'text-primary')} />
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
                    'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:py-0.5',
                    onTasksRoute ? 'bg-sidebar-accent font-medium text-foreground' : 'text-muted-foreground',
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
                    'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:py-0.5',
                    onMyWorkRoute && activeMyWorkNav === null ? 'bg-sidebar-accent font-medium text-foreground' : 'text-muted-foreground',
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
                        'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:py-0.5',
                        isBucketActive ? 'bg-sidebar-accent font-medium text-foreground' : 'text-muted-foreground',
                      )}
                      {...(isBucketActive ? { 'aria-current': 'page' as const } : {})}
                    >
                      <ProjectIcon name={bucket.icon} className={cn('size-3.5 shrink-0', isBucketActive && 'text-primary')} />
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
                    to="/$slug/projects/$id"
                    params={{ slug, id: proj.id }}
                    onClick={(event) => {
                      markPendingPath(`/${encodedSlug}/projects/${encodeURIComponent(proj.id)}`, event);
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
  const appSwitcherLabel = (id: AppId) => (id === 'sign' ? t('appNames.sign') : t(`apps.${id}`));
  const activeSwitcherIcon: NavIconName = current ? APP_ICON[current.id] : settingsSelected ? 'settings' : 'overview';
  const activeSwitcherName = current ? appSwitcherLabel(current.id) : settingsSelected ? t('settings') : t('overview');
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

  if (mode === 'sidebar' && secondaryCollapsed) return null;

  const renderAppSwitcher = () => (
    <div ref={switcherHost} className="shrink-0">
      <Popover open={switcherOpen} onOpenChange={setSwitcherOpen}>
        <PopoverTrigger
          data-testid="app-switcher-trigger"
          className="group/switcher flex min-h-11 w-full items-center gap-2.5 rounded-lg border border-sidebar-border/80 bg-card/80 px-2.5 py-2 text-left text-sm font-medium text-foreground transition-colors hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none data-popup-open:bg-sidebar-accent md:min-h-9 md:py-1.5"
        >
          <span className="sr-only">{t('appSwitcherLabel')}: </span>
          <span aria-hidden="true" className="grid size-6 shrink-0 place-items-center rounded-md bg-primary/10 text-primary">
            <NavIcon name={activeSwitcherIcon} className="size-4" />
          </span>
          <span className="min-w-0 flex-1 truncate">{activeSwitcherName}</span>
          <NavIcon
            name="expand"
            className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-popup-open/switcher:rotate-180 motion-reduce:transition-none"
          />
        </PopoverTrigger>
        <PopoverContent
          container={switcherHost}
          side="bottom"
          align="start"
          sideOffset={6}
          aria-label={t('appsLabel')}
          data-testid="app-switcher-popover"
          className="w-54 p-1.5"
        >
          <ul aria-label={t('appsLabel')} className="flex flex-col gap-0.5">
            {TOP_ITEMS.map((item) => {
              const isOverviewCurrent = item.to === currentTo;
              return (
                <li key={item.to}>
                  <Link
                    to={item.to}
                    params={{ slug }}
                    onClick={(event) => {
                      markPendingPath(resolveRoutePath(item.to), event);
                      setSwitcherOpen(false);
                      onNavigate?.();
                    }}
                    activeOptions={{ exact: true }}
                    {...(isOverviewCurrent ? { 'aria-current': 'page' as const } : {})}
                    className={sidebarRowClass(isOverviewCurrent)}
                  >
                    <NavIcon name={menuIcon(item.label)} className={cn('size-4 shrink-0', isOverviewCurrent && 'text-primary')} />
                    <span className="min-w-0 flex-1 truncate">{t(item.label)}</span>
                    {isOverviewCurrent && <ProjectIcon name="check" className="size-3.5 shrink-0 text-primary" />}
                  </Link>
                </li>
              );
            })}
            <li aria-hidden="true" className="my-1 border-t border-sidebar-border/60" />
            {apps.map((a) => {
              const selected = a.id === current?.id;
              const showDot = hasBadge(a.groups.flatMap((g) => g.items)) || appDots?.[a.id] === true;
              return (
                <li key={a.id}>
                  <Link
                    to={a.home}
                    params={{ slug }}
                    onClick={(event) => {
                      markPendingPath(resolveRoutePath(a.home), event);
                      setSwitcherOpen(false);
                    }}
                    aria-current={selected ? 'true' : undefined}
                    className={sidebarRowClass(selected)}
                  >
                    <NavIcon name={APP_ICON[a.id]} className={cn('size-4 shrink-0', selected && 'text-primary')} />
                    <span className="min-w-0 flex-1 truncate">{appSwitcherLabel(a.id)}</span>
                    {showDot && <span className="size-2 shrink-0 rounded-full bg-primary" aria-hidden="true" />}
                    {selected && <ProjectIcon name="check" className="size-3.5 shrink-0 text-primary" />}
                  </Link>
                </li>
              );
            })}
          </ul>
        </PopoverContent>
      </Popover>
    </div>
  );

  return (
    // One landmark for the whole menu, the App Switcher included, so "the menu" is one place for a screen reader.
    // On a phone the whole column scrolls as one (#3588); on desktop the unified 240px column scrolls its middle section
    // while keeping the App Switcher pinned at top and Settings pinned at bottom-left (#7958, #7972).
    <nav aria-label={t('menu')} className="flex min-h-0 min-w-0 flex-1 max-md:items-start max-md:overflow-y-auto">
      <div ref={secondaryRef} className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 px-3 py-0 max-md:min-h-full md:py-3">
        {renderAppSwitcher()}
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
              {current.id === 'sign' && (
                <>
                  <section
                    aria-labelledby={`${groupIdBase}-sign-shortcuts`}
                    data-testid="sidebar-sign-shortcuts"
                    className="mt-3 border-t border-sidebar-border/60 pt-2.5"
                  >
                    <p
                      id={`${groupIdBase}-sign-shortcuts`}
                      className="px-2.5 pb-1 text-xs font-medium text-subtle-foreground"
                    >
                      {t('signSidebar.shortcutsHeading')}
                    </p>
                    <ul className="flex flex-col gap-0.5">
                      {(
                        [
                          {
                            key: 'actionNeeded',
                            label: t('signSidebar.actionNeeded'),
                            search: { tab: 'actionNeeded' as const },
                            count: sidebarSign?.actionNeededCount,
                            active:
                              signSidebarState.isEnvelopesRoute &&
                              signSidebarState.tab === 'actionNeeded' &&
                              !signScheduledShortcutActive &&
                              !signSidebarState.starredOnly &&
                              !signSidebarState.folderId,
                          },
                          {
                            key: 'waiting',
                            label: t('signSidebar.waiting'),
                            search: { tab: 'waiting' as const },
                            count: sidebarSign?.waitingCount,
                            active:
                              signSidebarState.isEnvelopesRoute &&
                              signSidebarState.tab === 'waiting' &&
                              !signSidebarState.starredOnly &&
                              !signSidebarState.folderId,
                          },
                          {
                            key: 'scheduled',
                            label: t('signSidebar.scheduled'),
                            search: { tab: 'actionNeeded' as const, scheduled: '1' as const },
                            count: sidebarSign?.scheduledCount,
                            active: signScheduledShortcutActive && !signSidebarState.starredOnly && !signSidebarState.folderId,
                          },
                          {
                            key: 'completed',
                            label: t('signSidebar.completed'),
                            search: { tab: 'completed' as const },
                            count: sidebarSign?.completedCount,
                            active:
                              signSidebarState.isEnvelopesRoute &&
                              signSidebarState.tab === 'completed' &&
                              !signSidebarState.starredOnly &&
                              !signSidebarState.folderId,
                          },
                          {
                            key: 'drafts',
                            label: t('signSidebar.drafts'),
                            search: { tab: 'drafts' as const },
                            count: sidebarSign?.draftCount,
                            active:
                              signSidebarState.isEnvelopesRoute &&
                              signSidebarState.tab === 'drafts' &&
                              !signSidebarState.starredOnly &&
                              !signSidebarState.folderId,
                          },
                          {
                            key: 'starred',
                            label: t('signSidebar.starred'),
                            search: { starred: '1' as const },
                            count: sidebarSign?.starredCount,
                            active: signSidebarState.isEnvelopesRoute && signSidebarState.starredOnly,
                          },
                        ] as const
                      ).map((entry) => (
                        <li key={entry.key}>
                          <a
                            href={buildSignEnvelopesHref(slug, entry.search)}
                            onClick={(event) => navigateSignShortcut(entry.search, event)}
                            data-testid={`sidebar-sign-shortcut-${entry.key}`}
                            {...(entry.active ? { 'aria-current': 'page' as const } : {})}
                            className={cn(
                              'flex min-h-11 min-w-0 items-center gap-2 rounded-lg px-2.5 py-1 text-xs transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
                              entry.active ? 'bg-sidebar-accent font-medium text-foreground' : 'text-muted-foreground',
                            )}
                          >
                            <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                            {typeof entry.count === 'number' && entry.count > 0 && (
                              <span className="text-xs text-subtle-foreground tabular-nums">{entry.count}</span>
                            )}
                          </a>
                        </li>
                      ))}
                    </ul>
                  </section>
                  {sidebarSign && sidebarSign.folders.length > 0 && (
                    <section
                      aria-labelledby={`${groupIdBase}-sign-folders`}
                      data-testid="sidebar-sign-folders"
                      className="mt-3 border-t border-sidebar-border/60 pt-2.5"
                    >
                      <p
                        id={`${groupIdBase}-sign-folders`}
                        className="px-2.5 pb-1 text-xs font-medium text-subtle-foreground"
                      >
                        {t('signSidebar.foldersHeading')}
                      </p>
                      <ul className="flex flex-col gap-0.5">
                        {sidebarSign.folders.map((folder) => {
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
                                  'flex min-h-11 min-w-0 items-center gap-2 rounded-lg px-2.5 py-1 text-xs transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
                                  isFolderActive ? 'bg-sidebar-accent font-medium text-foreground' : 'text-muted-foreground',
                                )}
                              >
                                <ProjectIcon name="folderTree" className="size-3.5 shrink-0" aria-hidden="true" />
                                <span className="min-w-0 flex-1 truncate">{folder.name}</span>
                                {typeof folder.envelopeCount === 'number' && folder.envelopeCount > 0 && (
                                  <span className="text-xs text-subtle-foreground tabular-nums">
                                    {folder.envelopeCount}
                                  </span>
                                )}
                              </a>
                            </li>
                          );
                        })}
                      </ul>
                    </section>
                  )}
                </>
              )}
            </>
          ) : (
            <ul aria-label={t('appsLabel')} className="flex flex-col gap-0.5">
              {TOP_ITEMS.map((item) => {
                const isOverviewCurrent = item.to === currentTo;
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
                      {...(isOverviewCurrent ? { 'aria-current': 'page' as const } : {})}
                      className={sidebarRowClass(isOverviewCurrent)}
                    >
                      <NavIcon name={menuIcon(item.label)} className={cn('size-4 shrink-0', isOverviewCurrent && 'text-primary')} />
                      <span className="min-w-0 flex-1 truncate">{t(item.label)}</span>
                    </Link>
                  </li>
                );
              })}
              {apps.map((a) => {
                const showDot = hasBadge(a.groups.flatMap((g) => g.items)) || appDots?.[a.id] === true;
                return (
                  <li key={a.id}>
                    <Link
                      to={a.home}
                      params={{ slug }}
                      onClick={(event) => {
                        markPendingPath(resolveRoutePath(a.home), event);
                      }}
                      // Switching apps keeps the phone drawer open, so the new app's menu is there to pick from.
                      className={sidebarRowClass(false)}
                    >
                      <NavIcon name={APP_ICON[a.id]} className="size-4 shrink-0" />
                      <span className="min-w-0 flex-1 truncate">{appSwitcherLabel(a.id)}</span>
                      {showDot && <span className="size-2 shrink-0 rounded-full bg-primary" aria-hidden="true" />}
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        {showProjectsCustomize && (
          <div className="border-t border-sidebar-border pt-2">
            <button
              type="button"
              onClick={() => setCustomizeNavOpen(true)}
              data-testid="project-nav-customize-trigger"
              className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:py-1"
            >
              <ProjectIcon name="filters" className="size-3.5 shrink-0" />
              <span className="truncate">{t('projectNavCustomize.trigger')}</span>
            </button>
            <ProjectNavCustomizeDialog open={customizeNavOpen} onOpenChange={setCustomizeNavOpen} />
          </div>
        )}
        <div className="mt-auto shrink-0 border-t border-sidebar-border/60 pt-2">
          <ul className="flex flex-col gap-0.5">
            {isDrawer && BELL_ITEM && ((bellItem) => {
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
          {isDrawer && <AccountPopover slug={slug} orgs={orgs} email={email} variant="drawer" onNavigate={onNavigate} />}
        </div>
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
export function switchOrg(navigate: (to: { to: '/$slug/overview'; params: { slug: string } }) => unknown, onNavigate: (() => void) | undefined, slug: string): void {
  onNavigate?.();
  void navigate({ to: '/$slug/overview', params: { slug } });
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
          {current?.externallySynced && (
            <Badge variant="secondary" data-testid="org-menu-synced-badge" className="shrink-0">
              <span aria-hidden="true">{t('orgSynced')}</span>
              <span className="sr-only">{t('orgSyncedHint')}</span>
            </Badge>
          )}
          <NavIcon name="expand" className="shrink-0 text-muted-foreground" />
        </DropdownMenuTrigger>
        {/* Base UI names the menu by its button ("Tổ chức: DOS"). */}
        <DropdownMenuContent container={host}>
          <DropdownMenuRadioGroup value={slug} onValueChange={(next: string) => next !== slug && switchOrg(navigate, onNavigate, next)}>
            {orgs.map((o) => (
              <DropdownMenuRadioItem key={o.orgId} value={o.slug} label={o.name}>
                {/* A long company name wraps here, so two similar names stay told apart; the button cuts it off. */}
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{o.name}</span>
                {o.externallySynced && (
                  <Badge variant="secondary" data-testid="org-menu-item-synced-badge" className="shrink-0">
                    <span aria-hidden="true">{t('orgSynced')}</span>
                    <span className="sr-only">{t('orgSyncedHint')}</span>
                  </Badge>
                )}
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
