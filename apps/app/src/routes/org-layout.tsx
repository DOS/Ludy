import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Outlet, useLocation, useNavigate, useParams, useRouter, useRouterState } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { COWORKER_ROSTER, MAX_MEMBER_NAV_PINNED_PATHS, isGlobalPack } from '@ludy/kernel-contract';
import { TooltipProvider } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import {
  NavDrawer,
  ShellNav,
  type SidebarEngageData,
  type SidebarMyWorkData,
  type SidebarProjectItem,
  type SidebarSignData,
} from '../components/app-nav.tsx';
import { GlobalTopBar } from '../components/global-top-bar.tsx';
import { AppRail } from '../components/app-rail.tsx';
import { PhoneHeader } from '../components/phone-header.tsx';
import { RouteTabStrip } from '../components/route-tab-strip.tsx';
import { CommandPalette, type PaletteEntry } from '../components/command-palette.tsx';
import { GlobalShortcutsDialog } from '../components/global-shortcuts-dialog.tsx';
import { OfflineBanner } from '../components/offline-banner.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { QuickCaptureDialog } from '../components/todo-quick-add.tsx';
import { OrgLeftNotice } from '../components/ui.tsx';
import { isDesktopLgViewport, VyDrawer } from '../components/vy-drawer.tsx';
import { VyFloatingDock } from '../components/vy-floating-dock.tsx';
import { normalizeOrgCurrency, OrgCurrencyProvider, useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { agentPermissions, aiConnectionsVisible } from '../lib/agents.ts';
import { useAnimatedPresence } from '../lib/animated-presence.ts';

import { client, clientForOrg, orpc } from '../lib/api.ts';
import { createOrgScopedKeepPreviousData } from '../lib/cache-epoch.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import {
  getHydratedQueryUpdatedAt,
  purgeOtherUsersQueryCache,
  readAuthSessionFingerprint,
} from '../lib/query-cache-idb.ts';
import { reconcileShellCacheUser } from '../lib/shell-cache.ts';
import { ALL_NAV, NAV_KEYWORDS, SETTINGS_ITEMS, appOfPath, installedApps, isShellItemHidden, paletteName, visibleApps, type AppId, type NavItem } from '../lib/apps.ts';
import {
  clearAppRailPins,
  createAppRailPinSyncController,
  promotedPinPathsForApp,
  readAppRailPins,
  resolvePinnedNavItems,
  useAppRailPins,
} from '../lib/app-rail-pins.ts';
import { ensureAppRailB1Preset, migrateAppRailPrefsV2 } from '../lib/app-rail-prefs.ts';
import { AppRailPinProvider } from '../lib/app-rail-pins-context.tsx';
import { getConfig } from '../lib/auth.ts';
import { effectiveModules, installedItems } from '../lib/modules.ts';
import { installedModules, setOrgModules, useModulesVersion } from '../lib/org-modules.ts';
import { shellBadges, unreadNotices } from '../lib/overview.ts';
import { isPaletteShortcut, MAX_PALETTE_CONVERSATIONS, MAX_PALETTE_EXPANDED_RESULTS, searchTerm } from '../lib/palette.ts';
import { notifyProjectViewSelect } from '../lib/project-nav-prefs.ts';
import { browserTimeZone } from '../lib/my-work.ts';
import {
  buildCalendarEventPaletteEntries,
  buildContactPaletteEntries,
  buildConversationPaletteEntries,
  buildDealPaletteEntries,
  buildEmployeePaletteEntries,
  buildMessengerChannelPaletteEntries,
  buildMessengerMessagePaletteEntries,
  buildProjectPaletteEntries,
  buildQuickActionEntries,
  buildRecentPaletteEntries,
  buildSignEnvelopePaletteEntries,
  buildTaskPaletteEntries,
  formatEmployeeRecentDetail,
  type HrQuickActionRole,
} from '../lib/palette-entries.ts';
import {
  clearRecentItems,
  detailSectionKeyForPath,
  isRecentItemVisible,
  normalizeOrgRelativePath,
  recordRecentItem,
  stripSearchAndHash,
  useRecentItems,
} from '../lib/palette-recents.ts';
import { hasOpenModalDialog, isQuickCaptureShortcut, OPEN_MODAL_DIALOG_SELECTOR } from '../lib/quick-add.ts';
import { isGlobalShortcutsModalShortcut, isMacPlatform, isVyDrawerToggleShortcut } from '../lib/shell-shortcuts.ts';
import { buildQuickCreateItems } from '../lib/quick-create.ts';
import { currentScreenName, subscribeScreenName } from '../lib/screen-title.ts';
import { documentNumber } from '../lib/search.ts';
import { canApproveProposals, proposalName } from '../lib/review.ts';
import { useThemeSetting } from '../lib/theme-runtime.ts';
import { signOut } from '../lib/session-actions.ts';
import { DESKTOP_SUB_SIDEBAR_WIDTH_CLASS, hasSecondaryNav, isSidebarToggleShortcut, isSocialInboxPath, useSidebarCollapsed } from '../lib/sidebar-rail.ts';
import { signApi } from '../lib/sign-api.ts';
import { computeDashboardStatusCounts } from '../lib/sign-dashboard-layout.ts';
import { isSelfScrollingFullBleedPath, resolveShellWidthMode } from '../lib/project-nav-prefs.ts';
import { useRouteFocus } from '../lib/route-focus.ts';
import { useScrollRoom } from '../lib/scroll-room.ts';
import { SAFETY_POLL_MS, pollEvery, useInvalidationStream, useStreamLive } from '../lib/stream-hook.ts';
import { totalMessengerUnread } from '../lib/messenger.ts';
import { unreadLabel } from '../lib/social-notifications.ts';
import { canUseVy as hasVyPermission, isVyWorkspacePath } from '../lib/vy.ts';
import {
  getVyDockSuggestions,
  isVyDockCompactPath,
  isVyDockHiddenPath,
  useIsVyDockSuppressed,
  type VyBackgroundRunStatus,
} from '../lib/vy-floating-dock.ts';
import { OPEN_VY_DRAWER_EVENT, type OpenVyDrawerDetail } from '../lib/home-vy.ts';
import {
  hasDesktopInsetTitleBar,
  isLudyDesktop,
  isSafeWorkspaceRoute,
  onDesktopNavigateRoute,
  setDesktopBadgeCount,
} from '../lib/desktop-bridge.ts';
import {
  createAppBadgeCoordinator,
  createBackgroundBrowserNotifier,
  createTabTitleBadgeController,
  createTabVisibilityTracker,
  isBrowserNotificationsEnabled,
  type AppBadgeCoordinator,
  type BackgroundBrowserNotifier,
  type TabTitleBadgeController,
} from '../lib/browser-notifications.ts';
import { currentEndpoint } from '../lib/push.ts';
import { useNotifications } from './social-notifications.tsx';
import { useWorkNotifications } from './notifications.tsx';

// The value, once it has stayed the same for `ms`: the palette's search (#673) waits for a pause in the typing.
function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

export function OrgLayout() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const activeQueryClient = useQueryClient();
  const keepPreviousOrgData = useMemo(
    () => createOrgScopedKeepPreviousData(activeQueryClient, slug, getCurrentOrg),
    [activeQueryClient, slug],
  );
  // The org's own apps (ADR-0053, slice d): the router read them before this screen opened; the stream's org_apps hint, or this tab's own switch, makes this read them again, and a change
  // rebuilds the menus and remounts the screen so every "is this app installed" question below it answers again. A failed read leaves the deployment's list.
  const appsLive = useStreamLive();
  const orgApps = useQuery({
    ...orpc.org.apps.queryOptions(),
    staleTime: 60_000,
    placeholderData: keepPreviousOrgData,
    refetchInterval: pollEvery(appsLive, 60_000, SAFETY_POLL_MS),
  });
  useEffect(() => {
    if (orgApps.data && !orgApps.isError) {
      setOrgModules(effectiveModules(getConfig().modules, orgApps.data.apps));
    }
  }, [orgApps.data, orgApps.isError]);
  const modulesVersion = useModulesVersion();
  const allNav = useMemo(() => installedItems(installedModules(), ALL_NAV), [modulesVersion]); // oxlint-disable-line react-hooks/exhaustive-deps
  const allApps = useMemo(() => installedApps(installedModules()), [modulesVersion]); // oxlint-disable-line react-hooks/exhaustive-deps
  const settingsItems = useMemo(() => installedItems(installedModules(), SETTINGS_ITEMS), [modulesVersion]); // oxlint-disable-line react-hooks/exhaustive-deps
  // The app of the screen (#1528), from the URL so a deep link opens in its app. Overview, Notifications, Audit and Personal data
  // belong to no app: the shell shows the rail and no secondary menu there (#3588). Settings shows its own sub-page menu (#4499).
  const { pathname } = useLocation();
  const resolvedPathname = useRouterState({ select: (s) => (s.resolvedLocation ?? s.location).pathname });
  const contentPathname = useRouterState({
    select: (s) => {
      const leaf = Array.isArray(s.matches) ? s.matches.at(-1) : undefined;
      return leaf?.status === 'pending' ? s.location.pathname : (s.resolvedLocation ?? s.location).pathname;
    },
  });
  const isRoutePending = useRouterState({
    select: (s) => s.status === 'pending' && s.location.pathname !== (s.resolvedLocation ?? s.location).pathname,
  });
  const screenApp = appOfPath(pathname);
  const [menuOpen, setMenuOpen] = useState(false);
  // The active top header sticks to the top on mobile (< md): a control the keyboard focuses stops below it, never under it (#1575, #4926).
  const topChrome = useRef<HTMLDivElement>(null);
  const mainScrollRef = useRef<HTMLDivElement>(null);
  const main = useRef<HTMLElement>(null);
  const screenName = useRouteFocus(main);
  useScrollRoom(topChrome, 'top');
  useEffect(() => {
    if (typeof window !== 'undefined' && window.location?.hash) return;
    if (mainScrollRef.current) {
      mainScrollRef.current.scrollTop = 0;
    }
  }, [resolvedPathname]);
  const navigate = useNavigate();
  // A change of the apps runs the router's guards and renders the screen again (router.invalidate): a screen of an app that was just switched off goes to the overview, as one opened
  // by address does (ADR-0053 section 3), and every other screen is rendered again with the new list, keeping what its user has typed. Not on the first render.
  const router = useRouter();
  const seenVersion = useRef(modulesVersion);
  useEffect(() => {
    if (seenVersion.current === modulesVersion) return;
    seenVersion.current = modulesVersion;
    void router.invalidate();
  }, [modulesVersion, router]);
  const t = useTranslations('nav');
  const tc = useTranslations('common');
  const me = useQuery({ ...orpc.me.get.queryOptions(), staleTime: 60_000 });
  useEffect(() => {
    const activeUserId = me.data?.userId;
    if (activeUserId) {
      reconcileShellCacheUser(activeUserId, {
        onUserSwitch: () => {
          clearRecentItems();
          clearAppRailPins();
          // Keep the new user's live QueryClient intact and purge only other auth identities'
          // IndexedDB rows (keyed by auth subject fingerprint, not kernel user_account.id) (#13280).
          void purgeOtherUsersQueryCache({ keepUserFingerprint: readAuthSessionFingerprint() });
        },
      });
    }
  }, [me.data?.userId]);
  // Hints of this org's changes (issue #69); the counts below poll only while the stream is down.
  useInvalidationStream(slug);
  const live = useStreamLive();
  const pending = useQuery({
    ...orpc.inbox.list.queryOptions({ input: { status: 'pending' } }),
    refetchInterval: pollEvery(live, 30_000, SAFETY_POLL_MS),
  });
  // Social posts waiting for the viewer's review (#749) count on Social's menu item (#2234), not on the inbox. Asked of the modules, not of the
  // menu: the reports item (#2435) is the social module's but shows where crm or ads runs alone, and Social's reads answer not installed there.
  const socialOn = installedModules().includes('social');
  const reviews = useQuery({ ...orpc.social.reviewInbox.queryOptions({ input: {} }), enabled: socialOn, refetchInterval: pollEvery(live, 30_000, SAFETY_POLL_MS) });
  // And what needs a person there (#771): channels to reconnect, posts that did not go out.
  const attention = useQuery({ ...orpc.social.attentionInbox.queryOptions({ input: {} }), enabled: socialOn, refetchInterval: pollEvery(live, 30_000, SAFETY_POLL_MS) });
  // And background work that failed (#1720), which only owners and admins see.
  const org = me.data?.orgs.find((o) => o.slug === slug);
  const orgDetail = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: Boolean(org),
    staleTime: 60_000,
    placeholderData: keepPreviousOrgData,
  });
  const isGlobalOrg = orgDetail.data?.slug === slug && isGlobalPack(orgDetail.data);
  const bookCurrency = normalizeOrgCurrency(orgDetail.data?.slug === slug ? orgDetail.data.baseCurrency : undefined);
  const roleHere = org?.role;
  // HR payroll/admin screens stay restricted to owners and admins, while Cổng nhân viên (`hrMy`) is open to org members too (viewers still see none).
  const managerHere = roleHere === 'owner' || roleHere === 'admin';
  const hrMemberHere = managerHere || roleHere === 'member';
  // Strict fail-closed org verification: evaluates to false while orgDetail is pending/missing or
  // belongs to another org, so tenant-scoped controls never rely on unverified org state.
  const orgMatchesSlug =
    Boolean(org && org.slug === slug) &&
    orgDetail.data !== undefined &&
    orgDetail.data.slug === slug;
  // Frame-1 zero-CLS shell chrome hydration key: allows the URL slug only while membership/org
  // queries are still pending and neither contradicts the slug; fails closed on error or mismatch.
  const shellOrgMatchesSlug =
    orgDetail.data !== undefined
      ? orgMatchesSlug
      : me.isPending
        ? true
        : Boolean(org && org.slug === slug) && orgDetail.isPending;
  const verifiedRailOrgKey = shellOrgMatchesSlug ? slug : null;
  const canManageOrgApps = orgMatchesSlug && managerHere;
  const showAiConnections = aiConnectionsVisible(getConfig().mcpEnabled);
  const visibility = { manager: managerHere, hrMember: hrMemberHere, showAiConnections, isGlobalPack: isGlobalOrg };
  // Items left out of the menu and the palette for a member/viewer who cannot use them (#3225): the AI budgets are for owners and admins, and the AI connections
  // exist only where this system runs MCP. Their screens still answer anyone who types the address.
  const NAV = useMemo(() => allNav.filter((n) => !isShellItemHidden(n, visibility)), [allNav, managerHere, hrMemberHere, showAiConnections, isGlobalOrg]); // oxlint-disable-line react-hooks/exhaustive-deps
  const apps = useMemo(() => visibleApps(allApps, visibility), [allApps, managerHere, hrMemberHere, showAiConnections, isGlobalOrg]); // oxlint-disable-line react-hooks/exhaustive-deps
  const failedJobs = useQuery({
    ...orpc.inbox.raised.queryOptions({ input: {} }),
    enabled: roleHere === 'owner' || roleHere === 'admin',
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });
  const menuBadges = shellBadges({
    pending: pending.data?.length ?? 0,
    attention: socialOn ? (attention.data?.total ?? 0) : 0,
    failedJobs: failedJobs.data?.total ?? 0,
    reviews: socialOn ? (reviews.data?.total ?? 0) : 0,
  });
  // The member's unread notifications (#637), where Social runs.
  const notifications = useNotifications(socialOn);
  const unread = unreadLabel(notifications.data?.unread ?? 0);
  // The kernel's and finance's (#671).
  const work = useWorkNotifications();
  // The bell counts what Home counts (#3591): a notice that a proposal waits is that proposal, already on the Inbox badge and in Home's list.
  const desktopBadgeCount = unreadNotices(work.data);
  const workUnread = unreadLabel(desktopBadgeCount ?? 0);
  useEffect(() => {
    if (!isLudyDesktop()) return;
    setDesktopBadgeCount(desktopBadgeCount ?? 0);
  }, [desktopBadgeCount, slug, me.data?.userId]);
  useEffect(() => {
    if (!isLudyDesktop()) return;
    return () => {
      setDesktopBadgeCount(0);
    };
  }, []);
  useEffect(() => {
    if (!isLudyDesktop()) return;
    return onDesktopNavigateRoute((route) => {
      if (!isSafeWorkspaceRoute(route)) return;
      try {
        void navigate({ href: route });
      } catch {
        // Ignore invalid SPA navigation targets from desktop notifications.
      }
    });
  }, [navigate]);
  const tp = useTranslations('palette');
  const tmw = useTranslations('myWork');
  const f = useFormat();
  const { locale, setLocale } = useLocaleSetting();
  const workUnreadCount = orgMatchesSlug ? (desktopBadgeCount ?? 0) : 0;
  const socialUnreadCount = orgMatchesSlug && socialOn ? (notifications.data?.unread ?? 0) : 0;
  const combinedUnread = workUnreadCount + socialUnreadCount;
  const activeUserId = me.data?.userId ?? '';
  const unreadScopeKey = slug && activeUserId ? `${slug}|${activeUserId}|${socialOn ? 'social' : 'core'}` : '';
  const workHasLiveData = work.isSuccess && !work.isStale && !work.isFetching;
  const socialHasLiveData =
    !socialOn || (notifications.isSuccess && !notifications.isStale && !notifications.isFetching);
  const initialLiveSettled =
    orgMatchesSlug && Boolean(activeUserId) && workHasLiveData && socialHasLiveData;
  const tabTitleBadgeRef = useRef<TabTitleBadgeController | null>(null);
  const browserNotifierRef = useRef<BackgroundBrowserNotifier | null>(null);
  const liveBaselineScopeRef = useRef<string | null>(null);
  const pushSubscribedRef = useRef<{ slug: string; subscribed: boolean }>({ slug: '', subscribed: false });
  const workRefetchRef = useRef(work.refetch);
  const notificationsRefetchRef = useRef(notifications.refetch);
  workRefetchRef.current = work.refetch;
  notificationsRefetchRef.current = notifications.refetch;
  const settledForUpdate =
    liveBaselineScopeRef.current === unreadScopeKey && unreadScopeKey !== ''
      ? orgMatchesSlug &&
        Boolean(activeUserId) &&
        work.isSuccess &&
        !work.isFetching &&
        (!socialOn || (notifications.isSuccess && !notifications.isFetching))
      : initialLiveSettled;
  useEffect(() => {
    let active = true;
    let queryId = 0;
    pushSubscribedRef.current = { slug, subscribed: false };
    const refreshPushState = () => {
      const currentQueryId = ++queryId;
      if (!orgMatchesSlug || !activeUserId) {
        if (active) pushSubscribedRef.current = { slug, subscribed: false };
        return;
      }
      void currentEndpoint()
        .then(async (endpoint) => {
          if (!active || currentQueryId !== queryId) return;
          if (!endpoint) {
            pushSubscribedRef.current = { slug, subscribed: false };
            return;
          }
          const status = await client.notifications.push.status({ endpoint });
          if (active && currentQueryId === queryId) {
            pushSubscribedRef.current = { slug, subscribed: Boolean(status?.subscribed) };
          }
        })
        .catch(() => {
          if (active && currentQueryId === queryId) {
            pushSubscribedRef.current = { slug, subscribed: false };
          }
        });
    };
    refreshPushState();
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        refreshPushState();
      }
    };
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    return () => {
      active = false;
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [slug, activeUserId, orgMatchesSlug]);
  useEffect(() => {
    if (live) return;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'hidden') return;
      void workRefetchRef.current();
      if (socialOn) void notificationsRefetchRef.current();
    }, 60_000);
    return () => clearInterval(timer);
  }, [live, socialOn]);
  useEffect(() => {
    const controller = createTabTitleBadgeController();
    tabTitleBadgeRef.current = controller;
    return () => {
      controller.dispose();
      tabTitleBadgeRef.current = null;
    };
  }, [slug]);
  useEffect(() => {
    tabTitleBadgeRef.current?.update(combinedUnread);
  }, [combinedUnread, slug]);
  const appBadgeRef = useRef<AppBadgeCoordinator | null>(null);
  useEffect(() => {
    const coordinator = createAppBadgeCoordinator({ isDesktop: isLudyDesktop });
    appBadgeRef.current = coordinator;
    return () => {
      coordinator.dispose();
      appBadgeRef.current = null;
    };
  }, []);
  useEffect(() => {
    appBadgeRef.current?.update(combinedUnread, activeUserId);
  }, [combinedUnread, slug, activeUserId]);
  const tabVisibilityRef = useRef<ReturnType<typeof createTabVisibilityTracker> | null>(null);
  useEffect(() => {
    const tracker = createTabVisibilityTracker();
    tabVisibilityRef.current = tracker;
    return () => {
      tracker.dispose();
      tabVisibilityRef.current = null;
    };
  }, []);
  useEffect(() => {
    const notifier = createBackgroundBrowserNotifier({
      isDesktop: isLudyDesktop,
      isEnabled: isBrowserNotificationsEnabled,
      isPushSubscribed: () =>
        pushSubscribedRef.current.slug === slug && pushSubscribedRef.current.subscribed,
      hasOtherVisibleTab: () => tabVisibilityRef.current?.hasOtherVisibleTab() ?? false,
      onNavigate: (route) => {
        if (!isSafeWorkspaceRoute(route)) return;
        try {
          void navigate({ href: route });
        } catch {
          // Ignore invalid SPA navigation targets from browser notifications.
        }
      },
    });
    browserNotifierRef.current = notifier;
    return () => {
      liveBaselineScopeRef.current = null;
      notifier.dispose();
      browserNotifierRef.current = null;
    };
  }, [navigate, slug]);
  useEffect(() => {
    if (!unreadScopeKey) {
      liveBaselineScopeRef.current = null;
      browserNotifierRef.current?.reset();
      return;
    }
    if (liveBaselineScopeRef.current !== unreadScopeKey && initialLiveSettled) {
      liveBaselineScopeRef.current = unreadScopeKey;
    }
    browserNotifierRef.current?.update({
      scopeKey: unreadScopeKey,
      orgSlug: slug,
      count: combinedUnread,
      workCount: workUnreadCount,
      socialCount: socialUnreadCount,
      locale,
      settled: settledForUpdate,
    });
  }, [
    unreadScopeKey,
    slug,
    combinedUnread,
    workUnreadCount,
    socialUnreadCount,
    locale,
    settledForUpdate,
    initialLiveSettled,
  ]);
  const [theme, setTheme] = useThemeSetting();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [quickCaptureOpen, setQuickCaptureOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [vyDrawerOpen, setVyDrawerOpen] = useState(false);
  const [vyPrompt, setVyPrompt] = useState<string | null>(null);
  const [vyBgStatus, setVyBgStatus] = useState<VyBackgroundRunStatus>({ running: false, label: null });
  const vyDockSuppressed = useIsVyDockSuppressed();
  const [userCollapsed, setUserCollapsed] = useSidebarCollapsed();
  const desktopSidebarRef = useRef<HTMLElement>(null);
  const secondarySidebarRef = useRef<HTMLDivElement>(null);
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  const isVyWorkspace = isVyWorkspacePath(pathname);
  const isVyWorkspaceRef = useRef(isVyWorkspace);
  isVyWorkspaceRef.current = isVyWorkspace;
  const hasSecondary = hasSecondaryNav(screenApp, apps, pathname);
  const sidebarCollapsed = !hasSecondary || userCollapsed;
  const sidebarPresence = useAnimatedPresence(!sidebarCollapsed, desktopSidebarRef);
  useEffect(() => {
    setVyDrawerOpen(false);
    setVyPrompt(null);
    setShortcutsOpen(false);
    setVyBgStatus({ running: false, label: null });
  }, [slug]);
  useEffect(() => {
    if (isVyWorkspace) {
      setVyDrawerOpen(false);
      setVyPrompt(null);
    }
  }, [isVyWorkspace]);
  useEffect(() => {
    const onOpenVy = (event: Event) => {
      if (isVyWorkspaceRef.current) return;
      const detail = (event as CustomEvent<OpenVyDrawerDetail>).detail;
      setVyPrompt(detail?.prompt?.trim() ? detail.prompt.trim() : null);
      setVyDrawerOpen(true);
    };
    window.addEventListener(OPEN_VY_DRAWER_EVENT, onOpenVy);
    return () => window.removeEventListener(OPEN_VY_DRAWER_EVENT, onOpenVy);
  }, []);
  // The org's search (#673): parties, documents and journal entries for what is typed in the palette, where finance runs;
  // notes where notes runs (#1675); comms where projects runs (#8340); and salary-safe HR employee directory for managers (#9515).
  const financeOn = NAV.some((n) => n.module === 'finance');
  const crmOn = installedModules().includes('crm');
  const notesOn = installedModules().includes('notes');
  const projectsOn = installedModules().includes('projects');
  const messengerOn = installedModules().includes('messenger');
  const messengerChannelsQuery = useQuery({
    ...orpc.messenger.channelList.queryOptions({ input: { limit: 100 } }),
    enabled: messengerOn && Boolean(org),
    staleTime: 30_000,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });
  const messengerUnread = unreadLabel(totalMessengerUnread(messengerChannelsQuery.data ?? []));
  const hrOn = installedModules().includes('hr');
  const hrEmployeeSearchOn = hrOn && managerHere;
  const hrQuickActionRole: HrQuickActionRole = !hrOn
    ? 'none'
    : managerHere
      ? 'manager'
      : roleHere === 'member'
        ? 'member'
        : 'none';
  const sidebarProjectsQuery = useQuery({
    ...orpc.projects.list.queryOptions({ input: { status: ['active'] } }),
    enabled: projectsOn && Boolean(org) && (screenApp === 'work' || menuOpen),
    staleTime: 30_000,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });
  const sidebarCommsInboxQuery = useQuery({
    ...orpc.projects.comms.inbox.list.queryOptions({ input: { filter: 'unread', limit: 100 } }),
    enabled: projectsOn && Boolean(org) && (screenApp === 'work' || menuOpen),
    staleTime: 30_000,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });
  const sidebarProjects: readonly SidebarProjectItem[] = useMemo(() => {
    const unreadByProject = new Map<string, number>();
    for (const item of sidebarCommsInboxQuery.data?.items ?? []) {
      if (item.muted || item.unreadCount <= 0) continue;
      unreadByProject.set(item.projectId, (unreadByProject.get(item.projectId) ?? 0) + item.unreadCount);
    }
    return (sidebarProjectsQuery.data?.projects ?? []).slice(0, 20).map((project) => {
      const unreadCommsCount = unreadByProject.get(project.id) ?? 0;
      return {
        id: project.id,
        name: project.name,
        ...(unreadCommsCount > 0 ? { unreadCommsCount } : {}),
      };
    });
  }, [sidebarProjectsQuery.data?.projects, sidebarCommsInboxQuery.data?.items]);
  const sidebarTodoListsQuery = useQuery({
    ...orpc.notes.todos.lists.list.queryOptions({ input: {} }),
    enabled: notesOn && Boolean(org) && (screenApp === 'work' || menuOpen),
    staleTime: 30_000,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });
  const sidebarMyWork: SidebarMyWorkData | undefined = useMemo(
    () =>
      notesOn
        ? {
            inboxCount: sidebarTodoListsQuery.data?.inboxCount,
            lists: (sidebarTodoListsQuery.data?.lists ?? []).slice(0, 20).map((list) => ({
              id: list.id,
              name: list.name,
              color: list.color,
              openCount: list.openCount,
            })),
          }
        : undefined,
    [notesOn, sidebarTodoListsQuery.data?.inboxCount, sidebarTodoListsQuery.data?.lists],
  );
  const sidebarEngageQuery = useQuery({
    ...orpc.conversations.counts.queryOptions({ input: {} }),
    enabled: socialOn && Boolean(org) && screenApp === 'crm',
    staleTime: 30_000,
    refetchInterval: pollEvery(live, 30_000, SAFETY_POLL_MS),
  });
  const sidebarEngage: SidebarEngageData | undefined = useMemo(
    () =>
      socialOn
        ? {
            newCount: sidebarEngageQuery.data?.new,
            pendingCount: sidebarEngageQuery.data?.pending,
          }
        : undefined,
    [socialOn, sidebarEngageQuery.data?.new, sidebarEngageQuery.data?.pending],
  );
  const signOn = installedModules().includes('sign');
  const signSidebarQueryEnabled =
    signOn && Boolean(org) && screenApp === 'sign' && typeof signApi.listEnvelopes === 'function';
  const sidebarSignEnvelopesQuery = useQuery({
    queryKey: ['sign', 'envelopes', slug, 'all'] as const,
    queryFn: () => signApi.listEnvelopes({ limit: 100 }),
    enabled: signSidebarQueryEnabled,
    staleTime: 30_000,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });
  const sidebarSignFoldersQuery = useQuery({
    queryKey: ['sign', 'folders', slug] as const,
    queryFn: () => signApi.listFolders(),
    enabled: signOn && Boolean(org) && screenApp === 'sign' && typeof signApi.listFolders === 'function',
    staleTime: 30_000,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });
  const [signSidebarNowMs, setSignSidebarNowMs] = useState<number | null>(null);
  useEffect(() => {
    if (!signSidebarQueryEnabled) return;
    setSignSidebarNowMs(Date.now());
  }, [signSidebarQueryEnabled, sidebarSignEnvelopesQuery.dataUpdatedAt]);
  const sidebarSign: SidebarSignData | undefined = useMemo(() => {
    if (!signOn) return undefined;
    const counts = computeDashboardStatusCounts(
      sidebarSignEnvelopesQuery.data?.items ?? [],
      0,
      signSidebarNowMs,
    );
    return {
      canWrite: Boolean(roleHere && roleHere !== 'viewer'),
      actionNeededCount: counts.actionNeeded,
      waitingCount: counts.waiting,
      scheduledCount: counts.scheduled,
      completedCount: counts.completed,
      draftCount: counts.drafts,
      starredCount: counts.starred,
      folders: (sidebarSignFoldersQuery.data?.items ?? []).slice(0, 12).map((folder) => ({
        id: folder.id,
        name: folder.name,
        envelopeCount: folder.envelopeCount,
      })),
    };
  }, [signOn, roleHere, sidebarSignEnvelopesQuery.data?.items, sidebarSignFoldersQuery.data?.items, signSidebarNowMs]);
  const shellWidthMode = resolveShellWidthMode(contentPathname);
  const fullBleed = shellWidthMode === 'full-bleed';
  const selfScrollingFullBleed = isSelfScrollingFullBleedPath(contentPathname);
  const canQuickCapture = notesOn && me.isSuccess && Boolean(org) && roleHere !== 'viewer';
  const canCreateTeamTask = me.isSuccess && Boolean(org) && agentPermissions(roleHere).tasks;
  const aiMeter = useQuery({
    ...orpc.ai.meter.queryOptions({ input: {} }),
    enabled: Boolean(org),
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
    staleTime: 60_000,
    placeholderData: keepPreviousOrgData,
  });
  const vyToday = useQuery({ ...orpc.today.list.queryOptions(), enabled: vyDrawerOpen && !isVyWorkspace && Boolean(org) });
  const canUseVy = hasVyPermission(orgDetail.data?.permissions);
  const canViewAiBudgets = agentPermissions(roleHere).budgets;
  const gmName = vyToday.data?.coworkers.gm ?? COWORKER_ROSTER.gm;
  const vyDockHiddenByChrome =
    vyDrawerOpen ||
    paletteOpen ||
    quickCaptureOpen ||
    shortcutsOpen ||
    menuOpen ||
    vyDockSuppressed ||
    isVyDockHiddenPath(contentPathname);
  const vyDockCompact = isVyDockCompactPath(contentPathname);
  const vyDockAiAvailable =
    orgDetail.isSuccess &&
    canUseVy &&
    aiMeter.data !== undefined &&
    aiMeter.data.aiOn &&
    aiMeter.data.state !== 'stop';
  const showVyDock = !vyDockHiddenByChrome && (vyBgStatus.running || vyDockAiAvailable);
  // Keep the compact bottom gutter stable while transient overlays (Cmd+K, QuickCapture, VyDrawer, bulk bar) open/close.
  const vyDockCompactGutter = vyDockCompact && (vyBgStatus.running || vyDockAiAvailable);
  // Overlay the centered floating Vy dock on self-scrolling full-bleed routes so it never pushes
  // <main> taller than [data-app-shell-scroller] and triggers a second vertical scrollbar (#14471).
  const vyDockFloatingOverlay = selfScrollingFullBleed && showVyDock && !vyDockCompact;
  const vyDockSuggestions = useMemo(
    () =>
      getVyDockSuggestions({
        pathname,
        appId: screenApp ?? null,
        modules: installedModules(),
        role: roleHere,
      }),
    [pathname, screenApp, modulesVersion, roleHere], // oxlint-disable-line react-hooks/exhaustive-deps
  );
  const quickCreateItems = useMemo(
    () => buildQuickCreateItems({ modules: installedModules(), role: roleHere, canCreateTeamTask, canQuickCapture, isGlobalPack: isGlobalOrg }),
    [modulesVersion, roleHere, canCreateTeamTask, canQuickCapture, isGlobalOrg], // oxlint-disable-line react-hooks/exhaustive-deps
  );
  const orgIdHere = org?.orgId;
  const userIdHere = me.data?.userId;
  const pinScope = useMemo(
    () => (me.isSuccess && orgIdHere && userIdHere ? { orgId: orgIdHere, userId: userIdHere } : null),
    [me.isSuccess, orgIdHere, userIdHere],
  );
  const pinScopeKey = pinScope ? `${pinScope.userId}:${pinScope.orgId}` : null;
  const pinnedPaths = useAppRailPins(pinScope);
  const navPrefsQuery = useQuery({
    ...orpc.navPrefs.get.queryOptions(),
    enabled: Boolean(pinScope),
    staleTime: 60_000,
    placeholderData: keepPreviousOrgData,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });
  const activeQueryClientRef = useRef(activeQueryClient);
  activeQueryClientRef.current = activeQueryClient;
  const pinSyncRef = useRef<ReturnType<typeof createAppRailPinSyncController> | null>(null);
  if (!pinSyncRef.current) {
    pinSyncRef.current = createAppRailPinSyncController({
      maxServerPaths: MAX_MEMBER_NAV_PINNED_PATHS,
      saveToServer: async (targetSlug, paths) => {
        if (getCurrentOrg() === targetSlug) {
          await activeQueryClientRef.current.cancelQueries({ queryKey: orpc.navPrefs.get.queryKey() });
        }
        return clientForOrg(targetSlug).navPrefs.set({ pinnedPaths: paths });
      },
      onServerSaved: (_scopeKey, targetSlug, saved) => {
        if (getCurrentOrg() !== targetSlug) return;
        void activeQueryClientRef.current.cancelQueries({ queryKey: orpc.navPrefs.get.queryKey() });
        activeQueryClientRef.current.setQueryData(orpc.navPrefs.get.queryKey(), saved);
      },
    });
  }
  const preSyncLocalPinsRef = useRef<Map<string, boolean>>(new Map());
  useEffect(() => {
    pinSyncRef.current?.setActiveScope(pinScopeKey);
    if (pinScope && pinScopeKey && !preSyncLocalPinsRef.current.has(pinScopeKey)) {
      preSyncLocalPinsRef.current.set(pinScopeKey, readAppRailPins(pinScope).length > 0);
    }
  }, [pinScope, pinScopeKey]);
  useEffect(() => {
    if (!verifiedRailOrgKey || !pinScope || !pinScopeKey) return;
    if (getCurrentOrg() !== slug) return;
    if (!preSyncLocalPinsRef.current.has(pinScopeKey)) {
      preSyncLocalPinsRef.current.set(pinScopeKey, readAppRailPins(pinScope).length > 0);
    }
    const hydratedAt = getHydratedQueryUpdatedAt(activeQueryClient, orpc.navPrefs.get.queryKey());
    const hasLiveNavPrefs =
      navPrefsQuery.isSuccess &&
      !navPrefsQuery.isPlaceholderData &&
      (hydratedAt === null || navPrefsQuery.dataUpdatedAt !== hydratedAt);
    if (!hasLiveNavPrefs) return;
    // Run BEFORE onServerData so local pins not yet cleared by server reconciliation are preserved.
    const localPins = readAppRailPins(pinScope);
    const legacyPaths = [...new Set([...localPins, ...navPrefsQuery.data.pinnedPaths])];
    migrateAppRailPrefsV2(verifiedRailOrgKey, { legacyPinnedPaths: legacyPaths, notify: true });
    if (orgMatchesSlug && roleHere !== undefined && orgApps.isSuccess && !orgApps.isPlaceholderData) {
      // Use the pre-hydration local-pin snapshot so query arrival order (navPrefs before org.apps)
      // never flips a fresh org into "existing user" after onServerData copies server pins locally.
      // Server rows with updatedAt !== null are always treated as existing non-destructively on
      // every deployment (SaaS and self-hosted); persisting preset version server-side is a follow-up.
      const hadLocalPinsBeforeSync = preSyncLocalPinsRef.current.get(pinScopeKey) ?? false;
      const hasExistingPinPrefs = hadLocalPinsBeforeSync || navPrefsQuery.data.updatedAt !== null;
      ensureAppRailB1Preset(
        verifiedRailOrgKey,
        {
          role: roleHere,
          installedModules: effectiveModules(getConfig().modules, orgApps.data.apps),
        },
        { hasLegacyPins: hasExistingPinPrefs, notify: true },
      );
    }
  }, [
    activeQueryClient,
    verifiedRailOrgKey,
    pinScope,
    slug,
    orgMatchesSlug,
    roleHere,
    orgApps.isSuccess,
    orgApps.isPlaceholderData,
    orgApps.data,
    navPrefsQuery.isSuccess,
    navPrefsQuery.isPlaceholderData,
    navPrefsQuery.data,
    navPrefsQuery.dataUpdatedAt,
  ]);
  useEffect(() => {
    if (!pinScope || !pinScopeKey || !navPrefsQuery.data || navPrefsQuery.isPlaceholderData) return;
    if (getCurrentOrg() !== slug) return;
    // Skip marking pinSync hydrated from a stale IndexedDB snapshot; wait for a live server fetch
    // so pre-revalidation edits use queuedOps instead of overwriting remote pin changes (#13280).
    const hydratedAt = getHydratedQueryUpdatedAt(activeQueryClient, orpc.navPrefs.get.queryKey());
    if (hydratedAt !== null && navPrefsQuery.dataUpdatedAt === hydratedAt) return;
    pinSyncRef.current?.onServerData(pinScope, pinScopeKey, slug, navPrefsQuery.data);
  }, [activeQueryClient, pinScope, pinScopeKey, slug, navPrefsQuery.data, navPrefsQuery.dataUpdatedAt, navPrefsQuery.isPlaceholderData]);
  useEffect(() => {
    if (!pinScope || !pinScopeKey) return;
    const onOnline = () => pinSyncRef.current?.retryDirty(pinScope, pinScopeKey, slug);
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [pinScope, pinScopeKey, slug]);
  const pinnedNavItems = useMemo(() => resolvePinnedNavItems(pinnedPaths, NAV), [pinnedPaths, NAV]);
  const pinnedPathSet = useMemo(() => new Set<string>(pinnedPaths), [pinnedPaths]);
  const visiblePinnedPathSet = useMemo(() => new Set<string>(pinnedNavItems.map((item) => item.to)), [pinnedNavItems]);
  const handleTogglePin = (to: NavItem['to']) => {
    if (!pinScope || !pinScopeKey) return;
    pinSyncRef.current?.applyEdit(pinScope, pinScopeKey, slug, { type: 'toggle', to });
  };
  const handleUnpinItem = (to: NavItem['to']) => {
    if (!pinScope || !pinScopeKey) return;
    pinSyncRef.current?.applyEdit(pinScope, pinScopeKey, slug, { type: 'unpin', to });
  };
  const handleAppUnpinned = (appId: AppId) => {
    if (!pinScope || !pinScopeKey) return;
    for (const legacyPath of promotedPinPathsForApp(appId)) {
      pinSyncRef.current?.applyEdit(pinScope, pinScopeKey, slug, { type: 'unpin', to: legacyPath });
    }
  };
  const handleReorderPin = (to: NavItem['to'], direction: 'up' | 'down') => {
    if (!pinScope || !pinScopeKey) return;
    pinSyncRef.current?.applyEdit(pinScope, pinScopeKey, slug, { type: 'reorder', to, direction, visiblePaths: visiblePinnedPathSet });
  };
  const recentScope = useMemo(
    () => ({ orgId: orgIdHere, userId: userIdHere }),
    [orgIdHere, userIdHere],
  );
  const recentItems = useRecentItems(me.isSuccess && orgIdHere ? slug : '', recentScope);
  const suppressedPathnameRef = useRef<string | null>(null);

  useEffect(() => {
    const suppressed = suppressedPathnameRef.current;
    suppressedPathnameRef.current = null;
    if (!me.isSuccess || !orgIdHere) return;
    const relativePath = normalizeOrgRelativePath(resolvedPathname, slug);
    if (!relativePath) return;
    if (!isRecentItemVisible({ path: relativePath }, { modules: installedModules(), visibility: { manager: managerHere, hrMember: hrMemberHere, showAiConnections, isGlobalPack: isGlobalOrg } })) {
      return;
    }
    if (suppressed === relativePath.toLowerCase()) return;
    let recordedLabel: string | null = null;
    const tryRecord = () => {
      const name = currentScreenName()?.trim();
      if (!name || name === recordedLabel) return;
      recordedLabel = name;
      const isDetailRecord = detailSectionKeyForPath(relativePath) !== null;
      recordRecentItem(
        slug,
        {
          id: relativePath,
          path: relativePath,
          label: name,
          kind: isDetailRecord ? 'record' : 'screen',
        },
        { orgId: orgIdHere, userId: userIdHere },
      );
    };
    tryRecord();
    return subscribeScreenName(tryRecord);
  }, [slug, orgIdHere, userIdHere, me.isSuccess, resolvedPathname, modulesVersion, managerHere, hrMemberHere, showAiConnections, isGlobalOrg]);

  const [paletteQuery, setPaletteQuery] = useState('');
  const typed = paletteOpen ? searchTerm(paletteQuery) : null;
  const term = useSettled(typed, 250);
  // Documents and journal entries of the entity chosen in the shell (#1280), where the results link to.
  const entity = useChosenEntity();
  const found = useQuery({
    ...orpc.search.query.queryOptions({ input: { q: term ?? '', legalEntityId: entity.legalEntityId } }),
    enabled: financeOn && entity.ready && term !== null && term === typed,
    staleTime: 30_000,
  });
  // Words typed without marks find them ("hoa don" finds "hóa đơn"); the server's row policies keep other members'
  // private notes out.
  const notesFound = useQuery({
    ...orpc.notes.search.queryOptions({ input: { q: term ?? '', limit: 8 } }),
    enabled: notesOn && term !== null && term === typed,
    staleTime: 30_000,
  });
  // Unaccented Vietnamese full-text search across Project Comms (#8340); RLS hides private projects and other users' unpublished scheduled drafts.
  const commsFound = useQuery({
    ...orpc.projects.comms.search.queryOptions({ input: { q: term ?? '', limit: 8 } }),
    enabled: projectsOn && term !== null && term === typed,
    staleTime: 30_000,
  });
  // Tenant + channel-member scoped full-text search across Ludy Messenger messages (#13395).
  const messengerMessagesFound = useQuery({
    ...orpc.messenger.messageSearch.queryOptions({ input: { q: term ?? '', limit: 8 } }),
    enabled: messengerOn && Boolean(org) && term !== null && term === typed,
    staleTime: 30_000,
  });
  // Tenant + channel-policy scoped customer conversation search across CRM Inbox (#13449).
  const conversationsFound = useQuery({
    ...orpc.conversations.list.queryOptions({ input: { q: term ?? '', limit: MAX_PALETTE_CONVERSATIONS } }),
    enabled: socialOn && Boolean(org) && term !== null && term === typed,
    staleTime: 30_000,
  });
  // Salary-safe HR directory quick search (#9515): strictly managers (owner/admin), never members/viewers, and never hr.payroll.employees.list.
  const employeesFound = useQuery({
    ...orpc.hr.team.directory.queryOptions({ input: { search: term ?? '' } }),
    enabled: hrOn && managerHere && entity.ready && term !== null && term === typed,
    staleTime: 30_000,
  });
  // Expanded Cmd+K org-scoped search (#13835): CRM deals/contacts/companies, Projects, Tasks, eSign envelopes, and Calendar events.
  // Each supplementary group is module-gated, capped at 5 hits, never retried on 403/disabled, and fails silently without console noise.
  const dealsBaseOpts = orpc.crm.deals.list.queryOptions({
    input: {
      filters: { v: 1, all: [{ field: 'search', op: 'contains', value: term ?? '' }] },
      limit: MAX_PALETTE_EXPANDED_RESULTS,
    },
  });
  const dealsFound = useQuery({
    ...dealsBaseOpts,
    queryKey: [...dealsBaseOpts.queryKey, slug],
    enabled: crmOn && Boolean(org) && term !== null && term === typed,
    staleTime: 30_000,
    retry: false,
  });
  const contactsBaseOpts = orpc.crm.contacts.list.queryOptions({
    input: {
      filters: { v: 1, all: [{ field: 'search', op: 'contains', value: term ?? '' }] },
      limit: MAX_PALETTE_EXPANDED_RESULTS,
    },
  });
  const contactsFound = useQuery({
    ...contactsBaseOpts,
    queryKey: [...contactsBaseOpts.queryKey, slug],
    enabled: crmOn && Boolean(org) && term !== null && term === typed,
    staleTime: 30_000,
    retry: false,
  });
  const projectsPaletteBaseOpts = orpc.projects.list.queryOptions({ input: {} });
  const projectsPaletteQuery = useQuery({
    ...projectsPaletteBaseOpts,
    queryKey: [...projectsPaletteBaseOpts.queryKey, slug],
    enabled: projectsOn && Boolean(org) && term !== null && term === typed,
    staleTime: 30_000,
    retry: false,
  });
  const projectsTruncated = projectsPaletteQuery.data?.truncated === true;
  const projectsSearchBaseOpts = orpc.projects.list.queryOptions({
    input: { search: term ?? undefined, limit: MAX_PALETTE_EXPANDED_RESULTS },
  });
  const projectsSearchQuery = useQuery({
    ...projectsSearchBaseOpts,
    queryKey: [...projectsSearchBaseOpts.queryKey, slug],
    enabled: projectsOn && Boolean(org) && projectsTruncated && term !== null && term === typed,
    staleTime: 30_000,
    retry: false,
  });
  const tasksBaseOpts = orpc.tasks.list.queryOptions({
    input: {
      filters: { v: 1, all: [{ field: 'search', op: 'contains', value: term ?? '' }] },
    },
  });
  const tasksFound = useQuery({
    ...tasksBaseOpts,
    queryKey: [...tasksBaseOpts.queryKey, slug],
    enabled: Boolean(org) && term !== null && term === typed,
    staleTime: 30_000,
    retry: false,
  });
  const signPaletteBaseOpts = orpc.sign.envelope.list.queryOptions({
    input: { search: term ?? '', limit: MAX_PALETTE_EXPANDED_RESULTS },
  });
  const signFound = useQuery({
    ...signPaletteBaseOpts,
    queryKey: [...signPaletteBaseOpts.queryKey, slug],
    enabled: signOn && Boolean(org) && term !== null && term === typed,
    staleTime: 30_000,
    retry: false,
  });
  const calendarTimeZone = useMemo(() => browserTimeZone(), []);
  const calendarDayBucket = Math.floor(Date.now() / 86_400_000);
  const calendarWindow = useMemo(() => {
    const dayMs = 86_400_000;
    const anchor = calendarDayBucket * dayMs;
    return {
      from: new Date(anchor - 7 * dayMs).toISOString(),
      to: new Date(anchor + 30 * dayMs).toISOString(),
    };
  }, [calendarDayBucket]);
  const calendarBaseOpts = orpc.calendar.unifiedRange.queryOptions({
    input: {
      from: calendarWindow.from,
      to: calendarWindow.to,
      timeZone: calendarTimeZone,
      layers: ['my_calendar'],
    },
  });
  const calendarFound = useQuery({
    ...calendarBaseOpts,
    queryKey: [...calendarBaseOpts.queryKey, slug],
    enabled: Boolean(org) && term !== null && term === typed,
    staleTime: 30_000,
    retry: false,
  });
  const searchState =
    typed === null
      ? 'idle'
      : (financeOn && found.isError) ||
          (notesOn && notesFound.isError) ||
          (projectsOn && commsFound.isError) ||
          (messengerOn && Boolean(org) && messengerMessagesFound.isError) ||
          (socialOn && Boolean(org) && conversationsFound.isError) ||
          (hrEmployeeSearchOn && employeesFound.isError)
        ? 'failed'
        : term !== typed ||
            (financeOn && (!entity.ready || found.isFetching)) ||
            (notesOn && notesFound.isFetching) ||
            (projectsOn && commsFound.isFetching) ||
            (messengerOn && Boolean(org) && messengerMessagesFound.isFetching) ||
            (socialOn && Boolean(org) && conversationsFound.isFetching) ||
            (hrEmployeeSearchOn && (!entity.ready || employeesFound.isFetching)) ||
            (crmOn && Boolean(org) && (dealsFound.isFetching || contactsFound.isFetching)) ||
            (projectsOn && Boolean(org) && (projectsPaletteQuery.isFetching || projectsSearchQuery.isFetching)) ||
            (Boolean(org) && (tasksFound.isFetching || calendarFound.isFetching)) ||
            (signOn && Boolean(org) && signFound.isFetching)
          ? 'searching'
          : 'idle';
  const isMac = isMacPlatform();
  const paletteKeys = isMac ? '⌘ K' : 'Ctrl K';

  // Ctrl K (Cmd K on a Mac) opens or closes the command palette from any screen of the org.
  // Ctrl J (Cmd J on a Mac) toggles the global Vy drawer outside /vy when no blocking modal is open (#13835).
  // `?` toggles the global shortcuts cheat-sheet outside editable fields, deferring to route-level `?` handlers via defaultPrevented (#13835).
  // Alt+Q opens the quick capture modal when the notes module is active and focus is not in an editable field.
  // `[` toggles the desktop secondary sidebar menu when the route owns one and focus is not in an editable field.
  useEffect(() => {
    let pendingShortcutTimer: ReturnType<typeof setTimeout> | null = null;
    const clearPendingShortcut = () => {
      if (pendingShortcutTimer !== null) {
        clearTimeout(pendingShortcutTimer);
        pendingShortcutTimer = null;
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (isPaletteShortcut(event)) {
        clearPendingShortcut();
        event.preventDefault();
        setShortcutsOpen(false);
        setPaletteOpen((open) => !open);
        return;
      }
      const doc = typeof document !== 'undefined' ? document : null;
      const activeElement = doc ? doc.activeElement : null;
      const vyMobileOpen = vyDrawerOpen && !isDesktopLgViewport();
      const openDialogCount =
        vyMobileOpen && doc && typeof doc.querySelectorAll === 'function'
          ? doc.querySelectorAll(OPEN_MODAL_DIALOG_SELECTOR).length
          : 0;
      const vyModalBlocked =
        paletteOpen ||
        quickCaptureOpen ||
        shortcutsOpen ||
        menuOpen ||
        (vyMobileOpen ? openDialogCount > 1 : hasOpenModalDialog(doc));
      if (isVyDrawerToggleShortcut(event, { isVyWorkspace: isVyWorkspaceRef.current, modalOpen: vyModalBlocked })) {
        clearPendingShortcut();
        event.preventDefault();
        if (vyDrawerOpen) setVyPrompt(null);
        setVyDrawerOpen((open) => !open);
        return;
      }
      if (
        !shortcutsOpen &&
        isGlobalShortcutsModalShortcut(event, {
          shortcutsOpen: false,
          modalOpen: paletteOpen || quickCaptureOpen || menuOpen || vyMobileOpen || hasOpenModalDialog(doc),
          activeElement,
        })
      ) {
        // Defer one macrotask (not microtask) so route-level bubble window `?` handlers mounted after OrgLayout
        // (My Work, eSign envelopes, finance batch grids) finish running and can cancel via event.preventDefault().
        clearPendingShortcut();
        pendingShortcutTimer = setTimeout(() => {
          pendingShortcutTimer = null;
          if (event.defaultPrevented) return;
          setShortcutsOpen(true);
        }, 0);
        return;
      }
      if (
        isQuickCaptureShortcut(event, {
          notesEnabled: notesOn,
          authenticated: me.isSuccess && Boolean(org),
          canWrite: roleHere !== 'viewer',
          modalOpen: shortcutsOpen || hasOpenModalDialog(doc),
          activeElement,
        })
      ) {
        clearPendingShortcut();
        event.preventDefault();
        setMenuOpen(false);
        setPaletteOpen(false);
        setQuickCaptureOpen(true);
        return;
      }
      if (
        isSidebarToggleShortcut(event, {
          hasSecondary,
          modalOpen:
            paletteOpen ||
            quickCaptureOpen ||
            shortcutsOpen ||
            menuOpen ||
            vyMobileOpen ||
            hasOpenModalDialog(doc),
          isDesktop: typeof window === 'undefined' || !window.matchMedia ? true : window.matchMedia('(min-width: 768px)').matches,
          activeElement,
        })
      ) {
        clearPendingShortcut();
        event.preventDefault();
        // secondarySidebarRef.current is only mounted when the desktop sidebar is expanded.
        const collapsingFromSecondary =
          Boolean(activeElement) &&
          Boolean(secondarySidebarRef.current?.contains(activeElement));
        setUserCollapsed((prev) => !prev);
        if (collapsingFromSecondary) {
          requestAnimationFrame(() => sidebarToggleRef.current?.focus({ preventScroll: true }));
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      clearPendingShortcut();
      window.removeEventListener('keydown', onKey);
    };
  }, [hasSecondary, notesOn, me.isSuccess, org, roleHere, paletteOpen, quickCaptureOpen, shortcutsOpen, menuOpen, vyDrawerOpen, setUserCollapsed]);

  // Capture-phase `?` handler active only while GlobalShortcutsDialog is open so pressing `?` closes it
  // cleanly even on routes like Mail whose own document-level `?` handler would otherwise call preventDefault().
  useEffect(() => {
    if (!shortcutsOpen) return;
    const onCaptureKey = (event: KeyboardEvent) => {
      const activeElement = typeof document !== 'undefined' ? document.activeElement : null;
      if (isGlobalShortcutsModalShortcut(event, { shortcutsOpen: true, activeElement })) {
        event.preventDefault();
        event.stopPropagation();
        setShortcutsOpen(false);
      }
    };
    window.addEventListener('keydown', onCaptureKey, true);
    return () => window.removeEventListener('keydown', onCaptureKey, true);
  }, [shortcutsOpen]);

  const recentEntries = useMemo<PaletteEntry[]>(
    () =>
      buildRecentPaletteEntries({
        items: recentItems,
        modules: installedModules(),
        visibility: { manager: managerHere, hrMember: hrMemberHere, showAiConnections, isGlobalPack: isGlobalOrg },
        tNav: t,
        onVisit: (item) => {
          const targetPathname = stripSearchAndHash(item.path).toLowerCase();
          const currentRelative = normalizeOrgRelativePath(resolvedPathname, slug)?.toLowerCase();
          if (item.path.toLowerCase() !== targetPathname && currentRelative !== targetPathname) {
            suppressedPathnameRef.current = targetPathname;
          }
          recordRecentItem(
            slug,
            {
              id: item.id,
              path: item.path,
              label: item.label,
              ...(item.detail ? { detail: item.detail } : {}),
              kind: item.kind,
            },
            { orgId: orgIdHere, userId: userIdHere },
          );
          void navigate({ href: `/${encodeURIComponent(slug)}${item.path}` });
        },
      }),
    [recentItems, modulesVersion, managerHere, hrMemberHere, showAiConnections, isGlobalOrg, t, resolvedPathname, slug, orgIdHere, userIdHere, navigate], // oxlint-disable-line react-hooks/exhaustive-deps
  );

  const paletteEntries = useMemo<PaletteEntry[]>(
    () => [
      ...recentEntries,
      ...NAV.map((item) => ({
        id: `go:${item.to}`,
        group: 'go' as const,
        label: paletteName(item.label, (key) => t(key)),
        ...(NAV_KEYWORDS[item.label] ? { keywords: NAV_KEYWORDS[item.label] } : {}),
        run: () => void navigate({ to: item.to, params: { slug } }),
      })),
      ...((socialOn ? reviews.data?.items : undefined) ?? []).map((item) => ({
        id: `social-review:${item.postId}`,
        group: 'proposals' as const,
        label: item.title || item.excerpt,
        detail: item.channels.map((c) => c.displayName).join(', '),
        run: () => void navigate({ to: '/$slug/social/$id', params: { slug, id: item.postId } }),
      })),
      ...(pending.data ?? []).map((item) => ({
        id: `proposal:${item.id}`,
        group: 'proposals' as const,
        label: proposalName(item),
        detail: `${item.title}, ${f.money(item.total, bookCurrency)}`,
        run: () => void navigate({ to: '/$slug/inbox/$id', params: { slug, id: item.id } }),
      })),
      ...buildQuickActionEntries({
        slug,
        orgs: me.data?.orgs ?? [],
        currentOrgName: org?.name,
        locale,
        theme,
        canQuickCapture,
        canCreateTeamTask,
        canAskNotesVy: notesOn,
        hrRole: hrQuickActionRole,
        strings: {
          newTask: tp('newTask'),
          quickCapturePalette: tmw('quickCapturePalette'),
          tasksLabel: t('tasks'),
          askNotesVy: tp('askNotesVy'),
          askNotesVyDetail: tp('askNotesVyDetail'),
          hr: {
            newEmployee: tp('hr.newEmployee'),
            newEmployeeDetail: tp('hr.newEmployeeDetail'),
            payroll: tp('hr.payroll'),
            payrollDetail: tp('hr.payrollDetail'),
            attendance: tp('hr.attendance'),
            attendanceDetail: tp('hr.attendanceDetail'),
            declarations: tp('hr.declarations'),
            declarationsDetail: tp('hr.declarationsDetail'),
            bankTemplates: tp('hr.bankTemplates'),
            bankTemplatesDetail: tp('hr.bankTemplatesDetail'),
            recruiting: tp('hr.recruiting'),
            recruitingDetail: tp('hr.recruitingDetail'),
            myHr: tp('hr.myHr'),
            myHrDetail: tp('hr.myHrDetail'),
            myAttendance: tp('hr.myAttendance'),
            myAttendanceDetail: tp('hr.myAttendanceDetail'),
            myPay: tp('hr.myPay'),
            myPayDetail: tp('hr.myPayDetail'),
          },
          switchThemeAction: tp('switchThemeAction'),
          switchOrgAction: tp('switchOrgAction'),
          currentChoice: tp('currentChoice'),
          switchOrg: (name) => tp('switchOrg', { name }),
          switchLocale: (name) => tp('switchLocale', { name }),
          addOrg: t('addOrg'),
          themeName: (th) => tc(`themes.${th}`),
          signOut: tc('signOut'),
        },
        onQuickCapture: () => setQuickCaptureOpen(true),
        onNewTeamTask: () => void navigate({ to: '/$slug/tasks', params: { slug }, search: { new: '1' } }),
        onAskNotesVy: () => void navigate({ to: '/$slug/notes', params: { slug }, search: { askVy: '1' } }),
        hrHandlers: {
          onNewEmployee: () => void navigate({ to: '/$slug/hr/employees', params: { slug }, search: { action: 'new' } }),
          onPayroll: () => void navigate({ to: '/$slug/hr/payroll', params: { slug } }),
          onAttendance: () => void navigate({ to: '/$slug/hr/attendance', params: { slug } }),
          onDeclarations: () => void navigate({ to: '/$slug/hr/declarations', params: { slug } }),
          onBankTemplates: () => void navigate({ to: '/$slug/hr/bank-templates', params: { slug } }),
          onRecruiting: () => void navigate({ to: '/$slug/hr/recruiting', params: { slug } }),
          onMyHr: () => void navigate({ to: '/$slug/hr/my', params: { slug } }),
          onMyAttendance: () => void navigate({ to: '/$slug/hr/my', params: { slug }, search: { tab: 'attendance' } }),
          onMyPay: () => void navigate({ to: '/$slug/hr/my', params: { slug }, search: { tab: 'pay' } }),
        },
        onSwitchOrg: (orgSlug) => void navigate({ to: '/$slug/vy', params: { slug: orgSlug } }),
        onAddOrg: () => void navigate({ to: '/onboarding' }),
        onSetLocale: setLocale,
        onSetTheme: setTheme,
        onSignOut: () => void signOut(),
      }),
    ],
    [recentEntries, NAV, pending.data, reviews.data, socialOn, notesOn, hrQuickActionRole, me.data?.orgs, org?.name, slug, locale, theme, canQuickCapture, canCreateTeamTask, t, tp, tmw, tc, f, bookCurrency, navigate, setLocale, setTheme],
  );
  const foundEntries = useMemo<PaletteEntry[]>(() => {
    const settled = typed !== null && term === typed;
    const notes = (settled && notesOn ? notesFound.data : undefined) ?? [];
    const commsHits = (settled && projectsOn ? commsFound.data?.hits : undefined) ?? [];
    const rememberSearchRecord = (path: string, label: string, detail?: string) => {
      const targetPathname = stripSearchAndHash(path).toLowerCase();
      const currentRelative = normalizeOrgRelativePath(resolvedPathname, slug)?.toLowerCase();
      if (path.toLowerCase() !== targetPathname && currentRelative !== targetPathname) {
        suppressedPathnameRef.current = targetPathname;
      }
      recordRecentItem(
        slug,
        { id: path, path, label, ...(detail ? { detail } : {}), kind: 'record' },
        { orgId: orgIdHere, userId: userIdHere },
      );
    };
    const noteEntries = notes.map((n) => {
      const detail = tp(n.visibility === 'private' ? 'notePrivate' : 'noteShared');
      return {
        id: `note:${n.id}`,
        group: 'notes' as const,
        label: n.title,
        detail,
        run: () => {
          rememberSearchRecord(`/notes?note=${encodeURIComponent(n.id)}`, n.title, detail);
          void navigate({ to: '/$slug/notes', params: { slug }, search: { note: n.id } });
        },
      };
    });
    const commsEntries = commsHits.map((hit) => {
      const detail = `${hit.projectName} · #${hit.channelName} · ${hit.excerpt}`;
      const relPath = `/projects/${encodeURIComponent(hit.projectId)}?view=comms&channelId=${encodeURIComponent(hit.channelId)}&threadId=${encodeURIComponent(hit.threadId)}&messageId=${encodeURIComponent(hit.messageId)}`;
      return {
        id: `comms:${hit.messageId}`,
        group: 'comms' as const,
        label: hit.threadTitle,
        detail,
        run: () => {
          rememberSearchRecord(relPath, hit.threadTitle, `${hit.projectName} · #${hit.channelName}`);
          void navigate({
            to: '/$slug/projects/$id',
            params: { slug, id: hit.projectId },
            search: {
              view: 'comms',
              channelId: hit.channelId,
              threadId: hit.threadId,
              messageId: hit.messageId,
            } as never,
          }).then(() => {
            notifyProjectViewSelect(hit.projectId, 'comms', {
              channelId: hit.channelId,
              threadId: hit.threadId,
              messageId: hit.messageId,
            });
          });
        },
      };
    });
    const messengerChannelEntries =
      messengerOn && Boolean(org) && paletteOpen && paletteQuery.trim().length > 0
        ? buildMessengerChannelPaletteEntries({
            channels: messengerChannelsQuery.data ?? [],
            query: paletteQuery,
            strings: {
              channel: tp('messengerChannel'),
              dm: tp('messengerDm'),
              objectThread: tp('messengerObjectThread'),
            },
            onSelect: (channel) => {
              // Only record public channels in localStorage recents (never persist private/DM metadata).
              if (channel.kind === 'public') {
                const relPath = `/messenger?channel=${encodeURIComponent(channel.id)}`;
                const channelDetail =
                  channel.objectType !== null && channel.objectId !== null
                    ? tp('messengerObjectThread')
                    : tp('messengerChannel');
                rememberSearchRecord(relPath, `#${channel.name}`, channelDetail);
              }
              void navigate({
                to: '/$slug/messenger',
                params: { slug },
                search: { channel: channel.id },
              });
            },
          })
        : [];
    const messengerMessageEntries =
      settled && messengerOn && Boolean(org) && messengerMessagesFound.data
        ? buildMessengerMessagePaletteEntries({
            hits: messengerMessagesFound.data.hits,
            strings: {
              threadReply: tp('messengerThreadReply'),
            },
            formatDate: (iso) => f.date(iso),
            onSelect: (hit) => {
              // Never persist message body excerpts or private/DM channel data into localStorage recents.
              void navigate({
                to: '/$slug/messenger',
                params: { slug },
                search: hit.parentMessageId
                  ? { channel: hit.channelId, thread: hit.parentMessageId, message: hit.messageId }
                  : { channel: hit.channelId, message: hit.messageId },
              });
            },
          })
        : [];
    const conversationEntries =
      settled && socialOn && Boolean(org) && term !== null && conversationsFound.data
        ? buildConversationPaletteEntries({
            conversations: conversationsFound.data.conversations,
            strings: {
              statusNew: tp('conversationStatusNew'),
              statusPending: tp('conversationStatusPending'),
              statusResolved: tp('conversationStatusResolved'),
              unknownCustomer: (tail) => tp('conversationUnknownCustomer', { tail }),
            },
            formatDate: (iso) => f.date(iso),
            onSelect: (conv) => {
              // Never persist customer names or message snippets to localStorage recents (#13449).
              void navigate({
                to: '/$slug/social/inbox',
                params: { slug },
                search: {
                  c: conv.id,
                  ...(conv.status !== 'new' ? { status: conv.status } : {}),
                },
              });
            },
            ...(conversationsFound.data.conversations.length > 0 || isSocialInboxPath(resolvedPathname)
              ? {
                  searchAll: {
                    query: term,
                    label: tp('conversationSearchAll', { query: term }),
                    detail: tp('conversationSearchAllDetail'),
                    onSelect: () => {
                      // Keep full Inbox pagination and SearchOlderMessages accessible via ?q without storing customer search terms in recents.
                      void navigate({
                        to: '/$slug/social/inbox',
                        params: { slug },
                        search: { q: term },
                      });
                    },
                  },
                }
              : {}),
          })
        : [];
    const employeeEntries =
      settled && hrEmployeeSearchOn && employeesFound.data
        ? buildEmployeePaletteEntries(employeesFound.data.items, (emp) => {
            rememberSearchRecord(
              `/hr/employees?employeeId=${encodeURIComponent(emp.id)}`,
              emp.displayName,
              formatEmployeeRecentDetail(emp),
            );
            void navigate({
              to: '/$slug/hr/employees',
              params: { slug },
              search: { employeeId: emp.id },
            });
          })
        : [];
    const dealEntries =
      settled && crmOn && Boolean(org) && !dealsFound.isError && Array.isArray(dealsFound.data?.items)
        ? buildDealPaletteEntries({
            deals: dealsFound.data.items,
            formatMoney: (amount, currency) => f.money(amount, currency),
            onSelect: (deal) => {
              void navigate({ to: '/$slug/deals/$dealId', params: { slug, dealId: deal.id } });
            },
          })
        : [];
    const contactEntries =
      settled && crmOn && Boolean(org) && !contactsFound.isError && Array.isArray(contactsFound.data?.items)
        ? buildContactPaletteEntries({
            contacts: contactsFound.data.items,
            kindLabel: (kind) => tp(kind === 'organization' ? 'contactKindOrganization' : 'contactKindPerson'),
            onSelect: (contact) => {
              if (contact.kind === 'organization') {
                void navigate({ to: '/$slug/companies/$companyId', params: { slug, companyId: contact.id } });
              } else {
                void navigate({ to: '/$slug/contacts/$contactId', params: { slug, contactId: contact.id } });
              }
            },
          })
        : [];
    const projectEntries =
      settled && projectsOn && Boolean(org) && term !== null && !projectsPaletteQuery.isError && Array.isArray(projectsPaletteQuery.data?.projects)
        ? buildProjectPaletteEntries({
            projects: (() => {
              const baseProjects = projectsPaletteQuery.data.projects;
              const extraProjects =
                projectsTruncated && !projectsSearchQuery.isError && Array.isArray(projectsSearchQuery.data?.projects)
                  ? projectsSearchQuery.data.projects
                  : [];
              if (extraProjects.length === 0) return baseProjects;
              const seen = new Set(baseProjects.map((p) => p.id));
              return [...baseProjects, ...extraProjects.filter((p) => !seen.has(p.id))];
            })(),
            query: term,
            onSelect: (project) => {
              void navigate({ to: '/$slug/projects/$id', params: { slug, id: project.id } });
            },
          })
        : [];
    const taskEntries =
      settled && Boolean(org) && !tasksFound.isError && Array.isArray(tasksFound.data)
        ? buildTaskPaletteEntries({
            tasks: tasksFound.data,
            formatDate: (iso) => f.date(iso),
            onSelect: (task) => {
              void navigate({ to: '/$slug/tasks/$id', params: { slug, id: task.id } });
            },
          })
        : [];
    const signEnvelopeEntries =
      settled && signOn && Boolean(org) && !signFound.isError && Array.isArray(signFound.data?.items)
        ? buildSignEnvelopePaletteEntries({
            envelopes: signFound.data.items,
            formatDate: (iso) => f.date(iso),
            onSelect: (env) => {
              void navigate({ to: '/$slug/sign/envelopes/$id', params: { slug, id: env.id } });
            },
          })
        : [];
    const calendarEventEntries =
      settled && Boolean(org) && term !== null && !calendarFound.isError && Array.isArray(calendarFound.data?.items)
        ? buildCalendarEventPaletteEntries({
            events: calendarFound.data.items,
            query: term,
            timeZone: calendarTimeZone,
            allDayLabel: tp('calendarAllDay'),
            formatDate: (iso) => f.date(iso),
            onSelect: (_event, dateYmd) => {
              void navigate({
                to: '/$slug/calendar',
                params: { slug },
                search: dateYmd ? { view: 'day', date: dateYmd } : {},
              });
            },
          })
        : [];
    const expandedEntries = [
      ...dealEntries,
      ...contactEntries,
      ...projectEntries,
      ...taskEntries,
      ...signEnvelopeEntries,
      ...calendarEventEntries,
    ];
    const data = settled && financeOn ? found.data : undefined;
    if (!data) {
      return [
        ...expandedEntries,
        ...noteEntries,
        ...commsEntries,
        ...messengerChannelEntries,
        ...messengerMessageEntries,
        ...conversationEntries,
        ...employeeEntries,
      ];
    }
    return [
      ...data.parties.map((p) => {
        const detail = p.taxCode ? tp('taxCode', { code: p.taxCode }) : undefined;
        return {
          id: `party:${p.id}`,
          group: 'parties' as const,
          label: p.name,
          ...(detail ? { detail } : {}),
          // A customer that never sold to the org is not among the vendors: its invoices are with the documents.
          run: () => {
            if (p.customerOnly) {
              rememberSearchRecord(`/documents?q=${encodeURIComponent(p.name)}`, p.name, detail);
              void navigate({ to: '/$slug/documents', params: { slug }, search: { q: p.name } });
            } else {
              const queryValue = p.taxCode ?? p.name;
              rememberSearchRecord(`/vendors?q=${encodeURIComponent(queryValue)}`, p.name, detail);
              void navigate({ to: '/$slug/vendors', params: { slug }, search: { q: queryValue } });
            }
          },
        };
      }),
      ...data.documents.map((d) => {
        const label = documentNumber(d);
        const detail = [
          d.direction === 'sale' ? tp('saleDocument') : null,
          d.voided ? tp('voidedDocument') : null,
          tp('documentDetail', { party: d.partyName, date: f.date(d.issueDate), total: f.money(d.total, bookCurrency) }),
        ]
          .filter(Boolean)
          .join(', ');
        return {
          id: `document:${d.id}`,
          group: 'documents' as const,
          label,
          detail,
          // The approved proposal shows the invoice with its file; a document without one opens in the list.
          run: () => {
            if (d.proposalId) {
              void navigate({ to: '/$slug/inbox/$id', params: { slug, id: d.proposalId } });
            } else {
              rememberSearchRecord(`/documents?q=${encodeURIComponent(d.number)}`, label, detail);
              void navigate({ to: '/$slug/documents', params: { slug }, search: { q: d.number } });
            }
          },
        };
      }),
      ...data.entries.map((e) => {
        const detail = tp('entryDetail', { date: f.date(e.entryDate), amount: f.money(e.amount, bookCurrency) });
        return {
          id: `entry:${e.id}`,
          group: 'entries' as const,
          label: e.description,
          detail,
          run: () => {
            rememberSearchRecord(
              `/journal?from=${encodeURIComponent(e.entryDate)}&to=${encodeURIComponent(e.entryDate)}#entry-${encodeURIComponent(e.id)}`,
              e.description,
              detail,
            );
            void navigate({ to: '/$slug/journal', params: { slug }, search: { from: e.entryDate, to: e.entryDate }, hash: `entry-${e.id}` });
          },
        };
      }),
      ...expandedEntries,
      ...noteEntries,
      ...commsEntries,
      ...messengerChannelEntries,
      ...messengerMessageEntries,
      ...conversationEntries,
      ...employeeEntries,
    ];
  }, [found.data, notesFound.data, commsFound.data, messengerChannelsQuery.data, messengerMessagesFound.data, conversationsFound.data, employeesFound.data, dealsFound.data, dealsFound.isError, contactsFound.data, contactsFound.isError, projectsPaletteQuery.data, projectsPaletteQuery.isError, projectsTruncated, projectsSearchQuery.data, projectsSearchQuery.isError, tasksFound.data, tasksFound.isError, signFound.data, signFound.isError, calendarFound.data, calendarFound.isError, calendarTimeZone, financeOn, crmOn, notesOn, projectsOn, signOn, messengerOn, socialOn, hrEmployeeSearchOn, org, paletteOpen, paletteQuery, typed, term, slug, resolvedPathname, orgIdHere, userIdHere, tp, f, bookCurrency, navigate]);

  const shellNav = ({
    mode,
    onNavigate,
    sidebarContentCollapsed = sidebarCollapsed,
  }: {
    mode: 'sidebar' | 'drawer';
    onNavigate?: () => void;
    sidebarContentCollapsed?: boolean;
  }) => (
    <ShellNav
      slug={slug}
      apps={apps}
      app={screenApp}
      settingsItems={settingsItems}
      visibleNav={NAV}
      // The unread post updates are the badge of Bài đăng's notification submenu item: Marketing's switcher still shows the dot.
      appDots={{ marketing: unread !== null }}
      // The pending count sits on the Documents item and its Chờ duyệt submenu item (#3225, #7972).
      badges={{ documents: menuBadges.inbox, social: menuBadges.social, socialNotifications: unread, alerts: workUnread, messenger: messengerUnread }}
      sidebarProjects={projectsOn ? sidebarProjects : undefined}
      sidebarMyWork={sidebarMyWork}
      sidebarEngage={sidebarEngage}
      sidebarSign={sidebarSign}
      notesEnabled={notesOn}
      orgs={me.data?.orgs ?? []}
      email={me.data?.email}
      mode={mode}
      manager={managerHere}
      isGlobalPack={isGlobalOrg}
      pinnedPaths={pinnedPathSet}
      onTogglePin={pinScope ? handleTogglePin : undefined}
      {...(mode === 'sidebar' ? { secondaryCollapsed: sidebarContentCollapsed, secondaryRef: secondarySidebarRef } : {})}
      onOpenPalette={() => {
        onNavigate?.();
        setPaletteOpen(true);
      }}
      paletteKeys={paletteKeys}
      quickCreateItems={quickCreateItems}
      onOpenQuickCapture={
        canQuickCapture
          ? () => {
              onNavigate?.();
              setQuickCaptureOpen(true);
            }
          : undefined
      }
      {...(onNavigate ? { onNavigate } : {})}
    />
  );

  return (
    <OrgCurrencyProvider currency={bookCurrency}>
    <TooltipProvider>
    <div className="flex min-h-full w-full max-w-full flex-col overflow-x-clip bg-background md:h-dvh md:min-h-0 md:overflow-hidden md:bg-sidebar print:h-auto print:overflow-visible print:bg-background">
      {/* The first stop of the keyboard (WCAG 2.4.1, #2115): fixed, so the sticky top bar / phone header never covers it. */}
      <a
        href="#main-content"
        onClick={(e) => {
          e.preventDefault();
          main.current?.focus();
        }}
        className={cn(
          'sr-only focus-visible:not-sr-only focus-visible:fixed focus-visible:top-2 focus-visible:z-50 focus-visible:rounded-lg focus-visible:border focus-visible:border-ring focus-visible:bg-background focus-visible:px-4 focus-visible:py-3 focus-visible:text-sm focus-visible:font-medium focus-visible:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
          hasDesktopInsetTitleBar()
            ? 'focus-visible:left-[76px] [-webkit-app-region:no-drag]'
            : 'focus-visible:left-2',
        )}
      >
        {t('skipToContent')}
      </a>
      {/* Names the new screen to a screen reader after a navigation (#2115). */}
      <div role="status" aria-live="polite" data-route-announcer className="sr-only">
        <span key={screenName.seq}>{screenName.name}</span>
      </div>
      <OfflineBanner />
      <div ref={topChrome} className="app-shell-header sticky top-0 z-30 min-h-15 md:static md:min-h-10 md:shrink-0 print:hidden">
        <GlobalTopBar
          slug={slug}
          pathname={pathname}
          hasSecondary={hasSecondary}
          secondaryCollapsed={sidebarCollapsed}
          onToggleSecondary={() => setUserCollapsed((prev) => !prev)}
          toggleRef={sidebarToggleRef}
          onOpenPalette={() => setPaletteOpen(true)}
          paletteKeys={paletteKeys}
          quickCreateItems={quickCreateItems}
          onOpenQuickCapture={canQuickCapture ? () => setQuickCaptureOpen(true) : undefined}
          vyOpen={vyDrawerOpen && !isVyWorkspace}
          canViewAiBudgets={canViewAiBudgets}
          onOpenVy={() => {
            if (isVyWorkspace) return;
            setVyPrompt(null);
            setVyDrawerOpen((prev) => !prev);
          }}
          canUseVy={canUseVy}
          gmName={gmName}
          unreadNotices={workUnread}
          aiMeter={aiMeter.data}
          identityPending={me.isPending && !me.data}
          onOpenShortcuts={() => setShortcutsOpen(true)}
        />
        <PhoneHeader
          slug={slug}
          orgName={org?.name}
          attention={menuBadges.inbox !== null}
          onOpenMenu={() => setMenuOpen(true)}
          onOpenPalette={() => setPaletteOpen(true)}
          onOpenVy={
            isVyWorkspace
              ? undefined
              : () => {
                  setVyPrompt(null);
                  setVyDrawerOpen(true);
                }
          }
          vyOpen={vyDrawerOpen && !isVyWorkspace}
          hideVyTrigger={isVyWorkspace}
          gmName={gmName}
          quickCreateItems={quickCreateItems}
          onOpenQuickCapture={canQuickCapture ? () => setQuickCaptureOpen(true) : undefined}
        />
      </div>
      <div className="flex min-h-0 w-full min-w-0 flex-1">
        <AppRail
          variant="desktop"
          slug={slug}
          prefOrgKey={verifiedRailOrgKey}
          apps={apps}
          pinnedItems={pinnedNavItems}
          pinnedPaths={pinnedPathSet}
          currentAppId={screenApp ?? null}
          badges={{ documents: menuBadges.inbox ?? null, social: menuBadges.social ?? null, socialNotifications: unread ?? null, alerts: workUnread ?? null, messenger: messengerUnread ?? null }}
          appDots={{ marketing: unread !== null }}
          onTogglePin={pinScope ? handleTogglePin : undefined}
          onUnpinItem={pinScope ? handleUnpinItem : undefined}
          onReorderPin={pinScope ? handleReorderPin : undefined}
          onAppUnpinned={pinScope ? handleAppUnpinned : undefined}
          canUseVy={canUseVy}
          canManageOrgApps={canManageOrgApps}
          gmName={gmName}
          orgs={me.data?.orgs ?? []}
          email={me.data?.email}
          identityPending={me.isPending && !me.data}
        />
        <div
          data-testid="desktop-workspace-sheet"
          className="app-shell-workspace-sheet flex min-h-0 min-w-0 flex-1 md:overflow-hidden md:rounded-tl-2xl md:border-t md:border-l md:border-border/70 md:bg-background print:overflow-visible print:rounded-none print:border-0"
        >
          {hasSecondary && (
            <aside
              ref={desktopSidebarRef}
              data-testid="desktop-sidebar"
              data-collapsed={sidebarCollapsed ? 'true' : 'false'}
              inert={sidebarCollapsed ? true : undefined}
              className={cn(
                'app-shell-sidebar hidden h-[calc(100dvh-var(--shell-topbar-h))] shrink-0 flex-col overflow-hidden bg-background motion-safe:transition-[width,opacity] motion-safe:duration-(--dur-med) motion-safe:ease-(--ease-out-expo) md:flex print:hidden',
                sidebarCollapsed
                  ? 'pointer-events-none w-0 border-r-0 opacity-0'
                  : `${DESKTOP_SUB_SIDEBAR_WIDTH_CLASS} border-r border-border/60 opacity-100`,
              )}
            >
              <div className={cn('flex min-h-0 flex-1 flex-col', DESKTOP_SUB_SIDEBAR_WIDTH_CLASS)}>
                {shellNav({ mode: 'sidebar', sidebarContentCollapsed: !sidebarPresence.mounted })}
              </div>
            </aside>
          )}
          <div
            ref={mainScrollRef}
            data-app-shell-scroller=""
            className={cn(
              'relative flex min-h-0 min-w-0 flex-1 flex-col overflow-x-clip print:overflow-visible',
              selfScrollingFullBleed ? 'md:overflow-hidden' : 'md:overflow-y-auto',
            )}
          >
            {/* Focusable from code only: where the focus goes when the toast that held it leaves (#2026). */}
            <main
              ref={main}
              id="main-content"
              tabIndex={-1}
              data-full-bleed={fullBleed ? 'true' : undefined}
              data-self-scrolling={selfScrollingFullBleed ? 'true' : undefined}
              data-width-mode={shellWidthMode}
              data-vy-dock-compact={vyDockCompactGutter ? 'true' : undefined}
              data-vy-dock-floating={vyDockFloatingOverlay ? 'true' : undefined}
              className={cn(
                'group/main relative mx-auto w-full min-w-0 flex-1 outline-none print:max-w-none print:p-0',
                selfScrollingFullBleed && 'md:flex md:min-h-0 md:flex-col',
                shellWidthMode === 'full-bleed'
                  ? 'max-w-none px-0 py-0'
                  : shellWidthMode === 'readable'
                    ? 'max-w-5xl px-4 py-4 md:px-6 md:py-4'
                    : 'max-w-none px-4 py-4 md:px-6 md:py-4',
                showVyDock && !fullBleed && 'md:pb-20',
                vyDockCompactGutter && !selfScrollingFullBleed && 'md:pb-16 xl:pb-0',
              )}
            >
              {isRoutePending && (
                <div
                  aria-hidden="true"
                  data-testid="route-pending-bar"
                  className="pointer-events-none absolute inset-x-0 top-0 z-20 h-0.5 overflow-hidden bg-primary/15 print:hidden"
                >
                  <div className="h-full w-1/3 animate-pulse bg-primary motion-reduce:w-full motion-reduce:animate-none" />
                </div>
              )}
              <OrgLeftNotice />
              {me.isSuccess &&
              !org &&
              !(
                me.isFetching &&
                me.dataUpdatedAt > 0 &&
                me.dataUpdatedAt === getHydratedQueryUpdatedAt(activeQueryClient, orpc.me.get.queryOptions().queryKey)
              ) ? (
                <p className="text-sm text-destructive">{t('notMember')}</p>
              ) : (
                <AppRailPinProvider value={{ pinnedPaths: pinnedPathSet, togglePin: pinScope ? handleTogglePin : undefined, unpinItem: pinScope ? handleUnpinItem : undefined }}>
                  <RouteTabStrip
                    slug={slug}
                    pathname={pathname}
                    modules={installedModules()}
                    visibility={{ manager: managerHere, hrMember: hrMemberHere, showAiConnections, isGlobalPack: isGlobalOrg }}
                    badges={{ documents: menuBadges.inbox, socialNotifications: socialOn ? (notifications.data?.unread ?? null) : null }}
                    fullBleed={fullBleed}
                  />
                  <Outlet key={slug} />
                </AppRailPinProvider>
              )}
            </main>
            <VyFloatingDock
              key={org?.orgId ?? slug}
              hidden={!showVyDock}
              compact={vyDockCompact}
              overlay={selfScrollingFullBleed}
              gmName={gmName}
              suggestions={vyDockSuggestions}
              running={vyBgStatus.running}
              runningLabel={vyBgStatus.label}
              onSubmitPrompt={(text) => {
                setVyPrompt(text);
                setVyDrawerOpen(true);
              }}
              onOpenVy={() => {
                setVyPrompt(null);
                setVyDrawerOpen(true);
              }}
            />
          </div>
          <VyDrawer
            key={org?.orgId}
            orgId={org?.orgId}
            slug={slug}
            open={vyDrawerOpen && !isVyWorkspace}
            onOpenChange={(open) => {
              if (isVyWorkspace) return;
              setVyDrawerOpen(open);
              if (!open) setVyPrompt(null);
            }}
            gmName={gmName}
            canUseVy={canUseVy}
            permissionsLoaded={orgDetail.isSuccess}
            aiMeter={aiMeter.data}
            todayItems={vyToday.data?.items ?? []}
            role={roleHere}
            modules={installedModules()}
            prompt={vyPrompt}
            canApproveFinance={
              roleHere !== 'viewer' && canApproveProposals(roleHere, orgDetail.data?.permissions)
            }
            onBackgroundStatusChange={setVyBgStatus}
          />
        </div>
      </div>
      <NavDrawer open={menuOpen} onOpenChange={setMenuOpen}>
        <div className="flex min-h-0 flex-1">
          <AppRail
            variant="drawer"
            slug={slug}
            prefOrgKey={verifiedRailOrgKey}
            apps={apps}
            pinnedItems={pinnedNavItems}
            pinnedPaths={pinnedPathSet}
            currentAppId={screenApp ?? null}
            badges={{ documents: menuBadges.inbox ?? null, social: menuBadges.social ?? null, socialNotifications: unread ?? null, alerts: workUnread ?? null, messenger: messengerUnread ?? null }}
            appDots={{ marketing: unread !== null }}
            onNavigate={() => setMenuOpen(false)}
            onTogglePin={pinScope ? handleTogglePin : undefined}
            onAppUnpinned={pinScope ? handleAppUnpinned : undefined}
            canUseVy={canUseVy}
            canManageOrgApps={canManageOrgApps}
            gmName={gmName}
          />
          {shellNav({ mode: 'drawer', onNavigate: () => setMenuOpen(false) })}
        </div>
      </NavDrawer>
      <CommandPalette
        entries={paletteEntries}
        found={foundEntries}
        search={searchState}
        onQueryChange={setPaletteQuery}
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
      />
      <GlobalShortcutsDialog
        open={shortcutsOpen}
        onOpenChange={setShortcutsOpen}
        isMac={isMac}
        notesEnabled={canQuickCapture}
        hasSecondary={hasSecondary}
        vyEnabled={!isVyWorkspace}
        gmName={gmName}
      />
      {canQuickCapture && <QuickCaptureDialog slug={slug} open={quickCaptureOpen} onOpenChange={setQuickCaptureOpen} />}
    </div>
    </TooltipProvider>
    </OrgCurrencyProvider>
  );
}
